import { openDB, type DBSchema } from 'idb';
import type { FileRecord, RecordStore, Rename } from '../core/types.ts';

interface Schema extends DBSchema {
  records: { key: string; value: FileRecord };
  renames: { key: number; value: Rename };
  state: { key: 'token' | 'undecided'; value: string | string[] };
}

/** Records kept in IndexedDB. Each vault has its own database, so one can't be mistaken for another. */
export async function openIdbRecords(vaultId: string): Promise<RecordStore> {
  const db = await openDB<Schema>(`remotely-serve:${vaultId}`, 1, {
    upgrade(database) {
      database.createObjectStore('records', { keyPath: 'key' });
      database.createObjectStore('renames', { autoIncrement: true });
      database.createObjectStore('state');
    },
  });

  return {
    all: () => db.getAll('records'),
    async put(record) {
      await db.put('records', record);
    },
    remove: (key) => db.delete('records', key),
    async rekey(from, to) {
      const tx = db.transaction('records', 'readwrite');
      const record = await tx.store.get(from);
      if (record) await Promise.all([tx.store.delete(from), tx.store.put({ ...record, key: to })]);
      await tx.done;
    },
    async clear() {
      const tx = db.transaction(['records', 'renames', 'state'], 'readwrite');
      await Promise.all([tx.objectStore('records').clear(), tx.objectStore('renames').clear(), tx.objectStore('state').clear()]);
      await tx.done;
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
