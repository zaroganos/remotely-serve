import { SyncError } from '../core/errors.ts';
import type { Listing, RemoteEntry } from '../core/types.ts';
import type { Item } from './multistatus.ts';

/** What the server said about one folder when it had this ETag. `''` is the vault folder. */
export interface Folder {
  key: string;
  etag: string;
  files: RemoteEntry[];
  /** The keys of the folders directly inside. */
  folders: string[];
}

/** Lets a later listing, also after a restart, skip the folders that haven't changed. */
export interface FolderMemory {
  all(): Promise<Folder[]>;
  /** Changes everything or nothing. */
  update(put: Folder[], remove: string[]): Promise<void>;
  /** When everything was last listed, whether it seemed to have changed or not. */
  fullAt(): Promise<number | null>;
  setFullAt(ms: number): Promise<void>;
}

export class MemoryFolders implements FolderMemory {
  readonly #folders = new Map<string, Folder>();
  #fullAt: number | null = null;

  async all(): Promise<Folder[]> {
    return [...this.#folders.values()];
  }
  async update(put: Folder[], remove: string[]): Promise<void> {
    for (const key of remove) this.#folders.delete(key);
    for (const folder of put) this.#folders.set(folder.key, folder);
  }
  async fullAt(): Promise<number | null> {
    return this.#fullAt;
  }
  async setFullAt(ms: number): Promise<void> {
    this.#fullAt = ms;
  }
}

export interface FolderListingOptions {
  /** Asks the server about a file or folder, itself first. `null` if it isn't there. */
  ask: (key: string, depth: '0' | '1' | 'infinity') => Promise<Item[] | null>;
  keyOf: (href: string) => string | null;
  memory: FolderMemory;
  takesPart: (key: string) => boolean;
  now: () => number;
}

type Folders = Map<string, Folder>;

const FULL_EVERY = 24 * 3_600_000;
const ATTEMPTS = 4;

/**
 * Lists the vault folder, opening only what changed. Nextcloud gives a folder a new ETag whenever anything inside it
 * changes, at any depth.
 */
export class FolderListing {
  readonly #options: FolderListingOptions;
  /** The vault folder as `changeToken` just found it, so `list` needn't ask again. */
  #top: Item | null | undefined;

  constructor(options: FolderListingOptions) {
    this.#options = options;
  }

  async changeToken(): Promise<string> {
    this.#top = await this.#askTop();
    return this.#top ? `${this.#top.restoreMark} ${this.#top.etag}` : 'missing';
  }

  /** To be called when this device changes something. */
  changed(): void {
    this.#top = undefined;
  }

  async list(): Promise<Listing | null> {
    const { memory, now, takesPart } = this.#options;
    let top = this.#top === undefined ? await this.#askTop() : this.#top;
    this.#top = undefined;
    const remembered: Folders = new Map((await memory.all()).map((f) => [f.key, f]));
    const fullAt = await memory.fullAt();
    // A folder that used to be skipped isn't remembered, and the ETag of the one it is in doesn't tell.
    const missing = [...remembered.values()].some((f) => f.folders.some((sub) => takesPart(sub) && !remembered.has(sub)));
    let full = fullAt === null || missing || Math.abs(now() - fullAt) > FULL_EVERY;
    const startedFull = full;

    let known = remembered;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (!top) return null;
      if (!full && known.get('')?.etag === top.etag) return this.#finish(top, known, remembered, startedFull);
      const next = full ? await this.#listAll(known) : await this.#open('', known);
      // While this was going on, a file may have moved from a folder not yet opened to one already opened. It would
      // look deleted. So the listing counts only if nothing has changed since it began.
      const after = await this.#askTop();
      if (next && after?.etag === top.etag) return this.#finish(top, next, remembered, startedFull);
      top = after;
      if (next) [known, full] = [next, false]; // each folder in it is right for its own ETag
    }
    throw new SyncError('busy', 'Files on the server keep changing');
  }

  async #askTop(): Promise<Item | null> {
    return (await this.#options.ask('', '0'))?.[0] ?? null;
  }

  async #finish(top: Item, folders: Folders, remembered: Folders, full: boolean): Promise<Listing> {
    const { memory, takesPart, now } = this.#options;
    const put = [...folders.values()].filter((f) => remembered.get(f.key) !== f);
    const remove = [...remembered.keys()].filter((key) => !folders.has(key));
    if (put.length || remove.length) await memory.update(put, remove);
    if (full) await memory.setFullAt(now());
    return { entries: [...folders.values()].flatMap((f) => f.files.filter((file) => takesPart(file.key))), restoreMark: top.restoreMark };
  }

  /** Everything in one request. */
  async #listAll(known: Folders): Promise<Folders | null> {
    let items: Item[] | null;
    try {
      items = await this.#options.ask('', 'infinity');
    } catch (error) {
      // Too much for this server at once.
      if (error instanceof SyncError && ['server', 'busy', 'refused', 'stuck'].includes(error.code)) return this.#open('', new Map());
      throw error;
    }
    if (!items) return null;
    const folders = this.#sort(items);
    if (!folders.has('')) throw new SyncError('server', 'The server listed another folder than the one asked for');
    // A server may be set to answer with one level only, without saying so. Then folders look empty that aren't.
    const doubtful = [...folders.values()].filter((f) => f.key && !f.files.length && !f.folders.length && this.#options.takesPart(f.key));
    const opened = await allEnded(doubtful.map((f) => (sameEmpty(known.get(f.key), f) ? new Map([[f.key, f]]) : this.#open(f.key, new Map()))));
    for (const inside of opened) {
      if (!inside) return null;
      for (const folder of inside.values()) folders.set(folder.key, folder);
    }
    return this.#withoutSkipped(folders);
  }

  /** Opens a folder, and those inside it whose ETag isn't the known one. `null` if one of them is gone. */
  async #open(key: string, known: Folders): Promise<Folders | null> {
    const items = await this.#options.ask(key, '1');
    if (!items) return null;
    const folder = this.#sort(items).get(key);
    if (!folder) throw new SyncError('server', 'The server listed another folder than the one asked for');
    const result: Folders = new Map([[key, folder]]);
    const etags = new Map(items.map((item) => [this.#options.keyOf(item.href), item.etag]));
    const inside = await allEnded(
      folder.folders
        .filter((sub) => this.#options.takesPart(sub))
        .map((sub) => (known.get(sub)?.etag === etags.get(sub) ? branch(sub, known) : this.#open(sub, known))),
    );
    for (const folders of inside) {
      if (!folders) return null;
      for (const f of folders.values()) result.set(f.key, f);
    }
    return result;
  }

  /** Puts files and folders into the folders they are in. */
  #sort(items: Item[]): Folders {
    const folders: Folders = new Map();
    const at = items.map((item) => ({ item, key: this.#options.keyOf(item.href) }));
    for (const { item, key } of at) if (key !== null && item.folder) folders.set(key, { key, etag: item.etag, files: [], folders: [] });
    for (const { item, key } of at) {
      if (!key) continue;
      const parent = folders.get(key.slice(0, Math.max(0, key.lastIndexOf('/'))));
      if (item.folder) parent?.folders.push(key);
      else parent?.files.push({ key, etag: item.etag, fileId: item.id, size: item.size, mtime: item.mtime });
    }
    return folders;
  }

  #withoutSkipped(folders: Folders): Folders {
    const kept: Folders = new Map();
    const keep = (key: string): void => {
      const folder = folders.get(key);
      if (!folder) return;
      kept.set(key, folder);
      for (const sub of folder.folders) if (this.#options.takesPart(sub)) keep(sub);
    };
    keep('');
    return kept;
  }
}

/** Like `Promise.all`, but an error only comes out once everything has ended, so nothing goes on behind a sync's back. */
async function allEnded<T>(work: (T | Promise<T>)[]): Promise<Awaited<T>[]> {
  const results = await Promise.allSettled(work);
  return results.map((r) => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  });
}

const sameEmpty = (known: Folder | undefined, folder: Folder): boolean =>
  known !== undefined && known.etag === folder.etag && known.files.length === 0 && known.folders.length === 0;

/** A folder and everything below it, as remembered. */
function branch(key: string, known: Folders): Folders {
  const result: Folders = new Map();
  const folder = known.get(key);
  if (!folder) return result;
  result.set(key, folder);
  for (const sub of folder.folders) for (const f of branch(sub, known).values()) result.set(f.key, f);
  return result;
}
