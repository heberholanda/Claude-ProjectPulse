# ProjectPulse

**A local-first dashboard for AI-agent projects: timeline, token usage and cost, built from the files Claude Code already writes on your machine.**

ProjectPulse is a [Claude Code](https://code.claude.com) plugin. It adds three buttons — **Projects**, **Usage** and **Stats** — above the prompt. Each one opens a dashboard in your browser, served only on `127.0.0.1`.

> **Status: 0.1.0 (first release).** The data engine, the incremental cache, the local server and the dashboard (Projects, Usage, Stats) are implemented and covered by automated tests, and CI passes on Linux, Windows and macOS. The buttons were validated in a real interactive Claude Code session on Windows; macOS and Linux are covered by CI only. The numbers are only as good as the caveats listed under [Accuracy and limits](#accuracy-and-limits).

## Why

Claude Code scatters useful information across handoff notes, session transcripts and logs. ProjectPulse turns it into one place where you can answer:

- **What happened in this project, and when?** A timeline built from your [Auto Handoff](https://github.com/obie/auto-handoff) notes, where one handoff becomes several activity cards (decisions, pending work, blockers, tests, deployments…).
- **How many tokens did I use, on which models, and what would it cost at API prices?** Input, output, cache read and cache write, per day, project, model, agent and session.
- **Which work cost what?** Consumption attributed to each handoff, with an explicit confidence level.

It is **not** a productivity or code-quality meter. Tokens, handoffs and activities measure activity and resource use, not the quality of the work.

## How it works

```
 Auto Handoff (Markdown)        Claude Code (JSONL transcripts)
        │                                   │
        ▼                                   ▼
  MemoryProvider                      SessionProvider          ← adapters; swap or add sources
        └──────────────┬────────────────────┘
                       ▼
   Project / Agent resolvers · Usage collector · Pricing · Cost calculator · Correlator
                       ▼
            Cache (partitioned JSON, incremental, atomic writes)
                       ▼
        Local HTTP server (127.0.0.1) ──► Dashboard UI: Projects · Usage · Stats
                       ▲
   Claude Code mod: Projects / Usage / Stats buttons above the prompt
```

Auto Handoff is a **functional** dependency, not an architectural one: everything specific to it lives behind the `MemoryProvider` interface, so another memory plugin can be supported by writing another adapter.

## Features

| Area | What you get | Status |
|---|---|---|
| Buttons and commands | Projects / Usage / Stats above the prompt, plus token-free slash commands `/projectpulse-projects`, `/projectpulse-usage`, `/projectpulse-stats` | Implemented (mod tests pass; see [live-validation note](#installation)) |
| Local server | Loopback-only, token + cookie, Host/Origin checks, strict CSP, idle shutdown | Implemented |
| Doctor | Detects whether Auto Handoff is installed, enabled and version-compatible | Implemented |
| Handoff parser | Markdown → handoff + activity cards, 14 categories, no invented dates or statuses | Implemented |
| Session scanner | Incremental JSONL reader (byte offsets, partial last line, truncation detection), global de-duplication | Implemented |
| Project resolver | Groups worktrees and sub-folders of one Git repository into one project | Implemented |
| Pricing and cost | Versioned price table with a per-request long-context tier, user overrides, never `$0` for unknown models, calibration from Claude Code's own cost records | Implemented |
| Correlator | Incremental cost per handoff, with `high / medium / low / unattributed` confidence | Implemented |
| Persistent cache | TTL (default 60 s), atomic writes with integrity hashes, incremental offsets, rebuild, concurrency lock | Implemented |
| Dashboard UI | Timeline with handoff detail, combinable filters, SVG charts, Usage and Stats views, light/dark theme, no external requests | Implemented (polish and live validation in progress); the original visual prototype is kept in [`ui/prototype.html`](ui/prototype.html) |

## Requirements

- **Claude Code ≥ 2.1.323** with mods enabled (the default).
- **Node.js ≥ 20** on your `PATH` (the dashboard server is plain Node, no npm dependencies).
- **[Auto Handoff](https://github.com/obie/auto-handoff) `^0.1.0`**, declared as a plugin dependency.
- Windows, macOS or Linux. Developed and tested on Windows 11.

## Installation

Install from this repository's own marketplace:

```
/plugin marketplace add heberholanda/Claude-ProjectPulse
/plugin install projectpulse@projectpulse
```

Or try it from source:

```bash
git clone https://github.com/heberholanda/Claude-ProjectPulse.git
claude --plugin-dir ./Claude-ProjectPulse
```

Auto Handoff comes from a different marketplace. If it is not installed yet:

```
/plugin marketplace add obie/auto-handoff
/plugin install auto-handoff@auto-handoff
```

The marketplace manifest sets `allowCrossMarketplaceDependenciesOn: ["auto-handoff"]`, which is what lets Claude Code resolve that dependency automatically in a normal install. If the dependency is missing or disabled, Claude Code disables ProjectPulse and reports it in `/plugin` and `claude plugin list`.

> **Validation:** the buttons are covered by `claude plugin test` and were checked in a real interactive Claude Code session on Windows. macOS and Linux are covered by CI (tests only), not by manual testing.

### Update and uninstall

- Update: `/plugin update projectpulse` (or pull the repository when using `--plugin-dir`).
- Uninstall: `claude plugin uninstall projectpulse --keep-data`. Without `--keep-data`, Claude Code deletes the plugin data directory (`${CLAUDE_PLUGIN_DATA}`) when the last scope is removed, and that is where ProjectPulse keeps its cache. Your handoffs, Claude Code files and other plugins are never touched.

## Usage

Click **Projects**, **Usage** or **Stats** in the row above the prompt. The first click starts a local server in the background; later clicks reuse it. The server stops by itself after 15 idle minutes.

Command line (from the plugin folder):

```bash
node src/cli.mjs doctor --json              # Auto Handoff / Node / platform diagnostics
node src/cli.mjs serve --route usage        # start the server and open the browser (routes: projects, usage, stats)
node src/cli.mjs serve --detach --no-open   # start in the background, print {"url": "..."}
node src/cli.mjs refresh                    # run one incremental refresh and print aggregate counts
node src/cli.mjs rebuild                    # drop the cache and reprocess everything
```

## Configuration

| Setting | Purpose | Default |
|---|---|---|
| `PROJECTPULSE_DATA_DIR` | Where the server keeps `server.json` and the cache | `${CLAUDE_PLUGIN_DATA}`, then the OS temp folder |
| `PROJECTPULSE_IDLE_MINUTES` | Server idle shutdown | `15` |
| `PROJECTPULSE_TTL_SECONDS` | How long cached data counts as fresh | `60` |
| Plugin settings `ttlSeconds`, `idleMinutes`, `showButtons` | The same two values, and whether the button row is shown (`/plugin` configuration) | `60`, `15`, `true` |
| `CLAUDE_CONFIG_DIR` | Claude Code config root to read | `~/.claude` |
| `<data dir>/pricing.override.json` | Your own prices, merged over the bundled table (see [Pricing](#pricing-and-cost)) | none |

## Data sources and privacy

ProjectPulse is **local-first**. It never sends handoffs, prompts, sessions or paths to any server, needs no account or API key, and the dashboard loads no external scripts, fonts or CDNs.

| Reads | From | For |
|---|---|---|
| Session transcripts | `~/.claude/projects/**/*.jsonl` and `subagents/` | token counts, models, timestamps, working directory, Git branch, tool-call counts, session title |
| Handoff files | `<project>/docs/handoffs/*.md` | timeline and activity cards |
| Plugin state | `claude plugin list --json` (fallback: `installed_plugins.json`, `settings.json`) | dependency check |

| Never read | Why |
|---|---|
| `.credentials.json`, `history.jsonl` | credentials and typed prompts |
| `api-request*` records inside transcripts | telemetry that embeds prompt content |
| Message and prompt text | only numbers and metadata are extracted from transcripts; nothing a prompt or reply says is stored |

Handoff notes are the one place where text is stored: the cache keeps the parsed section text and activity summaries of each handoff (so the timeline loads instantly), while the full Markdown file is read from disk on demand and never copied. The cache lives in your plugin data directory, readable only by your user account, and the dashboard server never sends it anywhere.

ProjectPulse **never modifies** Claude Code files or handoffs. Handoff content is treated as untrusted data: it is never interpreted as instructions, and Markdown is sanitized before it is rendered.

The local server binds only to `127.0.0.1`, requires a per-launch token delivered as an `HttpOnly; SameSite=Strict` cookie, rejects unexpected `Host` and `Origin` headers, sends a strict Content-Security-Policy, and exposes no CORS. The client never sends file paths, only opaque ids.

## Pricing and cost

Costs are **API-equivalent estimates**: tokens × a published per-model price. They are **not** what you were billed, and for Claude Pro/Max subscriptions they are not what you paid. The UI is designed to label them that way.

- Prices live in `data/pricing/pricing.v1.json`, versioned and independent from the UI. Cache writes are priced separately for the 5-minute and 1-hour tiers.
- **A model with no known price is reported as unknown, never as `$0`**, and the dashboard shows pricing coverage. The bundled table covers Opus 5.5, Sonnet 5.5, Opus 4.8, Fable 5.1, Fable 5.2 and Haiku 5.5 (whose price depends on prompt length, applied per request). Add or correct models in `<data dir>/pricing.override.json`, same `{ "models": [...] }` format.
- Bundled prices come from the official pricing page and were cross-checked against the `cost-state` records Claude Code writes into its own transcripts (relative error: Opus 5.5 0.02%, Sonnet 5.5 0.00%, Fable 5.1/5.2 0.00%). Opus 4.8 and Haiku 5.5 could not be verified against local data (no sessions, and aggregates that carry no per-request prompt length). `src/pricing/calibrate.mjs` can propose entries for other models when enough data exists, and refuses to when the data is ambiguous. Details: [`docs/PRICING.md`](docs/PRICING.md).

## Accuracy and limits

- **The transcript format is internal.** Claude Code's documentation says it is not a public interface and may change. ProjectPulse tolerates unknown fields and records the Claude Code version per event, but a future release could break collection. Contract tests use synthetic fixtures per version.
- **De-duplication is mandatory.** One API response is written across several transcript lines. On the maintainer's data, naive summing inflated output tokens by about 2.3×. ProjectPulse de-duplicates globally by message id, including across session and sub-agent files.
- **Handoffs carry no session id, model or cost.** Attribution to a handoff therefore uses evidence, in this order: the `Write` call that created the file (`high`), a single covering session (`medium`), overlapping sessions (`low`), otherwise `unattributed`. Unattributed consumption is shown, never hidden, and attributed + unattributed always sums to the total.
- **Handoff timestamps** come from the file name, which has minute precision and is in local time. Names without `HHMM` get day precision and no invented time.
- **Retention:** Claude Code deletes old transcripts (`cleanupPeriodDays`, default 30). Data already cached survives; older history does not come back.
- Web-search request costs are not priced yet.

## Development

```bash
npm test                    # node --test: server, doctor, providers, resolvers, pricing, correlator
npm run test:mod            # claude plugin test .   (the buttons)
npm run validate            # claude plugin validate .
```

- JavaScript ESM (`.mjs`), **no runtime dependencies and no build step**; types are JSDoc plus [`src/types.d.ts`](src/types.d.ts), checked with `// @ts-check`.
- Tests use `node:test` and **synthetic fixtures only**. Never commit real transcripts or handoffs.

```
.claude-plugin/        plugin and marketplace manifests
hooks/                 Claude Code mod: the three buttons
src/
  cli.mjs, doctor.mjs  command line and dependency diagnostics
  server/              loopback HTTP server
  providers/memory/    Auto Handoff adapter, handoff parser, category rules
  providers/session/   Claude Code JSONL scanner and de-duplication
  resolvers/           project / worktree / agent resolution
  pricing/             price table, cost calculator, calibration
  correlation/         handoff ↔ usage attribution
  types.d.ts           shared data contract
data/pricing/          versioned price tables
ui/                    single-file dashboard prototype (offline, light/dark)
tests/                 unit tests and synthetic fixtures
docs/                  plan, research reports, data schemas
```

Documentation: [`ARCHITECTURE`](docs/ARCHITECTURE.md), [`INSTALLATION`](docs/INSTALLATION.md), [`CONFIGURATION`](docs/CONFIGURATION.md), [`DATA-SOURCES`](docs/DATA-SOURCES.md), [`PRICING`](docs/PRICING.md), [`CACHE`](docs/CACHE.md), [`ATTRIBUTION`](docs/ATTRIBUTION.md), [`DEVELOPMENT`](docs/DEVELOPMENT.md), [`API`](docs/API.md) and the [`CHANGELOG`](CHANGELOG.md). Design history: [`docs/PLAN.md`](docs/PLAN.md), [`docs/research/REPORTS.md`](docs/research/REPORTS.md), [`docs/research/SCHEMAS.md`](docs/research/SCHEMAS.md), and the draft [`Auto Handoff proposal`](docs/proposals/auto-handoff-session-metadata.md) (not sent).

## Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Research and plan | Done |
| 1a | Spike: buttons, loopback server, doctor | Done |
| 1b | Plugin foundation: settings, slash-command fallback, CI | Done |
| 2 | Data collection: handoffs, sessions, projects, agents | Implemented |
| 3 | Usage and cost engine: pricing, correlation, de-duplication | Implemented; validated end to end on real data (reconciliation holds) |
| 4 | Persistent incremental cache | Implemented (cold run about 16 s for 10 GB, warm about 1 s) |
| 5 | Dashboard wired to the engine (Projects, Usage, Stats) | Implemented; polish in progress |
| 6 | Cross-platform and visual validation | Done for Windows (real session) and CI on Linux, macOS and Windows with Node 20 and 22 |
| 7 | Documentation, packaging, marketplace | Done: documentation, icon and a self-hosted marketplace (`/plugin marketplace add heberholanda/Claude-ProjectPulse`) |

Ideas under consideration: a data-quality panel, CSV/JSON export, and a proposal to Auto Handoff for session metadata in handoff front matter (no changes are made to Auto Handoff itself).

## Contributing

Issues and pull requests are welcome. Please keep everything in English, keep tests synthetic, and do not add runtime dependencies without a clear justification in the PR.

## License

[MIT](LICENSE). Third-party notices are in [NOTICE](NOTICE): Font Awesome Free icon artwork (CC BY 4.0) in the dashboard prototype; Auto Handoff (MIT) as a runtime plugin dependency; Ponytail (MIT) as prior art for the button integration.
