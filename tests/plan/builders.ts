import type { FileRecord, LocalEntry, RemoteEntry } from '../../src/core/types.ts';

export const L = (key: string, hash: string): LocalEntry => ({ key, hash, size: 1, mtime: 1 });
export const R = (key: string, etag: string, fileId: string): RemoteEntry => ({ key, etag, fileId, size: 1, mtime: 1 });
export const rec = (key: string, hash: string, etag: string, fileId: string): FileRecord => ({
  key, hash, etag, fileId, size: 1, mtime: 1, base: null,
});
