// Contrato compartilhado entre providers, resolvers, pricing, correlator e cache.
// Source of truth: docs/research/SCHEMAS.md. Monetary values: number | null (null = unknown, NEVER 0).

export type AgentKind = 'claude-code' | 'codex' | 'gemini' | 'other';

export interface Source {
  provider: string;       // ex.: 'claude-jsonl', 'auto-handoff'
  file: string;           // caminho absoluto normalizado do arquivo de origem
  offset?: number;        // byte inicial da linha no arquivo
}

export interface Project {
  id: string;             // stable hash (git common dir | normalized path)
  name: string;
  rootPaths: string[];    // roots/worktrees already seen, normalized
  gitRemote?: string;     // sem credenciais
  branches: string[];
  firstActivityTs?: string;
  lastActivityTs?: string;
  kind: 'repo' | 'folder' | 'system';
}

export interface Session {
  id: string; agentKind: AgentKind; projectId: string; cwd: string;
  gitBranch?: string; claudeVersion?: string; entrypoint?: string; title?: string;
  startTs: string; endTs: string; activeMs?: number;
  files: string[];
}

export interface Agent { id: string; sessionId: string; role: 'main' | 'subagent'; type?: string; }

export interface UsageEvent {
  id: string;             // message.id (dedup GLOBAL entre arquivos)
  sessionId: string; agentId: string; cwd: string; gitBranch?: string;
  ts: string; model: string;
  input: number; output: number; thinking: number;
  cacheRead: number; cacheWrite5m: number; cacheWrite1h: number;
  webSearch: number; toolCalls: number;
  claudeVersion?: string;
  alsoSeenIn?: string[];  // outros arquivos onde o mesmo id apareceu
  source: Source;
}

export interface HandoffWriteEvidence {   // tool_use Write/Edit em docs/handoffs
  sessionId: string; agentId: string; ts: string; filePath: string; source: Source;
}

export interface SessionMeta {            // non-monetary events of a session
  sessionId: string; cwd?: string; gitBranch?: string; claudeVersion?: string; entrypoint?: string;
  title?: string; firstTs?: string; lastTs?: string; compactions: number;
  costState?: { totalCostUSD: number; modelUsage: Record<string, { costUSD: number; inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationEphemeral5mInputTokens: number; cacheCreationEphemeral1hInputTokens: number }> };
}

export type Category = 'feature' | 'bugfix' | 'refactor' | 'architecture' | 'infrastructure' | 'database' | 'tests' | 'documentation' | 'security' | 'decision' | 'pending' | 'blocker' | 'review' | 'deployment' | 'other';

export interface Handoff {
  id: string; projectRoot: string; relPath: string; absPath: string;
  tsLocalRaw: string;     // do nome do arquivo, ex. '2026-12-05-2303' (hora local sem fuso)
  ts: string;             // ISO UTC convertido com o fuso do sistema
  tsPrecision: 'minute' | 'day';  // 'day' when the name has no HHMM (e.g. 2026-12-03-slug.md)
  mtimeMs: number; size: number; contentHash: string;
  title: string; sections: Record<string, string>;
  parseStatus: 'ok' | 'partial' | 'invalid';
}

export interface Activity {
  id: string; handoffId: string; title: string; summary: string;
  category: Category; categoryConfidence: 'explicit' | 'rule' | 'none';
  status?: 'done' | 'in_progress' | 'pending' | 'blocked';
  files: string[]; ts: string; sectionRef: string;
}

// ---- Interfaces dos providers (Adapter Pattern) ----
export interface MemoryProvider {
  readonly id: string;
  /** Project roots to search for handoffs. */
  discover(projectRoots: string[]): Promise<Handoff[]>;
  /** Corpo Markdown completo, lido do disco sob demanda (nunca do cache). */
  readBody(handoff: Handoff): Promise<string>;
  parse(markdown: string, file: { name: string; mtimeMs: number; size: number }): { handoff: Omit<Handoff, 'projectRoot' | 'relPath' | 'absPath'>; activities: Omit<Activity, 'handoffId'>[] };
}

export interface FileCursor { path: string; size: number; mtimeMs: number; offset: number; headHash: string; }

export interface ScanResult {
  cursor: FileCursor;
  status: 'ok' | 'unchanged' | 'truncated' | 'missing';
  events: UsageEvent[];
  meta: SessionMeta[];
  handoffWrites: HandoffWriteEvidence[];
  errors: { file: string; offset: number; reason: string }[];  // without the line content
}

export interface SessionProvider {
  readonly id: string;
  readonly agentKind: AgentKind;
  /** Lists transcript files (session and subagents). */
  listFiles(): Promise<{ path: string; kind: 'session' | 'subagent'; sessionId: string; agentId: string; subagentType?: string }[]>;
  /** Incremental read: only [cursor.offset, size), without consuming the last line if incomplete. */
  scan(file: { path: string; kind: 'session' | 'subagent'; sessionId: string; agentId: string }, prev?: FileCursor): Promise<ScanResult>;
}

// ---- Pricing ----
export interface BasePrice { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; webSearchPerRequest?: number; }  // USD per million tokens
// Optional long-context tier: applies per request when input + cacheRead + cacheWrite5m + cacheWrite1h > thresholdTokens.
export interface PriceRow extends BasePrice { longContext?: { thresholdTokens: number; price: BasePrice }; }
export interface PricingTable { version: string; currency: 'USD'; models: { match: string; matchType: 'exact' | 'prefix'; price: PriceRow; provenance: string }[]; }
export interface CostResult { usd: number | null; kind: 'api_equivalent'; state: 'ok' | 'unknown_price'; pricingVersion: string; }

// ---- Engine dataset (what the cache materializes and the aggregator queries) ----
export interface PricedEvent extends UsageEvent {
  projectId: string;
  costUsd: number | null;               // null = unknown price, never 0
  costState: 'ok' | 'unknown_price';
  agentRole: 'main' | 'subagent';
  agentType?: string;
}
export interface HandoffRow extends Handoff { projectId: string; }
export interface ActivityRow extends Activity { projectId: string; }
export interface AttributionRow {
  handoffId: string; sessionId?: string;
  confidence: 'high' | 'medium' | 'low' | 'unattributed';
  evidence: string[]; window?: { fromTs: string; toTs: string };
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; requests: number; usd: number; unpricedRequests: number; models: string[] };
}
export interface Dataset {
  generatedAt: string;
  pricingVersion: string;
  projects: Project[];
  sessions: Session[];
  agents: Agent[];
  events: PricedEvent[];
  handoffs: HandoffRow[];
  activities: ActivityRow[];
  attributions: AttributionRow[];
  unassigned: { input: number; output: number; cacheRead: number; cacheWrite: number; requests: number; usd: number; unpricedRequests: number };
  sessionMeta: Record<string, SessionMeta>;
  errors: { source: string; reason: string }[];
}

export interface Filters {
  project?: string[]; repo?: string[]; branch?: string[]; agent?: string[]; session?: string[]; model?: string[];
  category?: string[]; status?: string[];
  period?: 'today' | '7' | '14' | '30' | '90' | 'all' | 'custom';
  from?: string; to?: string;            // ISO dates (inclusive); required when period = 'custom'
  costMin?: number; costMax?: number;    // USD, applies to event/activity cost
  q?: string;                            // text search (activities and handoff titles/summaries)
}

export interface EngineStatus {
  cache: 'empty' | 'fresh' | 'stale' | 'refreshing';
  updatedAt?: string; ttlSeconds: number;
  refresh: { state: 'idle' | 'running' | 'failed'; startedAt?: string; finishedAt?: string; filesDone?: number; filesTotal?: number; error?: string };
  records: { events: number; sessions: number; handoffs: number; activities: number; projects: number };
  errors: number;
}
