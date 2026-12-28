import type { Arrival, FileRecord, RecordStore, Rename, Sent, Setback } from '../core/types.ts';

/** Records that last as long as the object. Used by the tests and the simulator. */
export class MemoryRecords implements RecordStore {
  #records = new Map<string, FileRecord>();
  #sent = new Map<string, Sent>();
  #arriving = new Map<string, Arrival>();
  #renames: Rename[] = [];
  #restoreMark: string | null = null;
  #setbacks: Setback[] = [];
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
    this.#sent.delete(key);
  }
  async rekey(from: string, to: string): Promise<void> {
    for (const map of [this.#records, this.#sent] as Map<string, { key: string }>[]) {
      const item = map.get(from);
      if (!item) continue;
      map.delete(from);
      map.set(to, { ...item, key: to });
    }
  }
  async sent(): Promise<Sent[]> {
    return [...this.#sent.values()].map((s) => ({ ...s }));
  }
  async putSent(sent: Sent): Promise<void> {
    this.#sent.set(sent.key, { ...sent });
  }
  async removeSent(key: string): Promise<void> {
    this.#sent.delete(key);
  }
  async arriving(): Promise<Arrival[]> {
    return [...this.#arriving.values()].map((r) => ({ ...r }));
  }
  async putArriving(arrival: Arrival): Promise<void> {
    this.#arriving.set(arrival.key, { ...arrival });
  }
  async removeArriving(key: string): Promise<void> {
    this.#arriving.delete(key);
  }
  async setbacks(): Promise<Setback[]> {
    return [...this.#setbacks];
  }
  async setSetbacks(setbacks: Setback[]): Promise<void> {
    this.#setbacks = [...setbacks];
  }
  async restoreMark(): Promise<string | null> {
    return this.#restoreMark;
  }
  async setRestoreMark(mark: string | null): Promise<void> {
    this.#restoreMark = mark;
  }
  async clear(): Promise<void> {
    this.#records.clear();
    this.#sent.clear();
    this.#arriving.clear();
    this.#setbacks = [];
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
