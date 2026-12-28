import { SyncError } from '../core/errors.ts';
import { sha256 } from '../core/hash.ts';
import type { Listing, RemoteEntry, Storage } from '../core/types.ts';
import type { HttpClient } from '../http/client.ts';
import type { HttpRequest, HttpResponse } from '../http/types.ts';
import { PIECE_SIZE, uploadInPieces } from './big-upload.ts';
import { FolderListing, type FolderMemory } from './listing.ts';
import { parseMultistatus, PROPFIND_BODY, type Item } from './multistatus.ts';
import { Paths } from './paths.ts';

export interface NextcloudOptions {
  /** The server's address, such as `https://cloud.example.com`. */
  url: string;
  /** The account's user id, which is part of every address. */
  user: string;
  /** What the account signs in with, if that isn't the user id. */
  login?: string;
  /** An app password. */
  password: string;
  /** The vault's folder inside the user's files. */
  folder: string;
  http: HttpClient;
  /** What is remembered about folders, so that only changed ones are listed. */
  folders: FolderMemory;
  /** Files that don't take part are left out of listings, and folders that don't are never opened. */
  takesPart?: (key: string) => boolean;
  /** Bigger files are uploaded in pieces of this size. */
  pieceSize?: number;
  now?: () => number;
}

/** What a request stored, as far as this device knows without asking. */
interface Stored {
  key: string;
  size: number;
  mtime: number;
  checksum: string;
}

/** Nextcloud refuses times up to one day after the start of 1970. */
const EARLIEST_TIME = 86_401_000;
const READS = 3;
const BIG = 1_000_000;
/** File times are whole seconds, and so is the server's clock in its replies. */
const MOMENT = 2000;
/** Listing a big vault in one request takes the server many seconds. */
const LISTING_TIME = 120_000;

/**
 * A vault folder on a Nextcloud. Requests can be repeated, or arrive late, so each one that changes something names the
 * version it means to change.
 */
export class NextcloudStorage implements Storage {
  readonly #http: HttpClient;
  readonly #paths: Paths;
  readonly #authorization: string;
  readonly #listing: FolderListing;
  readonly #pieceSize: number;
  #lastBig: Promise<void> = Promise.resolve();
  /** What this device last saw of each file. Only used if the ETag proves that it is still right. */
  #seen = new Map<string, RemoteEntry>();
  /** Folders made or found by this device. */
  readonly #folders = new Map<string, Promise<void>>();

  constructor({ http, login, password, folders, takesPart = () => true, pieceSize = PIECE_SIZE, now = Date.now, ...place }: NextcloudOptions) {
    this.#http = http;
    this.#paths = new Paths(place);
    this.#pieceSize = pieceSize;
    const signIn = new TextEncoder().encode(`${login ?? place.user}:${password}`);
    this.#authorization = `Basic ${btoa(Array.from(signIn, (b) => String.fromCharCode(b)).join(''))}`;
    this.#listing = new FolderListing({ ask: (key, depth) => this.#propfind(key, depth), keyOf: (href) => this.#paths.key(href), memory: folders, takesPart, now });
  }

  changeToken(): Promise<string> {
    return this.#listing.changeToken();
  }

  async list(): Promise<Listing | null> {
    const listing = await this.#listing.list();
    if (listing) this.#seen = new Map(listing.entries.map((e) => [e.key, e]));
    return listing;
  }

  async read(key: string): Promise<{ bytes: Uint8Array; entry: RemoteEntry }> {
    let incomplete = false;
    for (let i = 0; i < READS; i++) {
      const size = this.#seen.get(key)?.size ?? 0;
      const { bytes, headers } = await this.#inTurn(size, () => this.#request('GET', this.#paths.url(key), {}, { ok: [200], doing: `download ${key}`, key, size }));
      const etag = etagOf(headers);
      if (!etag) throw new SyncError('server', `Could not download ${key}: the server did not say which version it is`, key);
      const entry = await this.#versionOf(key, etag);
      if (entry?.size === bytes.length) {
        const recent = Math.abs(Date.parse(headers['date'] ?? '') - entry.mtime) <= MOMENT;
        return { bytes, entry: recent ? { ...entry, recent } : entry };
      }
      incomplete = entry !== null;
    }
    // A proxy may end a reply early. Taken for the file, it would replace the whole one here, and then everywhere.
    if (incomplete) throw new SyncError('server', `Could not download ${key}: it keeps arriving incomplete`, key);
    throw new SyncError('changed', `${key} keeps changing on the server`, key);
  }

  write(key: string, bytes: Uint8Array, options: { mtime: number; ifMatch: string | null }): Promise<RemoteEntry> {
    return this.#inTurn(bytes.length, () => this.#write(key, bytes, options));
  }

  async #write(key: string, bytes: Uint8Array, { mtime, ifMatch }: { mtime: number; ifMatch: string | null }): Promise<RemoteEntry> {
    const condition = versionToReplace(key, ifMatch);
    const stored: Stored = { key, size: bytes.length, mtime: await this.#newTime(key, mtime, ifMatch), checksum: `SHA256:${await sha256(bytes)}` };
    const headers = { 'x-oc-mtime': String(stored.mtime / 1000), 'oc-checksum': stored.checksum };
    const send = (method: string, url: string, more: Record<string, string>, body?: Uint8Array): Promise<HttpResponse> =>
      this.#request(method, url, more, { ok: method === 'MKCOL' ? [201, 405] : [201, 204], doing: `upload ${key}`, key }, body);

    let response: HttpResponse;
    if (bytes.length <= this.#pieceSize) {
      response = await this.#inFolders(key, () => send('PUT', this.#paths.url(key), { ...condition, ...headers }, bytes));
    } else {
      await this.#checkFirst(key, ifMatch);
      const id = `remotely-serve-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
      response = await uploadInPieces({
        bytes,
        ifMatch,
        headers,
        send,
        pieceSize: this.#pieceSize,
        destination: this.#paths.url(key),
        address: (name) => this.#paths.uploads(id, name),
        inFolders: (work) => this.#inFolders(key, work),
      });
    }
    return this.#remember(await this.#entryAfter(stored, response));
  }

  async move(from: string, to: string, { ifMatch }: { ifMatch: string }): Promise<RemoteEntry> {
    const headers = { ...versionToReplace(from, ifMatch), destination: this.#paths.url(to), overwrite: 'F' };
    const response = await this.#inFolders(to, () => this.#request('MOVE', this.#paths.url(from), headers, { ok: [201, 204], doing: `move ${from} to ${to}`, key: to }));
    const before = this.#seen.get(from);
    this.#seen.delete(from);
    const fileId = response.headers['oc-fileid'] ?? (await this.#propfind(to, '0'))?.[0]?.id;
    if (!fileId || (before && before.fileId !== fileId)) throw notFromNextcloud(`move ${from} to ${to}`, to);
    // A move keeps the ETag, and the reply doesn't mention it. Asking could return the ETag of someone's later edit.
    return this.#remember({ key: to, etag: ifMatch, fileId, size: before?.size ?? 0, mtime: before?.mtime ?? 0 });
  }

  async delete(key: string, { ifMatch }: { ifMatch: string }): Promise<void> {
    await this.#request('DELETE', this.#paths.url(key), versionToReplace(key, ifMatch), { ok: [204], doing: `delete ${key}`, key });
  }

  /** Big files go one at a time: together they would share the line and time out, and fill a phone's memory. */
  async #inTurn<T>(size: number, work: () => Promise<T>): Promise<T> {
    if (size <= BIG) return work();
    const before = this.#lastBig;
    let done = (): void => {};
    this.#lastBig = new Promise((resolve) => (done = resolve));
    await before;
    try {
      return await work();
    } finally {
      done();
    }
  }

  #request(method: string, url: string, headers: Record<string, string>, expect: Parameters<HttpClient['request']>[1], body?: HttpRequest['body']): Promise<HttpResponse> {
    if (method !== 'GET' && method !== 'PROPFIND') this.#listing.changed();
    const all = { authorization: this.#authorization, ...headers };
    return this.#http.request({ method, url, headers: all, ...(body === undefined ? {} : { body }) }, expect);
  }

  /** What the server says about a file or folder, itself first. `null` if it isn't there. */
  async #propfind(key: string, depth: '0' | '1' | 'infinity'): Promise<Item[] | null> {
    const headers = { depth, 'content-type': 'application/xml; charset=utf-8' };
    try {
      const { bytes } = await this.#request('PROPFIND', this.#paths.url(key), headers, { ok: [207], doing: key ? `look up ${key}` : 'list the server folder', key, ...(depth === 'infinity' ? { patience: LISTING_TIME } : {}) }, PROPFIND_BODY);
      return parseMultistatus(new TextDecoder().decode(bytes));
    } catch (error) {
      if (error instanceof SyncError && error.code === 'not-found') return null;
      throw error;
    }
  }

  /** Spares a big upload that would be refused at the end. */
  async #checkFirst(key: string, ifMatch: string | null): Promise<void> {
    const [item] = (await this.#propfind(key, '0')) ?? [];
    if ((item?.etag ?? null) !== ifMatch) throw new SyncError('changed', `${key} has changed on the server`, key);
  }

  #remember(entry: RemoteEntry): RemoteEntry {
    this.#seen.set(entry.key, entry);
    return entry;
  }

  /** What there is to know about this version of a file, or `null` if the server has another one by now. */
  async #versionOf(key: string, etag: string): Promise<RemoteEntry | null> {
    const seen = this.#seen.get(key);
    if (etag && seen?.etag === etag && seen.mtime > 0) return seen;
    const [item] = (await this.#propfind(key, '0')) ?? [];
    return etag && item?.etag === etag ? this.#remember(entryOf(key, item)) : null;
  }

  /**
   * The time to give a new version. Nextcloud makes ETags from a file's time and size, not from its content: ticking
   * a box without changing the time would leave the ETag as it was, and no device would ever notice. So a version's
   * time is always later than that of the one it replaces.
   */
  async #newTime(key: string, mtime: number, replaces: string | null): Promise<number> {
    const seconds = Math.max(Math.floor(mtime / 1000) * 1000, EARLIEST_TIME);
    if (replaces === null) return seconds;
    const old = await this.#versionOf(key, replaces);
    if (!old) throw new SyncError('changed', `${key} has changed on the server`, key);
    return Math.max(seconds, old.mtime + 1000);
  }

  /** The entry for something just stored. Only what is certainly this device's version gets an ETag. */
  async #entryAfter({ key, size, mtime, checksum }: Stored, { headers }: HttpResponse): Promise<RemoteEntry> {
    const entry = { key, size, mtime, etag: etagOf(headers), fileId: headers['oc-fileid'] ?? '' };
    if (entry.etag && entry.fileId) return entry;
    const [item] = (await this.#propfind(key, '0')) ?? [];
    if (item?.checksum === checksum) return { ...entry, etag: item.etag, fileId: item.id };
    // With an id, the reply was Nextcloud's, and someone has changed the file since.
    if (!entry.fileId) throw notFromNextcloud(`upload ${key}`, key);
    return { ...entry, etag: '' };
  }

  /** Does something that needs the folders above `key`. They are made only if the server misses them. */
  async #inFolders<T>(key: string, work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof SyncError) || error.code !== 'not-found' || attempt === 2) throw error;
        if (attempt === 1) this.#folders.clear(); // someone removed a folder this device had made
        for (const url of this.#paths.foldersAbove(key)) await this.#makeFolder(url, key);
      }
    }
  }

  #makeFolder(url: string, key: string): Promise<void> {
    let made = this.#folders.get(url);
    if (!made) {
      // 405 means that it exists.
      made = this.#request('MKCOL', url, {}, { ok: [201, 405], doing: `make the folder for ${key}`, key }).then(() => {});
      made.catch(() => this.#folders.delete(url));
      this.#folders.set(url, made);
    }
    return made;
  }
}

/** Something in between answered, such as a network that wants people to sign in first. */
const notFromNextcloud = (doing: string, key: string): SyncError => new SyncError('server', `Could not ${doing}: the answer did not come from Nextcloud`, key);

const entryOf = (key: string, { etag, id, size, mtime }: Item): RemoteEntry => ({ key, etag, fileId: id, size, mtime });

/** Proxies that compress replies may change `ETag`. Nextcloud repeats it in a header of its own for that reason. */
const etagOf = (headers: Record<string, string>): string => headers['oc-etag'] ?? headers['etag'] ?? '';

/** The condition for changing exactly this version, where `null` is "no file yet". */
function versionToReplace(key: string, etag: string | null): Record<string, string> {
  // The server would take an empty condition for none at all.
  if (etag === '') throw new SyncError('changed', `It isn't known which version of ${key} is on the server`, key);
  return etag === null ? { 'if-none-match': '*' } : { 'if-match': etag };
}
