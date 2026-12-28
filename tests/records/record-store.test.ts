import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, test } from 'vitest';
import type { FileRecord, RecordStore } from '../../src/core/types.ts';
import { openIdbRecords } from '../../src/records/idb.ts';
import { MemoryRecords } from '../../src/records/memory.ts';

const rec = (key: string, hash: string): FileRecord => ({ key, hash, size: 1, mtime: 2, etag: 'e', fileId: 'f', base: 'text' });
let vault = 0;

describe.each<[string, () => Promise<RecordStore>]>([
  ['memory', async () => new MemoryRecords()],
  ['IndexedDB', () => openIdbRecords(`vault-${vault++}`)],
])('%s', (_name, open) => {
  let store: RecordStore;
  beforeEach(async () => {
    store = await open();
  });

  test('put, replace, rekey, remove', async () => {
    await store.put(rec('a.md', 'h1'));
    await store.put(rec('a.md', 'h2'));
    await store.rekey('a.md', 'b.md');
    expect(await store.all()).toEqual([rec('b.md', 'h2')]);
    await store.remove('b.md');
    expect(await store.all()).toEqual([]);
  });

  test('rekeying a file with no record does nothing', async () => {
    await store.rekey('a.md', 'b.md');
    expect(await store.all()).toEqual([]);
  });

  test('renames come back in order and are removed one at a time', async () => {
    await store.addRename({ from: 'a', to: 'b' });
    await store.addRename({ from: 'b', to: 'c' });
    await store.removeRename({ from: 'a', to: 'b' });
    expect(await store.renames()).toEqual([{ from: 'b', to: 'c' }]);
  });

  test('the token is remembered', async () => {
    expect(await store.token()).toBeNull();
    await store.setToken('t');
    expect(await store.token()).toBe('t');
  });

  test('a started upload is remembered, follows a rename, and is forgotten with the file', async () => {
    const sent = { key: 'a', uploads: [{ hash: 'h', localHash: 'l', base: 'text' }] };
    await store.putSent(sent);
    await store.rekey('a', 'b');
    expect(await store.sent()).toEqual([{ ...sent, key: 'b' }]);
    await store.remove('b');
    expect(await store.sent()).toEqual([]);
    await store.putSent(sent);
    await store.removeSent('a');
    expect(await store.sent()).toEqual([]);
  });

  test('an arriving file is remembered until it is forgotten or cleared', async () => {
    await store.putArriving(rec('a', 'h'));
    expect(await store.arriving()).toEqual([rec('a', 'h')]);
    await store.removeArriving('a');
    expect(await store.arriving()).toEqual([]);
    await store.putArriving(rec('a', 'h'));
    await store.clear();
    expect(await store.arriving()).toEqual([]);
  });

  test('the restore mark is remembered, also when everything else is forgotten', async () => {
    expect(await store.restoreMark()).toBeNull();
    await store.setRestoreMark('');
    expect(await store.restoreMark()).toBe('');
    await store.setRestoreMark('mark');
    await store.clear();
    expect(await store.restoreMark()).toBe('mark');
  });

  test('setbacks are remembered until everything is forgotten', async () => {
    const setback = { key: 'a', versions: 'h ', times: 1, code: 'refused' as const, message: 'no', at: 5 };
    expect(await store.setbacks()).toEqual([]);
    await store.setSetbacks([setback]);
    expect(await store.setbacks()).toEqual([setback]);
    await store.clear();
    expect(await store.setbacks()).toEqual([]);
  });

  test('undecided files are remembered', async () => {
    expect(await store.undecided()).toEqual([]);
    await store.setUndecided(['a', 'b']);
    await store.setUndecided(['b']);
    expect(await store.undecided()).toEqual(['b']);
  });

  test('clear forgets records, renames and token', async () => {
    await store.put(rec('a.md', 'h'));
    await store.addRename({ from: 'a', to: 'b' });
    await store.setToken('t');
    await store.setUndecided(['a']);
    await store.clear();
    expect([await store.all(), await store.renames(), await store.token(), await store.undecided()]).toEqual([[], [], null, []]);
  });
});

test('IndexedDB records survive reopening, and vaults do not see each other', async () => {
  await (await openIdbRecords('one')).put(rec('a.md', 'h'));
  expect(await (await openIdbRecords('one')).all()).toEqual([rec('a.md', 'h')]);
  expect(await (await openIdbRecords('two')).all()).toEqual([]);
});
