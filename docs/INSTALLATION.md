# Installation

## Requirements

- **Claude Code 2.1.323 or newer** with mods enabled (the default). The buttons use the mod `AbovePrompt` slot; the slash commands use the mod command API.
- **Node.js 20 or newer** on your `PATH`. The server and CLI are plain Node with no npm dependencies and no build step. CI runs on Node 20 and 22 on Linux, macOS and Windows.
- **Auto Handoff `^0.1.0`**, declared as a plugin dependency (plugin id `auto-handoff@auto-handoff`). ProjectPulse reads the handoff files it writes (`docs/handoffs/*.md`).
- Any of Windows, macOS or Linux. Day-to-day development happens on Windows 11.

## Install from source

```bash
git clone <repository-url> Claude-ProjectPulse
claude --plugin-dir ./Claude-ProjectPulse
```

`--plugin-dir` loads the plugin for that session only. The three buttons (Projects, Usage, Stats) appear above the prompt, and the slash commands `/projectpulse-projects`, `/projectpulse-usage` and `/projectpulse-stats` are registered when the session starts.

Without a marketplace install, Claude Code does not resolve the Auto Handoff dependency for you. Install it first (see below).

### Auto Handoff dependency

Auto Handoff is published in its own marketplace, so it is a cross-marketplace dependency:

```
/plugin marketplace add obie/auto-handoff
/plugin install auto-handoff@auto-handoff
```

ProjectPulse declares it in `.claude-plugin/plugin.json`:

```json
"dependencies": [{ "name": "auto-handoff", "version": "^0.1.0", "marketplace": "auto-handoff" }]
```

and allows it in `.claude-plugin/marketplace.json`:

```json
"allowCrossMarketplaceDependenciesOn": ["auto-handoff"]
```

That allowlist is what lets Claude Code install the dependency automatically when ProjectPulse is installed from the ProjectPulse marketplace. It is read from the marketplace that distributes the plugin, so it has no effect on a `--plugin-dir` run.

### What happens when the dependency is missing or disabled

- **Documented Claude Code behaviour:** a plugin whose dependency is missing or disabled is itself disabled. The reason appears in `/plugin` and in `claude plugin list --json`. Because the mod does not load, no buttons or slash commands appear. This was taken from the Claude Code documentation and has **not** been verified live by uninstalling Auto Handoff.
- **If ProjectPulse itself is running** (for example the server was started earlier, or you use the CLI directly) and Auto Handoff is absent, the dashboard still works from the transcripts: usage and cost come from Claude Code logs, not from Auto Handoff. Handoff timelines and per-handoff attribution are empty for projects that have no `docs/handoffs` files.
- `node src/cli.mjs doctor` reports the dependency state. The possible values are `ok`, `missing`, `disabled`, `version_mismatch` (installed version outside `^0.1.0`) and `unknown` (state could not be read). The same result is returned by the server in `/api/health` and `/api/status` (without the install path).

## Install from a marketplace

ProjectPulse is **not published to a marketplace yet** (planned). Once it is, the flow will be the usual:

```
/plugin marketplace add <owner>/Claude-ProjectPulse
/plugin install projectpulse@projectpulse
```

The marketplace manifest is already in the repository (`.claude-plugin/marketplace.json`, marketplace name `projectpulse`, one plugin `projectpulse` with source `./`). Run `claude plugin validate .` to check both manifests.

## Update

- Marketplace install: `/plugin update projectpulse`.
- Source install: pull the repository and restart Claude Code. A running dashboard server keeps the old code until it stops by itself (15 idle minutes) or you stop the process.
- The cache has a `schemaVersion`. If a future release changes it, the old cache reads as empty and is rebuilt automatically from the transcripts that still exist.

## Uninstall

```
claude plugin uninstall projectpulse --keep-data
```

Without `--keep-data`, Claude Code deletes the plugin data directory (`${CLAUDE_PLUGIN_DATA}`) when the last scope is removed, and that directory holds the ProjectPulse cache and `server.json`. Your handoffs, Claude Code files and other plugins are never touched.

**Why keep the data:** Claude Code deletes old transcripts (`cleanupPeriodDays`, default 30). The cache can contain usage history whose transcripts no longer exist; deleting the cache loses it for good. See [`CACHE.md`](CACHE.md) and [`DATA-SOURCES.md`](DATA-SOURCES.md).

## Troubleshooting

Start with:

```bash
node src/cli.mjs doctor --json
```

Output shape: `{ autoHandoff: { state, source, version?, installPath?, note }, node: { version, ok }, platform }`. `source` is `cli` when `claude plugin list --json` answered, or `file` when the fallback read `installed_plugins.json` and `settings.json` under the Claude configuration directory.

| Symptom | Likely cause and fix |
|---|---|
| No buttons above the prompt | Plugin not loaded or disabled: check `/plugin` and `claude plugin list`. The dependency may be missing or disabled. Check that the user setting `showButtons` is not off (slash commands still work when it is). Claude Code must be 2.1.323 or newer. |
| Button click does nothing or shows "could not open" | `node` is not on the `PATH` of the Claude Code process, or the server did not start within 15 s. Run `node src/cli.mjs serve --detach --no-open` from the plugin folder and read the output. |
| Browser opens but shows `401 unauthorized` | The page was opened without the one-time token (for example a bookmarked URL from an old server). Use a button or `serve` again to get a fresh `?t=` URL. |
| Browser shows `421 bad host` or `403 bad origin` | You reached the server through another host name or from another page. Use the printed `http://127.0.0.1:<port>/` URL. |
| `doctor` says `unknown` | Neither `claude plugin list --json` nor the files fallback could be read. Run `claude` once, check `CLAUDE_CONFIG_DIR`, and confirm that `claude` is on the `PATH`. |
| `doctor` says `version_mismatch` | Installed Auto Handoff is outside `^0.1.0`. Install a compatible version. |
| Dashboard is empty | The cache is empty or the first refresh is still running (the status bar shows progress). `node src/cli.mjs refresh` runs one pass and prints counts. Check `CLAUDE_CONFIG_DIR` if you use a non-default Claude Code directory. |
| Costs show as unknown for a model | The bundled price table has no entry for it. Add one in `pricing.override.json` (see [`PRICING.md`](PRICING.md)). |
| Numbers look stale or wrong after a failed run | `node src/cli.mjs rebuild` drops the cache and reprocesses every transcript that still exists. This cannot recover history whose transcripts were already deleted. |
| Data directory is a temp folder | `PROJECTPULSE_DATA_DIR` and `CLAUDE_PLUGIN_DATA` are both unset, so the CLI falls back to the OS temp folder (`projectpulse-spike`). Set `PROJECTPULSE_DATA_DIR` for a permanent location. |

Behaviour inside a real interactive Claude Code session (button placement next to other mods, browser launch from a detached server) was still being validated when this document was written; see the notes in the README.
