# Nextcloud Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The sync core from step 1 works against a real Nextcloud: fast when little has changed, calm when the server is busy, and never mistaken about whose version is whose.

**Architecture:** An HTTP part (`src/http`) sends requests through one injected function, and owns retries, limits and named errors. A Nextcloud part (`src/nextcloud`) implements `Storage` on top of it. One set of contract tests describes `Storage` and runs against three servers: the in-memory fake, a pretend Nextcloud speaking HTTP on this computer, and a real Nextcloud 35 with a test account. The Runner learns to do several files at once.

**Tech Stack:** As in step 1, plus the platform's `DOMParser` (built into Obsidian) and `@xmldom/xmldom` 0.9 to stand in for it in tests. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-12-25-remotely-serve-v1-design.md`, step 2 of its "Order of work".

## Global Constraints

- Everything from step 1's Global Constraints still applies. In particular: nothing from Remotely Save's `pro/`, and no server addresses, account names or passwords in the repo, tests included.
- `src/nextcloud/**` is the only place that knows Nextcloud. `src/http/**` is the only place that sends requests.
- Every `Storage` method throws only `SyncError`.
- Every write, move and delete is conditional (`If-Match`, `If-None-Match: *`, `Overwrite: F`, or `If:` for assembled uploads). That is what makes a blind retry safe.
- An entry returned by `write` or `move` describes what *that request* stored. If this can't be proved, its `etag` is `''`, and the next sync compares contents.
- `npm test` needs no network and finishes within 60 seconds. `npm run test:server` finishes within about 2 minutes.

**Rules for the real server.** It is in daily use by other people and programs.

- The tests use their own account, whose name starts with `remotely-serve-test`. The harness refuses any other account.
- Everything happens inside one new folder per run, `rs-test-<random>`. The run deletes it at the end, also when it fails, and then empties the test account's trash.
- At most 4 requests at once.
- Never on the real server: a wrong password (its brute-force protection would slow every device in the house), provoked 429 or 503 replies, or any server-wide setting. Those cases run on the pretend server.
- Address, account and app password come from `~/.config/remotely-serve/test-server.json` (mode 600). They are never printed. Without the file, the server tests are skipped with a message that says so.
- **The account is set up before Task 5,** with the server owner's go-ahead: no groups, a quota of 2 GB, and an app password written straight into that file. It is removed when the trial in step 3 is over.

## Review Focus

1. **Another device edits a file just after this one moved it or finished a big upload,** before this one has read the new ETag. Their edit is not recorded as this device's version, and isn't overwritten later. (Tasks 5 and 7)
2. **A request times out, but the server carries it out anyway,** perhaps after the retry. No clash, no duplicate. (Tasks 2 and 5)
3. **The app password is revoked with four requests under way.** One `sign-in` error, and nothing more is sent. (Task 2)
4. **A listing is cut short, or taken while another device moves files between folders.** Nothing is planned from it. (Task 6)
5. **Names with `%`, `'`, `#`, `&`, `+`, spaces, emoji or decomposed accents** come back exactly as they went. (Tasks 3 and 5)

## What Nextcloud 35.0.4 does

Read from its code. The contract tests confirm each line on the real server.

| Fact | Consequence |
|---|---|
| `If-Match` and `If-None-Match` are checked for `PUT`, `MOVE` and `DELETE`, on files only | A missing file with `If-Match` gives 412, not 404 |
| `PUT` replies with `OC-ETag` and `OC-FileId`; proxies may rewrite plain `ETag` | Read `OC-ETag` first |
| `MOVE` replies with `OC-FileId` but no ETag, and keeps the file's ETag | Return the ETag from before the move |
| `OC-FileId` is the property `oc:id` (padded number plus server id), not `oc:fileid` | Ask for `oc:id` in listings |
| `OC-Checksum` is stored as sent, and cleared when another client writes without one | It proves that the server's version is the one we sent |
| Assembling a big upload is a `MOVE` from the uploads folder; `If-Match` would apply to the wrong file | Use `If: <destination> (["etag"])`, or `Overwrite: F` for a new file |
| Pieces are refused with 404 if the target's folder doesn't exist | Make the folders when the first piece is refused |
| **ETags are made from a file's time, place on disk and size, not from its content** | A new version always gets a later time than the one it replaces. Otherwise ticking a box could go unnoticed by every other device |
| `Depth: infinity` is allowed; folders have ETags that change with anything inside. A server with it switched off silently answers as for `Depth: 1` | One request for a full listing, few for a changed one. A folder that came back without content is opened by itself |
| `GET` replies cap `Last-Modified` at the current time | File times come from listings |
| `X-OC-MTime` must be over 86400 | Leave it out for older times |
| `oc:data-fingerprint` changes when an admin says a backup was restored | Treat it as a replaced server |
| Names may not contain `\ < > : " \| ? *` or end in a space or dot (Windows-safe names, on where this was checked) | 403 becomes a clear `refused` error for that file |

## Files

| File | Responsibility |
|---|---|
| `src/http/types.ts` | `HttpRequest`, `HttpResponse`, `Send` |
| `src/http/client.ts` | `HttpClient`: limits, retries, timeouts, named errors |
| `src/nextcloud/paths.ts` | Vault keys to URLs and back |
| `src/nextcloud/multistatus.ts` | Reading `PROPFIND` replies |
| `src/nextcloud/listing.ts` | Full and partial listings, folder memory |
| `src/nextcloud/big-upload.ts` | Uploads in pieces |
| `src/nextcloud/storage.ts` | `NextcloudStorage` |
| `src/run/pool.ts` | `runPool`: several at once, stop on demand |
| `tests/storage/contract.ts` | What every `Storage` must do |
| `tests/storage/pretend-nextcloud.ts` | A Nextcloud lookalike on `node:http`, with faults |
| `tests/server/**` | Runs against the real server; not part of `npm test` |
| `scripts/measure-server.ts` | Speed, counted in requests and seconds |

Modified: `src/core/types.ts`, `src/core/errors.ts`, `src/records/*`, `src/plan/brakes.ts`, `src/run/sync.ts`, `tests/sim/*`.

---

### Task 1: The contract, and a safe way to the real server

**Files:** Create `tests/storage/contract.ts`, `tests/storage/fake.test.ts`, `tests/server/harness.ts`, `tests/server/harness.test.ts`, `vitest.server.config.ts`. Modify `src/core/types.ts`, `src/core/errors.ts`, `tests/sim/fake-server.ts`, `package.json` (`"test:server": "vitest run --config vitest.server.config.ts"`).

**Interfaces (produces):**

```ts
// types.ts
export interface Listing {
  entries: RemoteEntry[];
  /** Changes when the server was restored from a backup. Empty if the server doesn't say. */
  restoreMark: string;
}
// Storage.list(): Promise<Listing | null>

// errors.ts: two more codes
//   'refused'   the server won't take this file: its name, a virus scan, no permission
//   'no-space'  the account is full, or the file is too big for the server

// contract.ts
export interface Place { storage: Storage; /** A second device on the same folder. */ other: Storage; close(): Promise<void> }
export function describeStorage(name: string, open: () => Promise<Place>): void;

// harness.ts
export interface TestServer { url: string; user: string; password: string }
export function readTestServer(path?: string): TestServer | null;   // throws if `user` doesn't start with 'remotely-serve-test'
export function testFolder(): string;                                // `rs-test-` + 12 random hex digits
```

- [ ] **Step 1: Write the contract.** Each line is one test:

| Test | Expected |
|---|---|
| a folder that doesn't exist | `list()` is `null`; the first `write` creates it |
| write, then list, read | same key, bytes, etag, fileId and size everywhere; `mtime` floored to seconds |
| write with the right / a stale / no ETag on an existing file | stored / `changed` / `changed`, and the content is untouched in both `changed` cases |
| write with an ETag to a missing file | `changed` |
| replacing a file | same `fileId`, new `etag` |
| two writes to the same new name at once | exactly one succeeds, the other is `changed` |
| a file in folders that don't exist yet, three deep | created |
| four files at once in the same new folder | all created |
| an empty file; bytes that aren't text | come back identical |
| move, into a folder that doesn't exist yet | same `fileId`; old name gone |
| move onto an existing file; move with a stale ETag | `changed`; both files untouched |
| after a move, `write` with the returned entry's etag | succeeds, or is `changed`; never overwrites `other`'s edit made in between |
| delete with the right / a stale ETag; delete a missing file | gone / `changed` / `changed` or `not-found` |
| read a missing file | `not-found` |
| `changeToken` | same when nothing happened; differs after a write, move or delete three folders down by `other` |
| names: `50% off.md`, `it's.md`, `a#b.md`, `a&b.md`, `a+b.md`, `ünï.md` in NFC, `日本 🎉.md`, `a  b.md`, `%41.md` | come back exactly, and are listed under the same key |
| `ünï.md` written with decomposed accents | listed under its NFC key |

- [ ] **Step 2: Run** `npx vitest run tests/storage` on `FakeServer` — FAIL where the fake is too kind (parallel creates, `Listing`), then fix the fake. PASS.
- [ ] **Step 3: Test the harness:** no file gives `null`; a file with user `someone` throws; a file readable by others (mode other than 600) throws. FAIL, implement, PASS.
- [ ] **Step 4: Commit** `test: storage contract and test-server harness`

---

### Task 2: HTTP client

**Files:** Create `src/http/types.ts`, `src/http/client.ts`. Test: `tests/http/client.test.ts`

**Interfaces (produces):**

```ts
export interface HttpRequest { method: string; url: string; headers: Record<string, string>; body?: Uint8Array | string }
export interface HttpResponse { status: number; /** Names in lower case. */ headers: Record<string, string>; bytes: Uint8Array }
/** Sends one request. Rejects only if no reply came. The one thing that differs between Obsidian and the tests. */
export type Send = (request: HttpRequest) => Promise<HttpResponse>;

export interface HttpOptions { send: Send; atOnce?: number; sleep?: (ms: number) => Promise<void>; random?: () => number }
export class HttpClient {
  constructor(options: HttpOptions);
  /** Resolves with any status in `ok`. Everything else becomes a `SyncError` about `key`. */
  request(request: HttpRequest, expect: { ok: number[]; doing: string; key?: string }): Promise<HttpResponse>;
}
```

| Reply | Tries again | Error |
|---|---|---|
| none, or none within 30 s plus 1 s per 100 KB sent | yes | `offline` |
| 401 | no, and see below | `sign-in` |
| 403, 415 | no | `refused` |
| 404, 409 | no | `not-found` |
| 412 | no | `changed` |
| 413, 507 | no | `no-space` |
| 423, 429 | yes | `busy` |
| 500, 502, 503, 504 | yes | `server` |
| 503 with `x-nextcloud-maintenance-mode` | no | `server`, saying that the server is in maintenance |
| anything else | no | `server` |

Up to 4 retries, after 1, 2, 4 and 8 seconds, each times 0.5 to 1.5 at random. `Retry-After` (seconds or a date) replaces the wait. If it asks for over 60 seconds, give up at once. Error messages carry the server's own `<s:message>` when there is one, and never the URL's user part or any header.

- [ ] **Step 1: Write the tests,** with a scripted `send` and a recorded `sleep`: one per table row, plus:
  - at most `atOnce` (default 4) requests are under way; the rest wait in order;
  - a 429 or 503 halves the limit (at least 1), and 20 successes in a row raise it by one, up to `atOnce`;
  - after a 401, waiting requests and later ones fail with `sign-in` without being sent, and `send` was called no more often than there were requests under way;
  - a waiting retry doesn't block others from using its place;
  - `'the password is in no error'`: `JSON.stringify` and `String` of every error lack the `authorization` header's value.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement. Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: http client with retries, limits and named errors`

---

### Task 3: Paths and listings on the wire

**Files:** Create `src/nextcloud/paths.ts`, `src/nextcloud/multistatus.ts`. Test: `tests/nextcloud/paths.test.ts`, `tests/nextcloud/multistatus.test.ts`

**Interfaces (produces):**

```ts
export class Paths {
  /** `folder` is the vault's folder inside the user's files, such as `obsidian`. */
  constructor(options: { url: string; user: string; folder: string });
  url(key: string): string;             // '' is the vault folder itself; every segment through encodeURIComponent
  key(href: string): string | null;     // NFC, no trailing slash; null for anything outside the folder
  uploads(id: string, name?: string): string;
}

export interface Item { href: string; folder: boolean; etag: string; id: string; size: number; mtime: number; checksum: string; restoreMark: string }
export const PROPFIND_BODY: string;     // getetag, getlastmodified, getcontentlength, resourcetype, oc:id, oc:checksums, oc:data-fingerprint
export function parseMultistatus(text: string): Item[];   // throws SyncError 'server' if it isn't a complete multistatus
```

- [ ] **Step 1: Write the tests.** Paths: every name from the contract, there and back; `encodeURIComponent` leaves `'` alone, and both `'` and `%27` are read; a property test over random Unicode names (no `/`, not `.` or `..`); a server in a subfolder (`https://host/nextcloud`); a trailing slash on the address; an href with or without host. Multistatus: files and folders; the prefix isn't always `d:`; a property reported under 404 is empty; names with `&amp;`; **cut off after any byte, it throws** (try all lengths of a three-file reply); an HTML login page throws.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** with `DOMParser` from `globalThis`, matching on `localName` and namespace. Completeness: no parser error, root `multistatus`, and the text ends with its closing tag. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: nextcloud paths and listing replies`

---

### Task 4: A pretend Nextcloud

**Files:** Create `tests/storage/pretend-nextcloud.ts`, `tests/storage/node-send.ts`. Test: `tests/storage/pretend-nextcloud.test.ts`

**Interfaces:** Consumes `FakeServer` for its files. Produces:

```ts
export const nodeSend: Send;   // on fetch
export class PretendNextcloud {
  static start(files?: FakeServer): Promise<PretendNextcloud>;   // on 127.0.0.1, any free port
  readonly url: string; readonly user: string; readonly password: string;
  /** Decides per request; `undefined` lets it through. */
  fault: ((request: { method: string; path: string; n: number }) =>
    { status: number; headers?: Record<string, string> } | 'cut-off' | 'no-reply' | 'reply-lost' | undefined) | undefined;
  /** Every request, as `METHOD path`. */
  readonly log: string[];
  restoreMark: string; accepts: { depthInfinity: boolean };
  stop(): Promise<void>;
}
```

It follows the table "What Nextcloud 35.0.4 does", including 404 for a `PUT` into a missing folder, 405 for an `MKCOL` of an existing one, 403 for forbidden names, folder ETags that change up to the top, and the uploads folder.

- [ ] **Step 1: Write a test per row of that table,** with raw requests through `nodeSend`. **Step 2: Run** — FAIL. **Step 3: Implement. Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `test: a pretend nextcloud`

---

### Task 5: Reading, writing, moving, deleting

**Files:** Create `src/nextcloud/storage.ts`, `tests/storage/nextcloud.test.ts`, `tests/server/contract.test.ts`

**Interfaces (produces):**

```ts
export interface NextcloudOptions {
  url: string; user: string; login?: string; password: string; folder: string;
  http: HttpClient;
  /** Files that don't take part are left out of listings, and their folders aren't opened. */
  takesPart?: (key: string) => boolean;
}
export class NextcloudStorage implements Storage { constructor(options: NextcloudOptions) }
```

- `write`: `PUT` with the condition, `X-OC-MTime` and `OC-Checksum: SHA256:<hex>`. On 404 or 409, create the missing folders from the top (405 counts as success) and try once more.
- `move`: `MOVE` with `If-Match` and `Overwrite: F`, making folders the same way. Returns the ETag from before.
- `read`: `GET`. A body shorter than its `Content-Length` counts as no reply. The `fileId` comes from the last listing if its ETag is the same; otherwise from a `PROPFIND` whose ETag must equal the one read, or the file is read again (3 times, then `changed`).
- If a `PUT` reply lacks an ETag or id, ask with `PROPFIND` and accept the answer only if its checksum is ours. Otherwise the `etag` is `''`.
- Until Task 6, `list` is one `Depth: infinity` request.

- [ ] **Step 1: Run the contract against the pretend server,** and add these tests there:
  - `'a write whose reply is lost'`: the retry gets 412, `write` throws `changed`, and `syncOnce` then settles with no clash and one copy;
  - `'a move, then an edit by another device, then our write'`: ours is `changed`, theirs is intact;
  - `'a reply without an ETag, and an edit by another device before we ask'`: the returned `etag` is `''`;
  - `'no folder is created twice'`: 4 writes into a new folder send at most 4 `MKCOL`s and all succeed;
  - `'a refused name'`: `a?b.md` gives `refused` with the server's message, and other files still sync.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement. Step 4: Run** — PASS.
- [ ] **Step 5: Run the contract on the real server:** `npm run test:server`. Expected: PASS. Where the real server disagrees with the table above, the real server is right: correct the table and the pretend server, then the code.
- [ ] **Step 6: Commit** `feat: nextcloud storage`

---

### Task 6: Listing only what changed

**Files:** Create `src/nextcloud/listing.ts`; modify `src/nextcloud/storage.ts`, `src/records/idb.ts`. Test: `tests/nextcloud/listing.test.ts`

**Interfaces (produces):**

```ts
/** What the server said about one folder when it had this ETag. */
export interface Folder { key: string; etag: string; files: RemoteEntry[]; folders: string[] }
export interface FolderMemory {
  all(): Promise<Folder[]>;
  update(put: Folder[], remove: string[]): Promise<void>;
  /** When the last full listing was made. */
  fullAt(): Promise<number | null>;
  setFullAt(ms: number): Promise<void>;
}
export class MemoryFolders implements FolderMemory {}
export function openIdbFolders(vaultId: string): Promise<FolderMemory>;
```

`NextcloudOptions` gains `folders: FolderMemory`.

- `changeToken`: one `PROPFIND` of the vault folder, `Depth: 0`. The token is its restore mark and ETag. A missing folder gives `missing`.
- `list`: if the folder's ETag is the remembered one, no request at all. Otherwise open the folders whose ETag differs from memory (`Depth: 1`), in parallel. A full listing (`Depth: infinity`, or every folder if that is refused) on first use and when the last one is over 24 hours old.
- **A listing counts only if nothing changed while it was made:** afterwards the vault folder's ETag is asked again. If it differs, the changed folders are opened again, 3 times at most, then `busy`. Memory is updated only from a listing that counts.

- [ ] **Step 1: Write the tests** on the pretend server, counting requests in `log`:

| Test | Requests |
|---|---|
| nothing changed: `changeToken` | 1 |
| nothing changed: `changeToken`, `list` | 1 |
| one note changed two folders down: `changeToken`, `list` | 1 + 3 + 1 |
| a folder renamed, added, or removed | right listing; only changed folders opened |
| a new `NextcloudStorage` with the same memory | as cheap as the old one |

  And: a file moved from an unopened folder to an opened one while listing (the pretend server's `fault` hook makes the move) is found under its new name, and never missing; a server that changes during all 4 attempts gives `busy`; one folder failing makes `list` throw and leaves the memory as it was; a property test, that after any random changes a listing from memory equals a full one; folders that don't take part are never opened.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement. Step 4: Run** — PASS, and the contract still passes on all three servers.
- [ ] **Step 5: Commit** `feat: list only changed folders`

---

### Task 7: Big files

**Files:** Create `src/nextcloud/big-upload.ts`; modify `src/nextcloud/storage.ts`. Test: `tests/nextcloud/big-upload.test.ts`, `tests/server/big-upload.test.ts`

**Interfaces:** Produces `uploadInPieces(...)`, used by `write` for files over 10 MB, in pieces of 10 MB, one at a time. (`NextcloudStorage` takes `pieceSize` so tests can use small ones; the real server needs at least 5 MB.)

`MKCOL` an uploads folder with a random name, `PUT` pieces `00001`, `00002`…, then `MOVE` its `.file`, all with `Destination` and `OC-Total-Length`; the `MOVE` also with the condition, `X-OC-MTime` and `OC-Checksum`. Its reply has no ETag, so `PROPFIND` and compare the checksum, as in Task 5. If anything fails, delete the uploads folder and report the original error.

- [ ] **Step 1: Write the tests:** content, time and id come back right, new and replacing; a stale ETag gives `changed` and leaves the file alone; a new name that exists by now gives `changed`; a piece failing for good leaves no uploads folder; an edit by another device right after assembling gives `etag: ''`; exactly 10 MB goes in one piece.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement. Step 4: Run** — PASS, then `npm run test:server` with one 26 MB file — PASS.
- [ ] **Step 5: Commit** `feat: upload big files in pieces`

---

### Task 8: The Runner: several at once, and restored servers

**Files:** Create `src/run/pool.ts`; modify `src/run/sync.ts`, `src/plan/brakes.ts`, `src/core/types.ts`, `src/records/*`, `tests/sim/*`. Test: `tests/run/pool.test.ts`, `tests/run/sync.test.ts`

**Interfaces:**

```ts
// pool.ts
/** Runs `work` on each item, `atOnce` at a time. After a 'stop', starts nothing new and waits for what is under way. */
export function runPool<T>(items: T[], atOnce: number, work: (item: T) => Promise<'go-on' | 'stop'>): Promise<'finished' | 'stopped'>;
// SyncDeps gains `atOnce?: number` (default 4)
// RecordStore gains restoreMark(): Promise<string | null>; setRestoreMark(mark: string): Promise<void>  (clear() keeps it)
// serverReplaced(...) is also true when the remembered mark is not null and differs from the listing's
```

Order inside a round: moves one by one, then everything that isn't a removal in the pool, then removals in the pool.

- [ ] **Step 1: Write the tests.** Pool: never more than `atOnce`; a throw stops it and is rethrown once the others are done. Runner: 10 downloads run 4 at a time; removals start only when everything else has ended; `offline` in one stops the rest and keeps what is done; a restored server, where notes went back to older texts with their file ids intact, gets newer texts back merged instead of overwritten, and asks about files that only this device has; the first mark ever seen changes nothing.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement. Step 4: Run** — PASS.
- [ ] **Step 5: Extend the simulator.** Each history picks `atOnce` from 1 to 4. Tests replace `sha256` with a synchronous one (`vi.mock`), so that a failing history can be replayed. After a simulated crash, every operation and request still under way in that sync fails too. New step: the server is restored to an earlier state, with a new mark; words that no device had are no longer owed.
- [ ] **Step 6: Prove it can catch a bug:** let removals run in the same pool as everything else, or drop the mark check, and see it fail. Undo.
- [ ] **Step 7: Run** `npm test`, then `npm run sim` split over 4 processes — PASS.
- [ ] **Step 8: Commit** `feat: sync several files at once, and notice a restored server`

---

### Task 9: The simulator on real HTTP, and speed

**Files:** Create `tests/storage/histories.test.ts`, `tests/server/histories.test.ts`, `scripts/measure-server.ts`. Modify `tests/sim/history.ts` (the server becomes a parameter), `README.md`.

- [ ] **Step 1: Run histories through `NextcloudStorage`** on the pretend server, with its faults: 300 in `npm test`. Both promises hold. Then on the real server, without faults: 20 histories, each in its own folder inside the run's folder, still at most 4 requests at once.
- [ ] **Step 2: Fix what fails,** each with a named regression test.
- [ ] **Step 3: Write `scripts/measure-server.ts`.** It fills the test folder with 7,300 invented files in 640 folders (12 MB of notes), then prints requests and seconds for: a first full listing; nothing changed; one edited note; 50 edited notes; a new device downloading everything. It deletes the folder at the end.
- [ ] **Step 4: Run it once,** outside the hours of the server's backup. Expected: nothing changed is 1 request and under 1 second; one edited note is at most 5 requests, not counting the next minute's check. If a full listing takes over 10 seconds, compare `Depth: infinity` with opening every folder and keep the faster.
- [ ] **Step 5: Write the numbers into the design's "Targets"** and commit `test: histories and speed on a real nextcloud`

---

## Left for later steps

- Step 3: Nextcloud's browser login (Login Flow v2), and telling the login name from the user id; Obsidian's `requestUrl` as `Send`; removing folders that a sync emptied, here and on the server (Nextcloud can't delete a folder "only if still empty", so this needs care); the skip list, passed in as `takesPart`; and what step 1 left for it.
- Step 3 also: the skip list must be the same for local files and the server, or files would look deleted on one side; when it changes, forget the change token (`setToken(null)`). Run the daily full listing after a sync, not before. Let a sync be stopped when the plugin is unloaded. Pass `insist` for *Sync now*.
- Step 3 also: writing a local file must check and write in one go (Obsidian's `Vault.process` for notes). The simulator showed that a gap of an instant between the two is enough to lose typing once several files sync at once.
- Step 4: whether iPhones answer repeated requests from a cache.
- Later, if the numbers ask for it: downloading a whole folder as one archive on a new device, Nextcloud's bulk upload, and its push service instead of asking every minute.
