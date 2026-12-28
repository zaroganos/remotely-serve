import { describe, test, type ExpectStatic } from 'vitest';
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

interface Tools {
  /** Tests that overlap each need their own. */
  expect: ExpectStatic;
  storage: Storage;
  other: Storage;
  put: (key: string, content: string, ifMatch?: string | null, by?: Storage) => Promise<RemoteEntry>;
  entries: (from?: Storage) => Promise<RemoteEntry[]>;
  keys: () => Promise<string[]>;
  /** As the other device reads it. */
  content: (key: string) => Promise<string>;
}

function toolsFor({ storage, other }: Place, expect: ExpectStatic): Tools {
  const entries = async (from = storage): Promise<RemoteEntry[]> => (await from.list())?.entries ?? [];
  return {
    expect,
    storage,
    other,
    entries,
    put: (key, content, ifMatch = null, by = storage) => by.write(key, bytes(content), { ...NEW, ifMatch }),
    keys: async () => (await entries()).map((e) => e.key).sort(),
    content: async (key) => text((await other.read(key)).bytes),
  };
}

/** What every `Storage` must do. The tests overlap, each in a place of its own. */
export function describeStorage(name: string, open: () => Promise<Place>): void {
  const check = (what: string, work: (tools: Tools) => Promise<void>): void =>
    test.concurrent(what, async ({ expect }) => {
      const place = await open();
      try {
        await work(toolsFor(place, expect));
      } finally {
        await place.close();
      }
    });

  describe(name, () => {
    check('a folder that does not exist lists as null, and the first write creates it', async ({ expect, storage, put, keys }) => {
      expect(await storage.list()).toBeNull();
      await put('n.md', 'one');
      expect(await keys()).toEqual(['n.md']);
    });

    check('write, list and read agree', async ({ expect, storage, other, put, entries }) => {
      const written = await put('dir/n.md', 'one');
      expect(written).toMatchObject({ key: 'dir/n.md', size: 3, mtime: 1_800_000_000_000 });
      expect(written.etag).not.toBe('');
      expect(written.fileId).not.toBe('');
      expect(await entries()).toEqual([written]);
      expect(await storage.read('dir/n.md')).toEqual({ bytes: bytes('one'), entry: written });
      expect(await other.read('dir/n.md')).toEqual({ bytes: bytes('one'), entry: written });
    });

    check('a file is only replaced by someone who knows its latest version', async ({ expect, put, keys, content }) => {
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

    check('every version is told apart, even of equal size, and whatever time it has', async ({ expect, storage, other, put, entries, content }) => {
      let entry = await put('n.md', '- [ ] a');
      const seen = [entry.etag];
      const later = NEW.mtime + 5000;
      for (const [content, mtime, by] of [['- [x] a', NEW.mtime, storage], ['- [ ] b', NEW.mtime, other], ['- [x] b', later, storage], ['- [ ] c', NEW.mtime, other], ['- [x] c', NEW.mtime, storage]] as const) {
        const listed = (await entries(by)).find((e) => e.key === 'n.md');
        expect(listed?.etag).toBe(entry.etag);
        entry = await by.write('n.md', bytes(content), { mtime, ifMatch: entry.etag });
        expect(seen).not.toContain(entry.etag);
        expect(await entries()).toEqual([entry]);
        seen.push(entry.etag);
      }
      const inARow = await put('n.md', '- [ ] d', entry.etag);
      expect(seen).not.toContain(inARow.etag);
    });

    check('of two devices creating the same file, one succeeds', async ({ expect, other, put }) => {
      const results = await Promise.allSettled([put('n.md', 'mine'), put('n.md', 'yours', null, other)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: expect.stringMatching(/changed|busy/) });
    });

    check('missing folders are created, also by several files at once', async ({ expect, put, keys }) => {
      await put('a/b/c/n.md', 'deep');
      await Promise.all([1, 2, 3, 4].map((n) => put(`new/folder/${n}.md`, String(n))));
      expect(await keys()).toEqual(['a/b/c/n.md', 'new/folder/1.md', 'new/folder/2.md', 'new/folder/3.md', 'new/folder/4.md']);
    });

    check('any bytes come back as they were', async ({ expect, storage }) => {
      const raw = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
      await storage.write('raw.bin', raw, NEW);
      await storage.write('empty.md', new Uint8Array(), NEW);
      expect((await storage.read('raw.bin')).bytes).toEqual(raw);
      expect((await storage.read('empty.md')).bytes).toEqual(new Uint8Array());
    });

    check('a moved file keeps its id, and its new folder is created', async ({ expect, storage, put, keys, content }) => {
      const before = await put('n.md', 'one');
      const moved = await storage.move('n.md', 'new/folder/m.md', { ifMatch: before.etag });
      expect(moved).toMatchObject({ key: 'new/folder/m.md', fileId: before.fileId });
      expect(await keys()).toEqual(['new/folder/m.md']);
      expect(await content('new/folder/m.md')).toBe('one');
    });

    check('a file can be moved to the same name in other case', async ({ expect, storage, put, keys }) => {
      const before = await put('note.md', 'one');
      await storage.move('note.md', 'Note.md', { ifMatch: before.etag });
      expect(await keys()).toEqual(['Note.md']);
    });

    check('a move never replaces a file, nor moves a version it does not know', async ({ expect, storage, other, put, keys, content }) => {
      const a = await put('a.md', 'a');
      await put('b.md', 'b');
      await expect(storage.move('a.md', 'b.md', { ifMatch: a.etag })).rejects.toMatchObject({ code: 'changed' });
      await put('a.md', 'newer', a.etag, other);
      await expect(storage.move('a.md', 'c.md', { ifMatch: a.etag })).rejects.toMatchObject({ code: 'changed' });
      expect([await content('a.md'), await content('b.md')]).toEqual(['newer', 'b']);
      expect(await keys()).toEqual(['a.md', 'b.md']);
    });

    check('an edit by another device just after a move is not overwritten', async ({ expect, storage, other, put, entries, content }) => {
      const before = await put('n.md', 'one');
      const moved = await storage.move('n.md', 'm.md', { ifMatch: before.etag });
      const theirs = (await entries(other)).find((e) => e.key === 'm.md');
      await put('m.md', 'theirs', theirs?.etag ?? null, other);
      await expect(put('m.md', 'mine', moved.etag)).rejects.toMatchObject({ code: 'changed' });
      expect(await content('m.md')).toBe('theirs');
    });

    check('a file is only deleted by someone who knows its latest version', async ({ expect, storage, put, keys }) => {
      const first = await put('dir/n.md', 'one');
      const second = await put('dir/n.md', 'two', first.etag);
      await expect(storage.delete('dir/n.md', { ifMatch: first.etag })).rejects.toMatchObject({ code: 'changed' });
      expect(await keys()).toEqual(['dir/n.md']);
      await storage.delete('dir/n.md', { ifMatch: second.etag });
      expect(await keys()).toEqual([]);
      await expect(storage.delete('dir/n.md', { ifMatch: second.etag })).rejects.toMatchObject({ code: expect.stringMatching(/changed|not-found/) });
    });

    check('a missing file cannot be read', async ({ expect, storage, put }) => {
      await put('n.md', 'one');
      await expect(storage.read('missing.md')).rejects.toMatchObject({ code: 'not-found' });
      await expect(storage.read('missing/folder/n.md')).rejects.toMatchObject({ code: 'not-found' });
    });

    check('the change token follows every change by another device, however deep', async ({ expect, storage, other, put }) => {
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

    check('listings follow the changes of another device, at any depth', async ({ expect, storage, other, put }) => {
      const same = async (): Promise<void> => {
        const [mine, theirs] = [await storage.list(), await other.list()];
        const sorted = (l: typeof mine): RemoteEntry[] => (l?.entries ?? []).sort((x, y) => (x.key < y.key ? -1 : 1));
        expect(sorted(mine)).toEqual(sorted(theirs));
      };
      const files = await Promise.all(['a/b/c/1.md', 'a/b/2.md', 'd/3.md'].map((key) => put(key, key)));
      await same();
      await put('a/b/c/1.md', 'edited', files[0]?.etag, other);
      await same();
      await other.move('a/b/2.md', 'd/e/2.md', { ifMatch: files[1]?.etag ?? '' });
      await same();
      await other.delete('d/3.md', { ifMatch: files[2]?.etag ?? '' });
      await same();
    });

    check('unusual names come back exactly', async ({ expect, put, keys, content }) => {
      await Promise.all(ODD_NAMES.map((n) => put(`odd & 100%/${n}`, n)));
      expect(await keys()).toEqual(ODD_NAMES.map((n) => `odd & 100%/${n}`).sort());
      for (const n of ODD_NAMES) expect(await content(`odd & 100%/${n}`)).toBe(n);
    });

    check('accents are listed in one spelling, whichever way they were written', async ({ expect, put, keys, content }) => {
      const key = '\u00fcn\u00ef.md';
      await put(key.normalize('NFD'), 'x');
      expect(await keys()).toEqual([key]);
      expect(await content(key)).toBe('x');
    });
  });
}
