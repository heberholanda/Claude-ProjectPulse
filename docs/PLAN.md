# ProjectPulse — PLAN.md (Phase 0: Research & Discovery)

Status: **Phase 0 research complete; Phase 1a (spike) done; Phases 2/3 in progress** (providers, resolvers, pricing and correlator implemented; cache and dashboard pending). No third-party plugin is modified.
Analysis date: 2026-12-07. Environment: Windows 11, Claude Code 2.1.337, Node v20.13.1.

Attachments: [`docs/research/REPORTS.md`](research/REPORTS.md) (reports 1–4 and 14) and [`docs/research/SCHEMAS.md`](research/SCHEMAS.md) (normalized model and cache schema).

Evidence legend: **[V]** verified in local code/files · **[D]** verified in the official documentation · **[H]** hypothesis, to be validated in Phase 1 · **[?]** undocumented.

All measurements below were taken on the maintainer's machine unless stated otherwise.

---

## 0. Executive summary

1. **The 3 buttons are feasible, through an official mechanism.** The "Review / Audit / Board / Details" buttons of the reference screenshot belong to **Ponytail** (`hooks/band/register.tsx`), a *mod*: a module declared in `hooks/hooks.json` (`"modules"`) that draws a row in the `AbovePrompt` slot using `Button`. Reproducing Projects / Usage / Stats in the same place is the official path. [V][D]
2. **Auto Handoff dependency:** the `dependencies` field of `plugin.json` exists and accepts `"name@marketplace"` or `{name, version, marketplace}` with semver. Because Auto Handoff comes from **another marketplace** (`obie/auto-handoff`), our `marketplace.json` needs `allowCrossMarketplaceDependenciesOn: ["auto-handoff"]`. Without it Claude Code does not install the dependency automatically. [D]
3. **Handoffs carry no structured metadata.** They are free-form Markdown (`docs/handoffs/YYYY-MM-DD-HHMM-slug.md`), with no frontmatter, no session id, no model and no cost. Correlation with consumption will be **by time + folder/project**, with an explicit confidence level. As a result, cost per handoff will almost always be "estimated", rarely "exact". [V]
4. **The consumption source is Claude Code's internal JSONL, which the documentation says is not a public interface.** The fields exist today (verified in real files) but may change between versions. We need a *defensive parser*, versioned, with fixture tests and graceful degradation. [V][D]
5. **Real volume:** `~/.claude/projects` occupies **11 GB** on the maintainer's machine. An incremental offset-based cache stops being an optimization and becomes a requirement. [V]
6. **Measurements (measured on the maintainer's machine; 1,884 JSONL files, 10.7 GB, read-only Python script):** [V]
   - **Dedup is mandatory:** 241,246 `assistant` lines with `usage` correspond to only **124,830 unique `message.id`s**. Naively summing lines **inflates output tokens by ×2.31**. For no id did `usage` differ between lines, and no id had more than one `requestId`.
   - **103 ids appear in more than one file:** 23 in both a session and a subagent file, the rest in several files of the same session's subagents (resumed or context-inheriting subagents). Dedup must be **global by `message.id`**, not per file.
   - **Correlation through `Write` confirmed:** 19 `Write/Edit` calls on `docs/handoffs/*.md` found in the transcripts (an early count of 26 included 7 unrelated source files whose path merely contains "handoff"), each with `sessionId`, `timestamp` and `file_path`. The file name is in **local time** (e.g. `2026-12-05-2303` ↔ tool_use at `2026-12-06T04:03Z`, UTC−5 time zone).
   - **Prices inferred by regression over `cost-state`** (46 sessions, relative error < 0.03 %), USD per million tokens: **Opus 5.5** in 4.00 · out 20.00 · cache read 0.20 · 5 min write 5.00 · 1 h write 8.00; **Sonnet 5.5** in 2.00 · out 10.00 · cache read 0.10 · 5 min 2.50 · 1 h 4.00. Pattern: read 0.05× input, 5 min write 1.25×, 1 h write 2×. **Haiku 5.5, Fable 5.1/5.2 and Opus 4.8 do not have enough data** (5,357 Fable 5.2 responses and 13,340 Opus 4.8 responses would be left without a price). See §5.1.
   - Full scan with type filtering: **13.5 s** (Python) and 15.7 s (the Node scanner, 125,102 unique ids, 0 errors) over ~10 GB. The target of < 60 s on first run is realistic.
7. **Adopted architecture:** a core in **JavaScript ESM (`.mjs`) with JSDoc types, `// @ts-check` and a shared `src/types.d.ts`, no build step and zero runtime dependencies** (`tsc` is only an optional dev-time check), an **HTTP server on loopback** serving the single-file HTML, and a **thin mod** that only draws the buttons and opens the dashboard. Reasons in §3.3.

---

## 1. Technical analysis — findings

### 1.1 Auto Handoff (obie/auto-handoff v0.1.0, MIT) [V]
- It is a ~100-line *mod* (`hooks/register.ts`) plus a skill (`skills/handoff/SKILL.md`). It arms a timer at the end of each main-conversation turn; after `minutes` (default 50) of idleness it runs the `auto-handoff:handoff` command.
- **It records nothing on disk besides the handoff itself.** Timer state lives in `$.state`, not in a file.
- The skill writes **one file** at `docs/handoffs/<YYYY-MM-DD-HHMM>-<slug>.md` in the project root, with no commit. Suggested sections: Goal, Status, Decisions, Dead ends, Files, Verification, Next steps, Open questions (all optional; any can be missing).
- A handoff can also be triggered manually (`/auto-handoff:handoff`) and users can swap the command through `command` — **the format is not a contract**. The file name and sections are conventions of the default skill.
- Configuration: `minutes`, `command` (in `settings.json → pluginConfigs`).
- Real handoffs were found in several private projects on the maintainer's machine, under `<project>/docs/handoffs/`. One of them follows the sections above exactly (written in Portuguese).

**Design consequences**
- The handoff lives **inside the project repository**, not in `~/.claude`. Discovering handoffs = for each project known to Claude Code, look at `<root>/docs/handoffs/*.md`. The `docs/handoffs` path must be configurable (users may use another command).
- **File-name timestamp = local time at which the session/idle period ended**, not when the work started. This is the anchor for an activity's period.
- A handoff is **cumulative by nature** ("what was done, what is left"). It cannot be treated as "an event at an instant". Hence one handoff generating several cards is correct, but card dates can only be the file's — **we will not invent per-section dates**.

### 1.2 Ponytail (DietrichGebert/ponytail 5.3.2, MIT) [V]
- Button mechanism: `plugin.json` lists `"hooks": [..., "./hooks/claude-band.json"]` and `claude-band.json` has `"modules": ["./band/register.tsx"]`. The module does `on('ui.render', { component: 'AbovePrompt' }, …)` and returns `Box/Text/Button` obtained through `$.ui.resolve(e)`. There are compact and expanded (Details) versions.
- **"Board"** = generates `~/.config/ponytail/band/board.html` (static HTML rebuilt every turn from per-project CSVs) and opens it with `cmd /c start` / `open` / `xdg-open` via `$.process.run`. **In other words, Ponytail's "chart" is a static HTML file, with no server.** That is exactly the limitation ProjectPulse sets out to remove.
- Consumption collection: it does not read the JSONL generally. It uses `$.session.usage()` (session cost in USD computed by Claude Code itself), `turn.complete` (`e.usage` with tokens) and, for model/title, `grep` on `transcript_path`. It writes one row per task into a per-project CSV. Conclusion: **Ponytail's cost comes from the Claude Code engine, not from its own price table**.
- Known limitation (commented in the code): on Windows without `grep`, it only reads transcripts < 4 MiB; ledger in `~/.config` (not `%APPDATA%`).
- It is also multi-agent (files for Codex, Cursor, Gemini, etc.) — a useful reference for the "future Codex/Gemini" goal.

### 1.3 Side-pane reference
A separate side-pane plugin (a private project of the maintainer) is a mod using `Pane` (`$.ui.open`). It is reusable as a *pane* reference, but we will **not** use a pane for the dashboard (see §3.5).

### 1.4 Dependency mechanism [D]
Source: `code.claude.com/docs/en/plugins/dependencies.md`.

| Question | Answer |
|---|---|
| Does it exist? | Yes. `dependencies` field in `.claude-plugin/plugin.json`. |
| Syntax | `"auto-handoff@auto-handoff"` or `{ "name": "auto-handoff", "version": "^0.1.0", "marketplace": "auto-handoff" }` |
| Semver | node-semver (`~`, `^`, `>=`). Pre-releases only with explicit suffix (`^0.1.0-0`). |
| Other marketplace | **Not installed automatically** unless the root marketplace (ours) declares `allowCrossMarketplaceDependenciesOn: ["auto-handoff"]` in `marketplace.json`; or the user already has the dependency installed and enabled in the same scope. |
| Missing dependency | Declared only in `plugin.json`: ProjectPulse installs but **fails to load**. Declared in the marketplace: `plugin install` refuses. |
| Disabled dependency | ProjectPulse is disabled at the next load (`is disabled — enable it or remove the dependency`). |
| Auto-install | `/reload-plugins`, auto-update, reinstall and `marketplace add` install missing dependencies. |

**Decision:** use the native mechanism **and** a check of our own. The reason is that "fails to load" is a poor experience (the dashboard disappears without explanation). The ProjectPulse mod, if it loads, shows the state ("Auto Handoff: ok / missing / disabled / incompatible version"). The server also exposes it at `/api/health`. The state is read with `claude plugin list --json` (documented, fields `id`, `version`, `enabled`, `installPath`), with a fallback to `installed_plugins.json` + `settings.json → enabledPlugins` (not documented as stable — isolated inside the adapter).

> **Open point (needs 1 real test in Phase 1):** the docs do not make clear whether a plugin with a missing dependency loads far enough to show the message. If it does not, only Claude Code's standard message + `INSTALLATION.md` remain. Plan B is documented.

### 1.5 Claude Code data sources [V] (docs: internal structure, subject to change [D])
Verified in real files on the maintainer's machine (v2.1.323–2.1.337):

| Source | Location | What it provides |
|---|---|---|
| Session transcript | `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl` | One JSON line per record. `assistant` carries `message.model`, `message.usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_creation.ephemeral_5m/1h_input_tokens`, `output_tokens_details.thinking_tokens`, `server_tool_use.web_search_requests`), `requestId`, `timestamp`, `cwd`, `gitBranch`, `version`, `sessionId`, `isSidechain`, `effort`. |
| Subagents | `~/.claude/projects/<cwd>/<sessionId>/subagents/agent-<id>.jsonl` (+ `.meta.json`) | Per-subagent records. |
| `cost-state` | inside the JSONL (2 records in the sample) | `totalCostUSD` and `modelUsage` per model (tokens + `costUSD`) **computed by Claude Code**. Excellent to **calibrate/validate** our price table. |
| `stats-cache.json` | `~/.claude/stats-cache.json` | Daily activity (messages, sessions, tool calls). Aggregated, no per-project cost. |
| `history.jsonl` | `~/.claude/history.jsonl` | Typed prompts (sensitive — **we will not read it**). |
| Plugins | `~/.claude/plugins/installed_plugins.json`, `known_marketplaces.json` | Installation state. |
| Statusline / hooks | `transcript_path` received by hooks and `$.session.usage()` in the mod | Official and stable, but only for the live session. |

**Discoveries that affect the design**
- **The project folder name is lossy** (e.g. `C--Users-me-projects-my-app`): `:` `\` `/` and spaces all become `-`. It cannot be decoded safely. **Always use the `cwd` inside the records**, never the folder name. There are also sessions whose `cwd` lies outside any project (the home directory, system directories, scratch workspaces of Claude Desktop).
- **The same `message.id` / `requestId` appears in several records** (one per content block: text, tool_use…), all repeating the same `usage`. **Naively summing lines doubles/triples tokens.** Dedup by `message.id` (or `requestId`) is mandatory. In an early sample: 776 `assistant` lines for 774 distinct `requestId`s — the full-corpus repetition rate was then measured (§0, ×2.31). [V]
- `api-request`, `api-request-blob`, `api-request-shape` records are internal telemetry and contain *prompts*. **Ignore them** (privacy and volume).
- `isSidechain` + `subagents/` folder ⇒ subagents. A subagent's cost **may** be counted both in the parent session's JSONL and in its own file [H]; Ponytail comments that "the subagent cost is already in the session cost". Validate against `cost-state` in Phase 3. (Measured: 23 ids appear in both — see §5.3.)
- The format changes (fields such as `perTurnEffort`, `advisorModel`, `iterations`, `fallback_credit`… are recent). The parser must be **tolerant: ignore what it does not know, never fail on a new field**.

### 1.6 Graphical integration — three alternatives
| Option | Official | Pros | Cons |
|---|---|---|---|
| **A. Mod with buttons in `AbovePrompt` (recommended)** | Yes (mods) | Exactly the region marked in the reference screenshot; same technique as Ponytail; works in the terminal and the app. | Each plugin using `AbovePrompt` stacks one more row (coexists with Ponytail: Ponytail calls `next(e)` and draws its own row below). Extra row on screen. |
| B. Mod with `Pane` (`$.ui.open`) | Yes | Panel inside Claude Code. | Terminal: only ≥110–144 columns; limited to `Box/Text/Svg`; rich charts and filters of the HTML prototype do not fit. Discarded as the main destination. |
| C. Slash commands (`/projectpulse:projects` etc.) | Yes | Fallback without a mod, always works. | Not a button. |

**Recommendation:** A + C. The buttons (A) open `http://127.0.0.1:<port>/#/projects|usage|stats` in the default browser (same `cmd /c start`/`open`/`xdg-open` as Ponytail). Slash commands (C) are the *fallback* and also the way to open it when the mod does not load.

**Still to test in Phase 1 (do not assume):**
1. Whether the button can coexist on **a single row** with Ponytail's or appears on a separate row (the docs say each plugin has its own "row" and `AbovePromptList` orders them). A separate row is acceptable; otherwise we study `AbovePromptList`.
2. How a mod **starts a long-running process** (the server). `$.process.run` has a 30 s timeout [D]; `$.process.open` exists (interactive process, types in `claude-code.d.ts`) [V partial]. If not suitable, plan B: the button calls `node server.js --open` via `$.process.run` with a *detached spawn* from the script itself (the script does `child_process.spawn(..., {detached:true})` and returns). The server exits on idleness.
3. Whether `$.session.repo()` / `$.session.cwd()` suffice for the button to open already filtered on the current project (likely: yes).

---

## 2. Dependencies and licenses [V]
See `docs/research/REPORTS.md §Licenses`. Summary: Auto Handoff **MIT**, Ponytail **MIT**. Prototype icons: **Font Awesome Free 5.15.4 Solid, artwork CC BY 4.0** (attribution already present in the HTML `<!-- -->`; it must be kept and repeated in the README/NOTICE). Server runtime: Node.js ≥ 20 (does native Claude Code ship Node in the user's environment? **[?]** native Claude Code may not require an installed Node; see risk R2). Runtime npm dependencies: **zero**. Dev: `typescript` (optional, for `tsc --noEmit` type-checking only) and `node:test` (built in). Markdown: **a small in-house renderer + sanitizer, or `marked` + `DOMPurify` embedded in the HTML** (decision in §3.6).

---

## 3. Architecture

### 3.1 Principle
> Auto Handoff = **functional** dependency; not **architectural**. Everything that belongs to Auto Handoff lives behind a `MemoryProvider` interface.

### 3.2 Diagram
```
 ┌──────────────┐   ┌──────────────────────┐
 │ MemoryProvider│   │ SessionProvider       │   ← sources (read-only)
 │ (AutoHandoff) │   │ (ClaudeCode JSONL)    │
 └──────┬───────┘   └──────────┬───────────┘
        └──────────┬───────────┘
           ┌───────▼────────┐
           │  Engine (core) │  Project/Agent Resolver · Usage Collector
           │                │  Pricing · Cost Calculator · Correlator · Aggregator
           └───────┬────────┘
           ┌───────▼────────┐
           │  Cache Manager │  atomic JSON · offsets · TTL 60 s · lock
           └───────┬────────┘
           ┌───────▼────────┐        ┌────────────────────────┐
           │ Dashboard      │◄──────►│ Dashboard UI (HTML)    │
           │ Server (127.0.0.1)│     │ Projects · Usage · Stats│
           └───────▲────────┘        └────────────────────────┘
                   │ opens URL
           ┌───────┴────────┐
           │ Mod (buttons)  │  + slash commands
           └────────────────┘
```

### 3.3 Language: **JavaScript ESM (`.mjs`) + JSDoc types, no build step, zero runtime dependencies**
**Adopted stack.** Plain Node.js ES modules (`.mjs`), typed with JSDoc and `// @ts-check`, with the shared type definitions in `src/types.d.ts`. There is **no build step and no `dist/`**: the files that are committed are the files that run. `tsc` is used only as an *optional* dev-time type check (`tsc --noEmit`), never to produce output. This replaces the earlier idea of "TypeScript compiled to `dist/`".

Justification: (1) the Claude Code mod/plugin ecosystem is JS/TS and Ponytail, Auto Handoff and similar plugins already work this way; (2) the mod and the server share types through `types.d.ts`; (3) `node:http`, `node:fs` and `node:test` are enough; (4) cross-platform without a native toolchain; (5) no build means the plugin can be installed straight from the marketplace checkout, with no compile or "forgot to rebuild `dist/`" step, and zero supply-chain surface at runtime. Rejected: **compiled TypeScript** (adds a build and a versioned `dist/` for little gain over JSDoc + `@ts-check`), **Python** (requires another runtime/installation and another test model), **Go/Rust** (per-platform binaries complicate marketplace distribution), **SQLite** (see §6).

### 3.4 Directory structure (actual layout)
```
projectpulse/                      (repository)
├─ .claude-plugin/
│  ├─ plugin.json               (name, version, dependencies, userConfig)
│  └─ marketplace.json          (allowCrossMarketplaceDependenciesOn)
├─ hooks/
│  ├─ hooks.json                ({ "modules": [...] }, loaded by convention)
│  └─ buttons.tsx               (mod: AbovePrompt buttons; no business logic)
├─ src/
│  ├─ cli.mjs                   (serve | refresh | rebuild | doctor)
│  ├─ doctor.mjs                (environment / Auto Handoff diagnostics)
│  ├─ types.d.ts                (shared normalized-model types for JSDoc)
│  ├─ server/                   (HTTP server, routes, security headers, markdown)
│  ├─ providers/
│  │  ├─ memory/                (MemoryProvider, AutoHandoff adapter, handoff parser)
│  │  └─ session/               (SessionProvider, Claude Code JSONL provider)
│  ├─ resolvers/                (project, agent, git/worktree)
│  ├─ pricing/                  (pricing provider, cost calculator)
│  └─ correlation/              (handoff ↔ session/cost correlator)
├─ data/pricing/                (pricing.v1.json, ...)   ← prices live outside the code
├─ tests/                       (unit, integration, fixtures/)
└─ docs/                        (this PLAN.md, research/, and later:
                                 ARCHITECTURE, INSTALLATION, CONFIGURATION, DATA-SOURCES,
                                 PRICING, CACHE, DEVELOPMENT, CHANGELOG)
```
Still to be added in later phases: a cache module (`src/cache/`), the dashboard UI (assembled from the HTML prototype), slash commands/skills, and `LICENSE`/`NOTICE`.

**Decision: cache and configuration in `${CLAUDE_PLUGIN_DATA}`** [D] — survives plugin updates. Conflict to record: the docs say this directory is **deleted when uninstalling from the last scope, by default** (`--keep-data` exists), while the original requirement said uninstalling must not remove data. Mitigations adopted:
1. `INSTALLATION.md` documents `claude plugin uninstall … --keep-data` as the correct way to uninstall.
2. The cache is **derived and rebuildable** from JSONL and handoffs. The only real loss would be history whose transcripts have already been deleted (`cleanupPeriodDays`), so a `projectpulse export` command (single JSON) stays in the MVP, and `doctor` warns when the cache contains events with no source transcript.
3. **Handoffs, `~/.claude` and third-party plugins are never touched** by uninstalling (still holds).
4. If, in the spike, `CLAUDE_PLUGIN_DATA` turns out not to be resolvable by the server outside Claude Code's context, `Config` accepts `PROJECTPULSE_DATA_DIR` as an override.

### 3.5 Server and browser (not Pane)
- `node:http` on **127.0.0.1**, random port written to `server.json` (port + token). Reuses the instance if one is already alive.
- Protection against external pages: `Host` header allowlist (`127.0.0.1:<port>`/`localhost`), `Origin` check, **per-session token** in the URL opened by the button (stored in a `SameSite=Strict; HttpOnly` cookie), CORS **disabled**, strict `Content-Security-Policy` (no remote scripts), `X-Content-Type-Options`, and **no write endpoint other than `POST /api/refresh|rebuild`**. This closes DNS-rebinding and CSRF.
- Shuts itself down after N minutes without requests (configurable).
- `/api/*` JSON: `health`, `projects`, `timeline`, `handoff/:id`, `usage`, `stats`, `refresh`, `rebuild`, `status`.
- **Path traversal:** the client never sends a path; it sends a `handoffId` (hash). The server resolves it from an internal table and checks that `realpath` lies inside the known roots.

### 3.6 UI
- Based on the `project-pulse-v2-fontawesome.html` prototype: reuses CSS (variables `--accent #059669`, `--nav #243b53`, dark mode via `body.dark`), 3-column layout (sidebar / timeline / detail panel), inline SVG icons, Summary/Content/File tabs, filters.
- The prototype currently **reads folders in the browser** (`webkitdirectory`) and has demo data. It will consume `/api/*`; the folder picker becomes an optional "offline/import mode".
- Sidebar with 3 areas **Projects / Usage / Stats** (the prototype already has Timeline, Agents, Milestones, Files, Usage & Costs, Statistics — remapped: Timeline/Agents/Milestones/Files become sub-tabs of Projects). Global filters persist in the URL (`#/usage?project=…&from=…`) and in `localStorage`, so navigating between areas **does not lose filters**.
- Markdown: rendering **on the server** with allowlist sanitization (no raw HTML, `javascript:` links removed, remote images blocked by the CSP). Alternative: on the client with an embedded library. Server-side is recommended, as a single auditable and testable point.
- Charts: SVG generated on the client, small in-house code (bars, lines, donut, calendar heatmap). No chart library (zero CDN).
- Follow data-visualization best practices for an accessible palette that is consistent in light and dark.

### 3.7 Extensibility (Codex/Gemini in the future)
`SessionProvider` and `MemoryProvider` are interfaces; the normalized model has `agentKind` (`claude-code | codex | gemini | …`) and `source` per record. Nothing in the UI knows about "Claude Code" beyond labels.

---

## 4. Normalized data model (summary — full version in `docs/research/SCHEMAS.md`)
`Project` · `Worktree` · `Session` · `Agent` · `UsageEvent` (1 per API request, after dedup) · `Handoff` · `Activity` (card) · `CostLine` · `Attribution`.
Keys: `Project.id` = hash of the **git common dir** (resolves worktrees of the same repository) with a *fallback* to the normalized `realpath(cwd)`, lower-cased on Windows. `UsageEvent.id` = `message.id` (fallback `requestId`, fallback line hash).

## 5. Cost strategy

### 5.1 Pricing
- `data/pricing/pricing.v<N>.json`, **versioned and user-replaceable** (`<config>/pricing.override.json`). The UI never knows prices; it receives `costUSD` and the `pricingVersion`.
- Per model (matched by id prefix/regex): `input`, `output`, `cacheRead`, `cacheWrite5m`, `cacheWrite1h` and, where applicable, tiers by context size. Records carry `ephemeral_5m` and `ephemeral_1h` separately — **both prices are used**.
- **Unknown model ⇒ `cost = null`, state `unknown_price`**. Never zero. The UI shows "—" and counts "N requests without a price" in the totals (a coverage indicator).
- **Prices for the new models (5.x family) are not in verifiable prior knowledge. No values were invented.** They were obtained **empirically**: regression of `cost-state.modelUsage[*].costUSD` against tokens (46 sessions). The result is reliable (error < 0.03 %) for **Opus 5.5** and **Sonnet 5.5** (values in §0). **Not enough data:** Haiku 5.5 (unstable fit, 0.27 % error but incoherent coefficients), Fable 5.1/5.2 (1 session each) and Opus 4.8 (none). These models enter as `unknown_price` until a source exists; the options weighed are in the decision log (§12): consult the official page vs. fill in manually vs. keep inferring.
- `cost-state` covers only **46 of 1,884 files**: it serves as the **calibration and test reference**, not as the primary cost source. Cost comes from `tokens × table`, validated against `cost-state` where it exists. The collector must **re-calibrate** on its own (command `projectpulse pricing --calibrate`) when new sessions with `cost-state` appear for a model without a price, proposing — never applying by itself — an entry for `pricing.override.json`.

### 5.2 Cost types (never mixed)
| Label | Meaning |
|---|---|
| `api_equivalent` | Tokens × table. What it **would cost on the API**. |
| `billed` | Actually billed. **Probably unavailable locally** for subscriptions [?]; only filled in if there is a reliable source (e.g. a session via API key with reported cost). |
| `subscription` | Sessions on Pro/Max: show tokens and `api_equivalent` with a "subscription — not the amount paid" badge. Account-type detection: `.credentials.json` **will not be read** (credentials). A manual configuration field (`billingMode: subscription|api|auto`) will be used and, if present, a non-sensitive signal from the transcripts. |
| `unknown` | No price or no data. |

The UI always shows the label next to the value ("≈ $12.40 API equiv.").

### 5.3 Attribution and double-counting prevention
1. **Dedup at collection:** key `message.id`, **global across files**. Measured: `usage` is identical in every line of the same id, so keeping the first occurrence suffices (no "highest output" rule). [V]
2. **Subagents:** About 100 ids appear in more than one transcript file (session↔subagent and subagent↔subagent) [V]; the global key collapses them. Attribute the event to the **agent of the file where it appeared first** and record the other as `alsoSeenIn` for auditing.
3. **Resumed/compacted handoffs:** the same `message.id` does not reappear; `/compact` generates new records — count "compactions" as an event (`system` subtype), not as duplicated cost.
4. **Attribution to activities (Correlator), in order of confidence:**
   - `exact` — (reserved) when the handoff comes with its own `session_id` (today it **does not**). If the Auto Handoff skill starts including it, the adapter will already use it.
   - `high` — the `Write` that created the file appears in the transcript (`tool_use` with `file_path` ending in the handoff's name). **Confirmed on real data (19 occurrences)** [V]: gives the exact session and the exact creation instant. Limits: only valid while the transcript exists (`cleanupPeriodDays`), and handoffs written by another tool/editor leave no such trace. A `Write` may occur in a subagent — also search `subagents/`.
   - `medium` — same project, and the file's `timestamp` falls between the first and last record of a single active session.
   - `low` — only time window + project, with concurrent sessions.
   - `unattributed` — nothing reliable.
5. **Incremental cost:** `cost(handoff N) = Σ UsageEvent of the session with ts ∈ (ts of handoff N−1 of the same session, ts of handoff N]`. First handoff of the session: since the session start. The remainder after the last handoff is "unattributed / in progress".
6. **Reconciliation:** attributed + unattributed cost **== session total** (invariant test). Always checked against `cost-state` when available (difference shown in Stats > data quality).

## 6. Cache and incremental processing

### 6.1 Storage: partitioned JSON (SQLite discarded for now)
**Rationale for not using SQLite now:** `node:sqlite` is still experimental in Node 20 (v20.13 does not have it); `better-sqlite3` requires a native binary per platform (breaks "zero dependencies" and marketplace distribution). 11 GB of JSONL reduce to small aggregates; what is persisted are **deduplicated events per day**, not the transcripts. **Trigger to reassess:** cache > ~200 MB or query > 300 ms on a large fixture. Access goes through `CacheStore` (interface), so swapping is local.

Layout in `<config>/cache/`:
```
manifest.json            schemaVersion, pricingVersion, updatedAt, files{path→{size,mtimeMs,ino,offset,headHash,tailHash}}
projects.json            projects, worktrees, branches
sessions/<yyyy-mm>.json  sessions and agents of the month
usage/<yyyy-mm>.json     normalized UsageEvents (per month: partitioning limits rewrites)
handoffs.json            handoffs + activities + attributions
stats.json               pre-computed aggregates (per day × project × model)
errors.json              collection errors (no sensitive content)
lock                     lock file (pid + ts)
```
Full schema in `docs/research/SCHEMAS.md`.

### 6.2 Incremental
- For each JSONL: stores `size`, `mtimeMs`, `offset` (bytes read up to the last complete `\n`) and a *fingerprint* of the first 4 KB (`headHash`).
- On update: `size > offset` and equal `headHash` ⇒ read only `[offset, size)`; **a final line without `\n` is not consumed** (file being written) — left for the next cycle. `size < offset` or different `headHash` ⇒ truncated/replaced ⇒ **reprocess the file** (and remove its events from the cache). File gone ⇒ mark source as `missing`; **keep** historical events by default (transcripts are deleted after `cleanupPeriodDays`=30 [D] and we want to preserve history) — configurable.
- Corrupted line: recorded in `errors.json` (file+offset, no content), continue.
- **Atomic** writes: write `*.tmp` in the same folder + `fsync` + `rename`. Only rewrite changed partitions (current month). UI interaction does not write.
- **Concurrency:** file lock (`wx` + pid + heartbeat; lock stale after 2× TTL and nonexistent pid). Multiple dashboards/instances → a single *refresher*; the others wait or serve the current cache. Failure midway ⇒ the old manifest remains valid (the manifest is the last to be swapped).
- **TTL 60 s, configurable.** On open: respond immediately from the cache; if expired, trigger a background refresh and the UI updates via polling/SSE (`/api/status`). Buttons: Refresh, Rebuild (wipes and reprocesses, behind a confirmation).
- Change of `schemaVersion` or `pricingVersion`: schema ⇒ full rebuild; pricing ⇒ **recompute costs** from the events already stored (without re-reading the JSONL).
- First run on 11 GB: *streaming* reads, skipping irrelevant types (`api-request*`, `attachment`, `file-history-*`…) without parsing the whole JSON where possible (checking the `"type":"assistant"` prefix), with a **progress bar** and CPU limit. Target to measure: < 60 s for 11 GB on SSD (the Python full-scan prototype took 13.5 s for ~10.7 GB).

## 7. Security and privacy
- **Local-first:** zero network calls at runtime (`/api` on loopback only; UI without CDN). An automated test fails if the code imports `http(s).request`/`fetch` for a non-loopback host.
- **Do not read** `.credentials.json`, `history.jsonl`, `api-request*` blocks. **Do not store** message/prompt content in the cache — only numbers and metadata (model, ids, timestamps, touched file paths). The handoffs' Markdown is read on demand from disk for the detail tab (not copied to the cache; the cache keeps the extracted title/summary).
- Read-only over `~/.claude` and `docs/handoffs`; no write API outside ProjectPulse's own directory.
- Handoff = **untrusted data**: deterministic parser, no `eval`, no interpretation of instructions; HTML sanitization; CSP.
- Logs: no content, no full home paths where possible (`~`).
- Against external pages: see §3.5.

## 8. Test plan (summary)
Unit tests (`node:test`) + synthetic fixtures (generated by script, **never** a copy of a real session): handoffs with different/invalid structures; JSONL with a partial last line; duplicated messages; subagents; several handoffs per session; unknown price; dedup; offsets; truncation; deleted file; TTL; concurrent lock (two processes); rebuild; Auto Handoff absent; Windows/POSIX paths (CI matrix win/linux/mac). UI: DOM tests without jsdom (static HTML + smoke test in a browser via **optional** Playwright, dev only) covering navigation, filters, charts, icons, light/dark. Invariant test: **attributed + unattributed sum = total**. Performance test with a generated 1 GB fixture.

## 9. Detailed roadmap

| Phase | Deliverables | Exit criterion | Status |
|---|---|---|---|
| **0** | This plan + attachments | Plan approved | Done |
| **1a — Spike (first)** | Smallest possible prototype: `plugin.json` with `dependencies`, `marketplace.json` with allowlist, mod with 3 buttons in `AbovePrompt` opening a "hello" page served by `node:http` on loopback, `doctor` | Answers with evidence: (1) can the mod start/keep the server (or does it need the detached spawn)? (2) does a plugin with a missing dependency show anything? (3) does it coexist with Ponytail's row? (4) is `CLAUDE_PLUGIN_DATA` accessible to the server? Result goes into the plan before Phase 2 (see §13) | **Done** |
| **1b — Foundation** | Final structure, configuration (`userConfig`), slash commands, CI, test skeleton | Buttons in the marked region; Auto Handoff absent/disabled/wrong-version documented | **Done** |
| **2 — Data collection** | Providers, handoff parser, project/worktree/agent resolvers, normalization | Green fixtures; projects on the maintainer's machine grouped correctly | **Done** (providers, parser and resolvers; real-data counts in the README) |
| **3 — Usage & cost** | Collector + global dedup, versioned pricing (filled from the **official pricing page**, single read, checked against `cost-state`), calculator, correlator; **draft PR to obie/auto-handoff** (frontmatter `session_id`/`model`) for maintainer review — nothing is sent without explicit authorization | **Reconciliation with `cost-state` within tolerance (target ≤ 2 %)** and sum = total invariant | **Done**, reconciliation holds on real data; the upstream PR stays a local draft ([`proposals/`](proposals/auto-handoff-session-metadata.md)) and is not sent |
| **4 — Cache** | CacheManager, incremental, lock, TTL, rebuild | Failure/concurrency tests; 11 GB under the time target | **Done** (cold ~16 s for 10 GB, warm ~1 s) |
| **5 — Dashboard** | Server + UI (Projects/Usage/Stats) from the prototype | Visual review in light/dark | **Done**, polish in progress |
| **6 — Validation** | win/linux/mac matrix, performance, accessibility | CI green | **In progress** (CI green on 3 OS x Node 20/22; real-session validation pending) |
| **7 — Distribution** | Complete docs, `claude plugin validate`, marketplace, CHANGELOG | Installs and updates via `/plugin install` | **In progress** (docs done; marketplace pending) |

## 10. Risks, limitations and alternatives

| # | Risk / limitation | Impact | Mitigation / alternative |
|---|---|---|---|
| R1 | JSONL is not a public interface and changes between versions [D] | Collection silently breaks | Tolerant parser + **Claude Code version recorded per event** + contract tests with per-version fixtures + a UI warning when an "assistant" record has no recognizable `usage`. Alternative/complement: also capture through the mod (`turn.complete`, `$.session.usage()`), which is an official API, writing to our own ledger — covers only sessions **with ProjectPulse active**, hence a supplement, not the base. |
| R2 | The server needs **Node**; a natively installed Claude Code may not leave `node` on PATH | Dashboard does not open | `doctor` checks; document Node ≥ 20 installation; **alternative:** the mod itself generates a static HTML snapshot (Ponytail "Board" mode) when Node is absent — without dynamic server-side filters, but with the data embedded. Decide in Phase 1 after measuring whether the mod can serve/run a process. |
| R3 | Handoff↔cost correlation is **inferred** | Per-activity costs may be wrong | Visible confidence levels; "unattributed" never hidden; the `tool_use Write` evidence gives `high` when the transcript exists (19 real cases confirmed [V]). |
| R12 | `CLAUDE_PLUGIN_DATA` is deleted on uninstall (consequence of choosing it) | Loss of already-cached history if the original transcript was cleaned up | `--keep-data` documented, `projectpulse export`, `doctor` warning (§3.4). |
| R4 | Prices for some models were unknown at the start | Totals could be understated | **Resolved for all models seen locally**: Opus 5.5 and Sonnet 5.5 (regression plus official page), Fable 5.1/5.2 (official page, verified), Opus 4.8 and Haiku 5.5 (official page; not verifiable against local data), with a per-request long-context tier for Haiku 5.5. Unknown models still appear as `unknown_price`, with a coverage indicator. |
| R11 | `cost-state` exists in only 46 of 1,884 files | Little reference data to validate cost | Use as a regression test, not as a source; the sum = total invariant remains valid without it. |
| R5 | `cleanupPeriodDays` = 30 deletes transcripts | History lost | Keep already-cached events; warn that old transcripts disappear; recommend a larger `cleanupPeriodDays`. |
| R6 | Claude Code restricts cross-marketplace dependencies | Two-step installation | `allowCrossMarketplaceDependenciesOn` + `/plugin marketplace add obie/auto-handoff` instructions. |
| R7 | Windows: paths with spaces/uppercase/`\`; no `grep` | Duplicated projects / failures | Central path normalization; no dependence on `grep`; Windows tests. |
| R8 | Mods only work where mods are enabled (terminal, desktop; version ≥ 2.1.287 [D]) | Buttons absent in other clients | Slash commands as fallback; `doctor` reports. |
| R9 | `Pane`/`AbovePrompt` rows stacked with Ponytail | Visual clutter | Test `AbovePromptList`; `showButtons` option. |
| R10 | Handoffs of diverse formats (custom command) | Activities misclassified | Auditable rule-based classifier, with `category = other` and `confidence`; never invent. |

## 11. Suggested improvements (not originally requested — decide before implementing)
1. **`Write` evidence in the transcript** as the main handoff→session correlation (§5.3). Impact: large precision gain, low cost. *Recommended.*
2. **"Data quality" panel** (price coverage, % attributed, divergence vs `cost-state`, collection errors). Impact: trust in the numbers. *Recommended.*
3. **CSV/JSON export** of whatever is filtered. Low cost, helps future integrations.
4. **Contribution to Auto Handoff** (PR) to include frontmatter with `session_id` and `model` in handoffs, making correlation `exact`. **Included in the roadmap (Phase 3):** the draft is prepared on a fork/branch **outside** the installed copy, and the PR is only sent with explicit authorization (public action).
5. **Budget limit/alerts** (e.g. a warning when the day's equivalent cost exceeds X). Out of scope; recorded only.

## 12. Decision log

Decisions taken during Phase 0 (2026-12-07).

| # | Topic | Decision | Rationale |
|---|---|---|---|
| 1 | Stack | **JavaScript ESM (`.mjs`) with JSDoc types, `// @ts-check` and `src/types.d.ts`; no build step; zero runtime dependencies; `tsc` only as an optional dev check.** (Initially chosen as "TypeScript/Node, zero runtime dependencies"; refined after the spike.) | The mod ecosystem is JS/TS; no build/`dist/` means the files that run are the files committed; type safety is kept through JSDoc; no supply-chain surface at runtime. |
| 2 | Integration | **Buttons in `AbovePrompt` + dashboard in the browser**; slash commands as fallback; no `Pane` | Official mechanism, same region as Ponytail; a pane is too small for rich charts and filters. |
| 3 | Prices without data | **Consult the official page in Phase 3** (single read, nothing sent), validating with `cost-state` | Avoids invented numbers; `cost-state` gives an independent check. |
| 4 | Order | **Phase 1 spike first** (§9, Phase 1a) | Retire the biggest unknowns (server lifetime, dependency behavior, button coexistence) before building on them. |
| 5 | Cache/config | **`${CLAUDE_PLUGIN_DATA}`** (with the mitigations in §3.4; the uninstall-removes-data conflict is recorded as R12) | Survives plugin updates; official location. |
| 6 | Name | **ProjectPulse** (plugin `projectpulse`) | — |
| 7 | License | **MIT** (assumed) | Compatible with all dependencies. |
| 8 | PR to Auto Handoff | **Included in the roadmap (Phase 3)**; sent only with explicit authorization | Makes correlation `exact`, but is a public action. |
| 9 | Cache format | Partitioned JSON; SQLite only on a trigger (§6.1) | Zero native dependencies; derived, rebuildable data; reassess when cache > ~200 MB or queries > 300 ms. |

---

## 13. Addendum — Phase 1a spike results (2026-12-07)

**Delivered:** `.claude-plugin/{plugin,marketplace}.json`, `hooks/{hooks.json,buttons.tsx}`, `src/{cli,doctor}.mjs`, `src/server/server.mjs`, `tests/`, `README.md`.
**Verified:** `claude plugin validate .` passes (accepts `dependencies` with `marketplace` and `allowCrossMarketplaceDependenciesOn`); `node --test tests/` 5/5; `claude plugin test .` 2/2 (3 buttons, open argv, refusal of non-loopback URLs); `doctor` against the maintainer's real environment returns Auto Handoff `ok 0.1.0` via `claude plugin list --json`; `serve --detach` returns in ~0.24 s and the server survives.

| Plan unknown | Result |
|---|---|
| Can the mod start a long-running server? | `$.process.run` **has no `detached` option** and kills the child on timeout (30 s, max 10 min); `$.process.spawn/open` die with the session. **Adopted solution:** `run(['node', cli, 'serve', '--detach'])`; the CLI relaunches the server detached and exits in < 1 s, printing the URL. Child survival **under the engine** is **not yet tested live** (only through a shell). |
| Opening the browser | No API; uses `cmd /c start`/`open`/`xdg-open` like Ponytail, with the URL validated by a loopback regex. `<Link href>` remains a possible fallback. |
| Plugin path and data folder | `$.plugin.root` and `$.process.hookEnv()` (provides `CLAUDE_PLUGIN_DATA`, creates the folder). Resolves R12 / the cache decision. |
| Coexistence with Ponytail | Since 2.1.323 each plugin has its own row in `AbovePrompt`; it is **not possible** to join the *same* row. Our row is separate; order adjustable via `AbovePromptList` (not implemented). |
| Missing dependency | Docs: the plugin is disabled and the error appears in `/plugin` and in `claude plugin list --json` (`errorDetails[].type = dependency-unsatisfied`). **The mod will not run** — so the mod's `doctor` does not help in this case; `/plugin` is the warning. Not tested by uninstalling Auto Handoff (other plugins are not altered). |
| `claude` on the server's PATH | `doctor` uses `claude plugin list --json` with a file fallback. The fallback was written against fixtures; **the real format of `installed_plugins.json` matches** (`{version, plugins:{id:[{version,installPath}]}}`), but the `enabledPlugins` branch still needs a real test. |

**Changes of course:** (1) the server/CLI are plain **`.mjs`** in the spike so no build is required; this was then **adopted as the final stack decision** (JSDoc + `// @ts-check` + `src/types.d.ts`, `tsc` only as an optional dev check) instead of compiled TypeScript with a versioned `dist/` (see §3.3 and §12 #1). (2) `plugin.json` does not list `hooks` — `hooks/hooks.json` is loaded by convention.

**Pending validation in a real session:**
1. `claude --plugin-dir <repo>` and confirm that the "ProjectPulse · Projects Usage Stats" row appears next to Ponytail's.
2. Click **Usage**: it should open the browser at `http://127.0.0.1:<port>/#/usage` with the "hello" page; clicking again should reuse the server.
3. Optional: temporarily disable `auto-handoff` and see the message in `/plugin` (missing-dependency test).

## 14. Implementation notes: where the code differs from this plan

This plan is the design record. The code is authoritative; the main differences are:

- **Cache layout (§6.1):** the implementation writes `<data dir>/cache/{manifest.json, usage/YYYY-MM.json, sessions.json, handoffs.json, errors.json, lock}`. There is no precomputed `stats.json` and no `ino`/`tailHash` per file; costs and the correlator run when the dataset is built, so a pricing change never requires a rescan. See [`CACHE.md`](CACHE.md).
- **Attribution confidence:** `high | medium | low | unattributed`. `exact` is reserved for the Auto Handoff metadata proposal and is not produced today; the incremental cost lives in `attribution.usage.usd`. See [`ATTRIBUTION.md`](ATTRIBUTION.md).
- **Decided not to implement** (maintainer decision, 2026-12-07): a `projectpulse export` command and a `doctor` warning about history loss on uninstall. The risk is accepted and documented in [`INSTALLATION.md`](INSTALLATION.md) (uninstall with `--keep-data`).
- **Not implemented yet:** a user-facing `keepMissing` setting (it is an `Engine` option fixed to `true`), and a UI warning when assistant records lack a recognizable `usage` block (only per-scan counters exist).
- **Handoff text in the cache:** the parsed section text and activity summaries are cached; the raw Markdown file is not.
- **Slash commands** are registered by the mod itself, so they cost no model tokens.
