// @ts-check
import { createHash } from 'node:crypto';
import path from 'node:path';
import { mergeProjects } from '../resolvers/project-resolver.mjs';
import { resolveAgent } from '../resolvers/agent-resolver.mjs';

/**
 * @typedef {import('../types.d.ts').SessionMeta} SessionMeta
 * @typedef {import('../types.d.ts').Session} Session
 * @typedef {import('../types.d.ts').Agent} Agent
 * @typedef {import('../types.d.ts').Project} Project
 * @typedef {import('../types.d.ts').UsageEvent} UsageEvent
 * @typedef {import('../cache/store.mjs').CacheState} CacheState
 * @typedef {import('../resolvers/project-resolver.mjs').ProjectResolver} ProjectResolver
 * @typedef {import('../resolvers/project-resolver.mjs').ResolvedProject} ResolvedProject
 */

const sha1 = (/** @type {string} */ s) => createHash('sha1').update(s).digest('hex');
const byStr = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/** Pseudo-project for records without a cwd. @type {ResolvedProject} */
export const UNKNOWN_PROJECT = { id: sha1('system:unknown'), name: 'System (unknown)', rootPath: '', kind: 'system', isWorktree: false, exists: false };

/**
 * Folds `delta` into `into` (mutates `into`). Compactions are deltas and are SUMMED; timestamps are
 * min/max; every other defined field of the delta overrides (the delta is the later data).
 * @param {SessionMeta} into @param {SessionMeta} delta
 */
export function mergeMetaInto(into, delta) {
  into.compactions = (into.compactions || 0) + (delta.compactions || 0);
  if (delta.firstTs && (!into.firstTs || delta.firstTs < into.firstTs)) into.firstTs = delta.firstTs;
  if (delta.lastTs && (!into.lastTs || delta.lastTs > into.lastTs)) into.lastTs = delta.lastTs;
  for (const k of /** @type {const} */ (['cwd', 'gitBranch', 'claudeVersion', 'entrypoint', 'title', 'costState'])) {
    if (delta[k] !== undefined) /** @type {any} */ (into)[k] = delta[k];
  }
  return into;
}

/**
 * Combines the per-file metas of every file into one SessionMeta per session (latest data wins).
 * @param {CacheState['fileMeta']} fileMeta @returns {Record<string, SessionMeta>}
 */
export function combineMeta(fileMeta) {
  /** @type {Map<string, SessionMeta[]>} */
  const bySid = new Map();
  for (const key of Object.keys(fileMeta).sort()) {
    for (const [sid, m] of Object.entries(fileMeta[key])) {
      let a = bySid.get(sid);
      if (!a) bySid.set(sid, (a = []));
      a.push(m);
    }
  }
  /** @type {Record<string, SessionMeta>} */
  const out = {};
  for (const sid of [...bySid.keys()].sort()) {
    const list = /** @type {SessionMeta[]} */ (bySid.get(sid)).slice().sort((a, b) => byStr(a.lastTs ?? '', b.lastTs ?? ''));
    /** @type {SessionMeta} */
    const acc = { sessionId: sid, compactions: 0 };
    for (const m of list) mergeMetaInto(acc, m);
    out[sid] = acc;
  }
  return out;
}

/**
 * Derives projects / sessions / agents from the persisted state (pure given the resolver).
 * @param {CacheState} state @param {ProjectResolver} resolver
 */
export function deriveModel(state, resolver) {
  const sessionMeta = combineMeta(state.fileMeta);
  /** @type {Map<string, { firstTs: string, lastTs: string, cwd: string }>} */
  const evBySession = new Map();
  /** @type {Map<string, { firstTs: string, lastTs: string, branches: Set<string> }>} */
  const cwdStats = new Map();
  const touchCwd = (/** @type {string} */ cwd, /** @type {string} */ first, /** @type {string} */ last, /** @type {string|undefined} */ branch) => {
    let c = cwdStats.get(cwd);
    if (!c) cwdStats.set(cwd, (c = { firstTs: '', lastTs: '', branches: new Set() }));
    if (first && (!c.firstTs || first < c.firstTs)) c.firstTs = first;
    if (last && last > c.lastTs) c.lastTs = last;
    if (branch) c.branches.add(branch);
  };
  for (const ev of state.events.values()) {
    let s = evBySession.get(ev.sessionId);
    if (!s) evBySession.set(ev.sessionId, (s = { firstTs: ev.ts, lastTs: ev.ts, cwd: '' }));
    if (ev.ts && (!s.firstTs || ev.ts < s.firstTs)) s.firstTs = ev.ts;
    if (ev.ts > s.lastTs) s.lastTs = ev.ts;
    if (ev.cwd) { s.cwd = ev.cwd; touchCwd(ev.cwd, ev.ts, ev.ts, ev.gitBranch); }
  }
  for (const m of Object.values(sessionMeta)) if (m.cwd) touchCwd(m.cwd, m.firstTs ?? '', m.lastTs ?? '', m.gitBranch);

  /** @type {Map<string, Set<string>>} */
  const filesBySid = new Map();
  /** @type {Map<string, Agent>} */
  const agents = new Map();
  /** @type {Map<string, Agent>} */
  const agentByFile = new Map();
  for (const f of Object.values(state.files)) {
    let set = filesBySid.get(f.sessionId);
    if (!set) filesBySid.set(f.sessionId, (set = new Set()));
    set.add(f.path);
    const a = resolveAgent({ sessionId: f.sessionId, kind: f.kind, agentId: f.agentId, ...(f.subagentType ? { subagentType: f.subagentType } : {}) });
    agents.set(a.id, a);
    agentByFile.set(f.path, a);
  }

  /** Memoized per cwd: events repeat a few dozen cwds 100k+ times. @type {Map<string, ResolvedProject>} */
  const cwdMemo = new Map();
  /** @param {string} cwd */
  const resolveCwd = (cwd) => {
    if (!cwd) return UNKNOWN_PROJECT;
    let r = cwdMemo.get(cwd);
    if (!r) cwdMemo.set(cwd, (r = resolver.resolve(cwd)));
    return r;
  };

  const sids = [...new Set([...Object.keys(sessionMeta), ...evBySession.keys(), ...filesBySid.keys()])].sort();
  /** @type {Session[]} */
  const sessions = [];
  /** @type {Map<string, string>} */
  const sessionCwd = new Map();
  for (const sid of sids) {
    const m = sessionMeta[sid];
    const e = evBySession.get(sid);
    const cwd = m?.cwd ?? e?.cwd ?? '';
    sessionCwd.set(sid, cwd);
    const firsts = [m?.firstTs, e?.firstTs].filter((x) => !!x).sort();
    const lasts = [m?.lastTs, e?.lastTs].filter((x) => !!x).sort();
    /** @type {Session} */
    const s = {
      id: sid, agentKind: 'claude-code', projectId: resolveCwd(cwd).id, cwd,
      startTs: firsts[0] ?? '', endTs: lasts[lasts.length - 1] ?? '',
      files: [...(filesBySid.get(sid) ?? [])].sort(),
    };
    if (m?.gitBranch) s.gitBranch = m.gitBranch;
    if (m?.claudeVersion) s.claudeVersion = m.claudeVersion;
    if (m?.entrypoint) s.entrypoint = m.entrypoint;
    if (m?.title) s.title = m.title;
    sessions.push(s);
  }

  // Projects: every distinct cwd + every stored handoff root.
  /** @type {Array<ResolvedProject & { firstTs?: string, lastTs?: string, branches?: string[] }>} */
  const resolved = [];
  for (const [cwd, c] of [...cwdStats.entries()].sort((a, b) => byStr(a[0], b[0]))) {
    resolved.push({ ...resolveCwd(cwd), ...(c.firstTs ? { firstTs: c.firstTs } : {}), ...(c.lastTs ? { lastTs: c.lastTs } : {}), branches: [...c.branches].sort() });
  }
  for (const s of sessions) if (!s.cwd) resolved.push(UNKNOWN_PROJECT);
  for (const root of Object.keys(state.handoffRoots).sort()) resolved.push(resolver.resolve(root));
  const projects = mergeProjects(resolved)
    .map((p) => ({ ...p, rootPaths: [...p.rootPaths].sort(), branches: [...p.branches].sort() }))
    .sort((a, b) => byStr(a.id, b.id));

  return {
    sessionMeta, sessions, agents: [...agents.values()].sort((a, b) => byStr(a.id, b.id)), agentByFile, projects,
    /** @param {UsageEvent} ev */
    projectIdOfEvent: (ev) => resolveCwd(ev.cwd || sessionCwd.get(ev.sessionId) || '').id,
    resolveCwd,
  };
}

/** Basename helper for sanitized error sources. @param {string} p */
export const baseName = (p) => path.basename(p.replace(/\\/g, '/'));
