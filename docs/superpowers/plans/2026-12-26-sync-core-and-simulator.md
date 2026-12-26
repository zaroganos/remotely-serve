# Sync Core and Simulator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The complete decision-making of Remotely Serve (what changed, what to do, how to merge), proven by a simulator that tries to make it lose text.

**Architecture:** Two pure parts, Planner and Merge, take plain data and return plain data. A small Runner carries out plans through three interfaces (`Storage`, `LocalFiles`, `RecordStore`). In this step those are backed by in-memory fakes, except records, which also get their real IndexedDB version. No Obsidian and no network yet.

**Tech Stack:** TypeScript 7.1 (strict, ES modules), Node 22, Vitest 5.1, fast-check 5.0, node-diff3 4.0, idb 8.0, fake-indexeddb 6.2 (tests only).

**Spec:** `docs/superpowers/specs/2026-12-25-remotely-serve-v1-design.md`. This plan covers step 1 of its "Order of work", plus the core of the Runner, which the simulator needs.

## Global Constraints

- No code from Remotely Save's `pro/` folder, at any version. Don't open it while working on this.
- A file containing code from Sync Engine (MIT) carries its copyright notice and a link.
- `src/merge/**` and `src/plan/**` are pure: no I/O, no clock, no randomness, no imports from `src/run/**` or `src/records/**`.
- "Which is newer" never decides the content of a note. Times only label clashes and name conflict copies.
- Keys are vault paths with `/`, no leading slash, Unicode NFC. Keys name files only. Folders are handled by the real `Storage` and `LocalFiles` in steps 2 and 3.
- No real note text, names or server addresses in the repo, tests included.
- `npm test` finishes within 60 seconds.

## Review Focus

1. **An upload succeeds but the reply is lost.** Next sync recognises its own upload: no clash, no duplicate. (Task 7)
2. **Two names differing only in case on a Mac or iPhone** (`Note.md`, `note.md`). Neither overwrites the other; both are held with a notice. (Task 5)
3. **Someone types while a sync is running.** The typing survives and syncs next round. (Task 7)
4. **A note that already contains a clash block is merged again.** No nested or repeated blocks. (Task 3)
5. **One device writes Windows line endings.** Not treated as every line changed. (Task 3)

## Files

| File | Responsibility |
|---|---|
| `src/core/types.ts` | Shared data types and the three interfaces |
| `src/core/errors.ts` | `SyncError` and its codes |
| `src/core/keys.ts` | `normalizeKey`, `isMergeable`, `conflictName` |
| `src/core/hash.ts` | `sha256` |
| `src/merge/units.ts` | Note to units (lines, tables, code blocks, properties) and back |
| `src/merge/contains.ts` | "Does this version contain that one?" |
| `src/merge/words.ts` | Word-level merge of one line |
| `src/merge/merge-note.ts` | `mergeNote` |
| `src/plan/plan.ts` | `makePlan`: the decision table and renames |
| `src/plan/brakes.ts` | Questions and held files |
| `src/records/memory.ts`, `src/records/idb.ts` | The two `RecordStore`s |
| `src/run/sync.ts` | `syncOnce` |
| `tests/sim/fake-server.ts`, `tests/sim/fake-device.ts` | Fakes with fault injection |
| `tests/sim/simulator.test.ts` | Random histories and the two promises |
| `scripts/check-real-notes.ts` | Runs Merge over a real vault, read-only, printing counts only |

---

### Task 1: Project setup and shared types

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `src/core/types.ts`, `src/core/errors.ts`, `src/core/keys.ts`, `src/core/hash.ts`
- Test: `tests/core/keys.test.ts`

**Interfaces (produces, used by every later task):**

```ts
// types.ts
export interface LocalEntry { key: string; size: number; mtime: number; hash: string }
export interface RemoteEntry { key: string; etag: string; fileId: string; size: number; mtime: number }
export interface FileRecord {
  key: string; hash: string; size: number; mtime: number;   // local side at last sync
  etag: string; fileId: string;                             // server side at last sync
  base: string | null;                                      // text, for mergeable files
}
export interface Rename { from: string; to: string }

export interface Storage {
  changeToken(): Promise<string>;                 // differs whenever anything inside changed
  list(): Promise<RemoteEntry[] | null>;          // complete, or throws; null = folder missing
  read(key: string): Promise<{ bytes: Uint8Array; entry: RemoteEntry }>;
  write(key: string, bytes: Uint8Array, o: { mtime: number; ifMatch: string | null }): Promise<RemoteEntry>; // null = must not exist
  move(from: string, to: string, o: { ifMatch: string }): Promise<RemoteEntry>;
  delete(key: string, o: { ifMatch: string }): Promise<void>;
}
export interface LocalStat { key: string; size: number; mtime: number }
export interface LocalFiles {
  list(): Promise<LocalStat[]>;
  read(key: string): Promise<{ bytes: Uint8Array; stat: LocalStat }>;
  write(key: string, bytes: Uint8Array, o: { mtime: number; expectHash: string | null }): Promise<LocalStat>; // null = must not exist
  move(from: string, to: string): Promise<void>;
  trash(key: string, o: { expectHash: string }): Promise<void>;
  keepOldVersion(key: string, bytes: Uint8Array): Promise<void>;   // the 30-day safety store
  untouched(key: string): boolean;                 // created here, nothing typed since
  beingTyped(key: string): boolean;                // typed in within the last 5 seconds
  readonly caseInsensitive: boolean;
}
export interface RecordStore {
  all(): Promise<FileRecord[]>;
  put(r: FileRecord): Promise<void>;
  remove(key: string): Promise<void>;
  rekey(from: string, to: string): Promise<void>;
  clear(): Promise<void>;
  renames(): Promise<Rename[]>;
  addRename(r: Rename): Promise<void>;
  removeRename(r: Rename): Promise<void>;
  token(): Promise<string | null>;                 // server token after the last clean sync
  setToken(t: string | null): Promise<void>;
}

// errors.ts
export type SyncErrorCode = 'changed' | 'not-found' | 'sign-in' | 'busy' | 'offline' | 'server' | 'unknown';
export class SyncError extends Error { readonly code: SyncErrorCode; readonly key: string | undefined; constructor(code: SyncErrorCode, message: string, key?: string) }

// keys.ts
export function normalizeKey(path: string): string;
export function isMergeable(key: string): boolean;          // .md and .txt, any case
export function conflictName(key: string, mtime: number): string; // local time

// hash.ts
export function sha256(bytes: Uint8Array): Promise<string>; // lowercase hex, via crypto.subtle
```

- [ ] **Step 1: Set up the project.** `"type": "module"`; scripts `test` = `vitest run`, `check` = `tsc --noEmit`, `sim` = `SIM_RUNS=50000 vitest run tests/sim/simulator.test.ts`. `tsconfig`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `erasableSyntaxOnly`, `allowImportingTsExtensions`, `noEmit`, `target` ES2022, `lib` ES2022 + DOM. `.gitignore`: `node_modules`, `main.js`, `coverage`. Install the versions from Tech Stack. Imports are written with their `.ts` ending, so Node 22 can run scripts without a build.
- [ ] **Step 2: Write the failing test**

```ts
test('keys are NFC with no leading slash', () => {
  expect(normalizeKey('/Cafe\u0301/a.md')).toBe('Caf\u00e9/a.md');
});
test('only notes and text files are mergeable', () => {
  expect(['a.md', 'b.TXT', 'c.canvas', 'd.base', 'e.png'].map(isMergeable)).toEqual([true, true, false, false, false]);
});
test('conflict names are legal on every system', () => {
  const t = new Date(2026, 11, 26, 14, 39).getTime();
  expect(conflictName('Maps/plan.canvas', t)).toBe('Maps/plan (conflict 2026-12-26 14.39).canvas');
  expect(conflictName('v1.2/LICENSE', t)).toBe('v1.2/LICENSE (conflict 2026-12-26 14.39)');
});
```

- [ ] **Step 3: Run it.** `npm test` — FAIL, modules missing.
- [ ] **Step 4: Implement** the four `src/core` files to the signatures above.
- [ ] **Step 5: Run** `npm test && npm run check` — PASS.
- [ ] **Step 6: Commit** `feat: project setup and core types`

---

### Task 2: Splitting notes, and "contains"

**Files:** Create `src/merge/units.ts`, `src/merge/contains.ts`. Test: `tests/merge/units.test.ts`, `tests/merge/contains.test.ts`

**Interfaces (produces):**

```ts
export interface Property { name: string; text: string }     // `text` includes its indented or list lines
export interface NoteParts { properties: Property[] | null; body: string[] } // each body item: one line, or one whole block
export function splitNote(text: string): NoteParts;          // expects \n line endings
export function joinNote(parts: NoteParts): string;
export function isBlock(unit: string): boolean;              // contains \n, or starts with | , ``` , ~~~ or $$

export function contains(fuller: string[], other: string[], mode: 'exact' | 'fillable'): boolean;
```

Blocks: fenced code (``` or ~~~), `$$` maths, and runs of lines starting with `|`. An unclosed fence runs to the end. If the text between the opening and closing `---` has a line belonging to no `name:`, the whole of it becomes one property named `''`.

`contains`: every item of `other` is matched, in order, by an item of `fuller`. `exact`: identical. `fillable` also accepts the same line with `[ ]` ticked in `fuller`, and an empty bullet, numbered item, checkbox or heading that `fuller` has filled in.

- [ ] **Step 1: Write the failing tests**

```ts
test.each([
  'a\nb\n', 'a\n\n\nb', '', '\n', '---\ntags:\n  - x\ndate: 2026\n---\nbody', '---\nnot properties\n---\n',
  'x\n```js\ncode\n```\ny', '```\nnever closed\nz', '| a | b |\n|---|---|\n| 1 | 2 |\nend', '$$\nx^2\n$$',
])('split then join gives back the same text: %j', (t) => expect(joinNote(splitNote(t))).toBe(t));

test('a table and a code block are one unit each', () => {
  expect(splitNote('| a |\n|---|\n| 1 |\ntext\n```\nx\ny\n```').body).toEqual(['| a |\n|---|\n| 1 |', 'text', '```\nx\ny\n```']);
});
test('properties keep their list items', () => {
  expect(splitNote('---\ntags:\n  - x\ndate: 2026\n---\n').properties).toEqual([{ name: 'tags', text: 'tags:\n  - x' }, { name: 'date', text: 'date: 2026' }]);
});

const has = (f: string, o: string, m: 'exact' | 'fillable' = 'fillable') => contains(f.split('\n'), o.split('\n'), m);
test('a filled checkbox contains the empty one', () => expect(has('# Day\n- [x] call bank', '# Day\n- [ ] ')).toBe(true));
test('a ticked task contains the unticked one, not the reverse', () => {
  expect(has('- [x] call bank', '- [ ] call bank')).toBe(true);
  expect(has('- [ ] call bank', '- [x] call bank')).toBe(false);
});
test('a longer line does not swallow a short typed one', () => expect(has('call bank', 'call')).toBe(false));
test('order matters', () => expect(has('b\na', 'a\nb')).toBe(false));
test('exact mode does not fill', () => expect(has('- [ ] x', '- [ ] ', 'exact')).toBe(false));
```

- [ ] **Step 2: Run** `npx vitest run tests/merge` — FAIL.
- [ ] **Step 3: Implement** both files.
- [ ] **Step 4: Run** the same command — PASS.
- [ ] **Step 5: Commit** `feat: split notes into units and compare versions`

---

### Task 3: Merging a note

**Files:** Create `src/merge/merge-note.ts`, `src/merge/words.ts`. Test: `tests/merge/merge-note.test.ts`, `tests/merge/words.test.ts`

**Interfaces:**
- Consumes: `splitNote`, `joinNote`, `isBlock`, `contains`; `diff3Merge(a, o, b, { excludeFalseConflicts: true })` and `diffComm` from `node-diff3`.
- Produces:

```ts
export interface Version { text: string; label: string; untouched: boolean } // label: "On Laptop, 2026-12-26 14:39"
export interface MergeInput { base: string | null; local: Version; remote: Version; templates: string[] }
export function mergeNote(input: MergeInput): { text: string; clashed: boolean };
export function mergeWords(base: string, local: string, remote: string): string | null; // null = same words changed
```

**Algorithm, in order:**
1. Compare with `\r\n` read as `\n`. Same text: return the remote text unchanged. The result uses `\r\n` only if both sides do.
2. No base: a side that is `untouched`, or equals one of `templates`, gives way to the other. Failing that, if one whole note (properties as lines, then body) `contains` the other in `fillable` mode, it wins. This comes before step 5 so that repeated empty checkboxes can't be lined up wrongly.
3. Merge properties one by one by name. An edit beats a removal. Both changed the same one: keep the remote value, and put the local `text` in a clash block at the top of the body.
4. Merge bodies with `diff3Merge`. With no base, use the units both sides share (`diffComm`) as the base.
5. For each conflict region, take the first that applies: one side `contains` the other (`exact` with a base, `fillable` without): take the fuller. All three are a single line that isn't a block: `mergeWords`. Otherwise a clash block.

**Clash block, exact text:**

```
==⚠ Edited in two places. Keep what you need, then delete the ⚠ lines.==
==⚠ On Laptop, 2026-12-26 14:39:==
(local lines)
==⚠ On another device, 2026-12-26 14:21:==
(remote lines)
==⚠ End.==
```

A properties clash has only the `On Laptop` part, since the remote value stayed in place.

- [ ] **Step 1: Write the failing tests.** `m(base, local, remote)` calls `mergeNote` with labels `On Laptop, T1` and `On another device, T2`, nothing untouched, no templates.

```ts
test('edits in different places merge', () => expect(m('a\nb\nc', 'a1\nb\nc', 'a\nb\nc1')).toEqual({ text: 'a1\nb\nc1', clashed: false }));
test('different words of one line merge', () => expect(m('the red fox runs', 'the blue fox runs', 'the red fox sleeps').text).toBe('the blue fox sleeps'));
test('the same words clash, and both are kept', () => {
  expect(m('x\nold\ny', 'x\nmine\ny', 'x\nyours\ny')).toEqual({ clashed: true, text: ['x',
    '==⚠ Edited in two places. Keep what you need, then delete the ⚠ lines.==', '==⚠ On Laptop, T1:==', 'mine',
    '==⚠ On another device, T2:==', 'yours', '==⚠ End.==', 'y'].join('\n') });
});
test('an edit beats a removal of the same line', () => expect(m('a\nb\nc', 'a\nc', 'a\nb2\nc').text).toBe('a\nb2\nc'));
test('merging the merged note again changes nothing', () => {
  const once = m('x\nold\ny', 'x\nmine\ny', 'x\nyours\ny').text;
  expect(m('x\nold\ny', 'x\nmine\ny', once)).toEqual({ text: once, clashed: false });
  expect(m('x\nold\ny', once, 'x\nyours\ny')).toEqual({ text: once, clashed: false });
});
test('line endings alone are not a change', () => {
  expect(m('a\nb', 'a\r\nb', 'a\nb')).toEqual({ text: 'a\nb', clashed: false });
  expect(m('a\nb\nc', 'a1\r\nb\r\nc', 'a\nb\nc1').text).toBe('a1\nb\nc1');
});
test('no base: a filled daily note beats a fresh one', () => {
  const fresh = '# Day\n#### Morning\n- [ ] \n#### Evening\n- [ ] ', filled = '# Day\n#### Morning\n- [x] call bank\n#### Evening\n- [ ] ';
  expect(m(null, fresh, filled)).toEqual({ text: filled, clashed: false });
  expect(m(null, filled, fresh)).toEqual({ text: filled, clashed: false });
});
test('no base: an untouched new note gives way even if nothing matches', () => {
  const v = (text: string, untouched: boolean) => ({ text, label: '', untouched });
  expect(mergeNote({ base: null, local: v('new template', true), remote: v('old day', false), templates: [] }).text).toBe('old day');
  expect(mergeNote({ base: null, local: v('my day', false), remote: v('new template', false), templates: ['new template'] }).text).toBe('my day');
});
test('no base: both typed something, both are kept', () => {
  const r = m(null, '# Day\nmine', '# Day\nyours');
  expect(r.clashed).toBe(true); expect(r.text).toContain('\nmine\n'); expect(r.text).toContain('\nyours\n');
});
test('a properties clash leaves valid properties', () => {
  const r = m('---\nmood: ok\ntags: a\n---\nx', '---\nmood: good\ntags: a\n---\nx', '---\nmood: bad\ntags: b\n---\nx');
  expect(r.text.startsWith('---\nmood: bad\ntags: b\n---\n==⚠')).toBe(true);
  expect(r.text).toContain('==⚠ On Laptop, T1:==\nmood: good\n==⚠ End.==\nx');
});
test('a clash in a table keeps two whole tables', () => {
  const t = (v: string) => `| a |\n|---|\n| ${v} |`;
  const r = m(t('0'), t('1'), t('2')); expect(r.text).toContain(`:==\n${t('1')}\n==⚠`); expect(r.text).toContain(`:==\n${t('2')}\n==⚠`);
});
test('mergeWords refuses when both changed the same word', () => expect(mergeWords('a b', 'a c', 'a d')).toBeNull());
```

- [ ] **Step 2: Run** `npx vitest run tests/merge` — new tests FAIL.
- [ ] **Step 3: Implement `mergeWords`.** Tokens: runs of whitespace, runs of letters/digits/`_` (Unicode), and single other characters; `diff3Merge` over them; any conflict returns `null`.
- [ ] **Step 4: Implement `mergeNote`** as above.
- [ ] **Step 5: Run** — PASS.
- [ ] **Step 6: Commit** `feat: three-way note merge that keeps both versions on a clash`

---

### Task 4: Records

**Files:** Create `src/records/memory.ts`, `src/records/idb.ts`. Test: `tests/records/record-store.test.ts`

**Interfaces:**
- Consumes: `RecordStore`, `FileRecord`, `Rename`.
- Produces: `class MemoryRecords implements RecordStore`; `openIdbRecords(vaultId: string): Promise<RecordStore>`. Each vault id gets its own database, `remotely-serve:<vaultId>`, so another vault's records can't be read by mistake.

- [ ] **Step 1: Write one contract test run against both stores** (`describe.each`; `fake-indexeddb/auto` for the second):

```ts
test('put, replace, rekey, remove', async () => {
  await s.put(rec('a.md', 'h1')); await s.put(rec('a.md', 'h2')); await s.rekey('a.md', 'b.md');
  expect(await s.all()).toEqual([rec('b.md', 'h2')]);
  await s.remove('b.md'); expect(await s.all()).toEqual([]);
});
test('renames come back in order and are removed one at a time', async () => {
  await s.addRename({ from: 'a', to: 'b' }); await s.addRename({ from: 'b', to: 'c' }); await s.removeRename({ from: 'a', to: 'b' });
  expect(await s.renames()).toEqual([{ from: 'b', to: 'c' }]);
});
test('clear forgets records, renames and token', async () => {
  await s.put(rec('a.md', 'h')); await s.addRename({ from: 'a', to: 'b' }); await s.setToken('t'); await s.clear();
  expect([await s.all(), await s.renames(), await s.token()]).toEqual([[], [], null]);
});
```

For IndexedDB only: reopening the same vault id returns what was stored; a different vault id returns nothing.

- [ ] **Step 2: Run** `npx vitest run tests/records` — FAIL.
- [ ] **Step 3: Implement both.** `rekey` is a single IndexedDB transaction.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: per-device sync records`

---

### Task 5: Planner

**Files:** Create `src/plan/plan.ts`. Test: `tests/plan/plan.test.ts`

**Interfaces:**
- Consumes: `LocalEntry`, `RemoteEntry`, `FileRecord`, `Rename`.
- Produces:

```ts
export type Action =
  | { do: 'upload'; key: string; ifMatch: string | null }
  | { do: 'download'; key: string; expectHash: string | null }
  | { do: 'reconcile'; key: string }                       // both sides exist and differ from the record, or no record
  | { do: 'delete-remote'; key: string; ifMatch: string }
  | { do: 'delete-local'; key: string; expectHash: string }
  | { do: 'move-remote'; from: string; to: string; ifMatch: string }
  | { do: 'move-local'; from: string; to: string }
  | { do: 'rekey'; from: string; to: string }              // both sides already moved
  | { do: 'forget'; key: string };
export interface Notice { key: string; about: 'edit-beat-delete' | 'case-clash' | 'file-folder-clash' }
export interface PlanInput { local: LocalEntry[]; remote: RemoteEntry[]; records: FileRecord[]; renames: Rename[]; caseInsensitive: boolean }
export interface Plan { actions: Action[]; notices: Notice[] }
export function makePlan(input: PlanInput): Plan;
```

**Decision table.** Local changed = hash differs from the record. Remote changed = ETag differs.

| Local | Remote | Action |
|---|---|---|
| same | same | none |
| changed | same | upload, `ifMatch` = record's ETag |
| same | changed | download |
| changed | changed | reconcile |
| gone | same | delete-remote |
| gone | changed | download + `edit-beat-delete` |
| same | gone | delete-local |
| changed | gone | upload, `ifMatch: null` + `edit-beat-delete` |
| gone | gone | forget |
| no record, here only | | upload, `ifMatch: null` |
| no record, there only | | download, `expectHash: null` |
| no record, both | | reconcile |

**Renames** are settled first; then the table runs with the file under its new name:
- Local rename `from→to`, record at `from`, nothing recorded at `to`: server still has `from` with the record's file id and nothing at `to` → `move-remote`, `ifMatch` = the server's current ETag. Server already has that file id at `to` → `rekey`.
- The server has a recorded file id under another key, and the old key is gone there: nothing local at the new key → `move-local`.
- Anything else (both renamed differently, target taken): no move. The table's ordinary rows apply.

**Order of actions:** moves and rekeys, then downloads, reconciles and uploads, then deletes and forgets. Within a group, by key.

- [ ] **Step 1: Write the failing tests.** One `test.each` row per line of the decision table, checking the exact action, plus:

```ts
test('a local rename becomes one move on the server', () => expect(plan({ local: [L('b', 'h')], remote: [R('a', 'e', 'id1')], records: [rec('a', 'h', 'e', 'id1')], renames: [{ from: 'a', to: 'b' }] }).actions)
  .toEqual([{ do: 'move-remote', from: 'a', to: 'b', ifMatch: 'e' }]));
test('renamed and edited: move, then upload', () => expect(kinds({ local: [L('b', 'h2')], remote: [R('a', 'e', 'id1')], records: [rec('a', 'h', 'e', 'id1')], renames: [{ from: 'a', to: 'b' }] })).toEqual(['move-remote', 'upload']));
test('renamed here, edited there: move, then download', () => expect(kinds({ local: [L('b', 'h')], remote: [R('a', 'e2', 'id1')], records: [rec('a', 'h', 'e', 'id1')], renames: [{ from: 'a', to: 'b' }] })).toEqual(['move-remote', 'download']));
test('a rename on the server is followed here', () => expect(plan({ local: [L('a', 'h')], remote: [R('b', 'e', 'id1')], records: [rec('a', 'h', 'e', 'id1')] }).actions).toEqual([{ do: 'move-local', from: 'a', to: 'b' }]));
test('a move whose reply was lost only updates the record', () => expect(plan({ local: [L('b', 'h')], remote: [R('b', 'e', 'id1')], records: [rec('a', 'h', 'e', 'id1')], renames: [{ from: 'a', to: 'b' }] }).actions).toEqual([{ do: 'rekey', from: 'a', to: 'b' }]));
test('chained renames act as one', () => expect(plan({ local: [L('c', 'h')], remote: [R('a', 'e', 'id1')], records: [rec('a', 'h', 'e', 'id1')], renames: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }] }).actions).toEqual([{ do: 'move-remote', from: 'a', to: 'c', ifMatch: 'e' }]));
test('names differing only in case are held where the disk cannot tell them apart', () => {
  const input = { local: [L('Note.md', 'h')], remote: [R('Note.md', 'e', '1'), R('note.md', 'f', '2')], records: [rec('Note.md', 'h', 'e', '1')] };
  expect(plan({ ...input, caseInsensitive: true })).toEqual({ actions: [], notices: [{ key: 'Note.md', about: 'case-clash' }, { key: 'note.md', about: 'case-clash' }] });
  expect(kinds({ ...input, caseInsensitive: false })).toEqual(['download']);
});
test('a file and a folder with the same name are held', () => expect(plan({ local: [L('a', 'h')], remote: [R('a/b.md', 'e', '1')] })).toEqual({ actions: [], notices: [{ key: 'a', about: 'file-folder-clash' }, { key: 'a/b.md', about: 'file-folder-clash' }] }));
test('deletes come last', () => expect(kinds({ local: [L('n', 'h')], remote: [R('a', 'e', '1')], records: [rec('a', 'h', 'e', '1')] })).toEqual(['upload', 'delete-remote']));
```

- [ ] **Step 2: Run** `npx vitest run tests/plan` — FAIL.
- [ ] **Step 3: Implement `makePlan`.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: planner`

---

### Task 6: Safety brakes

**Files:** Create `src/plan/brakes.ts`. Test: `tests/plan/brakes.test.ts`

**Interfaces:**
- Consumes: `Plan`, `Action`, `PlanInput`.
- Produces:

```ts
export type Question =
  | { ask: 'large-delete'; side: 'local' | 'remote'; keys: string[] }
  | { ask: 'server-empty' }
  | { ask: 'only-here'; keys: string[] };
export type Answer =
  | { to: 'large-delete'; choice: 'delete' | 'bring-back'; keys: string[] }
  | { to: 'server-empty'; choice: 'upload-vault' }
  | { to: 'only-here'; choice: 'upload' | 'trash'; keys: string[] };
export function deleteLimit(recordCount: number): number;   // max(3, min(20, floor(5%)))
export function applyBrakes(plan: Plan, input: Omit<PlanInput, 'remote'> & { remote: RemoteEntry[] | null }, answers: Answer[]): { actions: Action[]; questions: Question[] };
```

*Not now* and *Try again* are simply no answer. *Turn sync off* belongs to the interface.

- `server-empty`: remote is `null` or empty while records exist → no actions at all. `upload-vault` → every local file uploads with `ifMatch: null`.
- `large-delete`: counted per side; more than `deleteLimit` → those deletes are held and the rest goes ahead. An answer covers only the keys it lists. `bring-back` turns `delete-remote` into a download, and `delete-local` into an upload with `ifMatch: null`.
- `only-here`: no records at all, and the server isn't empty → uploads of files the server lacks are held. `trash` → `delete-local`.
- No records and an empty or missing server is a new setup: everything uploads, no question.

- [ ] **Step 1: Write the failing tests**

```ts
test.each([[0, 3], [40, 3], [100, 5], [400, 20], [7000, 20]])('of %i files, up to %i deletes pass', (n, limit) => expect(deleteLimit(n)).toBe(limit));
```

  Plus one named test for each sentence above, and: `'an ordinary edit still syncs while deletes are held'`, `'a file deleted after the answer was given is asked about again'`, `'moves are not counted as deletes'`.

- [ ] **Step 2: Run** `npx vitest run tests/plan` — new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: safety brakes`

---

### Task 7: Runner, with a fake server and device

**Files:** Create `src/run/sync.ts`, `tests/sim/fake-server.ts`, `tests/sim/fake-device.ts`. Test: `tests/run/sync.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:

```ts
export interface SyncDeps { storage: Storage; files: LocalFiles; records: RecordStore; deviceName: string; templates: () => Promise<string[]>; formatTime: (ms: number) => string }
export interface SyncReport { outcome: 'nothing-changed' | 'done' | 'partial'; done: Action[]; clashes: string[]; questions: Question[]; notices: Notice[]; errors: SyncError[] }
export function syncOnce(deps: SyncDeps, answers?: Answer[]): Promise<SyncReport>;

// tests
class FakeServer { client(faults?: Faults): Storage; files: Map<string, Stored>; requests: number }
interface Faults { failBefore?: (n: number) => boolean; loseReplyAfter?: (n: number) => boolean } // n = request number
class FakeDevice implements LocalFiles { type(key: string, edit: (t: string) => string): void; rename(from: string, to: string): Promise<void>; remove(key: string): void; onOperation?: (n: number) => void; kept: { key: string; bytes: Uint8Array }[] }
```

**One sync:**
1. Read `changeToken`. Scan local files, re-hashing only where size or time differ from the record. Token equal to the stored one, nothing changed here, no pending renames: `nothing-changed`, one request used.
2. `list`, `makePlan`, `applyBrakes`, then act. A failed `list` throws and changes nothing.
3. A `SyncError('changed')` puts the file back for another round, at most 3 rounds per sync. Other errors are collected, and the remaining files continue. `sign-in` and `offline` stop the run.
4. Each record is written as its file finishes. After `move-remote`, a later action on that file uses the ETag the move returned, not the planned one. Files with `beingTyped` are skipped, and the outcome is `partial`.
5. Store the token read in step 1 only if there were no errors, skips or questions; otherwise store `null`.

**Reconcile:** read both; same bytes → record only. Mergeable → `mergeNote`, `keepOldVersion` of the local text, write to the server (`ifMatch`), then locally (`expectHash`), then record. Otherwise the older one by time goes to `conflictName`, written before anything is overwritten.
Every local overwrite calls `keepOldVersion` first.

- [ ] **Step 1: Write the fakes.** `FakeServer`: new ETag per write, file id kept on move, token changes on any change, `ifMatch` enforced with `SyncError('changed')`. `loseReplyAfter` applies the change and then throws `offline`. `FakeDevice`: `expectHash` enforced the same way; `onOperation` lets a test type or crash at any point.
- [ ] **Step 2: Write the failing tests**

  - `'nothing changed costs one request'`: after a clean sync and one settling sync, `requests` rises by exactly 1.
  - `'one edited note costs at most 5 requests'`
  - `'an upload whose reply is lost is recognised next time'`: next sync has no clash, one file on the server, text unchanged.
  - `'typing during a sync survives'`: type at every operation number in turn; after two more syncs both the remote edit and the typing are in the note on both sides.
  - `'a failed delete is retried and never comes back as a new file'`
  - `'one failing file does not stop the others'`
  - `'a failed listing changes nothing'`
  - `'an overwritten version is kept first'`: `kept` holds the old bytes before the write.
  - `'two edited canvas files give one file and one conflict copy on both devices'`
  - `'a refused sign-in stops the run and is reported'`

- [ ] **Step 3: Run** `npx vitest run tests/run` — FAIL.
- [ ] **Step 4: Implement `syncOnce`.**
- [ ] **Step 5: Run** — PASS.
- [ ] **Step 6: Commit** `feat: runner`

---

### Task 8: The simulator

**Files:** Create `tests/sim/simulator.test.ts`, `tests/sim/history.ts`

**Interfaces:** Consumes `FakeServer`, `FakeDevice`, `MemoryRecords`, `syncOnce`. Produces `runHistory(steps: Step[]): Promise<Outcome>` and `stepArbitrary: fc.Arbitrary<Step>`.

**A history** is up to 40 random steps over 3 devices and 6 file names (two folders, one `.canvas`, one daily note created from a template). Steps: add a line, change a word, replace a line, remove a line, tick a task, create, delete, rename, sync, sync with a failed or lost request at a random point, crash at a random operation, type at a random operation during a sync, wipe a device's records. Device clocks are off by up to a day either way.

**Every typed word is unique**, so it can be tracked. A word is *owed* from when it is typed until a device that can see it removes it or deletes its file.

**At the end**, sync all devices without faults until every one reports `nothing-changed` (at most 12 rounds), answering `delete` to large deletes and `upload` to files found only here.

- [ ] **Step 1: Write the two promises**

```ts
test('no owed word is ever lost, and all devices end up identical', async () => {
  await fc.assert(fc.asyncProperty(fc.array(stepArbitrary, { maxLength: 40 }), async (steps) => {
    const { owed, devices, server, settled } = await runHistory(steps);
    expect(settled).toBe(true);
    for (const d of devices) expect(d.contents()).toEqual(server.contents());
    const everything = [...server.contents().values()].join('\n');
    expect(owed.filter((w) => !everything.includes(w))).toEqual([]);
  }), { numRuns: Number(process.env.SIM_RUNS ?? 2000) });
}, 3_600_000);
```

- [ ] **Step 2: Prove it can catch a bug.** Temporarily make the no-record `reconcile` keep the newer version. Expected: FAIL with a short history. Record that history in the commit message, then undo the change.
- [ ] **Step 3: Run** `npm test`. For every failure: add the shrunk history as a named test in `tests/sim/regressions.test.ts`, fix the cause in `src/`, and run again. Don't weaken a promise to make it pass. If one seems wrong, stop and ask.
- [ ] **Step 4: Run** `npm run sim` (50,000 histories) — PASS.
- [ ] **Step 5: Commit** `test: simulator for lost edits and disagreement`

---

### Task 9: Check against real notes

**Files:** Create `scripts/check-real-notes.ts`; modify `README.md` (one line on how to run it)

**Interfaces:** Consumes `mergeNote`, `splitNote`, `joinNote`. Run with `node scripts/check-real-notes.ts <vault> <daily-notes folder> <template file>`.

- [ ] **Step 1: Write the script.** Read-only. It prints counts and file sizes only, never text or file names, and checks that:
  - split then join returns every note unchanged;
  - each daily note merged with the template, both ways round, with no base, returns the daily note;
  - each daily note, with a line added at the top on one side and at the bottom on the other, merges without a clash.
- [ ] **Step 2: Run it on a real vault.** Expected: 0 failures for the first and third checks. For the second, 0 failures with the template passed in `templates`, and at least 95% without, among notes made from the current template.
- [ ] **Step 3: Turn any failure into an invented example** in `tests/merge`, and fix it.
- [ ] **Step 4: Commit** `test: check merging against a real vault`

---

## Left for later steps

- Step 2: the real Nextcloud `Storage`, walking only changed folders, retries and rate limiting.
- Step 2 also: whether Nextcloud's data fingerprint can reveal a server restored from a backup.
- Step 3 also: never run two syncs at once on one device; keep the notes' texts apart from the other records, so a sync that finds nothing doesn't load them all; tell `templates()` which note it is for, so a template with a date in it can be filled in; folders that differ only in case.
- Step 3: the real `LocalFiles`, empty-folder removal, the skip list and size limit, background checking of large files on the first sync, and the questions' interface.
- Step 4: settings sync, whose files follow "last change wins" instead of merging.
