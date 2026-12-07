# Architecture

This document describes ProjectPulse as implemented today (version 0.1.0, unreleased). Items that are not implemented are marked **planned**. For the original design reasoning see [`PLAN.md`](PLAN.md); where the plan and the code differ, the code wins and this document follows the code.

## 1. Components

| Component | Location | Role |
|---|---|---|
| Claude Code mod | `hooks/hooks.json`, `hooks/buttons.tsx` | Draws the Projects / Usage / Stats row above the prompt and registers the slash commands `projectpulse-projects`, `projectpulse-usage`, `projectpulse-stats`. It only launches `node src/cli.mjs serve --detach --no-open --route <route>` and opens the returned URL. It reads no data. |
| CLI | `src/cli.mjs` | `serve`, `refresh`, `rebuild`, `doctor`. Resolves the data directory, builds the `Engine`, starts or reuses the server. |
| Doctor | `src/doctor.mjs` | Read-only check of the Auto Handoff plugin (installed, enabled, version `^0.1.0`) and Node version. |
| Local server | `src/server/server.mjs`, `api.mjs`, `static.mjs`, `markdown.mjs` | Loopback HTTP server: JSON API under `/api/*`, static files from `ui/`, server-side Markdown sanitizer. |
| Engine | `src/engine/engine.mjs` | Owns the cache, the lock, the refresh lifecycle and the in-memory dataset. |
| Refresh pipeline | `src/engine/refresh.mjs` | One incremental pass over a copy of the cached state. |
| Model derivation | `src/engine/model.mjs` | Derives projects, sessions and agents from the cached state. |
| Dataset builder | `src/engine/dataset.mjs` | Prices every event, runs the correlator, produces the queryable `Dataset`. |
| Cache | `src/cache/store.mjs`, `atomic.mjs`, `lock.mjs` | Partitioned JSON store, atomic writes, cross-process lock. |
| Session provider | `src/providers/session/claude-jsonl-provider.mjs`, `dedup.mjs` | Incremental reader of Claude Code transcripts. |
| Memory provider | `src/providers/memory/auto-handoff-adapter.mjs`, `handoff-parser.mjs`, `category-rules.mjs` | Discovers and parses Auto Handoff files. |
| Resolvers | `src/resolvers/project-resolver.mjs`, `paths.mjs`, `agent-resolver.mjs` | Maps working directories to projects (Git-aware), agents to stable ids. |
| Pricing | `src/pricing/pricing-provider.mjs`, `cost-calculator.mjs`, `calibrate.mjs`, `data/pricing/pricing.v1.json` | Price table, override merge, cost computation, calibration. See [`PRICING.md`](PRICING.md). |
| Correlator | `src/correlation/correlator.mjs` | Attributes incremental usage to handoffs. See [`ATTRIBUTION.md`](ATTRIBUTION.md). |
| Query layer | `src/stats/filters.mjs`, `aggregator.mjs`, `indices.mjs`, `tz.mjs` | Pure functions over the `Dataset`: filters, usage, stats, timeline, projects. |
| UI | `ui/` | Plain ES modules, no build, no external requests: `app.js` (router, filters, theme), `views/projects.js`, `views/usage.js`, `views/stats.js`, `charts.js`, `fmt.js`, `icons.js`, `util.js`, `styles.css`. `ui/prototype.html` is the original single-file prototype with demo data and is not served by the API. |
| Shared contract | `src/types.d.ts` | JSDoc types shared by every module (checked with `// @ts-check`). |

## 2. Data flow

```
 <config>/projects/**/*.jsonl            <project>/docs/handoffs/*.md
 (Claude Code transcripts, read-only)    (Auto Handoff files, read-only)
              |                                       |
              v                                       v
     SessionProvider                          MemoryProvider
     (ClaudeJsonlProvider)                    (AutoHandoffProvider)
     listFiles() / scan(file, cursor)         scan(roots) / readBody(handoff)
              |                                       |
              +------------------+--------------------+
                                 v
              runRefresh()  (copy-on-write draft of CacheState)
              - skips unchanged files via cursor (offset + head hash)
              - de-duplicates events by message id (global)
              - fingerprints handoff roots, rescans only on change
                                 |
                                 v
              CacheStore.save()  partitions first, manifest LAST
              <dataDir>/cache/{usage/YYYY-MM,sessions,handoffs,errors}.json + manifest.json
                                 |
                                 v
              Engine.getDataset()  (in memory, rebuilt when the manifest or the price table changes)
              buildDataset(): ProjectResolver + calculateCost + correlate
                                 |
                                 v
              Query layer (filters / aggregator)  -- pure functions
                                 |
                                 v
              HTTP server 127.0.0.1  -- /api/*  + static ui/
                                 ^
                                 |
              Browser dashboard (Projects / Usage / Stats)
                                 ^
              Claude Code mod (buttons + slash commands) -> cli.mjs serve --detach
```

Key properties of the flow:

- **Costs are never stored.** The cache holds token counts only. Money is computed in `buildDataset` from the current price table, so a price change never needs a transcript rescan.
- **The cache is derived data.** Deleting it is always safe while the transcripts still exist (see [`CACHE.md`](CACHE.md) for the retention caveat).
- **Handoff bodies are not cached.** The cache keeps parsed titles, sections and activity cards; the full Markdown is read from disk on demand by `Engine.readHandoffBody`.

## 3. Provider / adapter pattern

Two interfaces in `src/types.d.ts` isolate everything that is specific to a data source.

```
interface SessionProvider {
  id; agentKind                       // 'claude-code' | 'codex' | 'gemini' | 'other'
  listFiles()                         // -> [{ path, kind: 'session'|'subagent', sessionId, agentId, subagentType? }]
  scan(file, prevCursor?)             // -> ScanResult { cursor, status, events, meta, handoffWrites, errors }
}

interface MemoryProvider {
  id
  discover(projectRoots)              // -> Handoff[]
  readBody(handoff)                   // -> Markdown string, read from disk on demand
  parse(markdown, file)               // -> { handoff, activities }
}
```

Implementations shipped today:

- `ClaudeJsonlProvider` (`id: 'claude-jsonl'`, `agentKind: 'claude-code'`).
- `AutoHandoffProvider` (`id: 'auto-handoff'`). In addition to the interface it exposes `scan(roots)`, which returns handoffs and activities in one read; the refresh pipeline uses it when present.

The `Engine` constructor accepts `sessionProvider` and `memoryProvider`, so a different source can be injected without touching the pipeline. Today the engine is wired to exactly one session provider and one memory provider (the defaults); multiple simultaneous providers are **planned**, not implemented.

## 4. Engine refresh pipeline

`Engine.refresh()` and `Engine.rebuild()` call the same internal run. Both never throw: they return `{ status: 'ok' | 'partial' | 'failed' | 'skipped', ... }`.

1. **Lock.** Try to take `<dataDir>/cache/lock` (`FileLock`). If another process holds it and the caller may wait (`refresh`, `rebuild`), poll for up to 120 s. A refresh that waited and finds the cache already updated by a peer returns `skipped` (`refreshed-by-peer`). The background freshness check (`ensureFresh`) does not wait: it returns `skipped` (`locked`).
2. **Load** the store under the lock to see what a peer may have written.
3. **Load pricing** (only to record the price table version in the manifest).
4. **`runRefresh`** over a copy-on-write draft:
   1. `listFiles()` from the session provider, sorted by path.
   2. Files that vanished from disk are flagged `missing` and their events are kept (`keepMissing` defaults to `true`); with `keepMissing: false` everything derived from them is dropped.
   3. Files are scanned in batches of 4 (`scanConcurrency`). Per file, the provider compares the stored cursor (offset, size, head hash) with the file: `unchanged`, `ok` (new bytes read from the stored offset) or `truncated` (everything derived from the file is dropped and the file is re-read from byte 0). A scan that throws marks the run `partial` and records a `scan_failed` error.
   4. Events are merged by message id. An id already seen in another file stays with the first file and the other file is recorded in `alsoSeenIn`.
   5. Session metadata, handoff-write evidence and collection errors (capped at 1000 stored, with a total counter) are merged.
   6. Handoffs: the project roots come from every non-`system` project plus roots already stored. Each root gets a cheap fingerprint (file name, mtime, size of every `*.md` in the handoff directories). A root is rescanned only when its fingerprint changed. Roots under system locations are never scanned and their stored handoffs are removed.
   7. Counts and `lastRefresh` (`ok` or `partial`) are written into the draft.
5. **Commit.** `CacheStore.save(state, dirty)` writes only the dirty partitions, then the manifest last. Only after that does the engine swap its in-memory state.
6. **Failure.** Any exception leaves the previous valid cache (disk and memory) untouched; `status().refresh` becomes `{ state: 'failed', error }` with a sanitized message (no paths, no quoted fragments).
7. The lock is always released.

`Engine.status()` derives the cache state: `refreshing` (own run or a live lock held by another process), `empty` (no usable manifest), `stale` (older than `ttlSeconds`) or `fresh`.

## 5. Dataset model

`buildDataset(state, pricing, now)` returns a `Dataset` (see `src/types.d.ts`):

| Field | Content |
|---|---|
| `projects` | One per Git repository (worktrees and sub-folders of the same repository share the id, derived from the Git common directory) or per folder; `kind` is `repo`, `folder` or `system`. |
| `sessions`, `agents` | Sessions with first/last timestamp, title, branch, entrypoint, Claude Code version; agents are `main:<sessionId>` or `sub:<sessionId>:<agentId>` with the sub-agent type when known. |
| `events` | One priced event per API response (`costUsd: number \| null`, `costState: 'ok' \| 'unknown_price'`). |
| `handoffs`, `activities` | Parsed handoffs and the cards derived from them, with `projectId`. |
| `attributions` | One per handoff: confidence, evidence, window, incremental usage. |
| `unassigned` | Usage that no handoff claims. Invariant: attributed + unassigned equals the total (`reconcileDataset`). |
| `sessionMeta`, `errors` | Per-session metadata; collection errors reduced to `file-basename@offset` plus a reason, and price table issues (`source: 'pricing'`). |

The output is fully sorted, so identical inputs give deep-equal datasets. A dataset is treated as immutable: query indices are cached in a `WeakMap` keyed by the dataset object, and a refresh always produces a new object.

## 6. Security boundaries

- **Read-only sources.** ProjectPulse never writes to the Claude Code configuration directory or to handoff folders. It writes only under its own data directory (`cache/`, `server.json`).
- **Loopback server.** Binds to `127.0.0.1` only; the port is random unless `--port` is given. A per-launch 48-hex-character token arrives as `?t=` on the first request, is exchanged for an `HttpOnly; SameSite=Strict` cookie `pp_token`, and is compared in constant time. Requests without the cookie get `401`.
- **Host and Origin checks.** `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (else `421`); a present `Origin` must match the same pair (else `403`). URLs over 4096 characters get `414`. No CORS headers are sent.
- **Headers.** Strict CSP (`default-src 'none'; script-src 'self'; ... connect-src 'self'; frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `Cross-Origin-Resource-Policy: same-origin`, `X-Frame-Options: DENY`.
- **State-changing routes.** Only `POST /api/refresh` and `POST /api/rebuild`. They require the header `X-ProjectPulse: 1`, a JSON content type when a body is present, and a body under 64 KiB. They return `202` immediately and run in the background.
- **No paths from the client.** The API accepts only opaque ids (`/api/handoff/:id` requires 8-64 lowercase hex characters). The handoff path comes from the dataset, and the provider re-checks that the real path lies inside a known project root, ends in `.md` and is under 5 MiB.
- **Static files.** Resolved with `realpath` inside `ui/`; dot segments, dot-files, unknown extensions and symlink escapes are refused.
- **Untrusted content.** Handoff Markdown is never interpreted. The in-house renderer (`src/server/markdown.mjs`) escapes all text and emits only fixed tags; links are limited to `http(s)`, `mailto:` and fragments; images become alt text. `/api/handoff/:id` also returns the raw Markdown (truncated at 2,000,000 characters) for the UI to display escaped.
- **Error text.** Refresh errors are sanitized (`sanitizeError`) and `/api/status` strips the Auto Handoff `installPath` from the doctor result because it contains the user name.
- **Idle shutdown.** The server closes after `PROJECTPULSE_IDLE_MINUTES` (default 15) without requests and removes `server.json`.
- **Lock file.** Advisory only; it coordinates ProjectPulse processes, it is not a security control.

## 7. Extension points

- **Another agent (Codex, Gemini, ...)**: implement `SessionProvider` for its logs and pass it as `sessionProvider` to the `Engine`. The model already carries `agentKind` (`'claude-code' | 'codex' | 'gemini' | 'other'`) and a `source` (`provider`, `file`, `offset`) on every record. Planned work, not present today: the engine runs a single session provider, the model builder (`deriveModel`) sets `agentKind: 'claude-code'`, and the UI does not yet filter by agent kind.
- **Another memory plugin**: implement `MemoryProvider` (`discover`, `readBody`, `parse`) and pass it as `memoryProvider`. The handoff directories default to `docs/handoffs` and are an `Engine` option (`memoryDirs`), not a user setting. The handoff write-evidence used for high-confidence attribution is produced by the session provider (see [`DATA-SOURCES.md`](DATA-SOURCES.md)), so a new memory provider with a different file layout also needs its own evidence rule.
- **Another price source**: the price table is plain JSON; user entries are merged over the bundled ones (see [`PRICING.md`](PRICING.md)). A different pricing provider means replacing `loadPricing`.
- **Another storage backend**: all persistence goes through `CacheStore` (`load`, `save`, `clear`, `stamp`, `peekManifest`). See [`CACHE.md`](CACHE.md) for when a database would be reconsidered.
- **Category rules**: the keyword list in `src/providers/memory/category-rules.mjs` is plain data; the first matching rule wins.
