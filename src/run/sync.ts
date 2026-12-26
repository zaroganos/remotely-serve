import { SyncError } from '../core/errors.ts';
import { sha256 } from '../core/hash.ts';
import { conflictName, isMergeable } from '../core/keys.ts';
import type { FileRecord, LocalEntry, LocalFiles, LocalStat, RecordStore, RemoteEntry, Rename, Storage } from '../core/types.ts';
import { mergeNote } from '../merge/merge-note.ts';
import { applyBrakes, type Answer, type Question } from '../plan/brakes.ts';
import { makePlan, splitRenames, type Action, type Notice } from '../plan/plan.ts';

export interface SyncDeps {
  storage: Storage;
  files: LocalFiles;
  records: RecordStore;
  /** Names this device in clash labels. */
  deviceName: string;
  /** The texts a new note may start with, such as the daily-note template. */
  templates: () => Promise<string[]>;
  formatTime: (ms: number) => string;
}

export interface SyncReport {
  /** `partial`: something failed, was skipped, or waits for an answer. */
  outcome: 'nothing-changed' | 'done' | 'partial';
  done: Action[];
  /** Files where both versions were kept, for the person to look at. */
  clashes: string[];
  questions: Question[];
  notices: Notice[];
  errors: SyncError[];
}

/** A file can change under a sync's feet. It is then planned again, this many times at most. */
const ROUNDS = 3;

/** Brings this device and the server in step, once. */
export async function syncOnce(deps: SyncDeps, answers: Answer[] = []): Promise<SyncReport> {
  const report: SyncReport = { outcome: 'done', done: [], clashes: [], questions: [], notices: [], errors: [] };
  let result: RoundResult = 'again';
  /** Files that turned out different from what their record led us to expect. */
  const surprising = new Set<string>();
  for (let round = 1; round <= ROUNDS && result === 'again'; round++) {
    report.errors = []; // what failed before either works now or fails again
    result = await new Round(deps, answers, report, surprising).run(round === 1);
  }
  if (result === 'nothing-changed') return { ...report, outcome: 'nothing-changed' };
  if (result !== 'settled') {
    await deps.records.setToken(null);
    report.outcome = 'partial';
  }
  return report;
}

type RoundResult = 'nothing-changed' | 'settled' | 'again' | 'incomplete' | 'stopped';

class Round {
  readonly #deps: SyncDeps;
  readonly #answers: Answer[];
  readonly #report: SyncReport;
  readonly #surprising: Set<string>;
  readonly #records = new Map<string, FileRecord>();
  readonly #movedEtags = new Map<string, string>();
  /** Names a move should have settled and didn't. The rest of the plan counted on it. */
  readonly #notMoved = new Set<string>();
  #renames: Rename[] = [];
  #again = false;

  constructor(deps: SyncDeps, answers: Answer[], report: SyncReport, surprising: Set<string>) {
    this.#deps = deps;
    this.#answers = answers;
    this.#report = report;
    this.#surprising = surprising;
  }

  async run(first: boolean): Promise<RoundResult> {
    const { storage, files, records } = this.#deps;
    let token: string;
    let remote: RemoteEntry[] | null;
    const known = await records.all();
    for (const record of known) this.#records.set(record.key, record);
    // A rename says nothing about a file that was never synced. Kept, it could be taken for a later file of that name.
    const renames = splitRenames(await records.renames(), this.#records);
    for (const rename of renames.others) await records.removeRename(rename);
    this.#renames = renames.of;
    const undecided = await records.undecided();
    const { local, unreadable } = await this.#scan();
    try {
      token = await storage.changeToken();
      if (first && this.#answers.length === 0 && token === (await records.token()) && this.#nothingChangedHere(local)) return 'nothing-changed';
      remote = await storage.list();
    } catch (error) {
      this.#report.errors.push(asSyncError(error));
      return 'stopped';
    }

    const plan = makePlan({ local, remote: remote ?? [], records: known, renames: this.#renames, caseInsensitive: files.caseInsensitive });
    const { actions, questions } = applyBrakes(plan, { local, remote, records: known, undecided }, this.#answers);
    this.#report.questions = questions;
    this.#report.notices = plan.notices;
    await records.setUndecided(questions.flatMap((q) => (q.ask === 'only-here' ? q.keys : [])));

    const skip = new Set([...unreadable, ...local.map((f) => f.key).filter((key) => files.beingTyped(key))]);
    const allowed = without(actions, skip);
    for (const action of allowed) {
      if (!('from' in action) && this.#notMoved.has(action.key)) continue;
      if (!(await this.#attempt(action))) return 'stopped';
    }

    if (this.#again || plan.deferred) return 'again';
    if (skip.size || questions.length || this.#report.errors.length) return 'incomplete';
    for (const rename of this.#renames) await records.removeRename(rename);
    await records.setToken(token);
    return 'settled';
  }

  /** Lists this device's files with their hashes, reading only those that look different from the record, or were. */
  async #scan(): Promise<{ local: LocalEntry[]; unreadable: string[] }> {
    const { files, records } = this.#deps;
    const local: LocalEntry[] = [];
    const unreadable: string[] = [];
    for (const stat of await files.list()) {
      const record = this.#records.get(stat.key);
      if (record && record.size === stat.size && record.mtime === stat.mtime && !this.#surprising.has(stat.key)) {
        local.push({ ...stat, hash: record.hash });
        continue;
      }
      try {
        const read = await files.read(stat.key);
        const hash = await sha256(read.bytes);
        local.push({ ...read.stat, hash });
        if (record?.hash === hash) await records.put({ ...record, size: read.stat.size, mtime: read.stat.mtime });
      } catch (error) {
        // Still listed, so that it doesn't look deleted.
        local.push({ ...stat, hash: '' });
        unreadable.push(stat.key);
        this.#report.errors.push(asSyncError(error));
      }
    }
    return { local, unreadable };
  }

  #nothingChangedHere(local: LocalEntry[]): boolean {
    return this.#renames.length === 0 && local.length === this.#records.size && local.every((f) => this.#records.get(f.key)?.hash === f.hash);
  }

  /** Returns `false` when the whole sync has to stop. */
  async #attempt(action: Action): Promise<boolean> {
    try {
      await this.#act(action);
      this.#report.done.push(action);
      return true;
    } catch (error) {
      const problem = asSyncError(error);
      if ('from' in action) this.#notMoved.add(action.from).add(action.to);
      if (problem.code === 'changed' || problem.code === 'not-found') {
        this.#again = true;
        for (const key of 'from' in action ? [action.from, action.to] : [action.key]) this.#surprising.add(key);
        return true;
      }
      this.#report.errors.push(problem);
      return problem.code !== 'sign-in' && problem.code !== 'offline';
    }
  }

  async #act(action: Action): Promise<void> {
    const { storage, files, records } = this.#deps;
    switch (action.do) {
      case 'upload': {
        const { bytes, stat } = await files.read(action.key);
        const ifMatch = action.ifMatch === null ? null : (this.#movedEtags.get(action.key) ?? action.ifMatch);
        await this.#remember(bytes, stat, await storage.write(action.key, bytes, { mtime: stat.mtime, ifMatch }));
        return;
      }
      case 'download':
        await this.#download(action.key, action.expectHash);
        return;
      case 'reconcile':
        await this.#reconcile(action.key);
        return;
      case 'delete-remote':
        await storage.delete(action.key, { ifMatch: action.ifMatch });
        await records.remove(action.key);
        return;
      case 'delete-local':
        await files.trash(action.key, { expectHash: action.expectHash });
        await records.remove(action.key);
        return;
      case 'move-remote': {
        const entry = await storage.move(action.from, action.to, { ifMatch: action.ifMatch });
        this.#movedEtags.set(action.to, entry.etag);
        await this.#rekey(action.from, action.to, action.ifMatch, entry.etag);
        return;
      }
      case 'move-local':
        await files.move(action.from, action.to);
        await this.#rekey(action.from, action.to);
        return;
      case 'rekey':
        await this.#rekey(action.from, action.to);
        return;
      case 'forget':
        await records.remove(action.key);
    }
  }

  /** Moves a record. If moving gave the file a new ETag, that alone must not look like an edit. */
  async #rekey(from: string, to: string, etagBefore?: string, etagAfter?: string): Promise<void> {
    const { records } = this.#deps;
    const record = this.#records.get(from);
    if (record) {
      const moved = { ...record, key: to };
      if (etagAfter !== undefined && record.etag === etagBefore) moved.etag = etagAfter;
      this.#records.delete(from);
      this.#records.set(to, moved);
      await records.rekey(from, to);
      if (moved.etag !== record.etag) await records.put(moved);
    }
    const done = splitRenames(this.#renames, new Set([from]));
    for (const rename of done.of) await records.removeRename(rename);
    this.#renames = done.others;
  }

  async #download(key: string, expectHash: string | null): Promise<void> {
    const { bytes, entry } = await this.#deps.storage.read(key);
    if (expectHash !== null) {
      const now = await this.#deps.files.read(key);
      if ((await sha256(now.bytes)) !== expectHash) throw new SyncError('changed', `${key} was edited during the sync`, key);
      if ((await sha256(bytes)) === expectHash) return this.#remember(now.bytes, now.stat, entry);
      await this.#deps.files.keepOldVersion(key, now.bytes);
    }
    await this.#remember(bytes, await this.#deps.files.write(key, bytes, { mtime: entry.mtime, expectHash }), entry);
  }

  async #reconcile(key: string): Promise<void> {
    const { storage, files, deviceName, templates, formatTime } = this.#deps;
    const mine = await files.read(key);
    const theirs = await storage.read(key);
    const myHash = await sha256(mine.bytes);
    if (myHash === (await sha256(theirs.bytes))) return this.#remember(mine.bytes, mine.stat, theirs.entry);

    const myText = decode(key, mine.bytes);
    const theirText = decode(key, theirs.bytes);
    if (myText === null || theirText === null) return this.#keepBothFiles(key, mine, theirs, myHash);

    const record = this.#records.get(key);
    const { text, clashed } = mergeNote({
      base: record?.base ?? null,
      local: { text: myText, label: `On ${deviceName}, ${formatTime(mine.stat.mtime)}`, untouched: !record && files.untouched(key) },
      remote: { text: theirText, label: `On another device, ${formatTime(theirs.entry.mtime)}`, untouched: false },
      templates: await templates(),
    });
    const merged = new TextEncoder().encode(text);
    const mtime = Math.max(mine.stat.mtime, theirs.entry.mtime);

    // The server first: if this stops halfway, the next sync finds both versions in the server's copy.
    if (text !== myText) await files.keepOldVersion(key, mine.bytes);
    const entry = text === theirText ? theirs.entry : await storage.write(key, merged, { mtime, ifMatch: theirs.entry.etag });
    const stat = text === myText ? mine.stat : await files.write(key, merged, { mtime, expectHash: myHash });
    await this.#remember(merged, stat, entry);
    if (clashed) this.#noteClash(key);
  }

  /** For files that can't be merged: the version changed last keeps the name, and the other is saved beside it. */
  async #keepBothFiles(
    key: string,
    mine: { bytes: Uint8Array; stat: LocalStat },
    theirs: { bytes: Uint8Array; entry: RemoteEntry },
    myHash: string,
  ): Promise<void> {
    const { storage, files } = this.#deps;
    const mineWins = mine.stat.mtime >= theirs.entry.mtime;
    const loser = mineWins ? { bytes: theirs.bytes, mtime: theirs.entry.mtime } : { bytes: mine.bytes, mtime: mine.stat.mtime };
    await this.#saveCopy(key, loser.bytes, loser.mtime);
    if (mineWins) {
      const entry = await storage.write(key, mine.bytes, { mtime: mine.stat.mtime, ifMatch: theirs.entry.etag });
      await this.#remember(mine.bytes, mine.stat, entry);
    } else {
      await files.keepOldVersion(key, mine.bytes);
      const stat = await files.write(key, theirs.bytes, { mtime: theirs.entry.mtime, expectHash: myHash });
      await this.#remember(theirs.bytes, stat, theirs.entry);
    }
    this.#noteClash(key);
    this.#again = true; // to upload the copy
  }

  #noteClash(key: string): void {
    if (!this.#report.clashes.includes(key)) this.#report.clashes.push(key);
  }

  async #saveCopy(key: string, bytes: Uint8Array, mtime: number): Promise<void> {
    const { files } = this.#deps;
    const hash = await sha256(bytes);
    const taken = new Set((await files.list()).map((f) => f.key));
    for (let i = 1; ; i++) {
      const name = conflictName(i === 1 ? key : numbered(key, i), mtime);
      if (!taken.has(name)) {
        await files.write(name, bytes, { mtime, expectHash: null });
        return;
      }
      if ((await sha256((await files.read(name)).bytes)) === hash) return; // saved by a sync that was interrupted
    }
  }

  async #remember(bytes: Uint8Array, stat: LocalStat, entry: RemoteEntry): Promise<void> {
    const record: FileRecord = {
      key: entry.key,
      hash: await sha256(bytes),
      size: stat.size,
      mtime: stat.mtime,
      etag: entry.etag,
      fileId: entry.fileId,
      base: decode(entry.key, bytes),
    };
    this.#records.set(record.key, record);
    await this.#deps.records.put(record);
  }
}

/** Leaves out actions on some files, and every step of a rename that touches one of them. */
function without(actions: Action[], skip: Set<string>): Action[] {
  if (skip.size === 0) return actions;
  const names = new Set(skip);
  for (let size = -1; size !== names.size; ) {
    size = names.size;
    for (const a of actions) if ('from' in a && (names.has(a.from) || names.has(a.to))) names.add(a.from).add(a.to);
  }
  return actions.filter((a) => !names.has('from' in a ? a.to : a.key));
}

/** The text of a file that can be merged, or `null` if it can't be, including text that isn't valid UTF-8. */
function decode(key: string, bytes: Uint8Array): string | null {
  if (!isMergeable(key)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function numbered(key: string, n: number): string {
  const slash = key.lastIndexOf('/') + 1;
  const dot = key.lastIndexOf('.');
  const end = dot > slash ? dot : key.length;
  return `${key.slice(0, end)} ${n}${key.slice(end)}`;
}

/** Anything that isn't a `SyncError` is a bug or a crash, and must not be mistaken for a sync problem. */
function asSyncError(error: unknown): SyncError {
  if (error instanceof SyncError) return error;
  throw error;
}
