import { stopsEverything, SyncError, type SyncErrorCode } from '../core/errors.ts';
import { sha256 } from '../core/hash.ts';
import { conflictName, isMergeable } from '../core/keys.ts';
import type { FileRecord, LocalEntry, LocalFiles, Listing, LocalStat, RecordStore, RemoteEntry, Rename, Sent, Setback, Storage, Upload } from '../core/types.ts';
import { mergeNote, type MergeInput } from '../merge/merge-note.ts';
import { applyBrakes, serverReplaced, type Answer, type Question } from '../plan/brakes.ts';
import { runPool } from './pool.ts';
import { isRemoval, makePlan, splitRenames, type Action, type Notice } from '../plan/plan.ts';

export interface SyncDeps {
  storage: Storage;
  files: LocalFiles;
  records: RecordStore;
  /** Names this device in clash labels. */
  deviceName: string;
  /** The texts a new note may start with, such as the daily-note template. */
  templates: () => Promise<string[]>;
  formatTime: (ms: number) => string;
  /** How many files to work on at the same time. */
  atOnce?: number;
  now?: () => number;
}

export interface SyncOptions {
  /** The person asked for this sync, so also try what recently didn't work. */
  insist?: boolean;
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

/** How many unconfirmed uploads of a file to remember. */
const UPLOADS_KEPT = 10;

const HOUR = 3_600_000;
const PASSING = [HOUR / 12, HOUR, 24 * HOUR];
/** How long to leave a file alone after the first, second, … time it failed. It is still reported. */
const WAIT: Partial<Record<SyncErrorCode, number[]>> = { refused: [24 * HOUR], 'no-space': [HOUR], stuck: PASSING, server: PASSING };
const waitAfter = ({ code, times }: Setback): number => WAIT[code]?.[times - 1] ?? WAIT[code]?.at(-1) ?? 0;

/** Brings this device and the server in step, once. */
export async function syncOnce(deps: SyncDeps, answers: Answer[] = [], { insist = false }: SyncOptions = {}): Promise<SyncReport> {
  const report: SyncReport = { outcome: 'done', done: [], clashes: [], questions: [], notices: [], errors: [] };
  let result: RoundResult = 'again';
  /** Files that turned out different from what their record led us to expect. */
  const surprising = new Set<string>();
  for (let n = 1; n <= ROUNDS && result === 'again'; n++) {
    report.errors = []; // what failed before either works now or fails again
    const round = new Round(deps, answers, report, surprising);
    result = await round.run(n === 1, insist && n === 1);
    if (n === ROUNDS && result === 'again') report.errors.push(...round.stillChanging);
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
  readonly #sent = new Map<string, Sent>();
  readonly #movedEtags = new Map<string, string>();
  /** Names a move should have settled and didn't. The rest of the plan counted on it. */
  readonly #notMoved = new Set<string>();
  /** Files that differed from what was planned with. Normally another round settles them. */
  readonly stillChanging: SyncError[] = [];
  #renames: Rename[] = [];
  #again = false;
  #incomplete = false;
  #wrote = false;
  #checking: Promise<boolean> | null = null;

  constructor(deps: SyncDeps, answers: Answer[], report: SyncReport, surprising: Set<string>) {
    this.#deps = deps;
    this.#answers = answers;
    this.#report = report;
    this.#surprising = surprising;
  }

  async run(first: boolean, insist: boolean): Promise<RoundResult> {
    const { storage, files, records, atOnce = 4, now = Date.now } = this.#deps;
    let token: string;
    let listing: Listing | null;
    for (const record of await records.all()) this.#records.set(record.key, record);
    for (const sent of await records.sent()) this.#sent.set(sent.key, sent);
    // A rename says nothing about a file that was never synced. Kept, it could be taken for a later file of that name.
    const allRenames = await records.renames();
    const renames = splitRenames(allRenames, this.#records);
    this.#renames = renames.of;
    // A file renamed over another can have its size and time, and still be a different file.
    for (const { to } of allRenames) this.#surprising.add(to);
    let undecidedBefore = await records.undecided();
    let local: LocalEntry[];
    let unreadable: string[];
    try {
      ({ local, unreadable } = await this.#scan());
      for (const rename of renames.others) await records.removeRename(rename);
      token = await storage.changeToken();
      if (first && this.#answers.length === 0 && token === (await records.token()) && this.#nothingChangedHere(local)) return 'nothing-changed';
      listing = await storage.list();
    } catch (error) {
      this.#report.errors.push(asSyncError(error));
      return 'stopped';
    }

    const remote = listing?.entries ?? null;
    const mark = await records.restoreMark();
    const restored = listing !== null && mark !== null && listing.restoreMark !== mark;
    const replaced = serverReplaced({ remote, records: [...this.#records.values()], restored }, this.#answers);
    if (replaced) {
      await records.clear();
      this.#records.clear();
      this.#sent.clear();
      this.#renames = [];
      undecidedBefore = [];
    }
    // Only once the records are dropped. Until then, for example while the folder is empty, every sync must notice again.
    if (replaced && !listing) await records.setRestoreMark(null); // whatever comes there next has its own
    else if (listing && listing.restoreMark !== mark && (replaced || !restored || this.#records.size === 0)) {
      await records.setRestoreMark(listing.restoreMark);
    }
    const known = [...this.#records.values()];
    const plan = makePlan({ local, remote: remote ?? [], records: known, renames: this.#renames, caseInsensitive: files.caseInsensitive });
    const { actions, questions, ...braked } = applyBrakes(plan, { local, remote, records: known, undecided: undecidedBefore }, this.#answers);
    const undecided = new Set(braked.undecided);
    await records.setUndecided([...undecided]);
    this.#report.questions = questions;
    const cameBack = new Set(plan.notices.filter((n) => n.about === 'edit-beat-delete').map((n) => n.key));
    const nameClashes = plan.notices.filter((n) => n.about !== 'edit-beat-delete');
    this.#report.notices = [...this.#report.notices.filter((n) => n.about === 'edit-beat-delete'), ...nameClashes];


    const hashes = new Map(local.map((f) => [f.key, f.hash]));
    const etags = new Map(remote?.map((f) => [f.key, f.etag]));
    const versionsOf = (key: string): string => `${hashes.get(key) ?? ''} ${etags.get(key) ?? ''}`;
    const earlier = await records.setbacks();
    const setbacks = new Map(earlier.filter((s) => s.versions === versionsOf(s.key)).map((s) => [s.key, s]));
    if (setbacks.size !== earlier.length) await records.setSetbacks([...setbacks.values()]);
    const waiting = insist ? [] : [...setbacks.values()].filter((s) => now() - s.at < waitAfter(s));
    for (const { code, message, key } of waiting) this.#report.errors.push(new SyncError(code, message, key));

    const skip = new Set([...unreadable, ...waiting.map((s) => s.key), ...local.map((f) => f.key).filter((key) => files.beingTyped(key))]);
    const carryOut = async (action: Action): Promise<'go-on' | 'stop'> => {
      const names = 'from' in action ? [action.from, action.to] : [action.key];
      if (!('from' in action) && this.#notMoved.has(action.key)) return 'go-on';
      if (names.some((key) => files.beingTyped(key))) {
        this.#incomplete = true;
        for (const key of names) this.#notMoved.add(key);
        return 'go-on';
      }
      const problem = await this.#attempt(action);
      if (problem) {
        const key = 'from' in action ? action.to : action.key;
        if (WAIT[problem.code]) {
          setbacks.set(key, { key, versions: versionsOf(key), times: (setbacks.get(key)?.times ?? 0) + 1, code: problem.code, message: problem.message, at: now() });
          await records.setSetbacks([...setbacks.values()]);
        }
        return stopsEverything(problem.code) ? 'stop' : 'go-on';
      }
      if (names.some((key) => setbacks.delete(key))) await records.setSetbacks([...setbacks.values()]);
      // Only now is a question about this file settled. If the sync is interrupted before, it is asked again.
      if (names.some((key) => undecided.delete(key))) await records.setUndecided([...undecided]);
      if (!('from' in action) && cameBack.has(action.key) && this.#records.has(action.key)) {
        this.#report.notices.push({ key: action.key, about: 'edit-beat-delete' });
      }
      return 'go-on';
    };
    // Moves make room for each other, so they go one by one. Removals come last, when all copies have been made.
    const possible = without(actions, skip);
    const stages: [Action[], number][] = [
      [possible.filter((a) => 'from' in a), 1],
      [possible.filter((a) => !('from' in a) && !isRemoval(a)), atOnce],
      [possible.filter(isRemoval), atOnce],
    ];
    for (const [stage, workers] of stages) if ((await runPool(stage, workers, carryOut)) === 'stopped') return 'stopped';

    if (this.#again || plan.deferred) return 'again';
    if (this.#incomplete || skip.size || questions.length || nameClashes.length || this.#report.errors.length) return 'incomplete';
    for (const rename of this.#renames) await records.removeRename(rename);
    // After this device's own changes the token is out of date. If the server were set back, it could be right again.
    await records.setToken(this.#wrote ? null : token);
    return 'settled';
  }

  /** Lists this device's files with their hashes, reading only those that look different from the record, or were. */
  async #scan(): Promise<{ local: LocalEntry[]; unreadable: string[] }> {
    const { files, records } = this.#deps;
    const local: LocalEntry[] = [];
    const unreadable: string[] = [];
    const arriving = new Map((await records.arriving()).map((r) => [r.key, r]));
    const stats = await files.list();
    const here = new Set(stats.map((stat) => stat.key));
    for (const { key, movedFrom } of arriving.values()) {
      if (movedFrom === undefined) continue;
      if (here.has(key) && !here.has(movedFrom) && !this.#records.has(key)) await this.#rekey(movedFrom, key);
      arriving.delete(key);
      await records.removeArriving(key);
    }
    for (const stat of stats) {
      const record = this.#records.get(stat.key);
      const arrival = arriving.get(stat.key);
      if (!arrival && record && record.size === stat.size && record.mtime === stat.mtime && !this.#surprising.has(stat.key)) {
        local.push({ ...stat, hash: record.hash });
        continue;
      }
      try {
        const read = await files.read(stat.key);
        const hash = await sha256(read.bytes);
        local.push({ ...read.stat, hash });
        // An arrival that was written, but not recorded before the app died, is recorded now.
        const known = arrival?.hash === hash ? arrival : record?.hash === hash ? record : undefined;
        if (known) {
          const refreshed = { ...known, size: read.stat.size, mtime: read.stat.mtime };
          this.#records.set(stat.key, refreshed);
          await records.put(refreshed);
        } else if (record && record.size === read.stat.size && record.mtime === read.stat.mtime) {
          // Next time, size and time must not hide this edit either.
          const distrusted = { ...record, mtime: -1 };
          this.#records.set(stat.key, distrusted);
          await records.put(distrusted);
        }
      } catch (error) {
        // Still listed, so that it doesn't look deleted.
        local.push({ ...stat, hash: '' });
        unreadable.push(stat.key);
        this.#report.errors.push(asSyncError(error));
      }
    }
    for (const key of arriving.keys()) await records.removeArriving(key);
    return { local, unreadable };
  }

  #nothingChangedHere(local: LocalEntry[]): boolean {
    return this.#renames.length === 0 && local.length === this.#records.size && local.every((f) => this.#records.get(f.key)?.hash === f.hash);
  }

  /** Carries out one action. Returns what went wrong, if anything. */
  async #attempt(action: Action): Promise<SyncError | null> {
    try {
      await this.#act(action);
      this.#report.done.push(action);
      return null;
    } catch (error) {
      let problem = asSyncError(error);
      const key = 'from' in action ? action.to : action.key;
      if (problem.code === 'offline' && (await this.#isReachable())) problem = new SyncError('stuck', problem.message, key);
      if ('from' in action) this.#notMoved.add(action.from).add(action.to);
      if (problem.code === 'changed' || problem.code === 'not-found') {
        this.#again = true;
        this.stillChanging.push(problem);
        for (const key of 'from' in action ? [action.from, action.to] : [action.key]) this.#surprising.add(key);
      } else if (!stopsEverything(problem.code) || !this.#report.errors.some((e) => e.code === problem.code)) {
        // What stops everything is said once, not for every file that was under way.
        this.#report.errors.push(problem);
      }
      return problem;
    }
  }

  /** Tells a lost connection from a file that doesn't get through. */
  #isReachable(): Promise<boolean> {
    this.#checking ??= this.#deps.storage.changeToken().then(
      () => true,
      () => false,
    );
    return this.#checking.finally(() => (this.#checking = null));
  }

  async #act(action: Action): Promise<void> {
    const { storage, files, records } = this.#deps;
    switch (action.do) {
      case 'upload': {
        const { bytes, stat } = await files.read(action.key);
        const ifMatch = action.ifMatch === null ? null : (this.#movedEtags.get(action.key) ?? action.ifMatch);
        const mine = { hash: await sha256(bytes), text: decode(action.key, bytes) };
        await this.#remember(bytes, stat, await this.#send(action.key, bytes, mine, { mtime: stat.mtime, ifMatch }));
        return;
      }
      case 'download':
        await this.#download(action.key, action.expectHash, action.bringBack ?? false);
        return;
      case 'reconcile':
        await this.#reconcile(action.key);
        return;
      case 'delete-remote':
        await this.#expectNoText(action.key);
        this.#wrote = true;
        await storage.delete(action.key, { ifMatch: action.ifMatch });
        await this.#forget(action.key);
        return;
      case 'delete-local':
        await files.trash(action.key, { expectHash: action.expectHash });
        await this.#forget(action.key);
        return;
      case 'move-remote': {
        this.#wrote = true;
        const entry = await storage.move(action.from, action.to, { ifMatch: action.ifMatch });
        this.#movedEtags.set(action.to, entry.etag);
        await this.#rekey(action.from, action.to, action.ifMatch, entry.etag);
        return;
      }
      case 'move-local': {
        const record = this.#records.get(action.from);
        if (record) await records.putArriving({ ...record, key: action.to, movedFrom: action.from });
        await files.move(action.from, action.to);
        await this.#rekey(action.from, action.to);
        await records.removeArriving(action.to);
        return;
      }
      case 'rekey':
        await this.#rekey(action.from, action.to);
        return;
      case 'forget':
        await this.#forget(action.key);
    }
  }

  /**
   * Notes that this device is deleting a file on the server. If that is interrupted, a file of this name that is here at
   * the next sync has been made since, even if it has the same text, and mustn't look like one deleted elsewhere.
   */
  async #expectNoText(key: string): Promise<void> {
    const record = this.#records.get(key);
    if (!record) return;
    const deleting = { ...record, hash: '' };
    this.#records.set(key, deleting);
    await this.#deps.records.put(deleting);
  }

  async #forget(key: string): Promise<void> {
    this.#records.delete(key);
    this.#sent.delete(key);
    await this.#deps.records.remove(key);
  }

  /** Writes to the server, noting first what is sent and what this device had, in case the reply never comes. */
  async #send(
    key: string,
    bytes: Uint8Array,
    mine: { hash: string; text: string | null },
    options: { mtime: number; ifMatch: string | null },
  ): Promise<RemoteEntry> {
    const upload: Upload = { hash: await sha256(bytes), localHash: mine.hash, base: mine.text };
    // The earlier ones may still arrive.
    const sent: Sent = { key, uploads: [...(this.#sent.get(key)?.uploads ?? []), upload].slice(-UPLOADS_KEPT) };
    this.#wrote = true;
    this.#sent.set(key, sent);
    await this.#deps.records.putSent(sent);
    return this.#deps.storage.write(key, bytes, options);
  }

  /** Whether this device had exactly this text, so whatever happened here since comes after it. */
  #seenHere(key: string, serverHash: string): boolean {
    const own = this.#ownUpload(key, serverHash);
    return this.#records.get(key)?.hash === serverHash || (own !== undefined && own.localHash === own.hash);
  }

  /** The upload from this device that the server's version is, if it is one. */
  #ownUpload(key: string, serverHash: string): Upload | undefined {
    return this.#sent.get(key)?.uploads.findLast((upload) => upload.hash === serverHash);
  }

  /** Moves a record. If moving gave the file a new ETag, that alone must not look like an edit. */
  async #rekey(from: string, to: string, etagBefore?: string, etagAfter?: string): Promise<void> {
    const { records } = this.#deps;
    const sent = this.#sent.get(from);
    this.#sent.delete(from);
    if (sent) this.#sent.set(to, { ...sent, key: to });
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

  async #download(key: string, expectHash: string | null, bringBack: boolean): Promise<void> {
    const theirs = await this.#deps.storage.read(key);
    const { bytes, entry } = theirs;
    const hash = await sha256(bytes);
    if (expectHash !== null && this.#ownUpload(key, hash)) return this.#reconcile(key, theirs);
    const sameFile = (this.#records.get(key)?.fileId ?? entry.fileId) === entry.fileId;
    if (expectHash === null && !bringBack && sameFile && this.#seenHere(key, hash)) {
      // Deleted here, and not edited elsewhere after all.
      await this.#deps.storage.delete(key, { ifMatch: entry.etag });
      return this.#forget(key);
    }
    if (expectHash !== null) {
      const now = await this.#deps.files.read(key);
      if ((await sha256(now.bytes)) !== expectHash) throw new SyncError('changed', `${key} was edited during the sync`, key);
      if (hash === expectHash) return this.#remember(now.bytes, now.stat, entry);
      await this.#deps.files.keepOldVersion(key, now.bytes);
    }
    await this.#receive(bytes, entry, expectHash);
  }

  async #reconcile(key: string, read?: { bytes: Uint8Array; entry: RemoteEntry }): Promise<void> {
    const { storage, files, deviceName, templates, formatTime } = this.#deps;
    const mine = await files.read(key);
    const theirs = read ?? (await storage.read(key));
    const myHash = await sha256(mine.bytes);
    const theirHash = await sha256(theirs.bytes);
    if (myHash === theirHash) return this.#remember(mine.bytes, mine.stat, theirs.entry);

    const myText = decode(key, mine.bytes);
    const own = this.#ownUpload(key, theirHash);
    if (this.#seenHere(key, theirHash)) {
      const entry = await this.#send(key, mine.bytes, { hash: myHash, text: myText }, { mtime: mine.stat.mtime, ifMatch: theirs.entry.etag });
      return this.#remember(mine.bytes, mine.stat, entry);
    }
    const theirText = decode(key, theirs.bytes);
    if (myText === null || theirText === null) return this.#keepBothFiles(key, mine, theirs, myHash);

    const record = this.#records.get(key);
    const { text, clashed } = await mergeOrReport(key, async () => ({
      base: own ? own.base : (record?.base ?? null),
      local: { text: myText, label: `On ${deviceName}, ${formatTime(mine.stat.mtime)}`, untouched: !record && !own && files.untouched(key) },
      remote: { text: theirText, label: `On another device, ${formatTime(theirs.entry.mtime)}`, untouched: false },
      templates: await templates(),
    }));
    const merged = new TextEncoder().encode(text);
    const mtime = Math.max(mine.stat.mtime, theirs.entry.mtime);

    // The server first: if this stops halfway, the next sync finds both versions in the server's copy.
    if (text !== myText) await files.keepOldVersion(key, mine.bytes);
    const entry = text === theirText ? theirs.entry : await this.#send(key, merged, { hash: myHash, text: myText }, { mtime, ifMatch: theirs.entry.etag });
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
    const { files } = this.#deps;
    const mineWins = mine.stat.mtime >= theirs.entry.mtime;
    const loser = mineWins ? { bytes: theirs.bytes, mtime: theirs.entry.mtime } : { bytes: mine.bytes, mtime: mine.stat.mtime };
    await this.#saveCopy(key, loser.bytes, loser.mtime);
    if (mineWins) {
      const sent = { hash: myHash, text: decode(key, mine.bytes) };
      const entry = await this.#send(key, mine.bytes, sent, { mtime: mine.stat.mtime, ifMatch: theirs.entry.etag });
      await this.#remember(mine.bytes, mine.stat, entry);
    } else {
      await files.keepOldVersion(key, mine.bytes);
      await this.#receive(theirs.bytes, theirs.entry, myHash);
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
    // Compared without case, because the copy also goes to devices that see `Note.md` and `note.md` as one file.
    const taken = new Map((await files.list()).map((f) => [f.key.toLowerCase(), f.key]));
    for (let i = 1; ; i++) {
      const name = conflictName(i === 1 ? key : numbered(key, i), mtime);
      const other = taken.get(name.toLowerCase());
      if (other === undefined) {
        await files.write(name, bytes, { mtime, expectHash: null });
        return;
      }
      if ((await sha256((await files.read(other)).bytes)) === hash) return; // saved by a sync that was interrupted
    }
  }

  /** Writes the server's version here, noting it first in case the app dies before it is recorded. */
  async #receive(bytes: Uint8Array, entry: RemoteEntry, expectHash: string | null): Promise<void> {
    const { files, records } = this.#deps;
    await records.putArriving(await recordOf(bytes, { size: bytes.length, mtime: entry.mtime }, entry));
    const stat = await files.write(entry.key, bytes, { mtime: entry.mtime, expectHash });
    await this.#remember(bytes, stat, entry);
    await records.removeArriving(entry.key);
  }

  async #remember(bytes: Uint8Array, stat: LocalStat, entry: RemoteEntry): Promise<void> {
    const record = await recordOf(bytes, stat, entry);
    this.#records.set(record.key, record);
    this.#sent.delete(record.key);
    await this.#deps.records.put(record);
    await this.#deps.records.removeSent(record.key);
  }
}

/** A note that breaks the merging is a problem of that note only. The others must still sync. */
async function mergeOrReport(key: string, input: () => Promise<MergeInput>): Promise<ReturnType<typeof mergeNote>> {
  try {
    return mergeNote(await input());
  } catch (error) {
    throw new SyncError('unknown', `${key} could not be merged: ${String(error)}`, key);
  }
}

async function recordOf(bytes: Uint8Array, { size, mtime }: { size: number; mtime: number }, entry: RemoteEntry): Promise<FileRecord> {
  return { key: entry.key, hash: await sha256(bytes), size, mtime, etag: entry.recent ? '' : entry.etag, fileId: entry.fileId, base: decode(entry.key, bytes) };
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
