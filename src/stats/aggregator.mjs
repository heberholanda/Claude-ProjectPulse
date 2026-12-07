// @ts-check
// Pure aggregation over an in-memory Dataset (shapes: docs/API.md). No I/O, no scores.
//
// RULES
//  - Cost sums only PRICED events. Unknown-price events add tokens/requests but never cost; they are counted in
//    `unpricedRequests`. `coverage` = priced requests / total requests (1 when there are no requests).
//    A money value is null when there are requests but none is priced (never 0); otherwise it is the sum of priced ones.
//  - tokens = input + output + cacheRead + cacheWrite (5m + 1h). `thinking` is not added (it is part of output).
//  - cacheHitRatio = cacheRead / (cacheRead + input + cacheWrite); 0 when the denominator is 0 (daily ratio: null).
//  - Averages divide by days WITH events (avgDailyCostUsd), by sessions with at least one priced event
//    (avgSessionCostUsd). avgCostPerProjectUsd divides by projects with a priced event.
//  - Activity cost = attribution.usage.usd of its handoff (incremental cost of that handoff). Several activities of one
//    handoff share that cost on their cards; avgCostPerActivityUsd therefore counts each handoff's cost once
//    (cost of distinct handoffs / activities of those handoffs). costBasis: 'incremental' or 'unattributed' (cost null).
//  - Session active time: sorted event timestamps of a session; gaps longer than 30 min count as 30 min (idle cap).
//  - Local time (tz option, default system zone): days, byHour, byWeekday (Monday first).
//  - byHour/byWeekday/calendar/sessionsPerDay/trend count EVENT requests (assistant API calls), not activities.
//  - previous = same filters over the preceding period of equal length; null when period is 'all'/open-ended.
//  - Dataset is treated as immutable (indices cached per object in a WeakMap).
import { getIndex, getCols } from './indices.mjs';
import { normalizeTz, dayStr, dayOf, weekdayOfDay, DAY_MS } from './tz.mjs';
import { resolveRangeMs, selectEventIdx, selectActivities, isPriced, attributedCost, hasActivityFilters } from './filters.mjs';

/** @typedef {import('../types.d.ts').Dataset} Dataset */
/** @typedef {import('../types.d.ts').Filters} Filters */
/** @typedef {{ now?: Date | number | string, tz?: string }} TimeOpts */

const IDLE_CAP_MS = 30 * 60 * 1000;
const MAX_FILL_DAYS = 1100;

const newAcc = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, priced: 0, unpriced: 0, cost: 0 });
/** @param {ReturnType<typeof newAcc>} a @param {import('../types.d.ts').PricedEvent} e */
function addEv(a, e) {
  a.input += e.input || 0; a.output += e.output || 0; a.cacheRead += e.cacheRead || 0;
  a.cacheWrite += (e.cacheWrite5m || 0) + (e.cacheWrite1h || 0);
  a.requests++;
  if (isPriced(e)) { a.priced++; a.cost += /** @type {number} */ (e.costUsd); } else a.unpriced++;
}
/** @param {ReturnType<typeof newAcc>} a */
const tokensOf = (a) => a.input + a.output + a.cacheRead + a.cacheWrite;
/** @param {ReturnType<typeof newAcc>} a */
const moneyOf = (a) => (a.requests > 0 && a.priced === 0 ? null : a.cost);
/** @param {ReturnType<typeof newAcc>} a */
const rowOf = (a) => ({ costUsd: moneyOf(a), tokens: tokensOf(a), input: a.input, output: a.output, cacheRead: a.cacheRead, cacheWrite: a.cacheWrite, requests: a.requests, unpricedRequests: a.unpriced });
/** @param {ReturnType<typeof newAcc>} a */
const ratioOf = (a) => { const d = a.cacheRead + a.input + a.cacheWrite; return d > 0 ? a.cacheRead / d : 0; };

/** @param {{costUsd: number|null, tokens: number}} x @param {{costUsd: number|null, tokens: number}} y */
function byCostDesc(x, y) {
  if (x.costUsd === null && y.costUsd !== null) return 1;
  if (y.costUsd === null && x.costUsd !== null) return -1;
  return (y.costUsd || 0) - (x.costUsd || 0) || y.tokens - x.tokens;
}

/** @param {Dataset} ds @param {Filters} f @param {TimeOpts} opts */
function ctxOf(ds, f, opts) {
  const ix = getIndex(ds);
  const tz = normalizeTz(opts?.tz);
  return { ds, ix, tz, f: f || {}, opts: opts || {}, r: resolveRangeMs(f || {}, opts || {}), cols: getCols(ix, tz) };
}
/** @typedef {ReturnType<typeof ctxOf>} Ctx */

/** @template K @param {Ctx} c @param {number[]} idx @param {(i: number, e: import('../types.d.ts').PricedEvent) => K} key */
function groupAcc(c, idx, key) {
  /** @type {Map<K, ReturnType<typeof newAcc>>} */
  const m = new Map();
  const ev = c.ds.events;
  for (const i of idx) {
    const k = key(i, ev[i]);
    let a = m.get(k);
    if (!a) { a = newAcc(); m.set(k, a); }
    addEv(a, ev[i]);
  }
  return m;
}

/** Day numbers to list: every day of a bounded/known span (zero-filled), or only active days when the span is huge. @param {Ctx} c @param {Iterable<number>} active */
function daySpan(c, active) {
  const days = [...active].sort((a, b) => a - b);
  let start = c.r.fromMs !== null ? dayOf(c.r.fromMs, c.tz) : days[0];
  let end = c.r.toMs !== null ? dayOf(c.r.toMs - 1, c.tz) : days[days.length - 1];
  if (start === undefined || end === undefined) return [];
  if (days.length) { start = Math.min(start, days[0]); end = Math.max(end, days[days.length - 1]); }
  if (end - start + 1 > MAX_FILL_DAYS) return days;
  const out = [];
  for (let d = start; d <= end; d++) out.push(d);
  return out;
}

// ---------------------------------------------------------------- filters options
/** Option lists for the filter bar. @param {Dataset} ds */
export function queryFilters(ds) {
  const ix = getIndex(ds);
  const models = new Set(), branches = new Set(), cats = new Set(), statuses = new Set(), repos = new Set();
  for (const e of ds.events || []) models.add(e.model);
  for (const a of ds.attributions || []) for (const m of a.usage?.models || []) models.add(m);
  for (const p of ds.projects || []) { repos.add(p.gitRemote || p.name); for (const b of p.branches || []) branches.add(b); }
  for (const s of ds.sessions || []) if (s.gitBranch) branches.add(s.gitBranch);
  for (const a of ds.activities || []) { cats.add(a.category); if (a.status) statuses.add(a.status); }
  const sorted = (/** @type {Set<string>} */ s) => [...s].filter(Boolean).sort((a, b) => a.localeCompare(b));
  return {
    projects: (ds.projects || []).map((p) => ({ id: p.id, name: p.name })).sort((a, b) => a.name.localeCompare(b.name)),
    repos: sorted(repos),
    branches: sorted(branches),
    agents: (ds.agents || []).map((a) => ({ id: a.id, label: `${a.type || a.role} (${a.id.slice(0, 8)})` })),
    sessions: (ds.sessions || []).map((s) => ({ id: s.id, title: s.title || ds.sessionMeta?.[s.id]?.title || s.id.slice(0, 8), projectId: s.projectId, startTs: s.startTs }))
      .sort((a, b) => (a.startTs < b.startTs ? 1 : a.startTs > b.startTs ? -1 : 0)),
    models: sorted(models),
    categories: sorted(cats),
    statuses: sorted(statuses),
  };
}

// ---------------------------------------------------------------- cards
/** @param {Ctx} c @param {import('../types.d.ts').ActivityRow} a */
function buildCard(c, a) {
  const at = c.ix.attribByHandoff.get(a.handoffId);
  const u = at?.usage;
  const cost = attributedCost(at);
  const sid = at?.sessionId;
  let agent;
  if (sid) for (const id of c.ix.sessionAgents.get(sid) || []) { if (c.ix.agentById.get(id)?.role === 'main') { agent = id; break; } }
  return {
    id: a.id, handoffId: a.handoffId, title: a.title, summary: a.summary, category: a.category,
    categoryConfidence: a.categoryConfidence, status: a.status, ts: a.ts,
    projectId: a.projectId, projectName: c.ix.projectById.get(a.projectId)?.name ?? a.projectId,
    sessionId: sid, agent, model: u?.models?.[0], files: a.files || [],
    attribution: { confidence: at?.confidence ?? 'unattributed', evidence: at?.evidence ?? [] },
    tokens: u ? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, requests: u.requests } : undefined,
    unpricedRequests: u?.unpricedRequests ?? 0,
    costUsd: cost,
    costBasis: /** @type {'incremental'|'unattributed'} */ (cost === null ? 'unattributed' : 'incremental'),
  };
}

/** @param {{ts: string, id: string}} a @param {{ts: string, id: string}} b */
const newestFirst = (a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---------------------------------------------------------------- projects
/**
 * @param {Dataset} ds @param {Filters} f @param {TimeOpts & { recentLimit?: number }} [opts]
 */
export function queryProjects(ds, f, opts = {}) {
  const c = ctxOf(ds, f, opts);
  const idx = selectEventIdx(ds, c.f, c.r);
  const acts = selectActivities(ds, c.f, c.r);
  const actHandoffs = new Set(acts.map((a) => a.handoffId));
  const actFilters = hasActivityFilters(c.f);
  const projSet = c.f.project?.length ? new Set(c.f.project) : null;
  const repoSet = c.f.repo?.length ? new Set(c.f.repo) : null;
  const handoffs = (ds.handoffs || []).filter((h) => {
    const t = Date.parse(h.ts);
    if (t !== t) return false;
    if (c.r.fromMs !== null && t < c.r.fromMs) return false;
    if (c.r.toMs !== null && t >= c.r.toMs) return false;
    if (projSet && !projSet.has(h.projectId)) return false;
    if (repoSet && !repoSet.has(/** @type {string} */ (c.ix.repoKeyOf.get(h.projectId)))) return false;
    return !actFilters || actHandoffs.has(h.id);
  });
  const byProj = groupAcc(c, idx, (_i, e) => e.projectId);
  /** @type {Map<string, Set<string>>} */ const pSessions = new Map(), pAgents = new Map();
  const ev = ds.events;
  for (const i of idx) {
    const e = ev[i];
    (pSessions.get(e.projectId) || pSessions.set(e.projectId, new Set()).get(e.projectId))?.add(e.sessionId);
    (pAgents.get(e.projectId) || pAgents.set(e.projectId, new Set()).get(e.projectId))?.add(e.agentId);
  }
  /** @type {Map<string, import('../types.d.ts').ActivityRow[]>} */ const pActs = new Map();
  for (const a of acts) (pActs.get(a.projectId) || pActs.set(a.projectId, []).get(a.projectId))?.push(a);
  /** @type {Map<string, number>} */ const pHand = new Map();
  for (const h of handoffs) pHand.set(h.projectId, (pHand.get(h.projectId) || 0) + 1);
  const recentLimit = opts.recentLimit ?? 3;
  const rows = [];
  for (const p of ds.projects || []) {
    const a = byProj.get(p.id) || newAcc();
    const pa = (pActs.get(p.id) || []).sort(newestFirst);
    const nh = pHand.get(p.id) || 0;
    if (a.requests === 0 && pa.length === 0 && nh === 0) continue;
    rows.push({
      id: p.id, name: p.name, rootPaths: p.rootPaths, gitRemote: p.gitRemote, branches: p.branches,
      firstTs: p.firstActivityTs, lastTs: p.lastActivityTs,
      sessions: pSessions.get(p.id)?.size || 0, agents: pAgents.get(p.id)?.size || 0,
      handoffs: nh, activities: pa.length,
      tokens: { input: a.input, output: a.output, cacheRead: a.cacheRead, cacheWrite: a.cacheWrite, requests: a.requests },
      costUsd: moneyOf(a), unpricedRequests: a.unpriced,
      recent: pa.slice(0, recentLimit).map((x) => buildCard(c, x)),
    });
  }
  return rows.sort((x, y) => (y.lastTs || '').localeCompare(x.lastTs || '') || x.name.localeCompare(y.name));
}

// ---------------------------------------------------------------- timeline
/**
 * Cards of the filtered activities, newest first, grouped by LOCAL day. Pagination is by flat offset: `cursor` is the
 * opaque string returned as `nextCursor` (null when exhausted); a day split across pages appears on both. `total` counts
 * all matching activities.
 * @param {Dataset} ds @param {Filters} f @param {TimeOpts & { limit?: number, cursor?: string | null }} [opts]
 */
export function queryTimeline(ds, f, opts = {}) {
  const c = ctxOf(ds, f, opts);
  const acts = selectActivities(ds, c.f, c.r).sort(newestFirst);
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit)) || 100));
  const start = Math.max(0, Math.floor(Number(opts.cursor)) || 0);
  const page = acts.slice(start, start + limit);
  /** @type {{ date: string, items: ReturnType<typeof buildCard>[] }[]} */
  const days = [];
  for (const a of page) {
    const date = dayStr(dayOf(Date.parse(a.ts), c.tz));
    let g = days[days.length - 1];
    if (!g || g.date !== date) { g = { date, items: [] }; days.push(g); }
    g.items.push(buildCard(c, a));
  }
  const next = start + limit;
  return { total: acts.length, days, nextCursor: next < acts.length ? String(next) : null };
}

// ---------------------------------------------------------------- usage
/** @param {Ctx} c @param {number[]} idx */
function kpisOf(c, idx) {
  const ev = c.ds.events;
  const tot = newAcc();
  const sessions = new Set(), agents = new Set(), days = new Set(), pricedSessions = new Set();
  for (const i of idx) {
    const e = ev[i];
    addEv(tot, e);
    sessions.add(e.sessionId); agents.add(e.agentId); days.add(c.cols.day[i]);
    if (isPriced(e)) pricedSessions.add(e.sessionId);
  }
  const cost = moneyOf(tot);
  return {
    costUsd: cost === null ? null : cost,
    unpricedRequests: tot.unpriced,
    coverage: tot.requests ? tot.priced / tot.requests : 1,
    totalTokens: tokensOf(tot), input: tot.input, output: tot.output, cacheRead: tot.cacheRead, cacheWrite: tot.cacheWrite,
    requests: tot.requests, activeSessions: sessions.size, activeAgents: agents.size,
    avgDailyCostUsd: cost !== null && days.size ? cost / days.size : null,
    avgSessionCostUsd: cost !== null && pricedSessions.size ? cost / pricedSessions.size : null,
    cacheHitRatio: ratioOf(tot),
  };
}

/** @param {Ctx} c @param {string} id */
function agentLabel(c, id, fallback = '') {
  const a = c.ix.agentById.get(id);
  return a ? a.type || a.role : fallback || id;
}

/** @param {Dataset} ds @param {Filters} f @param {TimeOpts & { topLimit?: number }} [opts] */
export function queryUsage(ds, f, opts = {}) {
  const c = ctxOf(ds, f, opts);
  const ev = ds.events;
  const idx = selectEventIdx(ds, c.f, c.r);
  const kpis = kpisOf(c, idx);
  const hasPrev = c.r.prevFromMs !== null;
  const previous = hasPrev ? kpisOf(c, selectEventIdx(ds, c.f, { fromMs: c.r.prevFromMs, toMs: c.r.prevToMs })) : null;

  const byDay = groupAcc(c, idx, (i) => c.cols.day[i]);
  const dayList = daySpan(c, byDay.keys());
  const daily = dayList.map((d) => { const a = byDay.get(d) || newAcc(); return { date: dayStr(d), costUsd: moneyOf(a), input: a.input, output: a.output, cacheRead: a.cacheRead, cacheWrite: a.cacheWrite, requests: a.requests, unpricedRequests: a.unpriced }; });

  const byModel = [...groupAcc(c, idx, (_i, e) => e.model)].map(([model, a]) => ({ model, costUsd: moneyOf(a), tokens: tokensOf(a), requests: a.requests, priced: a.priced > 0, unpricedRequests: a.unpriced })).sort(byCostDesc);
  const byProject = [...groupAcc(c, idx, (_i, e) => e.projectId)].map(([projectId, a]) => ({ projectId, name: c.ix.projectById.get(projectId)?.name ?? projectId, ...rowOf(a) })).sort(byCostDesc);
  /** @type {Map<string, string>} */ const agentFallback = new Map();
  const byAgent = [...groupAcc(c, idx, (_i, e) => { if (!agentFallback.has(e.agentId)) agentFallback.set(e.agentId, e.agentType || e.agentRole); return e.agentId; })]
    .map(([agentId, a]) => ({ agentId, label: agentLabel(c, agentId, agentFallback.get(agentId)), ...rowOf(a) })).sort(byCostDesc);
  /** @type {Map<string, string>} */ const sessProj = new Map();
  const bySession = [...groupAcc(c, idx, (_i, e) => { if (!sessProj.has(e.sessionId)) sessProj.set(e.sessionId, e.projectId); return e.sessionId; })]
    .map(([sessionId, a]) => {
      const s = c.ix.sessionById.get(sessionId);
      const pid = s?.projectId ?? sessProj.get(sessionId) ?? '';
      return { sessionId, title: s?.title || ds.sessionMeta?.[sessionId]?.title || sessionId.slice(0, 8), projectName: c.ix.projectById.get(pid)?.name ?? pid, ...rowOf(a) };
    }).sort(byCostDesc);
  const topLimit = opts.topLimit ?? 10;
  const topSessions = bySession.slice(0, topLimit).map((s) => ({ sessionId: s.sessionId, title: s.title, projectName: s.projectName, costUsd: s.costUsd, tokens: s.tokens, requests: s.requests, unpricedRequests: s.unpricedRequests }));

  const cacheDaily = dayList.map((d) => { const a = byDay.get(d); const den = a ? a.cacheRead + a.input + a.cacheWrite : 0; return { date: dayStr(d), ratio: den > 0 && a ? a.cacheRead / den : null }; });
  void ev;
  return { kpis, previous, daily, byModel, byProject, byAgent, topSessions, cacheEfficiency: { daily: cacheDaily, overall: kpis.cacheHitRatio } };
}

// ---------------------------------------------------------------- stats
/** @param {Dataset} ds @param {Filters} f @param {TimeOpts} [opts] */
export function queryStats(ds, f, opts = {}) {
  const c = ctxOf(ds, f, opts);
  const ev = ds.events;
  const idx = selectEventIdx(ds, c.f, c.r);
  const acts = selectActivities(ds, c.f, c.r);
  const handoffIds = new Set(acts.map((a) => a.handoffId));
  if (!hasActivityFilters(c.f)) {
    const projSet = c.f.project?.length ? new Set(c.f.project) : null;
    const repoSet = c.f.repo?.length ? new Set(c.f.repo) : null;
    for (const h of ds.handoffs || []) {
      const t = Date.parse(h.ts);
      if (t !== t || (c.r.fromMs !== null && t < c.r.fromMs) || (c.r.toMs !== null && t >= c.r.toMs)) continue;
      if (projSet && !projSet.has(h.projectId)) continue;
      if (repoSet && !repoSet.has(/** @type {string} */ (c.ix.repoKeyOf.get(h.projectId)))) continue;
      handoffIds.add(h.id);
    }
  }
  const tot = newAcc();
  const projects = new Set(), sessions = new Set(), mainAgents = new Set(), subAgents = new Set(), pricedProjects = new Set();
  const byHour = new Array(24).fill(0), byWeekday = new Array(7).fill(0);
  /** @type {Map<number, number>} */ const calendar = new Map();
  /** @type {Map<number, Set<string>>} */ const sessDay = new Map();
  /** @type {Map<string, number[]>} */ const sessTs = new Map();
  for (const i of idx) {
    const e = ev[i];
    addEv(tot, e);
    projects.add(e.projectId); sessions.add(e.sessionId);
    (e.agentRole === 'subagent' ? subAgents : mainAgents).add(e.agentId);
    if (isPriced(e)) pricedProjects.add(e.projectId);
    const d = c.cols.day[i];
    byHour[c.cols.hour[i]]++; byWeekday[weekdayOfDay(d)]++;
    calendar.set(d, (calendar.get(d) || 0) + 1);
    (sessDay.get(d) || sessDay.set(d, new Set()).get(d))?.add(e.sessionId);
    (sessTs.get(e.sessionId) || sessTs.set(e.sessionId, []).get(e.sessionId))?.push(c.ix.tsMs[i]);
  }
  for (const a of acts) projects.add(a.projectId);

  let activeMsSum = 0, activeN = 0;
  for (const arr of sessTs.values()) {
    if (arr.length < 2) continue;
    arr.sort((a, b) => a - b);
    let ms = 0;
    for (let k = 1; k < arr.length; k++) ms += Math.min(arr[k] - arr[k - 1], IDLE_CAP_MS);
    activeMsSum += ms; activeN++;
  }
  // cost per activity: each handoff's attributed cost counted once, divided by the activities of the handoffs that have a cost
  /** @type {Map<string, number>} */ const hCount = new Map();
  for (const a of acts) hCount.set(a.handoffId, (hCount.get(a.handoffId) || 0) + 1);
  let actCost = 0, actCostN = 0;
  for (const [hid, n] of hCount) {
    const cost = attributedCost(c.ix.attribByHandoff.get(hid));
    if (cost !== null) { actCost += cost; actCostN += n; }
  }
  const cost = moneyOf(tot);
  const kpis = {
    activeProjects: projects.size, sessions: sessions.size, agents: mainAgents.size, subagents: subAgents.size,
    handoffs: handoffIds.size, activities: acts.length,
    avgSessionMinutes: activeN ? activeMsSum / activeN / 60000 : 0,
    avgCostPerProjectUsd: cost !== null && pricedProjects.size ? cost / pricedProjects.size : null,
    avgCostPerActivityUsd: actCostN ? actCost / actCostN : null,
  };
  /** @type {Map<string, number>} */ const cats = new Map();
  for (const a of acts) cats.set(a.category, (cats.get(a.category) || 0) + 1);
  const categories = [...cats].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

  const days = [...calendar.keys()].sort((a, b) => a - b);
  const byDay = groupAcc(c, idx, (i) => c.cols.day[i]);
  const trend = daySpan(c, byDay.keys()).map((d) => { const a = byDay.get(d) || newAcc(); return { date: dayStr(d), requests: a.requests, costUsd: moneyOf(a) }; });

  const models = [...groupAcc(c, idx, (_i, e) => e.model)].map(([model, a]) => ({ model, requests: a.requests, share: tot.requests ? a.requests / tot.requests : 0, tokens: tokensOf(a), costUsd: moneyOf(a), priced: a.priced > 0 }))
    .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model));
  /** @type {Map<string, Set<string>>} */ const pSess = new Map();
  /** @type {Map<string, Set<string>>} */ const aSess = new Map();
  for (const i of idx) {
    const e = ev[i];
    (pSess.get(e.projectId) || pSess.set(e.projectId, new Set()).get(e.projectId))?.add(e.sessionId);
    (aSess.get(e.agentId) || aSess.set(e.agentId, new Set()).get(e.agentId))?.add(e.sessionId);
  }
  /** @type {Map<string, number>} */ const pActs = new Map();
  for (const a of acts) pActs.set(a.projectId, (pActs.get(a.projectId) || 0) + 1);
  const cmpProjects = [...groupAcc(c, idx, (_i, e) => e.projectId)].map(([projectId, a]) => ({ projectId, name: c.ix.projectById.get(projectId)?.name ?? projectId, ...rowOf(a), sessions: pSess.get(projectId)?.size || 0, activities: pActs.get(projectId) || 0 })).sort(byCostDesc);
  /** @type {Map<string, string>} */ const agFb = new Map();
  const cmpAgents = [...groupAcc(c, idx, (_i, e) => { if (!agFb.has(e.agentId)) agFb.set(e.agentId, e.agentType || e.agentRole); return e.agentId; })].map(([agentId, a]) => ({ agentId, label: agentLabel(c, agentId, agFb.get(agentId)), ...rowOf(a), sessions: aSess.get(agentId)?.size || 0 })).sort(byCostDesc);
  const cmpModels = models.map((m) => ({ model: m.model, requests: m.requests, tokens: m.tokens, costUsd: m.costUsd, priced: m.priced, share: m.share }));
  void DAY_MS;
  return {
    kpis, categories, byHour, byWeekday,
    calendar: days.map((d) => ({ date: dayStr(d), count: calendar.get(d) || 0 })),
    sessionsPerDay: days.map((d) => ({ date: dayStr(d), count: sessDay.get(d)?.size || 0 })),
    models: models.map((m) => ({ model: m.model, requests: m.requests, share: m.share })),
    compare: { projects: cmpProjects, agents: cmpAgents, models: cmpModels },
    trend,
  };
}
