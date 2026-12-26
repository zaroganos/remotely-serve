import type { FileRecord, RecordStore, Rename } from '../core/types.ts';

/** Records that last as long as the object. Used by the tests and the simulator. */
export class MemoryRecords implements RecordStore {
  #records = new Map<string, FileRecord>();
  #renames: Rename[] = [];
  #token: string | null = null;
  #undecided: string[] = [];

  async all(): Promise<FileRecord[]> {
    return [...this.#records.values()].map((r) => ({ ...r }));
  }
  async put(record: FileRecord): Promise<void> {
    this.#records.set(record.key, { ...record });
  }
  async remove(key: string): Promise<void> {
    this.#records.delete(key);
  }
  async rekey(from: string, to: string): Promise<void> {
    const record = this.#records.get(from);
    if (!record) return;
    this.#records.delete(from);
    this.#records.set(to, { ...record, key: to });
  }
  async clear(): Promise<void> {
    this.#records.clear();
    this.#renames = [];
    this.#token = null;
    this.#undecided = [];
  }
  async renames(): Promise<Rename[]> {
    return [...this.#renames];
  }
  async addRename({ from, to }: Rename): Promise<void> {
    this.#renames.push({ from, to });
  }
  async removeRename({ from, to }: Rename): Promise<void> {
    const i = this.#renames.findIndex((r) => r.from === from && r.to === to);
    if (i !== -1) this.#renames.splice(i, 1);
  }
  async token(): Promise<string | null> {
    return this.#token;
  }
  async setToken(token: string | null): Promise<void> {
    this.#token = token;
  }
  async undecided(): Promise<string[]> {
    return [...this.#undecided];
  }
  async setUndecided(keys: string[]): Promise<void> {
    this.#undecided = [...keys];
  }
}
