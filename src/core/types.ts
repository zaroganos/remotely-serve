import type { SyncErrorCode } from './errors.ts';

/** Vault paths are "keys": `/`-separated, no leading slash, Unicode NFC. Keys name files, never folders. */

export interface LocalEntry {
  key: string;
  size: number;
  mtime: number;
  hash: string;
}

export interface RemoteEntry {
  key: string;
  etag: string;
  /** Stays the same when the file is renamed or moved on the server. */
  fileId: string;
  size: number;
  mtime: number;
  /** Changed only a moment ago, so another change could have the same ETag. Its ETag proves nothing later on. */
  recent?: true;
}

/** What this device remembers about a file from its last successful sync. */
export interface FileRecord {
  key: string;
  /** Of the text both sides had. Empty while this device is deleting the file on the server. */
  hash: string;
  size: number;
  mtime: number;
  etag: string;
  fileId: string;
  /** The text both sides had, for files that can be merged. */
  base: string | null;
}

/** An upload that was started. */
export interface Upload {
  /** Of what was sent. */
  hash: string;
  /** Of what this device had at that moment. Differs from `hash` when a merge was sent. */
  localHash: string;
  /** The text this device had at that moment, for files that can be merged. */
  base: string | null;
}

/**
 * Uploads of a file that haven't been confirmed. If a reply never comes, this is how the device recognises its own work
 * later, instead of taking it for someone else's edit.
 */
export interface Sent {
  key: string;
  /** The newest last. Any of them may still arrive. */
  uploads: Upload[];
}

/** The record a file will have once it has been written or moved here. */
export interface Arrival extends FileRecord {
  /** Set when the file is being moved here from another name. */
  movedFrom?: string;
}

/** A file that can't be synced for now, for a reason that trying again at every sync won't change. */
export interface Setback {
  key: string;
  /** Tells the two versions it was about. With another version it may work. */
  versions: string;
  /** How often it has failed with these versions. */
  times: number;
  code: SyncErrorCode;
  message: string;
  at: number;
}

export interface Rename {
  from: string;
  to: string;
}

export interface Listing {
  entries: RemoteEntry[];
  /** Changes when the server was restored from a backup. Empty if the server doesn't say. */
  restoreMark: string;
}

/** The server side. Every method throws `SyncError`. */
export interface Storage {
  /** Differs whenever anything inside has changed. */
  changeToken(): Promise<string>;
  /** The complete listing, or a throw; never part of it. `null` means the folder doesn't exist. */
  list(): Promise<Listing | null>;
  read(key: string): Promise<{ bytes: Uint8Array; entry: RemoteEntry }>;
  /**
   * `ifMatch: null` means the file must not exist yet. Throws `changed` when the condition fails.
   * The entry describes what this request stored. If that can't be proved, its `etag` is `''`, which matches nothing.
   */
  write(key: string, bytes: Uint8Array, options: { mtime: number; ifMatch: string | null }): Promise<RemoteEntry>;
  /** Never replaces a file. The entry is as for `write`. */
  move(from: string, to: string, options: { ifMatch: string }): Promise<RemoteEntry>;
  delete(key: string, options: { ifMatch: string }): Promise<void>;
}

export interface LocalStat {
  key: string;
  size: number;
  mtime: number;
}

/** This device's vault. Every method throws `SyncError`. */
export interface LocalFiles {
  /** The complete listing, or a throw. A file missing from it counts as deleted. */
  list(): Promise<LocalStat[]>;
  read(key: string): Promise<{ bytes: Uint8Array; stat: LocalStat }>;
  /**
   * `expectHash: null` means the file must not exist yet. Throws `changed` when the condition fails. Nothing may come
   * between checking and writing: someone may be typing.
   */
  write(key: string, bytes: Uint8Array, options: { mtime: number; expectHash: string | null }): Promise<LocalStat>;
  move(from: string, to: string): Promise<void>;
  trash(key: string, options: { expectHash: string }): Promise<void>;
  /** Puts a version in the safety store before it is overwritten. */
  keepOldVersion(key: string, bytes: Uint8Array): Promise<void>;
  /** Created on this device, with nothing typed in it since. */
  untouched(key: string): boolean;
  /** Typed in within the last few seconds. */
  beingTyped(key: string): boolean;
  readonly caseInsensitive: boolean;
}

/** This device's memory of the last sync. */
export interface RecordStore {
  all(): Promise<FileRecord[]>;
  put(record: FileRecord): Promise<void>;
  /** Forgets a file: its record and its `Sent`. */
  remove(key: string): Promise<void>;
  /** Moves both the record and the `Sent`. */
  rekey(from: string, to: string): Promise<void>;
  sent(): Promise<Sent[]>;
  putSent(sent: Sent): Promise<void>;
  removeSent(key: string): Promise<void>;
  /** Files about to be written or moved here. If the app dies in between, a file that did arrive is recognised. */
  arriving(): Promise<Arrival[]>;
  putArriving(arrival: Arrival): Promise<void>;
  removeArriving(key: string): Promise<void>;
  /** Forgets everything but the restore mark. */
  clear(): Promise<void>;
  /** The mark of the last listing. `null` before the first one. */
  restoreMark(): Promise<string | null>;
  setRestoreMark(mark: string | null): Promise<void>;
  /** Renames made on this device that the server doesn't know about yet, oldest first. */
  renames(): Promise<Rename[]>;
  addRename(rename: Rename): Promise<void>;
  removeRename(rename: Rename): Promise<void>;
  /** The server's change token after the last clean sync. */
  token(): Promise<string | null>;
  setToken(token: string | null): Promise<void>;
  /** Files a sync asked about that nobody has decided about yet, or whose answer hasn't been carried out. */
  undecided(): Promise<string[]>;
  setUndecided(keys: string[]): Promise<void>;
  setbacks(): Promise<Setback[]>;
  setSetbacks(setbacks: Setback[]): Promise<void>;
}
