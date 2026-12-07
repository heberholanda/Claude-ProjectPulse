# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project intends to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-07

### Changed

- **Dashboard layout**: content fills wide screens (capped at 1680 px), project cards span the full width with equal heights and a "Show all projects" toggle, the detail panel is sticky and becomes a drawer below 1180 px, and spacing, radius and type sizes follow one scale.
- **Status bar** stays on a single row from 1024 px up, with icon-only buttons on narrower screens.
- **Usage**: all KPI tiles sit in one grid, charts use the available width, and the tile for agent and sub-agent runs is relabelled "Agent runs". New chart of tokens excluding cache reads.
- **Accessibility**: skip link, live region announcements, focus management in dialogs and the drawer, higher contrast for form-control borders, WCAG AA text contrast checked in both themes.
- **First run**: a "Building the cache" state with progress, and a Refresh prompt when the cache is empty.

### Performance

- Peak memory while building the dataset dropped from about 800 MB to about 380 MB (string interning, partitions loaded one at a time, no duplicate event copies). The cache format is unchanged.

### Fixed

- Handoff `#anchor` links no longer change the dashboard route.

## [0.1.0] - 2026-12-07

### Added

- **Plugin and mod**
  - Plugin manifest with the Auto Handoff dependency (`^0.1.0`) and the user settings `ttlSeconds`, `idleMinutes` and `showButtons`.
  - Marketplace manifest with `allowCrossMarketplaceDependenciesOn: ["auto-handoff"]`.
  - Claude Code mod with the Projects / Usage / Stats buttons above the prompt and the slash commands `/projectpulse-projects`, `/projectpulse-usage` and `/projectpulse-stats`.
- **Command line**: `serve` (`--route`, `--port`, `--detach`, `--no-open`), `refresh`, `rebuild` and `doctor` (`--json`).
- **Doctor**: detects whether Auto Handoff is installed, enabled and version-compatible, through `claude plugin list --json` with a file fallback, and checks the Node version.
- **Local server**: loopback-only HTTP server with a per-launch token delivered as an `HttpOnly; SameSite=Strict` cookie, Host and Origin checks, strict Content-Security-Policy, no CORS, idle shutdown, safe static file serving, and a server-side Markdown sanitizer for handoff bodies.
- **HTTP API**: `/api/health`, `/api/status`, `/api/filters`, `/api/projects`, `/api/timeline`, `/api/handoff/:id`, `/api/usage`, `/api/stats`, plus `POST /api/refresh` and `POST /api/rebuild` (see `docs/API.md`).
- **Data collection**
  - Incremental Claude Code transcript reader (byte offsets, partial last line handling, truncation detection by head hash, sub-agent files, global de-duplication by message id).
  - Auto Handoff adapter and tolerant Markdown parser: handoff name and time handling, English and Portuguese section names, activity cards in 15 categories with explicit or rule-based confidence, no invented dates or statuses.
  - Project resolver that groups worktrees and sub-folders of a Git repository into one project; agent resolver for main agents and sub-agents.
- **Pricing and cost**
  - Versioned price table (`data/pricing/pricing.v1.json`) for Opus 5.5, Sonnet 5.5, Fable 5.1, Fable 5.2, Opus 4.8 and Haiku 5.5, with separate 5-minute and 1-hour cache write prices and a per-request long-context tier.
  - User overrides in `pricing.override.json`, merged by `match`; unknown models report a null cost, never `$0`, with a coverage indicator.
  - Calibration from Claude Code `cost-state` records (`src/pricing/calibrate.mjs`) and a verification script (`scripts/verify-pricing.mjs`).
- **Attribution**: incremental usage per handoff with `high`, `medium`, `low` and `unattributed` confidence; attributed plus unassigned always reconciles with the total.
- **Persistent cache**: partitioned JSON (`manifest.json`, monthly usage partitions, sessions, handoffs, errors), atomic writes with the manifest committed last, SHA-1 integrity hashes per partition, incremental refresh with TTL (default 60 s), cross-process lock with heartbeat and stale takeover, `rebuild`, and non-destructive failure behaviour.
- **Query layer**: filters (project, repository, branch, agent, session, model, category, status, period, cost range, text), usage and cost aggregates with previous-period comparison, activity and resource-use statistics, timeline and project summaries, local-time bucketing.
- **Dashboard UI**: Projects, Usage and Stats views as plain ES modules with no build step and no external requests; SVG charts, filters persisted in the URL and local storage, light and dark themes, status bar with refresh progress.
- **Development tooling**: `node:test` suites with synthetic fixtures, a mock server with fictional data (`scripts/mock-server.mjs`), read-only real-data measurement scripts (`scripts/measure-real.mjs`, `scripts/engine-real.mjs`), CI on Linux, macOS and Windows with Node 20 and 22.
- **Documentation**: architecture, installation, configuration, data sources, pricing, cache, development and attribution guides under `docs/`.

### Known limitations

- The Claude Code transcript format is internal and may change; ProjectPulse tolerates unknown fields but a future release could break collection.
- Web-search request fees are not priced by the bundled table.
- The buttons were checked in a real interactive Claude Code session on Windows only; macOS and Linux are covered by CI (tests), not by manual testing.
- The plugin is distributed through this repository's own marketplace; it is not listed in the official plugin directory.
- History is cached in the plugin data directory, which Claude Code deletes on uninstall unless `--keep-data` is used.

## [0.0.1] - 2026-12-07

Spike.

### Added

- Plugin and marketplace manifests with the cross-marketplace Auto Handoff dependency.
- Mod with the three buttons above the prompt, launching a detached loopback server through `cli.mjs serve --detach`.
- Loopback server skeleton with token and cookie, Host/Origin checks and idle shutdown.
- `doctor` command for the Auto Handoff dependency.
- Initial research and plan (`docs/PLAN.md`, `docs/research/`).
