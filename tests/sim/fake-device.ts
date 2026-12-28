import { SyncError } from '../../src/core/errors.ts';
import { sha256 } from '../../src/core/hash.ts';
import type { LocalFiles, LocalStat, RecordStore, Storage } from '../../src/core/types.ts';
import type { Answer } from '../../src/plan/brakes.ts';
import { MemoryRecords } from '../../src/records/memory.ts';
import { syncOnce, type SyncOptions, type SyncReport } from '../../src/run/sync.ts';

interface Held {
  bytes: Uint8Array;
  mtime: number;
  untouched: boolean;
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** A vault in memory, with a person who can type, rename and delete at any moment. */
export class FakeDevice implements LocalFiles {
  static ticks = 0;
  readonly name: string;
  readonly caseInsensitive = false;
  records: RecordStore = new MemoryRecords();
  files = new Map<string, Held>();
  /** The safety store. */
  kept: { key: string; text: string }[] = [];
  typing = new Set<string>();
  templates: string[] = [];
  /** How many files a sync works on at the same time. */
  atOnce = 4;
  /** The time as the sync sees it. */
  clock = 1_800_000_000_000;
  /** Called before each file or record operation of a sync, counting from 1. May edit the vault, or throw to simulate a crash. */
  onOperation: ((n: number) => void) | undefined;
  #operations = 0;
  #clockOffset: number;

  constructor(name: string, clockOffset = 0) {
    this.name = name;
    this.#clockOffset = clockOffset;
  }

  // What a person does

  create(key: string, text: string, untouched = false): void {
    if (this.files.has(key)) throw new Error(`${key} exists`);
    this.files.set(key, { bytes: encode(text), mtime: this.now(), untouched });
  }
  type(key: string, edit: (text: string) => string): void {
    this.files.set(key, { bytes: encode(edit(this.text(key))), mtime: this.now(), untouched: false });
  }
  async rename(from: string, to: string): Promise<void> {
    if (this.files.has(to)) throw new Error(`${to} exists`);
    this.files.set(to, this.#get(from));
    this.files.delete(from);
    await this.records.addRename({ from, to });
  }
  remove(key: string): void {
    this.#get(key);
    this.files.delete(key);
  }
  text(key: string): string {
    return decode(this.#get(key).bytes);
  }
  contents(): Map<string, string> {
    return new Map([...this.files.keys()].sort().map((key) => [key, this.text(key)]));
  }
  now(): number {
    return 1_800_000_000_000 + ++FakeDevice.ticks * 1000 + this.#clockOffset;
  }

  sync(storage: Storage, answers: Answer[] = [], options?: SyncOptions): Promise<SyncReport> {
    this.#operations = 0;
    return syncOnce(
      { atOnce: this.atOnce, now: () => this.clock, storage, files: this, records: this.#watched(this.records), deviceName: this.name, templates: async () => this.templates, formatTime: (ms) => new Date(ms).toISOString().slice(0, 16) },
      answers,
      options,
    );
  }

  // What the sync uses

  async list(): Promise<LocalStat[]> {
    this.#operation();
    return [...this.files].map(([key, f]) => ({ key, size: f.bytes.length, mtime: f.mtime }));
  }
  async read(key: string): Promise<{ bytes: Uint8Array; stat: LocalStat }> {
    this.#operation();
    const { bytes, mtime } = this.#get(key);
    return { bytes: bytes.slice(), stat: { key, size: bytes.length, mtime } };
  }
  async write(key: string, bytes: Uint8Array, { mtime, expectHash }: { mtime: number; expectHash: string | null }): Promise<LocalStat> {
    this.#operation();
    (await this.#check(key, expectHash))();
    this.files.set(key, { bytes: bytes.slice(), mtime, untouched: false });
    return { key, size: bytes.length, mtime };
  }
  async move(from: string, to: string): Promise<void> {
    this.#operation();
    const file = this.#get(from);
    if (this.files.has(to)) throw new SyncError('changed', `${to} exists`, to);
    this.files.delete(from);
    this.files.set(to, file);
  }
  async trash(key: string, { expectHash }: { expectHash: string }): Promise<void> {
    this.#operation();
    (await this.#check(key, expectHash))();
    this.files.delete(key);
  }
  async keepOldVersion(key: string, bytes: Uint8Array): Promise<void> {
    this.#operation();
    this.kept.push({ key, text: decode(bytes) });
  }
  untouched(key: string): boolean {
    return this.files.get(key)?.untouched ?? false;
  }
  beingTyped(key: string): boolean {
    return this.typing.has(key);
  }

  /** The records, with every change counted as an operation, so a crash can fall just before any of them. */
  #watched(records: RecordStore): RecordStore {
    return new Proxy(records, {
      get: (target, name: keyof RecordStore) => (...args: never[]) => {
        if (/^(put|remove|rekey|set)/.test(name)) this.#operation();
        return (target[name] as (...a: never[]) => unknown).apply(target, args);
      },
    });
  }
  #operation(): void {
    this.onOperation?.(++this.#operations);
  }
  #get(key: string): Held {
    const file = this.files.get(key);
    if (!file) throw new SyncError('not-found', `${key} is not here`, key);
    return file;
  }
  /** Returns the last look, to be taken in the same instant as the change itself, so nothing can come between. */
  async #check(key: string, expectHash: string | null): Promise<() => void> {
    const before = this.files.get(key);
    const hash = before ? await sha256(before.bytes) : null;
    return () => {
      if (hash !== expectHash || this.files.get(key) !== before) throw new SyncError('changed', `${key} has changed here`, key);
    };
  }
}
