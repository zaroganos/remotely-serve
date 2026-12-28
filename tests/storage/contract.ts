import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { RemoteEntry, Storage } from '../../src/core/types.ts';

export interface Place {
  storage: Storage;
  /** A second device on the same folder. */
  other: Storage;
  close(): Promise<void>;
}

export const ODD_NAMES = ['50% off.md', "it's.md", 'a#b.md', 'a&b.md', 'a+b.md', '\u00fcn\u00ef.md', '日本 🎉.md', 'a  b.md', '%41.md', 'a;b=c,d@e!.md', '[x] (y) {z}.md'];

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const NEW = { mtime: 1_800_000_000_999, ifMatch: null };

/** What every `Storage` must do. */
export function describeStorage(name: string, open: () => Promise<Place>): void {
  describe(name, () => {
    let place: Place;
    let storage: Storage;
    let other: Storage;
    beforeEach(async () => {
      place = await open();
      ({ storage, other } = place);
    });
    afterEach(() => place.close());

    const entries = async (from = storage): Promise<RemoteEntry[]> => (await from.list())?.entries ?? [];
    const keys = async (from = storage): Promise<string[]> => (await entries(from)).map((e) => e.key).sort();
    const content = async (key: string): Promise<string> => text((await other.read(key)).bytes);
    const put = (key: string, content: string, ifMatch: string | null = null, by = storage): Promise<RemoteEntry> =>
      by.write(key, bytes(content), { ...NEW, ifMatch });

    test('a folder that does not exist lists as null, and the first write creates it', async () => {
      expect(await storage.list()).toBeNull();
      await put('n.md', 'one');
      expect(await keys()).toEqual(['n.md']);
    });

    test('write, list and read agree', async () => {
      const written = await put('dir/n.md', 'one');
      expect(written).toMatchObject({ key: 'dir/n.md', size: 3, mtime: 1_800_000_000_000 });
      expect(written.etag).not.toBe('');
      expect(written.fileId).not.toBe('');
      expect(await entries()).toEqual([written]);
      expect(await storage.read('dir/n.md')).toEqual({ bytes: bytes('one'), entry: written });
      expect(await other.read('dir/n.md')).toEqual({ bytes: bytes('one'), entry: written });
    });

    test('a file is only replaced by someone who knows its latest version', async () => {
      const first = await put('n.md', 'one');
      const second = await put('n.md', 'two', first.etag);
      expect(second.fileId).toBe(first.fileId);
      expect(second.etag).not.toBe(first.etag);
      await expect(put('n.md', 'stale', first.etag)).rejects.toMatchObject({ code: 'changed' });
      await expect(put('n.md', 'blind')).rejects.toMatchObject({ code: 'changed' });
      expect(await content('n.md')).toBe('two');
      await expect(put('missing.md', 'x', second.etag)).rejects.toMatchObject({ code: 'changed' });
      expect(await keys()).toEqual(['n.md']);
    });

    test('of two devices creating the same file, one succeeds', async () => {
      const results = await Promise.allSettled([put('n.md', 'mine'), put('n.md', 'yours', null, other)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: expect.stringMatching(/changed|busy/) });
    });

    test('missing folders are created, also by several files at once', async () => {
      await put('a/b/c/n.md', 'deep');
      await Promise.all([1, 2, 3, 4].map((n) => put(`new/folder/${n}.md`, String(n))));
      expect(await keys()).toEqual(['a/b/c/n.md', 'new/folder/1.md', 'new/folder/2.md', 'new/folder/3.md', 'new/folder/4.md']);
    });

    test('any bytes come back as they were', async () => {
      const raw = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
      await storage.write('raw.bin', raw, NEW);
      await storage.write('empty.md', new Uint8Array(), NEW);
      expect((await storage.read('raw.bin')).bytes).toEqual(raw);
      expect((await storage.read('empty.md')).bytes).toEqual(new Uint8Array());
    });

    test('a moved file keeps its id, and its new folder is created', async () => {
      const before = await put('n.md', 'one');
      const moved = await storage.move('n.md', 'new/folder/m.md', { ifMatch: before.etag });
      expect(moved).toMatchObject({ key: 'new/folder/m.md', fileId: before.fileId });
      expect(await keys()).toEqual(['new/folder/m.md']);
      expect(await content('new/folder/m.md')).toBe('one');
    });

    test('a file can be moved to the same name in other case', async () => {
      const before = await put('note.md', 'one');
      await storage.move('note.md', 'Note.md', { ifMatch: before.etag });
      expect(await keys()).toEqual(['Note.md']);
    });

    test('a move never replaces a file, nor moves a version it does not know', async () => {
      const a = await put('a.md', 'a');
      await put('b.md', 'b');
      await expect(storage.move('a.md', 'b.md', { ifMatch: a.etag })).rejects.toMatchObject({ code: 'changed' });
      await put('a.md', 'newer', a.etag, other);
      await expect(storage.move('a.md', 'c.md', { ifMatch: a.etag })).rejects.toMatchObject({ code: 'changed' });
      expect([await content('a.md'), await content('b.md')]).toEqual(['newer', 'b']);
      expect(await keys()).toEqual(['a.md', 'b.md']);
    });

    test('an edit by another device just after a move is not overwritten', async () => {
      const before = await put('n.md', 'one');
      const moved = await storage.move('n.md', 'm.md', { ifMatch: before.etag });
      const theirs = (await entries(other)).find((e) => e.key === 'm.md');
      await put('m.md', 'theirs', theirs?.etag ?? null, other);
      await expect(put('m.md', 'mine', moved.etag)).rejects.toMatchObject({ code: 'changed' });
      expect(await content('m.md')).toBe('theirs');
    });

    test('a file is only deleted by someone who knows its latest version', async () => {
      const first = await put('dir/n.md', 'one');
      const second = await put('dir/n.md', 'two', first.etag);
      await expect(storage.delete('dir/n.md', { ifMatch: first.etag })).rejects.toMatchObject({ code: 'changed' });
      expect(await keys()).toEqual(['dir/n.md']);
      await storage.delete('dir/n.md', { ifMatch: second.etag });
      expect(await keys()).toEqual([]);
      await expect(storage.delete('dir/n.md', { ifMatch: second.etag })).rejects.toMatchObject({ code: expect.stringMatching(/changed|not-found/) });
    });

    test('a missing file cannot be read', async () => {
      await put('n.md', 'one');
      await expect(storage.read('missing.md')).rejects.toMatchObject({ code: 'not-found' });
      await expect(storage.read('missing/folder/n.md')).rejects.toMatchObject({ code: 'not-found' });
    });

    test('the change token follows every change by another device, however deep', async () => {
      await storage.changeToken(); // works without the folder
      const file = await put('a/b/c/n.md', 'one');
      let token = await storage.changeToken();
      expect(await storage.changeToken()).toBe(token);
      const differs = async (): Promise<void> => {
        const now = await storage.changeToken();
        expect(now).not.toBe(token);
        token = now;
      };
      const edited = await put('a/b/c/n.md', 'two', file.etag, other);
      await differs();
      const moved = await other.move('a/b/c/n.md', 'a/b/c/m.md', { ifMatch: edited.etag });
      await differs();
      await other.delete('a/b/c/m.md', { ifMatch: moved.etag });
      await differs();
    });

    test('unusual names come back exactly', async () => {
      await Promise.all(ODD_NAMES.map((n) => put(`odd & 100%/${n}`, n)));
      expect(await keys()).toEqual(ODD_NAMES.map((n) => `odd & 100%/${n}`).sort());
      for (const n of ODD_NAMES) expect(await content(`odd & 100%/${n}`)).toBe(n);
    });

    test('accents are listed in one spelling, whichever way they were written', async () => {
      const key = '\u00fcn\u00ef.md';
      await put(key.normalize('NFD'), 'x');
      expect(await keys()).toEqual([key]);
      expect(await content(key)).toBe('x');
    });
  });
}
