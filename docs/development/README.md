# Developing DSH CoBot

[Project overview](../../README.en.md) · [简体中文](./README.zh-CN.md)

## Build and test

Use Node.js 22.18 or later. From the repository root, run the following commands.

```sh
npm ci
npm test
```

`npm test` rebuilds `dist/` and runs the local tests. Edit the browser components in `client/` and keep both dictionaries in `locale/` in sync. The build bundles them into a single script for DSH.

- `src/files.ts` owns Markdown files, snapshot recovery and erasure. `src/state.ts` stores local settings and progress.
- `src/pipeline.ts` processes conversations and updates summaries. `src/jobs.ts` tracks retries and `src/material.ts` prepares bounded inputs by provider.
- `src/memory-tools.ts` and `src/conversation-search.ts` enforce the current scope when reading. Continue a search with `nextOffset` even if the current page is empty.
- `src/cobot*.ts` connects CoBot to the host scheduler and project sessions. `src/ui.ts` serves the authenticated settings and chat requests.
- `client/index.js` registers the **CoBot** sidebar panel and the separate **CoBot assistant** chat. `client/library.js` renders the folder tree, file details and chat memory preview. Receipts open the same file details. `client/settings.js` renders the shared settings page. `client/chat.js` renders the CoBot chat.

## Verify with DSH

CoBot supports DSH `^0.3.0-rc.4` and the 0.4 prereleases listed under `engines.dsh` in [package.json](../../package.json). CI tests plugin installation, sessions, connectors and Git worktrees on `0.3.0-rc.4`, `0.4.0-rc.2` and npm's `latest`. The [standalone CLI for DSH 0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/apps/cli/package.json) requires Node.js `^24.22.3 || >=26.13.1`. DSH Desktop includes its own runtime.

These checks run in disposable profiles with a scripted model. They test integration and permissions. Evaluating the quality of model decisions requires separate [benchmarks](../benchmark.zh-CN.md).

```sh
npm run build
npm run verify:dsh
npm run verify:dsh -- --skills
npm run verify:cobot
npm run verify:cobot -- --ptc
npm run verify:cobot -- --connectors
npm run verify:cobot -- --followup
npm run verify:cobot -- --context
npm run verify:cobot -- --compression
npm run verify:cobot -- --worktrees
npm run verify:install
npm run verify:web
npm run verify:desktop
```

- The headless checks cover memory injection, cross-project isolation, private turns and erasure. The installation check also installs and removes the tarball.
- `--followup` compares estimated input for routine checks with full history, previews and an explicit lookup. It checks tool declarations, compaction during a tool loop, foreground recovery, revocation and event replay in a temporary workspace.
- `--skills` exercises approval, native loading, project isolation, manual invocation and disabling. It also reports estimated input tokens for each scenario.
- `--worktrees` exercises the DSH Team task board in an assigned session, prevention of conflicting branch creation, concurrent DSH writes, local edit preservation, follow-up, reports, dependencies, integration, stale inputs, confirmed merge, snapshots, cleanup and revocation in a temporary repository. It covers review when tests don’t apply and blocks a merge if required tests are missing. The Web check requests joint verification in the original chat, checks that failed verification blocks a merge and confirms a separate change after review.
- The default CoBot check exercises delegation, Goals, schedules and workspace revocation. The `--ptc` check enables PTC on the host and verifies that CoBot can use its native task tool without access to `run_code`.
- `--connectors` runs the shared DSH heartbeat with offline Feishu and GitHub CLI fixtures. It checks that enabling both apps adds no schedules, verifies reads and notification deduplication, and confirms that revoking access hides prior findings and preserves manual checks. It also verifies that a proposed issue closure runs only once, after confirmation in chat. An additional tick with no model tools verifies automatic discovery, the exact approved workflow run, its notification and the absence of duplicate writes.
- The Web and macOS desktop checks use a temporary profile to test the folder tree, chat memory preview, edits and restores, search and source navigation, discarding suggestions and forgetting records. They also cover project scope, workspace grants, advanced settings, steering a running conversation and silent heartbeat delivery. They use the installed macOS app by default. For standalone CLI and Web testing set `DSH_CLI` and `DSH_INSTALL_DIR` to the executable and package directory. Set `CHROME_BIN` to a Chrome executable for Web.
- Receipt tests cover regular chats and CoBot. They check that automatic context stays silent, lookups are deduplicated, explicit saves and corrections link to their notes and forgotten entries disappear.
- Append `-- /path/to/plugin.tgz` to the installation, Web or desktop command to reuse an archive. Set `DSH_COBOT_UI_SCREENSHOTS` to a directory to save screenshots and `DSH_COBOT_SETTINGS_DEMO=zh` for Chinese UI checks.

## Package

Run `npm pack` to rebuild and package the plugin. Test with a disposable profile before installing in a working profile. Keep private memory directories and conversation logs out of fixtures. The release workflow verifies the packed archive before publishing it.
