# Configuration

ProjectPulse has three user-facing plugin settings, a handful of environment variables, an optional price override file, three slash commands and a small CLI. There is no other configuration file.

## Plugin settings (`userConfig`)

Declared in `.claude-plugin/plugin.json` and edited through Claude Code's plugin settings.

| Field | Type | Default | Effect |
|---|---|---|---|
| `ttlSeconds` | number | `60` | How long cached data counts as fresh before an incremental refresh starts. The mod passes it to the server as `PROJECTPULSE_TTL_SECONDS` (only when greater than 0). |
| `idleMinutes` | number | `15` | The local server stops by itself after this many minutes without requests. Passed to the server as `PROJECTPULSE_IDLE_MINUTES` (only when greater than 0). |
| `showButtons` | boolean | `true` | Shows or hides the Projects / Usage / Stats row above the prompt. When off, the slash commands keep working. |

These values are applied when the mod launches a **new** server. If a server is already running, the buttons reuse it and the new values take effect only after it stops (idle shutdown or process exit).

## Environment variables

| Variable | Used by | Default | Meaning |
|---|---|---|---|
| `PROJECTPULSE_DATA_DIR` | CLI, server | unset | Directory where ProjectPulse keeps `server.json`, `cache/` and the optional `pricing.override.json`. Highest precedence. |
| `CLAUDE_PLUGIN_DATA` | CLI, server | set by Claude Code for plugins | Used when `PROJECTPULSE_DATA_DIR` is unset. The mod launches the CLI with the hook environment, which is how the server gets it. |
| (neither set) | CLI | `<os temp dir>/projectpulse-spike` | Last-resort fallback. A temp folder can be cleaned by the system, so set one of the two variables above for anything permanent. |
| `PROJECTPULSE_TTL_SECONDS` | CLI | `60` | Cache freshness window. A non-numeric or zero value falls back to `60`. |
| `PROJECTPULSE_IDLE_MINUTES` | `serve` | `15` | Server idle shutdown. A non-numeric or zero value falls back to `15`. |
| `CLAUDE_CONFIG_DIR` | CLI, engine, doctor | `~/.claude` | Claude Code configuration root. Transcripts are read from `<dir>/projects`; `doctor` reads plugin state from `<dir>/plugins/installed_plugins.json` and `<dir>/settings.json`. |

The data directory resolution order is therefore: `PROJECTPULSE_DATA_DIR`, then `CLAUDE_PLUGIN_DATA`, then the temp-folder fallback.

## Price override file

Location: **`<data dir>/pricing.override.json`** (the data directory resolved as above). The file is optional; a missing file is not an error. Format:

```json
{
  "models": [
    {
      "match": "claude-example-1",
      "matchType": "prefix",
      "price": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite5m": 3.75,
        "cacheWrite1h": 6
      },
      "provenance": "where this price came from"
    }
  ]
}
```

Prices are USD per million tokens. Entries replace bundled entries with the same `match`; invalid entries are skipped and reported as price table issues. The full schema, including `webSearchPerRequest` and the per-request `longContext` tier, and the merge rules are in [`PRICING.md`](PRICING.md).

Note: the maintainer script `scripts/verify-pricing.mjs` looks for the override in `<CLAUDE_CONFIG_DIR or ~/.claude>/pricing.override.json`, which differs from the engine's location. The engine location above is the one the dashboard uses.

## Slash commands

Registered by the mod at session start; they run inside the mod and cost no model tokens.

| Command | Effect |
|---|---|
| `/projectpulse-projects` | Opens the Projects dashboard (`#/projects`). |
| `/projectpulse-usage` | Opens the Usage dashboard (`#/usage`). |
| `/projectpulse-stats` | Opens the Stats dashboard (`#/stats`). |

Each one starts the server if needed (`serve --detach --no-open --route <route>`), then opens the returned loopback URL with the system opener (`cmd /c start`, `open` or `xdg-open`). The mod only opens URLs of the form `http://127.0.0.1:<port>/...`; anything else is refused.

## CLI

Run from the plugin folder: `node src/cli.mjs <command> [flags]`.

| Command | Flags | Behaviour |
|---|---|---|
| `serve` | `--route <projects\|usage\|stats>` (default `projects`), `--port <0-65535>` (default `0`, a random free port), `--detach`, `--no-open` | Starts the loopback server, or reuses a live one found through `server.json` and `/api/health`. Prints one JSON line `{"url":"http://127.0.0.1:<port>/?t=<token>#/<route>"}` and opens the browser unless `--no-open`. With `--detach` the CLI relaunches itself as a detached process, waits up to 5 s for it to publish `server.json`, prints the URL and exits; without it the process stays in the foreground until idle shutdown or `SIGINT`/`SIGTERM`. An invalid `--port` exits with code 2. |
| `refresh` | none | Runs one incremental refresh and prints a single JSON line with `command`, `cache`, `updatedAt`, `records` (events, sessions, handoffs, activities, projects), `errors` and `refresh.state`. Aggregates only: no paths or content. |
| `rebuild` | none | Same as `refresh`, but drops the cache first and reprocesses every transcript that still exists. |
| `doctor` | `--json` | Reports Auto Handoff, Node and platform. Without `--json`: one line `auto-handoff: <state> (<note>) \| node <version> ok \| <platform>`. With `--json`: the full object. |

Any other command prints a usage line and exits with code 2. Unexpected errors print `error: <message>` and exit with code 1. Note that `refresh` and `rebuild` exit 0 even if the run failed; check `refresh.state` in the output.

The same actions are available from the dashboard through `POST /api/refresh` and `POST /api/rebuild` (see [`API.md`](API.md)).

## Not configurable today

These are engine options with fixed defaults in the CLI; no setting or flag exposes them: the handoff directories (`docs/handoffs`), keeping history of vanished transcript files (`keepMissing: true`), the scan concurrency (4) and the lock wait (120 s).
