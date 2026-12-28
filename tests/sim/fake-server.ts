import { SyncError } from '../../src/core/errors.ts';
import { normalizeKey } from '../../src/core/keys.ts';
import type { RemoteEntry, Storage } from '../../src/core/types.ts';

export interface Faults {
  /** The request never reaches the server. `n` counts this client's requests from 1. */
  failBefore?: (n: number, what: string) => boolean;
  /** The server does the work, but the reply is lost. */
  loseReplyAfter?: (n: number, what: string) => boolean;
  /** What a failed request reports. */
  as?: 'offline' | 'server' | 'sign-in';
}

interface Stored {
  bytes: Uint8Array;
  entry: RemoteEntry;
}

/** Behaves like a Nextcloud folder: new ETag per write, file ids that survive moves, conditional requests. */
export class FakeServer {
  files = new Map<string, Stored>();
  exists = true;
  /** A new one says that the server was restored from a backup. */
  restoreMark = '';
  /** Some servers do. */
  movesChangeEtag = false;
  requests = 0;
  /** To be set only to go back in time. */
  token: string | undefined;
  #counter = 0;

  contents(): Map<string, string> {
    return new Map([...this.files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, f]) => [key, new TextDecoder().decode(f.bytes)]));
  }

  backUp(): Map<string, Stored> {
    return new Map([...this.files].map(([key, f]) => [key, { bytes: f.bytes.slice(), entry: { ...f.entry } }]));
  }
  /** Files go back to how they were, with their old ids and ETags. */
  restore(backup: Map<string, Stored>, mark: string): void {
    this.files = new Map(backup);
    this.exists = true;
    this.restoreMark = mark;
    this.#counter++;
  }

  client(faults: Faults = {}): Storage {
    let n = 0;
    let gone = false;
    const request = async <T>(what: string, work: () => T): Promise<T> => {
      this.requests++;
      n++;
      const code = faults.as ?? 'offline';
      // Once the connection is lost, it stays lost for this sync.
      if (gone || faults.failBefore?.(n, what)) {
        gone = code === 'offline';
        throw new SyncError(code, `${what} failed`);
      }
      const result = work();
      if (faults.loseReplyAfter?.(n, what)) {
        gone = code === 'offline';
        throw new SyncError(code, `the reply to ${what} was lost`);
      }
      return result;
    };
    const next = (prefix: string): string => `${prefix}${++this.#counter}`;
    const get = (key: string): Stored => {
      const stored = this.files.get(key);
      if (!stored) throw new SyncError('not-found', `${key} is not on the server`, key);
      return stored;
    };
    const check = (key: string, ifMatch: string | null): void => {
      if ((this.files.get(key)?.entry.etag ?? null) !== ifMatch) throw new SyncError('changed', `${key} has changed on the server`, key);
    };

    return {
      changeToken: () => request('changeToken', () => (this.exists ? (this.token ?? `${this.restoreMark} token${this.#counter}`) : 'missing')),
      list: () => request('list', () => (this.exists ? { entries: [...this.files.values()].map((f) => ({ ...f.entry })), restoreMark: this.restoreMark } : null)),
      read: (key) => request('read', () => ({ bytes: get(key).bytes.slice(), entry: { ...get(key).entry } })),
      write: (name, bytes, { mtime, ifMatch }) =>
        request('write', () => {
          const key = normalizeKey(name);
          check(key, ifMatch);
          const fileId = this.files.get(key)?.entry.fileId ?? next('id');
          const entry = { key, etag: next('etag'), fileId, size: bytes.length, mtime: Math.floor(mtime / 1000) * 1000 };
          this.exists = true;
          this.files.set(key, { bytes: bytes.slice(), entry });
          return { ...entry };
        }),
      move: (from, to, { ifMatch }) =>
        request('move', () => {
          const stored = get(from);
          check(from, ifMatch);
          check(to, null);
          next('move');
          const entry = { ...stored.entry, key: to, ...(this.movesChangeEtag ? { etag: next('etag') } : {}) };
          this.files.delete(from);
          this.files.set(to, { bytes: stored.bytes, entry });
          return { ...entry };
        }),
      delete: (key, { ifMatch }) =>
        request('delete', () => {
          get(key);
          check(key, ifMatch);
          next('delete');
          this.files.delete(key);
        }),
    };
  }
}
