# Remotely Serve

An Obsidian plugin that keeps your vault in step across devices through your own Nextcloud. It carries on from [Remotely Save](https://github.com/remotely-save/remotely-save), which has had no commits since November 2024.

**Status: early development. There is nothing to install yet.**

What it aims for:

- **No lost edits.** Changes made on two devices are merged. If they clash, both versions are kept.
- **Fast.** When nothing has changed, a check costs one small request.
- **Clear errors.** Every failure says what happened and what to do.
- **Your choice of settings.** Pick which Obsidian settings and plugins travel between devices.

Nextcloud comes first. Other storage may follow.

- [Design](docs/superpowers/specs/2026-12-25-remotely-serve-v1-design.md)
- [What was wrong with WebDAV sync in Remotely Save 0.5.25](docs/webdav-audit-findings.md)

## Development

The sync logic and the Nextcloud part are written and tested; the Obsidian part is not there yet.

- `npm test` runs everything, including 2,000 random histories in the simulator (`npm run sim` runs 50,000).
- `npm run test:server` runs against a real Nextcloud, with an account made for it. It is skipped unless `~/.config/remotely-serve/test-server.json` holds `url`, `user` (starting with `remotely-serve-test`) and `password` (an app password), readable by you only. `node scripts/measure-server.ts` measures speed there.
- `node scripts/check-real-notes.ts <vault> <daily-notes folder> <template file>` tries the merging on a real vault. It only reads, and prints only counts.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
