# Remotely Serve v1: design

Status: approved 2026-12-26. Steps 1 and 2 of the order of work are built. The behaviour below includes what building it taught.

## Intent

Remotely Save is an Obsidian plugin that keeps a vault in step across devices through your own storage. It has had no commits since November 2024. Remotely Serve carries it on: **faster, more robust, and with smarter sync logic**, for Nextcloud first, with room for other storage later.

"Smarter" is defined by Remotely Save's 213 open tickets. The ones that shape this design:

| Complaint | Tickets |
|---|---|
| A "newer" version silently wipes the other, including daily notes at startup | #1063, #1049 |
| Deleted files come back; renames make duplicates | #985, #999, #1127 |
| Slow, worst on iPhone | #1149, #393 |
| "Too many requests" and "service unavailable" abort the whole sync | #1028, #997 |
| All-or-nothing sync of Obsidian settings | #1022, #1134 |
| Fails without a usable reason; login failures after 2FA | #883, #795 |
| Odd filenames and passwords break it | #1054, #1070, #987, #1038 |

The reference vault it must handle: about 7,300 files, 1.2 GB, of which about 6,400 are notes totalling 11 MB. Over 100 filenames contain `%`, `'`, `#`, `&` or `+`. 10 files are over 10 MB, the largest 26 MB. Devices: Linux (Flatpak), macOS and iPhone. Server: a self-hosted Nextcloud 35.

## Goals

1. **No edit is ever lost silently.** Any text a person typed is still in the note, or in a kept copy, after any sequence of syncs, crashes and offline edits.
2. **Fast.** Checking when nothing has changed costs one small request. Syncing one edited note takes a few requests, never a full listing.
3. **Clear when it fails.** Every failure says what happened and what to do, and stays visible until it is resolved.
4. **Chosen settings sync.** Pick which Obsidian settings travel between devices.
5. **Drop-in.** Uses the same readable folder on Nextcloud that Remotely Save uses now.
6. **Room for other storage.** Nextcloud specifics stay behind one interface.

## Non-goals for v1

- S3, Dropbox, OneDrive, Google Drive and plain WebDAV servers. The interface allows them; each gets its own design.
- End-to-end encryption (not in use today).
- Live co-editing.
- Listing in Obsidian's plugin directory. Obsidian has a policy on forks to check first.
- Remotely Save's PRO features, accounts or payments.

## Anti-goals (failure even if it works)

- Scrambled or renamed files on the server. Notes must stay readable in Nextcloud and to other tools.
- Mass deletion because a listing was incomplete.
- Downloading code at runtime, or contacting any server but the user's own.
- A pile of leftover conflict files. The reference vault still has dozens from earlier sync tools.
- A settings page that needs a manual.

## Approaches considered

1. **Sync Engine (MIT) plus our own add-on modules.** Least work. Depends on one author, and on modules downloaded from their site. This was Claude's recommendation.
2. **Fork Sync Engine.** Self-contained, but must chase a project that changes weekly.
3. **Carry on with Remotely Serve, learning from Sync Engine. Chosen.** Full control and the most work.

## Where the code comes from

- **From Remotely Save, Apache-2.0 `src/` only:** the plugin shell, settings-page pieces, WebDAV details, translations. The sync engine in `src/sync.ts` at v0.5.5 (commit `adacda7`) is open, and is the reference for existing behaviour.
- **Nothing from `pro/`, at any version.** Its PolyForm Strict license forbids changes and distribution. The current engine and the merge code live there.
- **From Sync Engine, MIT, with credit:** the ideas, and code where useful, for the adaptive rate limiter, retries, move detection, and word-level three-way merge.
- **Community fixes that touch only `src/`** (#1177's WebDAV part, #1210, #1211, #1212): used for their ideas and test cases.
- A `NOTICE` file records what came from where.
- **Fresh repository history,** because the earlier fork contained `pro/` throughout. Name and plugin id stay `remotely-serve`, so it can be installed beside Remotely Save.
- **Where it lives:** `zaroganos/remotely-serve` on GitHub, started fresh and holding only Apache- and MIT-licensed code. The earlier fork is no longer public.
- **How it reaches devices:** GitHub releases, installed and updated on every device, iPhone included, through the BRAT plugin. The first release comes with step 3.

## How it behaves

### Deciding what changed

Each device keeps a **record** per file from its last successful sync: local size, modified time and content hash; server ETag, file id and size; and, for text files, the text itself (11 MB for this vault).

A file has "changed here" if its size or time differ from the record *and* its hash does too. It has "changed on the server" if its ETag differs. Clocks and "which is newer" never decide who wins for notes.

- **Quick check:** ask for the ETag of the vault's top folder. Nextcloud updates it whenever anything inside changes. If it matches and nothing changed here, the sync is done.
- **Otherwise** go down only into folders whose ETag changed.
- **Its own unfinished work:** before an upload, the device notes what it sends and what it had; before writing or moving a file here, it notes what is coming. If a reply is lost or the app dies in between, the next sync recognises its own work instead of taking it for someone else's edit.
- **Full listing** on first use, and once a day as a cross-check. After an interrupted sync, going into changed folders is enough: what is remembered about a folder is only what the server said about it.
- **A listing counts only if nothing changed on the server while it was made.** Otherwise a file being moved between two folders could be missed in both, and look deleted.

### Which files take part

Same as Remotely Save today: names starting with `.` or `_` are skipped (the vault's `_obsidian/` and `_trash/` leftovers stay out), except the Obsidian settings chosen below. The skip list is visible and editable in the advanced settings. Files over 50 MB are skipped, with a notice. Empty folders are left alone on both sides; a folder that a sync empties is removed.

### Changed in one place

Upload or download it. Uploads carry the original modified time and a checksum. They also say "only if the server still has the version I last saw" (`If-Match`; `If-None-Match: *` for new files). If the server refuses, the file is planned again as changed in both places.

### Changed in both places

Text files (`.md`, `.txt`):

1. Same content: just record it.
2. Different parts changed: merge using the recorded text as the common ancestor. Lines that both sides *added* at the same spot are both kept, the server's first, without marks.
3. The same lines changed: keep **both** versions inside the note, one after the other, marked with the time and where it came from: the name of the device doing the merge ("On Laptop"), and "On another device" for the other. The note travels, so "this device" would be wrong everywhere else, and Nextcloud doesn't record which device uploaded a file. No extra file. A notice links to the note. A third version joins the same block, so blocks never nest.
4. No recorded ancestor (the daily-note case, where two devices each create today's note), tried in this order:
   - **An untouched new note always gives way.** If this device just created the file and nothing was typed in it, or its text equals the daily-note template, the server's version replaces it. The same applies the other way round.
   - **The fuller note wins** if it contains every line of the other in order. A line counts as contained if the other has the same line, the same line ticked, or, when it is an empty bullet, checkbox or heading, that line filled in. So `- [ ]` is contained in `- [x] call bank`, but `- [x] call bank` is not contained in `- [ ] call bank`: a tick is an edit too.
   - Otherwise merge around the lines they share, as in 3.

   Measured on 271 real daily notes made from one template: exact line matching recognised the blank template in 16 of them, this rule in 262. The untouched-note rule comes first and covers the rest.

**Structure stays valid.** Properties at the top of a note are merged one by one; if both sides changed the same property, the server's value stays and the other goes into the clash block below the properties. Tables and code blocks count as one unit: a clash inside one puts the other version of the whole block after it.

`.canvas` and `.base` files, and everything else that isn't text: keep the version changed last under its name, and save the other beside it as `name (conflict 2026-12-26 14.39).ext`, using the saved version's own time.

Edited on one side, deleted on the other: the edit wins and the file comes back, with a notice.

### Deletes and renames

- A delete is sent only if the record shows both sides had the file and the other side hasn't changed since. A failed delete stays an error and is retried. It never counts as done.
- Files deleted by a sync go to Obsidian's or the system's trash, following the user's Obsidian setting.
- Renames are recognised from Obsidian's own rename events here, and from Nextcloud's file ids on the server. They are sent as moves, so the server keeps its version history.

### Safety brakes

Sync stops and asks, showing the list, when:

- it would delete more than 20 files or 5% of the vault, whichever is smaller, on either side (up to 3 files never asks);
- the server folder is missing or empty while the record says it had files;
- this device's record is missing or belongs to another vault, and files here don't exist on the server (they may have been deleted elsewhere).

The held files wait; everything else keeps syncing. A file stays held until its answer has been carried out, or until it is on both sides or on neither. Fewer files being left doesn't release them, and an answer that was interrupted is asked again for the rest. The question appears once, then stays in the status bar and under Recent activity until answered. It is not asked again every minute.

| Question | Choices |
|---|---|
| Large delete | *Delete them* · *Bring them back* · *Not now* |
| Server folder missing or empty | *Try again* · *Upload this vault* · *Turn sync off* |
| Files only on this device, no record | *Upload them* · *Move them to trash* · *Not now*, for all or file by file |

If not one recorded file is on the server any more, the server folder was replaced, for example refilled by another device after a loss. The records are dropped then, so files merge instead of older ones replacing newer ones, and files only on this device raise the third question.

The third question is expected once when a device is first set up, if it has any files the server lacks.

If any part of a listing fails, nothing is planned from it.

Before a sync overwrites a local file:

- It checks the file hasn't changed since it was read. If it has, the file is planned again.
- It saves the old version in a local safety store, kept for 30 days. A command, "Restore an earlier version", lists them.

A note being typed in is left alone until there has been no typing for 5 seconds.

### When it syncs

Shortly after startup, on returning to Obsidian, 5 seconds after an edit settles, and every minute while open (normally the one-request check). Commands: *Sync now*, *Sync this note*, *Show recent activity*. iPhone apps can't sync in the background, so returning to the app is the trigger that matters there.

### Network trouble

- Temporary errors (429, 500, 502, 503, 504, dropped connections) are retried up to 4 times with growing waits, following the server's `Retry-After`.
- Requests are limited to a few at once, and slow down by themselves after a 429. When the server asks for a wait, everything waits. When it keeps failing, it is left alone for a minute.
- After a refused sign-in nothing more is sent, so the server doesn't block the address.
- A transfer gets time for its size, down to 50 KB per second. Files over 1 MB go one at a time.
- Only answers that are certainly Nextcloud's count. A network that wants people to sign in first may answer "OK" to anything.
- A file that the server refuses, has no room for, or that never gets through is left alone for a while, longer each time, and stays reported. It is tried at once when it changes, and on *Sync now*.
- One failing file doesn't stop the others. Finished files are recorded as they finish, so an interrupted sync carries on.
- Files over 10 MB upload in pieces, and leftover pieces are removed on failure.

### Logging in

A **Connect to Nextcloud** button opens the browser for Nextcloud's own login, including 2FA, and receives an app password for that device. Nobody types a password. It is stored in Obsidian's keychain, not in the settings file. If the server later refuses it, the message says so and offers **Reconnect**. Entering an app password by hand stays possible.

### Syncing Obsidian settings

Off by default. A short list of switches, set per device: appearance (themes, CSS snippets), hotkeys, core settings (including daily notes and templates), and community plugins, with a pick-list.

For each picked plugin, the plugin itself, its settings and its on/off state all travel, so a new device ends up with working plugins rather than settings for plugins it lacks. Desktop-only plugins are not switched on for phones. A plugin's settings may contain API keys; the pick-list says so, and flags plugins whose settings look like they hold one.

Turning a switch on asks which side to start from: *this device's settings* or *the server's*. After that, the last change wins.

Never synced: window layout (`workspace*.json`), this plugin's own folder, and Remotely Save's folder, which holds a password. Settings files are never merged: the last change wins, and the old one goes to the safety store.

### What you see

    status bar:   ✓ synced 14:39      ↻ 3 of 12      ⚠ sign in again

    Recent activity
      14:39  ↓ Me/Daily notes/2026-12-25.md     merged with another device
      14:39  ↑ People/Ada Lovelace.md
      14:21  ⚠ Projects/plan.md                 same line edited elsewhere, both kept

Settings fit on one page: connection, server folder, when to sync, settings to sync, and an advanced section.

## Parts

| Part | Job | Depends on |
|---|---|---|
| Storage | list, read, write-if-unchanged, move, delete, "has anything changed?" | HTTP |
| Nextcloud storage | the only part that knows Nextcloud | HTTP |
| HTTP | retries, rate limiting, and turning failures into named errors | Obsidian `requestUrl` |
| Local files | read, guarded write, trash, safety store, rename events | Obsidian vault |
| Records | this device's memory of the last sync | IndexedDB |
| Planner | two listings plus records in, list of actions out. Pure: no network, disk or clock | nothing |
| Merge | three texts in, one text and a "clash" flag out. Pure | nothing |
| Runner | carries out the plan, records each result | all of the above |
| Interface | settings, status, activity, notices | Runner |

Planner and Merge being pure is what makes goal 1 testable.

## Moving over from Remotely Save

1. Install beside Remotely Save. Remotely Serve refuses to sync while Remotely Save's automatic sync is on in the same vault, and says so.
2. Server address and folder are read from Remotely Save's settings. The password is not: use Connect.
3. The first sync has no records, so it never deletes by itself; see the third question above. Same size and same content is recorded as in step. Notes are always compared by content (11 MB). Other files of equal size are compared by content too, in the background; until then they are marked "unverified" and are not overwritten.
4. Devices can switch one at a time. A device still on Remotely Save keeps its old overwrite behaviour, so the switch should be short.

## Testing

- **Simulator:** several pretend devices and a pretend server make random edits, renames, deletes, crashes, clock errors and failed requests, thousands of runs per build. After each run: every typed line still exists somewhere, and all devices end up identical. When only one person edits, everyone ends up with exactly their files, so removed text stays removed and nothing is doubled.
- **Planner and Merge:** a test per row of the behaviour above, plus one per ticket in the table. Merge is also run over copies of the vault's real daily notes, paired with the template and with each other.
- **Real server tests** against a real Nextcloud 35, with an account made for the tests and nothing else in it, never the vault's own server: odd filenames, pieces, `If-Match` refusals, and simulator histories. What could disturb a server in use (a revoked password, 429 and 503, a restored backup) runs against a pretend Nextcloud on this PC.
- **Trial:** two copies of the vault on this PC, then the iPhone, all using a separate Nextcloud folder. The real vault stays on Remotely Save.
- **Switch the real vault** after two weeks of trial use with no lost text and no unexplained error, and after a full backup.

## Targets, to be measured in the trial

- Nothing changed: 1 request, under 1 second on the home network.
- One edited note: at most 5 requests, on the server within 10 seconds of the last keystroke.
- iPhone, a few changes waiting: up to date within 5 seconds of opening Obsidian.
- Added startup time: under 100 ms on this PC.

Measured in step 2 with 7,300 files on a real Nextcloud 35 behind a proxy, with a virus scanner, over a home network, four requests at once:

| | Requests | Seconds |
|---|---|---|
| Nothing changed | 1 | 0.2 |
| One edited note | 2, and 6 for the check a minute later | 1.0 and 0.9 |
| 50 edited notes | 51 | 7.8 |
| Listing everything, in one request | 3 | 7 |
| Listing everything, folder by folder | 854 | 47 |
| Downloading, per 100 notes | 100 | 5.5 |
| Uploading, per 100 new notes | 130 | 17 |

So a new device needs about 7 minutes for 7,300 files. If that is too slow in practice, Nextcloud can send a folder as one archive.

## Order of work

1. Planner, Merge, Records and the simulator.
2. HTTP and Nextcloud storage, against the test account.
3. The plugin on desktop: connecting, syncing, status, safety brakes. Trial starts.
4. iPhone and settings sync.
5. Switch the real vault.

## Left to the builder

Libraries, file layout, build tooling, exact wording and icons, IndexedDB layout, the concurrency number, and merge granularity, as long as the behaviour above holds. Minimum Obsidian version: 1.15, which the PC runs.

## Known limits

- A server restored from a backup keeps its file ids, so it is noticed only if the admin then runs Nextcloud's `maintenance:data-fingerprint`, as its manual asks. Without it, the restored files look like newer versions, and the versions they replace go to the safety store.
- Folders whose names differ only in case aren't noticed yet on a Mac or iPhone. No text is lost, but their files end up under one spelling. To be settled in step 3.
- Files changed directly on the server's disk, bypassing Nextcloud, aren't noticed until Nextcloud rescans. That is true of every Nextcloud client.
- Edits on an iPhone reach the server only while Obsidian is open there.
