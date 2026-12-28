import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SyncError } from '../../src/core/errors.ts';
import type { RemoteEntry } from '../../src/core/types.ts';
import { FakeServer } from '../sim/fake-server.ts';

export type Fault = { status: number; headers?: Record<string, string> } | 'cut-off' | 'no-reply' | 'reply-lost' | undefined;

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}
interface Asked {
  method: string;
  /** Decoded, below the account's files or uploads. */
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

const xml = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const encoded = (path: string): string => path.split('/').map(encodeURIComponent).join('/');
const problem = (status: number, message: string): Reply => ({
  status,
  headers: { 'content-type': 'application/xml; charset=utf-8' },
  body: `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">\n  <s:exception>Sabre\\DAV\\Exception</s:exception>\n  <s:message>${xml(message)}</s:message>\n</d:error>\n`,
});

/** Answers like Nextcloud 35 does, as far as this plugin can tell. What it does is checked against a real one. */
export class PretendNextcloud {
  readonly user = 'ada';
  readonly password = randomBytes(12).toString('hex');
  /** The files in the vault folder. May be changed directly, as another device would. */
  readonly files: FakeServer;
  /** The vault folder, below the account's files. */
  readonly folder: string;
  readonly uploads = new Map<string, Map<string, Uint8Array>>();
  readonly accepts = { depthInfinity: true };
  fault: ((request: { method: string; path: string; depth: string | undefined; n: number }) => Fault | Promise<Fault>) | undefined;
  /** Every request, as `METHOD path`. */
  readonly log: string[] = [];
  readonly #folders = new Set<string>();
  readonly #ids = new Map<string, string>();
  readonly #looks = new Map<string, { content: string; etag: string }>();
  readonly #checksums = new Map<string, { etag: string; checksum: string }>();
  readonly #server: Server;
  #n = 0;

  private constructor(files: FakeServer, folder: string) {
    this.files = files;
    this.folder = folder;
    this.#server = createServer((request, response) => void this.#serve(request, response));
  }

  static async start(files?: FakeServer, folder = 'vault'): Promise<PretendNextcloud> {
    const server = new FakeServer();
    server.exists = false;
    const cloud = new PretendNextcloud(files ?? server, folder);
    await new Promise<void>((resolve) => cloud.#server.listen(0, '127.0.0.1', resolve));
    return cloud;
  }
  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }
  stop(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }

  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { pathname } = new URL(request.url ?? '', this.url);
    const [, area, path = ''] = new RegExp(`^/remote\\.php/dav/(files|uploads)/${this.user}/?(.*?)/?$`).exec(pathname) ?? [];
    const asked: Asked = {
      method: request.method ?? '',
      path: decodeURIComponent(path).normalize('NFC'),
      headers: request.headers as Record<string, string>,
      body: Buffer.concat(chunks),
    };
    this.log.push(`${asked.method} ${area === 'uploads' ? 'uploads/' : ''}${asked.path}`);

    const fault = await this.fault?.({ method: asked.method, path: asked.path, depth: asked.headers['depth'], n: ++this.#n });
    if (fault === 'no-reply') return void request.socket.destroy();
    const reply = typeof fault === 'object' ? { status: fault.status, headers: fault.headers ?? {} } : await this.#answer(asked, area);
    if (fault === 'reply-lost') return void request.socket.destroy();

    const body = Buffer.from(reply.body ?? '');
    response.writeHead(reply.status, { ...reply.headers, 'content-length': reply.status === 204 ? 0 : body.length });
    if (fault === 'cut-off') return void response.write(body.subarray(0, Math.floor(body.length / 2)), () => request.socket.destroy());
    response.end(body);
  }

  async #answer(asked: Asked, area: string | undefined): Promise<Reply> {
    if (asked.headers['authorization'] !== `Basic ${btoa(`${this.user}:${this.password}`)}`) return problem(401, 'Cannot authenticate over ajax calls');
    try {
      if (area === 'uploads') return await this.#uploading(asked);
      if (area !== 'files') return problem(404, 'File not found');
      switch (asked.method) {
        case 'PROPFIND':
          return this.#propfind(asked);
        case 'GET':
          return await this.#get(asked);
        case 'PUT':
          return await this.#put(asked);
        case 'DELETE':
          return await this.#delete(asked);
        case 'MOVE':
          return await this.#move(asked);
        case 'MKCOL':
          return this.#mkcol(asked);
        default:
          return problem(501, 'There was no handler found for this method');
      }
    } catch (error) {
      if (error instanceof SyncError) return problem(error.code === 'changed' ? 412 : 404, error.message);
      return problem(500, String(error));
    }
  }

  // What is there

  /** The key in the vault folder, `''` for the folder itself, or `null` outside it. */
  #key(path: string): string | null {
    if (path === this.folder) return '';
    return path.startsWith(`${this.folder}/`) ? path.slice(this.folder.length + 1) : null;
  }
  #allFolders(): Set<string> {
    const all = new Set(['', ...this.#folders]);
    if (this.files.exists) for (let f = this.folder; f; f = parentOf(f)) all.add(f);
    for (const key of this.files.files.keys()) for (let f = parentOf(`${this.folder}/${key}`); f; f = parentOf(f)) all.add(f);
    return all;
  }
  #file(path: string): { etag: string; realEtag: string; fileId: string; size: number; mtime: number } | undefined {
    const key = this.#key(path);
    const entry = key ? this.files.files.get(key)?.entry : undefined;
    return entry && { ...entry, realEtag: entry.etag, etag: this.#etag(entry) };
  }
  /** As Nextcloud makes them: from time, place and size, so not every new text gets a new one. */
  #etag({ fileId, mtime, size }: { fileId: string; mtime: number; size: number }): string {
    return createHash('md5').update(`${mtime} ${fileId} ${size}`).digest('hex');
  }
  /** A new one whenever anything inside has changed since the last look. */
  #folderEtag(path: string): string {
    const inside = (p: string): boolean => path === '' || p.startsWith(`${path}/`);
    const hash = createHash('sha1').update(path);
    for (const f of [...this.#allFolders()].filter(inside).sort()) hash.update(`\n${f}/`);
    for (const [key, { entry }] of [...this.files.files].sort(([a], [b]) => (a < b ? -1 : 1))) if (inside(`${this.folder}/${key}`)) hash.update(`\n${key} ${entry.etag}`);
    const content = hash.digest('hex');
    const last = this.#looks.get(path);
    if (last?.content === content) return last.etag;
    const etag = randomBytes(7).toString('hex'); // never one it had before
    this.#looks.set(path, { content, etag });
    return etag;
  }
  #id(raw: string): string {
    if (!this.#ids.has(raw)) this.#ids.set(raw, `${String(this.#ids.size + 1).padStart(8, '0')}ocpretend`);
    return this.#ids.get(raw) ?? '';
  }

  // Requests

  #propfind({ path, headers }: Asked): Reply {
    const folders = this.#allFolders();
    const file = this.#file(path);
    if (!folders.has(path) && !file) return problem(404, `File with name ${path} could not be located`);
    const depth = headers['depth'] === 'infinity' && this.accepts.depthInfinity ? Number.POSITIVE_INFINITY : headers['depth'] === '0' ? 0 : 1;
    const levels = (p: string): number => (p === path ? 0 : p.slice(path ? path.length + 1 : 0).split('/').length);
    const below = (p: string): boolean => (p === path || path === '' || p.startsWith(`${path}/`)) && levels(p) <= depth;
    const paths = file ? [path] : [...folders, ...[...this.files.files.keys()].map((k) => `${this.folder}/${k}`)].filter(below).sort();
    const mark = this.files.restoreMark;
    const items = paths.map((p) => {
      const f = this.#file(p);
      const checksum = f && this.#checksums.get(p)?.etag === f.realEtag ? this.#checksums.get(p)?.checksum : '';
      const found = [
        `<d:getetag>${xml(`"${f?.etag ?? this.#folderEtag(p)}"`)}</d:getetag>`,
        `<d:getlastmodified>${new Date(f?.mtime ?? 1_800_000_000_000).toUTCString()}</d:getlastmodified>`,
        f ? `<d:getcontentlength>${f.size}</d:getcontentlength><d:resourcetype/>` : '<d:resourcetype><d:collection/></d:resourcetype>',
        `<oc:id>${this.#id(f?.fileId ?? `folder ${p}`)}</oc:id>`,
        checksum ? `<oc:checksums><oc:checksum>${checksum}</oc:checksum></oc:checksums>` : '',
        `<oc:data-fingerprint>${mark}</oc:data-fingerprint>`,
      ].join('');
      const missing = `${f ? '' : '<d:getcontentlength/>'}${checksum ? '' : '<oc:checksums/>'}`;
      const props = (inside: string, status: string): string => (inside ? `<d:propstat><d:prop>${inside}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>` : '');
      return `<d:response><d:href>${xml(`/remote.php/dav/files/${this.user}/${encoded(p)}${f || !p ? '' : '/'}`)}</d:href>${props(found, '200 OK')}${props(missing, '404 Not Found')}</d:response>`;
    });
    return {
      status: 207,
      headers: { 'content-type': 'application/xml; charset=utf-8' },
      body: `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${items.join('')}</d:multistatus>\n`,
    };
  }

  async #get({ path }: Asked): Promise<Reply> {
    const { bytes, entry } = await this.files.client().read(this.#key(path) ?? '');
    const etag = `"${this.#etag(entry)}"`;
    return { status: 200, headers: { etag, 'oc-etag': etag, 'last-modified': new Date(entry.mtime).toUTCString() }, body: bytes };
  }

  async #put(asked: Asked): Promise<Reply> {
    const condition = this.#condition(asked);
    if (condition === undefined) return problem(400, 'A write without a condition');
    const refused = this.#refuseName(asked.path);
    if (refused) return refused;
    if (this.#needParent(asked.path)) return problem(404, `File with name /${parentOf(asked.path)} could not be located`);
    const had = this.#file(asked.path);
    if (condition !== null && had?.etag !== condition) return problem(412, 'None of the specified ETags matched');
    const entry = await this.#store(asked.path, asked.body, had && condition !== null ? had.realEtag : null, asked.headers);
    const etag = `"${this.#etag(entry)}"`;
    return { status: had ? 204 : 201, headers: { etag, 'oc-etag': etag, 'oc-fileid': this.#id(entry.fileId), ...(asked.headers['x-oc-mtime'] ? { 'x-oc-mtime': 'accepted' } : {}) } };
  }

  async #delete(asked: Asked): Promise<Reply> {
    const condition = this.#condition(asked);
    if (!condition) return problem(400, 'A delete without a condition');
    for (let f = parentOf(asked.path); f; f = parentOf(f)) this.#folders.add(f); // the folder stays
    const file = this.#file(asked.path);
    if (!file) return problem(412, 'An If-Match header was specified and the resource did not exist');
    if (file.etag !== condition) return problem(412, 'None of the specified ETags matched');
    await this.files.client().delete(this.#key(asked.path) ?? '', { ifMatch: file.realEtag });
    return { status: 204 };
  }

  async #move(asked: Asked): Promise<Reply> {
    const condition = this.#condition(asked);
    const to = this.#destination(asked);
    if (!condition || asked.headers['overwrite'] !== 'F') return problem(400, 'A move without a condition');
    const from = this.#file(asked.path);
    if (!from) return problem(412, 'An If-Match header was specified and the resource did not exist');
    if (from.etag !== condition) return problem(412, 'None of the specified ETags matched');
    const refused = this.#refuseName(to) ?? this.#needParent(to);
    if (refused) return refused;
    if (this.#file(to)) return problem(412, 'The destination node already exists, and the overwrite header is set to false');
    for (let f = parentOf(asked.path); f; f = parentOf(f)) this.#folders.add(f);
    const { fileId, etag } = await this.files.client().move(this.#key(asked.path) ?? '', this.#key(to) ?? '', { ifMatch: from.realEtag });
    const checksum = this.#checksums.get(asked.path);
    if (checksum) this.#checksums.set(to, { ...checksum, etag });
    return { status: 201, headers: { 'oc-fileid': this.#id(fileId) } };
  }

  #mkcol({ path }: Asked): Reply {
    if (this.#allFolders().has(path) || this.#file(path)) return problem(405, 'The resource you tried to create already exists');
    const refused = this.#refuseName(path) ?? this.#needParent(path);
    if (refused) return refused;
    this.#folders.add(path);
    if (path === this.folder) this.files.exists = true;
    return { status: 201 };
  }

  async #uploading(asked: Asked): Promise<Reply> {
    const [id = '', name] = asked.path.split('/');
    const pieces = this.uploads.get(id);
    if (asked.method === 'DELETE' && !name) return this.uploads.delete(id) ? { status: 204 } : problem(404, 'File not found');
    const target = this.#destination(asked);
    if (asked.method === 'MKCOL' && !name) {
      if (pieces) return problem(405, 'The resource you tried to create already exists');
      this.uploads.set(id, new Map());
      return { status: 201 };
    }
    if (!pieces) return problem(404, 'File not found');
    if (asked.method === 'PUT' && /^\d{5}$/.test(name ?? '')) {
      if (this.#needParent(target)) return problem(404, `File with name /${parentOf(target)} could not be located`);
      pieces.set(name ?? '', asked.body);
      return { status: 201 };
    }
    if (asked.method !== 'MOVE' || name !== '.file') return problem(501, 'There was no handler found for this method');

    const whole = Buffer.concat([...pieces].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, bytes]) => bytes));
    if (whole.length !== Number(asked.headers['oc-total-length'])) return problem(400, 'Chunks on server do not sum up to the expected size');
    const refused = this.#refuseName(target) ?? this.#needParent(target);
    if (refused) return refused;
    const had = this.#file(target);
    const [, uri = '', etag = ''] = /^<([^>]+)> \(\["([^"]+)"\]\)$/.exec(asked.headers['if'] ?? '') ?? [];
    if (asked.headers['overwrite'] === 'F' ? had : uri !== asked.headers['destination'] || had?.etag !== etag) return problem(412, 'The condition was not met');
    await this.#store(target, whole, had?.realEtag ?? null, asked.headers);
    this.uploads.delete(id);
    return { status: had ? 204 : 201, headers: { 'oc-fileid': this.#id(this.#file(target)?.fileId ?? '') } };
  }

  // Small parts

  /** The ETag asked for, `null` for "must not exist", `undefined` without a condition. */
  #condition({ headers }: Asked): string | null | undefined {
    if (headers['if-none-match'] === '*') return null;
    return headers['if-match']?.replaceAll('"', '');
  }
  #destination({ headers }: Asked): string {
    return decodeURIComponent(new URL(headers['destination'] ?? '').pathname.replace(`/remote.php/dav/files/${this.user}/`, '')).normalize('NFC');
  }
  #refuseName(path: string): Reply | null {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const bad = /[\\<>:"|?*\n]/.exec(name)?.[0];
    if (bad) return problem(403, `"${bad}" is not allowed inside a file or folder name.`);
    return /[ .]$/.test(name) ? problem(403, 'File names must not end with a space or dot.') : null;
  }
  #needParent(path: string): Reply | null {
    return this.#allFolders().has(parentOf(path)) ? null : problem(409, 'Files cannot be created in non-existent collections');
  }
  async #store(path: string, bytes: Uint8Array, ifMatch: string | null, headers: Record<string, string>): Promise<RemoteEntry> {
    const mtime = headers['x-oc-mtime'] ? Number(headers['x-oc-mtime']) * 1000 : Date.now();
    const entry = await this.files.client().write(this.#key(path) ?? '', bytes, { mtime, ifMatch });
    this.#checksums.set(path, { etag: entry.etag, checksum: headers['oc-checksum'] ?? '' });
    return entry;
  }
}
