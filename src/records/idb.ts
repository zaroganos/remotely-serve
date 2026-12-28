import { openDB, type DBSchema } from 'idb';
import type { Arrival, FileRecord, RecordStore, Rename, Sent, Setback } from '../core/types.ts';
import type { Folder, FolderMemory } from '../nextcloud/listing.ts';

interface Schema extends DBSchema {
  records: { key: string; value: FileRecord };
  sent: { key: string; value: Sent };
  arriving: { key: string; value: Arrival };
  renames: { key: number; value: Rename };
  state: { key: 'token' | 'undecided' | 'restoreMark' | 'setbacks'; value: string | string[] | Setback[] };
}

/** Records kept in IndexedDB. Each vault has its own database, so one can't be mistaken for another. */
export async function openIdbRecords(vaultId: string): Promise<RecordStore> {
  const db = await openDB<Schema>(`remotely-serve:${vaultId}`, 1, {
    upgrade(database) {
      database.createObjectStore('records', { keyPath: 'key' });
      database.createObjectStore('sent', { keyPath: 'key' });
      database.createObjectStore('arriving', { keyPath: 'key' });
      database.createObjectStore('renames', { autoIncrement: true });
      database.createObjectStore('state');
    },
  });

  return {
    all: () => db.getAll('records'),
    async put(record) {
      await db.put('records', record);
    },
    async remove(key) {
      const tx = db.transaction(['records', 'sent'], 'readwrite');
      await Promise.all([tx.objectStore('records').delete(key), tx.objectStore('sent').delete(key)]);
      await tx.done;
    },
    async rekey(from, to) {
      const tx = db.transaction(['records', 'sent'], 'readwrite');
      const [records, sent] = [tx.objectStore('records'), tx.objectStore('sent')];
      const [record, upload] = await Promise.all([records.get(from), sent.get(from)]);
      if (record) await Promise.all([records.delete(from), records.put({ ...record, key: to })]);
      if (upload) await Promise.all([sent.delete(from), sent.put({ ...upload, key: to })]);
      await tx.done;
    },
    sent: () => db.getAll('sent'),
    async putSent(sent) {
      await db.put('sent', sent);
    },
    removeSent: (key) => db.delete('sent', key),
    arriving: () => db.getAll('arriving'),
    async putArriving(arrival) {
      await db.put('arriving', arrival);
    },
    removeArriving: (key) => db.delete('arriving', key),
    async clear() {
      const stores = ['records', 'sent', 'arriving', 'renames', 'state'] as const;
      const tx = db.transaction(stores, 'readwrite');
      const mark = await tx.objectStore('state').get('restoreMark');
      await Promise.all(stores.map((name) => tx.objectStore(name).clear()));
      if (mark !== undefined) await tx.objectStore('state').put(mark, 'restoreMark');
      await tx.done;
    },
    setbacks: async () => ((await db.get('state', 'setbacks')) as Setback[] | undefined) ?? [],
    async setSetbacks(setbacks) {
      await db.put('state', setbacks, 'setbacks');
    },
    restoreMark: async () => ((await db.get('state', 'restoreMark')) as string | undefined) ?? null,
    async setRestoreMark(mark) {
      await db.put('state', mark, 'restoreMark');
    },
    renames: () => db.getAll('renames'),
    async addRename({ from, to }) {
      await db.add('renames', { from, to });
    },
    async removeRename({ from, to }) {
      const tx = db.transaction('renames', 'readwrite');
      for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
        if (cursor.value.from === from && cursor.value.to === to) {
          await cursor.delete();
          break;
        }
      }
      await tx.done;
    },
    token: async () => ((await db.get('state', 'token')) as string | undefined) ?? null,
    async setToken(token) {
      if (token === null) await db.delete('state', 'token');
      else await db.put('state', token, 'token');
    },
    undecided: async () => ((await db.get('state', 'undecided')) as string[] | undefined) ?? [],
    async setUndecided(keys) {
      await db.put('state', keys, 'undecided');
    },
  };
}

interface FolderSchema extends DBSchema {
  folders: { key: string; value: Folder };
  state: { key: 'fullAt'; value: number };
}

/** The server's folders, in a database of their own: they can be thrown away at any time. */
export async function openIdbFolders(vaultId: string): Promise<FolderMemory> {
  const db = await openDB<FolderSchema>(`remotely-serve-folders:${vaultId}`, 1, {
    upgrade(database) {
      database.createObjectStore('folders', { keyPath: 'key' });
      database.createObjectStore('state');
    },
  });
  return {
    all: () => db.getAll('folders'),
    async update(put, remove) {
      const tx = db.transaction('folders', 'readwrite');
      await Promise.all([...remove.map((key) => tx.store.delete(key)), ...put.map((folder) => tx.store.put(folder)), tx.done]);
    },
    fullAt: async () => (await db.get('state', 'fullAt')) ?? null,
    async setFullAt(ms) {
      await db.put('state', ms, 'fullAt');
    },
  };
}
