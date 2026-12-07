# Data sources

Everything ProjectPulse knows comes from files that already exist on your machine. It makes no network requests and needs no account or API key. This document lists exactly what is read, which fields are extracted, what is never read, and how fragile each source is.

## Files read

| Source | Path | Used for |
|---|---|---|
| Session transcripts | `<config>/projects/<project-folder>/<sessionId>.jsonl` | Token usage, models, timestamps, working directory, Git branch, tool-call counts, session title, handoff-write evidence. The session id is the file name. |
| Sub-agent transcripts | `<config>/projects/<project-folder>/<sessionId>/subagents/agent-<agentId>.jsonl` | Same as above, for sub-agents. |
| Sub-agent metadata | `<config>/projects/<project-folder>/<sessionId>/subagents/agent-<agentId>.meta.json` | Only the `agentType` field. |
| Handoff files | `<project root>/docs/handoffs/*.md` (case-insensitive `.md`) | Timeline, activity cards, handoff detail view. Roots come from the working directories seen in transcripts. |
| Git metadata | `<project>/.git` (directory, or a file with `gitdir:`), `HEAD`, `commondir`, `config` | Grouping worktrees and sub-folders into one project, project name, current branch, and the `origin` URL (credentials in the URL are stripped). |
| Plugin state | `claude plugin list --json`; fallback `<config>/plugins/installed_plugins.json` and `<config>/settings.json` (`enabledPlugins`) | The Auto Handoff dependency check (`doctor`). |
| Bundled prices | `data/pricing/pricing.v1.json` | Price table. |
| Price override | `<data dir>/pricing.override.json` | User prices. |

`<config>` is `CLAUDE_CONFIG_DIR` or `~/.claude`. Handoff files are also read through the path stored in the cache when you open a handoff detail; the provider re-checks that the real path is inside the project root.

ProjectPulse also writes, under its own data directory only: `cache/` (see [`CACHE.md`](CACHE.md)) and `server.json` (port, token, pid, start time; created with mode `0600`).

## Transcript records used

Each transcript line is a JSON object. The reader first applies byte-level filters, so most lines are never parsed.

| Record | How it is recognized | Fields extracted |
|---|---|---|
| `assistant` | contains `"type":"assistant"` | `sessionId`, `timestamp`, `cwd`, `gitBranch`, `version` (Claude Code version), `entrypoint`; `message.id`, `message.model`; from `message.usage`: `input_tokens`, `output_tokens`, `output_tokens_details.thinking_tokens`, `cache_read_input_tokens`, `cache_creation.ephemeral_5m_input_tokens`, `cache_creation.ephemeral_1h_input_tokens` (if the detail object is absent, `cache_creation_input_tokens` is counted as 5-minute writes), `server_tool_use.web_search_requests`. From `message.content[]` blocks of type `tool_use`: the block `id`, `name` and `input.file_path`, only to count tool calls and to detect handoff writes. |
| `cost-state` | contains `"type":"cost-state"` | `totalCostUSD` and, per model in `modelUsage`: `costUSD`, `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationEphemeral5mInputTokens`, `cacheCreationEphemeral1hInputTokens`. Kept in session metadata as a reference for pricing checks, never as the source of costs. |
| `ai-title` | contains `"type":"ai-title"` | `aiTitle`, used as the session title. |
| `system` / `compact_boundary` | contains `compact_boundary` | Counted per session (`compactions`). |

Rules applied to `assistant` lines:

- **Global de-duplication by `message.id`.** One API response is written across several lines. The first line for an id wins; other lines (also in other files) are ignored, and the other files are recorded in `alsoSeenIn`. Tool-call ids from the duplicate lines are merged so `toolCalls` counts distinct tool ids per response.
- Lines whose model is `<synthetic>` are skipped. Lines without an id, a model or a `usage` object are skipped and counted as "no usage" in the scan stats.
- Handoff-write evidence: a `Write` or `Edit` tool call whose `file_path` contains `handoffs` and ends in `.md` is recorded (`sessionId`, `agentId`, `timestamp`, normalized path). This is what produces `high` attribution confidence.

The following are skipped by prefix before any parsing: lines starting `{"type":"api-request`, `{"type":"attachment"` and `{"type":"file-history-`. Any line that does not contain one of the four markers above is skipped without parsing.

## What is stored in the cache

Numbers and metadata: event ids, session ids, agent ids, `cwd`, Git branch, timestamps, model, token counts, tool-call count, Claude Code version, the absolute path and byte offset of the source line, session titles, `cost-state` numbers, handoff-write evidence (session id, timestamp, file path), and collection errors (file path, byte offset, reason; never line content).

For handoffs the cache stores what the parser extracted: title, the text of each recognized section, the activity cards (title, summary, category, status, cited files), file size, mtime and a content hash. The full Markdown file is not copied; the detail view reads it from disk on demand.

Message text, prompts and tool results are not stored. A matching transcript line is parsed in memory, so its content passes through the process briefly, but only the fields listed above are kept.

## What is never read

- `.credentials.json` (the doctor code is explicitly read-only and never opens it).
- `history.jsonl` (typed prompts).
- `api-request*` records inside transcripts (telemetry that embeds prompt content): skipped by prefix.
- `attachment` and `file-history-*` records: skipped by prefix.
- Any content of messages, prompts or tool results beyond the fields listed above.
- Any file outside the locations in the table above.

## Handoff naming and format

ProjectPulse expects the Auto Handoff layout: `docs/handoffs/YYYY-MM-DD-HHMM-slug.md`.

- Name pattern: `YYYY-MM-DD`, optionally `-HHMM`, optionally `-slug`, then `.md`. `HHMM` is accepted only as a valid time (hour 00-23, minute 00-59); otherwise those digits belong to the slug and the time is treated as absent. An impossible date (for example month 13) makes the name invalid.
- Structure: the first level-1 heading is the title; headings of level 1 and 2 start sections. Section names are matched after lowercasing and accent folding, with English and Portuguese synonyms: Goal, Status, Decisions, Dead ends, Files, Verification, Next steps, Open questions. Unknown headings are kept as sections but produce no cards.
- Cards: top-level list items (`-`, `*`, `+`, `1.` or `1)`, at most one space of indentation) inside Decisions, Status, Next steps, Dead ends, Open questions and Files. Fenced code blocks never start an item. One handoff therefore becomes several cards.
- Card category: an item that mentions "blocked" or "bloqueado" is `blocker`; otherwise the section decides (Decisions gives `decision`; Next steps and Open questions give `pending`; Dead ends gives `other`); otherwise the first matching keyword rule in `src/providers/memory/category-rules.mjs` (`bugfix`, `refactor`, `tests`, `documentation`, `security`, `deployment`, `database`, `infrastructure`, `architecture`, `review`, `feature`); otherwise `other`. `categoryConfidence` is `explicit`, `rule` or `none` accordingly.
- Card status is set only when the text says so: a checkbox (`[ ]` pending, `[x]` done), blocked wording, any Next steps item (pending), or recognizable wording in Status items (done, pending, in progress). Otherwise it is absent. Nothing is invented.
- Files: backticked paths cited in the item text; version-like tokens are not mistaken for files.
- `parseStatus`: `invalid` if the file is empty, contains NUL bytes or is larger than 5 MiB; `partial` if the name is off-pattern, there is no level-1 heading, or no known section; otherwise `ok`.

## How timestamps are interpreted

- **Transcript timestamps** are ISO-8601 UTC strings from the `timestamp` field and are compared as strings. An event without a timestamp is stored with an empty timestamp and lands in the `unknown` usage partition.
- **Handoff timestamps** come from the file name, which has no time zone: they are interpreted in the **local time zone of the machine running ProjectPulse** and converted to UTC. With `HHMM` the precision is `minute`. Without it the precision is `day` and the time is set to 12:00 local, only as an anchor; no real time is implied. The raw name part is preserved as `tsLocalRaw`.
- A file whose name does not match the pattern falls back to its modification time; `tsLocalRaw` then starts with `mtime:` and the precision is reported as `minute`. Treat such timestamps as approximate.
- Dashboard day, hour and weekday buckets use the local time zone of the server process (the system zone). The query layer accepts an IANA zone, but the HTTP API does not expose it today.

## Retention caveat

Claude Code deletes old transcripts (`cleanupPeriodDays`, documented default 30 days). ProjectPulse keeps what it already cached: files that vanish are flagged `missing` and their events stay. History that was never cached before the transcripts were deleted cannot be recovered, and `rebuild` (or deleting the cache) discards cached history for transcripts that no longer exist. To preserve history, keep the cache (`--keep-data` on uninstall, see [`INSTALLATION.md`](INSTALLATION.md)) and raise `cleanupPeriodDays` in Claude Code if you want longer retention.

## Fragility of the internal JSONL format

Claude Code's documentation describes the transcript structure as internal, not a public interface, and it may change between versions. The fields above exist today (checked against real files), not by contract.

How the parser degrades:

- Unknown record types and unknown fields are ignored.
- A line that does not start with `{` or fails `JSON.parse` is recorded as an `invalid_json` collection error (file and byte offset only) and the scan continues. At most 1000 errors are stored; a total counter keeps counting.
- A file that cannot be scanned marks the refresh as `partial` and records `scan_failed`; other files are unaffected.
- If a field moves or is renamed, the affected events are skipped (no id, model or usage) rather than guessed, so totals would drop instead of being invented. Per-scan counters for such lines exist in the provider but are not persisted or shown in the dashboard.
- The Claude Code version is recorded per event (`claudeVersion`) and per session, so a future version-specific fix can be targeted.
- Contract tests use synthetic fixtures only.

The handoff format is also unspecified by Auto Handoff beyond convention; the parser is tolerant and marks anything unexpected as `partial` or `invalid` instead of failing.
