import { SyncError } from '../core/errors.ts';
import { normalizeKey } from '../core/keys.ts';

const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** Turns vault keys into addresses on a Nextcloud, and back. The only place where names are encoded. */
export class Paths {
  readonly #files: string;
  readonly #uploads: string;
  readonly #root: string;
  /** The decoded path of the vault folder. */
  readonly #rootPath: string;

  /** `folder` is the vault's folder inside the user's files, such as `obsidian`. */
  constructor({ url, user, folder }: { url: string; user: string; folder: string }) {
    const dav = `${url.replace(/\/+$/, '')}/remote.php/dav`;
    const inside = folder.replace(/^\/+|\/+$/g, '');
    this.#uploads = `${dav}/uploads/${encodeURIComponent(user)}`;
    this.#files = `${dav}/files/${encodeURIComponent(user)}`;
    this.#root = `${this.#files}/${encodePath(inside)}`;
    this.#rootPath = decodeURIComponent(new URL(this.#root).pathname);
  }

  /** The address of a file or folder. `''` is the vault folder itself. */
  url(key: string): string {
    if (key === '') return this.#root;
    if (key.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new SyncError('refused', `${key} is not a possible name on the server`, key);
    }
    try {
      return `${this.#root}/${encodePath(normalizeKey(key))}`;
    } catch {
      throw new SyncError('refused', `${key} contains a broken character`, key); // such as half an emoji
    }
  }

  /** The addresses of all folders a file is in, from the top. The vault folder and those above it are included. */
  foldersAbove(key: string): string[] {
    const parts = this.url(key).slice(this.#files.length + 1).split('/').slice(0, -1);
    return parts.map((_, i) => `${this.#files}/${parts.slice(0, i + 1).join('/')}`);
  }

  /** The key for an address the server sent, or `null` if it lies outside the vault folder. */
  key(href: string): string | null {
    let path: string;
    try {
      path = decodeURIComponent(href.replace(/^https?:\/\/[^/]*/i, '')).replace(/\/$/, '');
    } catch {
      return null;
    }
    if (path === this.#rootPath) return '';
    return path.startsWith(`${this.#rootPath}/`) ? path.slice(this.#rootPath.length + 1).normalize('NFC') : null;
  }

  /** The address of a folder for an upload in pieces, or of something in it. */
  uploads(id: string, name?: string): string {
    return `${this.#uploads}/${encodeURIComponent(id)}${name === undefined ? '' : `/${encodeURIComponent(name)}`}`;
  }
}
