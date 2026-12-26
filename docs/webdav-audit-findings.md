# WebDAV / Nextcloud Audit Findings

Audit of `src/fsWebdav.ts` (forked from remotely-save v0.5.25) against upstream
GitHub issues and direct code inspection. Conducted April 2026.

Upstream issue tracker: <https://github.com/remotely-save/remotely-save/issues>

---

## P0 — Critical

### 1. No retry / exponential-backoff logic

**File:** `src/fsWebdav.ts` — all request methods (`walk`, `_writeFileFromRootFull`, `_readFileFromRoot`, etc.)

Every network call throws immediately on any error with no retry loop, no backoff,
and no distinction between transient failures (network blip, server overload) and
permanent ones (404, 401).

**Observed impact:** Upstream issue
[#1026](https://github.com/remotely-save/remotely-save/issues/1026) — "Error: Invalid
response: 429 Too Many Requests" — accumulated **106 comments** and was one of the most
reported issues. Nextcloud rate-limits frequent PROPFIND and PUT requests; without
backoff the plugin just aborts the entire sync run.

**Fix direction:** Wrap every client call in a helper that retries up to N times with
jittered exponential backoff, bailing out immediately on 4xx errors that are not 429.

---

### 2. `X-OC-Mtime` header missing from Nextcloud uploads

**File:** `src/fsWebdav.ts` line 786 (`_writeFileFromRootNextcloud`)

```typescript
// TODO: setting X-OC-Mtime
```

Also line 210 in `fromWebdavItemToEntity`:

```typescript
mtimeCli: mtimeSvr, // TODO: no universal way to set mtime in webdav
```

Without the `X-OC-Mtime` header on the final MOVE request, Nextcloud sets the
file's modification time to *now* (the upload time), not the original mtime of the
local file. The sync algorithm then sees every uploaded file as "newer on remote"
on the next run, causing spurious re-downloads or conflict decisions.

Nextcloud documents this header at:
<https://docs.nextcloud.com/server/latest/developer_manual/client_apis/WebDAV/basic.html>

**Fix direction:** Pass `X-OC-Mtime: <epoch-seconds>` in the MOVE request headers
inside `_writeFileFromRootNextcloud`, and also in `putFileContents` for
`_writeFileFromRootFull` when `isNextcloud` is true.

---

### 3. Special-character path encoding is fragile

**File:** `src/fsWebdav.ts` lines 216–222 (`tryEncodeURI`)

```typescript
const tryEncodeURI = (x: string) => {
  if (x.includes("%")) {
    // likely encoded before!
    return x;
  }
  return encodeURI(x);
};
```

The heuristic "contains `%` → already encoded" is wrong. A filename that literally
contains a `%` character (e.g. `50% done.md`) will never be encoded, producing an
invalid URL. Conversely, a freshly-decoded path that happens to contain `%25` will
be treated as already encoded and skipped.

**Related upstream issues:**
- [#1054](https://github.com/remotely-save/remotely-save/issues/1054) — single quote in filename breaks sync
- [#1070](https://github.com/remotely-save/remotely-save/issues/1070) — "URI malformed" error for WebDAV
- [#987](https://github.com/remotely-save/remotely-save/issues/987) — special characters in credentials cause 401

**Additionally:** `tryEncodeUsernamePassword` (line 228) uses the deprecated
`unescape()` function, which is non-standard and may be removed from future runtimes:

```typescript
return unescape(encodeURIComponent(x));
```

**Fix direction:** Track encoding state explicitly (store both raw and encoded forms),
replace `unescape` with `decodeURIComponent` where appropriate, and use
`encodeURIComponent` on individual path segments rather than `encodeURI` on the
whole path.

---

### 4. Chunked upload failure permanently disables chunking for the session

**File:** `src/fsWebdav.ts` lines 792–797 (`_writeFileFromRootNextcloud`)

```typescript
if (k.sizeRaw !== content.byteLength) {
  this.isNextcloud = false; // give up next time!
  const err = `unable to upload file ${key} by chunks to nextcloud`;
  console.error(err);
  throw Error(err);
}
```

A single failed chunked upload (e.g. due to a transient network error) sets
`this.isNextcloud = false` for the remainder of the sync session. All subsequent
large files fall back to single-PUT uploads, which may themselves fail for files
over the server's single-upload size limit.

**Fix direction:** Introduce a per-file retry counter for chunked uploads. Only
disable `isNextcloud` after N consecutive failures, or not at all — let the retry
logic in fix #1 handle transient errors.

---

## P1 — High Priority

### 5. `destUrl` double-encoding in Nextcloud chunked upload

**File:** `src/fsWebdav.ts` line 709 (`_writeFileFromRootNextcloud`)

```typescript
const destUrl = `${this.webdavConfig.address}/${encodeURI(key)}`;
```

`this.webdavConfig.address` is already run through `tryEncodeURI` in the constructor
(line 276). `key` is a path that may also be partially encoded depending on how it
arrived. Concatenating these and then calling `encodeURI` again on `key` can produce
double-encoded segments like `%2520` for a literal `%25`.

**Fix direction:** Normalise encoding at a single, well-defined point (constructor or
path-building helper) and never re-encode downstream.

---

### 6. No temp-folder cleanup on failed Nextcloud chunked upload

**File:** `src/fsWebdav.ts` — `_writeFileFromRootNextcloud`

If any chunk upload or the final MOVE fails, the temporary upload folder (e.g.
`/remote.php/dav/uploads/<user>/<filename>/`) is left on the server indefinitely.
Nextcloud does garbage-collect stale upload folders after 24 hours, but repeated
failures from a large vault can fill quota and cause confusing errors in the
Nextcloud web UI.

**Fix direction:** Wrap the chunked-upload body in a try/finally; in the finally
block attempt to delete the temp folder with `clientForUpload.deleteFile(tmpFolderName)`.

---

### 7. BFS walk hammers the server with unthrottled parallel requests

**File:** `src/fsWebdav.ts` lines 453–497 (`walk`)

```typescript
const CHUNK_SIZE = 10;
// ...
const r3 = await Promise.all(r); // 10 parallel PROPFIND requests
```

For a large vault (`depth = manual_1`) the BFS loop fires 10 simultaneous PROPFIND
requests per level with no delay between batches. This is the primary trigger for
Nextcloud 429 rate-limit responses (issue #1026 above).

**Fix direction:** Reduce `CHUNK_SIZE`, add a configurable inter-batch delay (even
100 ms is significant), or switch to a proper async concurrency limiter (e.g. `p-limit`).

---

### 8. Android creates vault folder with trailing space on Nextcloud

**File:** `src/fsWebdav.ts` line 277 (constructor)

```typescript
this.remoteBaseDir = this.webdavConfig.remoteBaseDir || vaultName || "";
```

`vaultName` comes from Obsidian's `app.vault.getName()`. On Android some Obsidian
builds append a trailing space to the vault name. The `remoteBaseDir` value is used
directly as a path segment without trimming.

**Observed impact:** Upstream issue
[#1103](https://github.com/remotely-save/remotely-save/issues/1103) — plugin creates
a folder with a trailing space on Nextcloud, then cannot find it on subsequent syncs.

**Fix direction:** `this.remoteBaseDir = (this.webdavConfig.remoteBaseDir || vaultName || "").trim()`

---

### 9. Multiple Content-Type values in request headers

**File:** `src/fsWebdav.ts` lines 50–51 (request patcher)

```typescript
const reqContentType =
  transformedHeaders["accept"] ?? transformedHeaders["content-type"];
// ...
contentType: reqContentType,
```

Obsidian's `requestUrl` also injects a `Content-Type` header from the `contentType`
field. When the webdav library already sets `Content-Type` in the headers object,
this produces two `Content-Type` values, which some servers reject.

**Observed impact:** Upstream issue
[#1110](https://github.com/remotely-save/remotely-save/issues/1110) — "Multiple
values in Content-Type Header in WebDAV Requests".

**Fix direction:** Delete `content-type` from `transformedHeaders` before passing it
alongside the `contentType` field, or use only one of the two injection paths.

---

## P2 — Medium Priority

### 10. iOS 401-with-trailing-slash hack not applied to Android

**File:** `src/fsWebdav.ts` lines 75–89 (request patcher)

```typescript
if (
  r.status === 401 &&
  Platform.isIosApp &&   // ← iOS only
  !options.url.endsWith("/") &&
  !options.url.endsWith(".md") &&
  options.method.toUpperCase() === "PROPFIND"
) {
```

The comment says "some webdav servers have mysterious behaviours" returning 401
instead of 404 for missing folders. This is not iOS-specific server behaviour;
the same servers exhibit it from Android. The guard should be
`Platform.isIosApp || Platform.isAndroidApp` (or removed entirely, since the
retry is harmless on desktop too).

---

### 11. Deprecated `unescape()` in credential encoding

**File:** `src/fsWebdav.ts` line 228 (`tryEncodeUsernamePassword`)

```typescript
return unescape(encodeURIComponent(x));
```

`unescape` is deprecated (ECMA-262 Annex B) and absent from strict-mode environments.
The intended effect (Latin-1 byte string from a UTF-8 percent-encoded sequence) should
use `decodeURIComponent` or a `TextEncoder`/`TextDecoder` approach instead.

---

### 12. Hardcoded 10 MB chunked-upload threshold and 5 MB chunk size

**File:** `src/fsWebdav.ts` lines 597–598, 748

```typescript
if (content.byteLength <= 10 * 1024 * 1024) { // hardcoded 10 MB
// ...
const sizePerChunk = 5 * 1024 * 1024; // 5 mb — hardcoded
```

Users on slow mobile connections benefit from smaller chunks (1–2 MB); users on fast
LAN connections to a self-hosted Nextcloud benefit from larger chunks or no chunking
at all. Neither value is configurable.

**Fix direction:** Expose both values as optional settings under the WebDAV advanced
panel, with the current values as defaults.

---

### 13. No Nextcloud App Password guidance for TOTP / 2FA setups

**Scope:** Settings UI / documentation

Users with Nextcloud 2FA enabled cannot use their account password directly; they
must generate a Nextcloud App Password. The settings panel provides no hint of this,
leading to confusing 401 errors with no actionable message.

**Fix direction:** Detect repeated 401 errors when `isNextcloud` is true and surface
a notice: "If you have two-factor authentication enabled, use a Nextcloud App Password
instead of your account password."

---

## Summary Table

| # | Priority | Area | Upstream Issue |
|---|----------|------|----------------|
| 1 | P0 | Retry / backoff | [#1026](https://github.com/remotely-save/remotely-save/issues/1026) |
| 2 | P0 | X-OC-Mtime header | — (code TODO) |
| 3 | P0 | Path encoding | [#1054](https://github.com/remotely-save/remotely-save/issues/1054), [#1070](https://github.com/remotely-save/remotely-save/issues/1070), [#987](https://github.com/remotely-save/remotely-save/issues/987) |
| 4 | P0 | Chunked upload disables itself | — (code logic) |
| 5 | P1 | destUrl double-encoding | — (code logic) |
| 6 | P1 | No temp-folder cleanup | — (code logic) |
| 7 | P1 | BFS walk rate limiting | [#1026](https://github.com/remotely-save/remotely-save/issues/1026) |
| 8 | P1 | Trailing space in vault name | [#1103](https://github.com/remotely-save/remotely-save/issues/1103) |
| 9 | P1 | Duplicate Content-Type | [#1110](https://github.com/remotely-save/remotely-save/issues/1110) |
| 10 | P2 | iOS-only 401 retry | — (code logic) |
| 11 | P2 | Deprecated `unescape()` | — (code quality) |
| 12 | P2 | Hardcoded chunk sizes | — (UX) |
| 13 | P2 | No 2FA / App Password hint | [#795](https://github.com/remotely-save/remotely-save/issues/795) |
