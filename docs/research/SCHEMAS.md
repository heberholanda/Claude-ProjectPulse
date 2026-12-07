# Normalized model and cache schema (draft v0)

Conventions: times are ISO-8601 UTC (`ts`); handoffs carry local time without a time zone and are converted assuming the system time zone, with `tsLocalRaw` preserved. Monetary values are in USD, `number | null` (**`null` = unknown, never 0**). Every object has a `source` (`{provider, file, offset?}`) for auditing.

## Entities

```ts
type AgentKind = 'claude-code' | 'codex' | 'gemini' | 'other';

interface Project {
  id: string;                 // hash(gitCommonDir) | hash(normalizedPath)
  name: string;               // basename of the repository root
  rootPaths: string[];        // worktrees and paths already seen (normalized)
  gitRemote?: string;         // no embedded credentials
  branches: string[];
  firstActivityTs?: string; lastActivityTs?: string;
  kind: 'repo' | 'folder' | 'system';   // 'system' = C:\Windows, scratch, etc.
}

interface Session {
  id: string; agentKind: AgentKind; projectId: string;
  cwd: string; gitBranch?: string; claudeVersion?: string;
  startTs: string; endTs: string; activeMs?: number;
  title?: string;             // ai-title
  entrypoint?: string;        // cli | desktop | sdk…
  files: string[];            // source jsonl files (main + subagents)
}

interface Agent {             // main or subagent
  id: string; sessionId: string; role: 'main' | 'subagent';
  type?: string;              // from the subagent's .meta.json
}

interface UsageEvent {        // 1 per API response, post-dedup
  id: string;                 // message.id | requestId | hash
  sessionId: string; agentId: string; projectId: string;
  ts: string; model: string;
  input: number; output: number; thinking?: number;
  cacheRead: number; cacheWrite5m: number; cacheWrite1h: number;
  webSearch?: number; toolCalls?: number;
  cost: { usd: number | null; kind: 'api_equivalent'; pricingVersion: string; state: 'ok' | 'unknown_price' };
  source: Source;
}

interface Handoff {
  id: string;                 // hash(projectId + relPath)
  projectId: string; relPath: string; fileTsLocal: string; ts: string;
  mtimeMs: number; size: number; contentHash: string;
  title: string; sections: Record<string, string>;   // only the text needed for cards; the full body is read from disk on demand
  parseStatus: 'ok' | 'partial' | 'invalid';
}

interface Activity {          // timeline card
  id: string; handoffId: string; projectId: string;
  title: string; summary: string;
  category: Category;         // list from §6.2 + 'other'
  categoryConfidence: 'explicit' | 'rule' | 'none';   // explicit = section/word from the text itself
  status?: 'done' | 'in_progress' | 'pending' | 'blocked';  // only if the text says so
  files: string[];            // only paths cited in the handoff
  ts: string;                 // = handoff ts (never invented)
  sectionRef: string;
  attribution: Attribution;
}

interface Attribution {
  sessionId?: string; agentId?: string; model?: string;
  confidence: 'high' | 'medium' | 'low' | 'unattributed';   // 'exact' is reserved (needs session metadata in the handoff)
  evidence: string[];         // e.g. 'tool_use Write file_path match', 'ts within session window'
  window?: { fromTs: string; toTs: string };
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  // incremental cost is carried in usage.usd (see src/types.d.ts AttributionRow)
}
```

`Category`: `feature | bugfix | refactor | architecture | infrastructure | database | tests | documentation | security | decision | pending | blocker | review | deployment | other`.

## Cache — `manifest.json`
```json
{
  "schemaVersion": 1,
  "createdAt": "…", "updatedAt": "…",
  "pricingVersion": "pricing.v1@sha256:…",
  "ttlSeconds": 60,
  "lastRefresh": { "startedAt": "…", "finishedAt": "…", "status": "ok|partial|failed", "records": 0, "errors": 0 },
  "files": {
    "<hash(path)>": {
      "path": "~/.claude/projects/…/<sessionId>.jsonl",
      "kind": "session|subagent|handoff",
      "size": 0, "mtimeMs": 0, "ino": "…",
      "offset": 0, "headHash": "…", "lineCount": 0,
      "status": "ok|missing|truncated|corrupt"
    }
  },
  "partitions": { "usage": ["2026-11","2026-12"], "sessions": ["2026-11","2026-12"] }
}
```
Rules: the manifest is written **last** (atomic rename); `*.json` partitions are written before it via `.tmp` + `rename`; a missing partition ⇒ the cache is considered invalid for that range and is rebuilt.

## `stats.json` (aggregates)
Key `day|projectId|model|agentKind` → `{ requests, input, output, cacheRead, cacheWrite, costUsd|null, unpricedRequests, sessions }`. The heatmap by `hour×weekday` and the daily calendar derive from it. Period-over-period comparison = two queries over the same aggregate; **all charts consume `/api/*` with the same filters** (project, model, agent, period, cost, category, status, branch, session).

## Compatibility
`schemaVersion` changed ⇒ full rebuild; `pricingVersion` changed ⇒ only `cost` is recomputed; new optional field ⇒ no migration.
