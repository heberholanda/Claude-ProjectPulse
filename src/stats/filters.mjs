// @ts-check
// Filter parsing, period resolution and dataset filtering. Pure functions, no I/O.
//
// SEMANTICS
//  - project/repo/branch/agent/session/model match EVENTS through their own fields
//    (event.projectId, project.gitRemote||project.name, event.gitBranch (falls back to the session's),
//    event.agentId, event.sessionId, event.model).
//  - category/status/q apply to ACTIVITIES only (q: case-insensitive substring of title, summary or files).
//    Usage queries ignore them.
//  - For activities, project/repo/period use the activity row; branch/agent/session/model/cost go through the
//    attribution: attribution.sessionId (session branch, session agents, session id), usage.models, usage.usd.
//    An activity without attribution never matches a branch/agent/session/model/cost filter.
//  - Period: [from, to) in LOCAL days (see resolvePeriod). Records with an unparsable timestamp are ignored.
//  - costMin/costMax on usage events = per-SESSION total cost, computed over the events that pass every other
//    filter (period included). Sessions without any priced event have unknown cost and are excluded when a bound is set.
//    On activities = attributed cost (attribution.usage.usd); activities with null cost are excluded only when a bound is set.
//  - All filters combine with AND; values of a repeatable key combine with OR.
import { DAY_MS, normalizeTz, dayOf, dayStartMs, parseDay, offsetMs } from './tz.mjs';
import { getIndex } from './indices.mjs';

/** @typedef {import('../types.d.ts').Dataset} Dataset */
/** @typedef {import('../types.d.ts').Filters} Filters */
/** @typedef {import('../types.d.ts').PricedEvent} PricedEvent */
/** @typedef {import('../types.d.ts').ActivityRow} ActivityRow */
/** @typedef {{ now?: Date | number | string, tz?: string }} TimeOpts */
/** @typedef {{ fromMs: number | null, toMs: number | null }} Range */

const LIST_KEYS = ['project', 'repo', 'branch', 'agent', 'session', 'model', 'category', 'status'];
const PERIODS = new Set(['today', '7', '14', '30', '90', 'all', 'custom']);

/**
 * Parses a query string / plain object into Filters. Never throws; unknown keys and invalid values are dropped.
 * Repeatable keys accept repeated params or arrays; values are trimmed, empties dropped, duplicates removed.
 * @param {URLSearchParams | Record<string, unknown> | null | undefined} input
 * @returns {Filters}
 */
export function parseFilters(input) {
  /** @type {Filters} */
  const out = {};
  try {
    /** @type {(k: string) => string[]} */
    let all;
    /** @type {(k: string) => string | null} */
    let first;
    if (input && typeof /** @type {any} */ (input).getAll === 'function') {
      const sp = /** @type {URLSearchParams} */ (input);
      all = (k) => sp.getAll(k);
      first = (k) => sp.get(k);
    } else if (input && typeof input === 'object') {
      const o = /** @type {Record<string, unknown>} */ (input);
      all = (k) => {
        const v = o[k];
        const arr = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
        return arr.filter((x) => typeof x === 'string' || typeof x === 'number').map(String);
      };
      first = (k) => { const a = all(k); return a.length ? a[0] : null; };
    } else return out;
    for (const k of LIST_KEYS) {
      const vals = [...new Set(all(k).map((s) => s.trim()).filter(Boolean))];
      if (vals.length) /** @type {any} */ (out)[k] = vals;
    }
    const period = (first('period') || '').trim();
    if (PERIODS.has(period)) out.period = /** @type {any} */ (period);
    for (const k of /** @type {const} */ (['from', 'to'])) {
      const v = (first(k) || '').trim();
      if (v && parseDay(v) !== null) out[k] = v.slice(0, 10);
    }
    for (const k of /** @type {const} */ (['costMin', 'costMax'])) {
      const raw = (first(k) || '').toString().trim();
      if (raw !== '') { const n = Number(raw); if (Number.isFinite(n) && n >= 0) out[k] = n; }
    }
    const q = (first('q') || '').trim().slice(0, 200);
    if (q) out.q = q;
  } catch { /* never throws */ }
  return out;
}

/** @param {Date | number | string | undefined} now */
function nowMs(now) {
  if (now === undefined) return Date.now();
  const t = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now);
  return Number.isFinite(t) ? t : Date.now();
}

/**
 * Range in epoch ms. `to` is EXCLUSIVE. null bound = open. prev* = immediately preceding period of equal length
 * (null for 'all' or an open-start custom range).
 * @param {Filters} f @param {TimeOpts} [opts]
 */
export function resolveRangeMs(f, opts = {}) {
  const tz = normalizeTz(opts.tz);
  const now = nowMs(opts.now);
  const today = dayOf(now, tz);
  const period = f?.period || 'all';
  /** @type {number | null} */ let fromDay = null;
  /** @type {number | null} */ let toDayEx = null; // exclusive day
  if (period === 'today') { fromDay = today; toDayEx = today + 1; }
  else if (period === '7' || period === '14' || period === '30' || period === '90') { fromDay = today - (Number(period) - 1); toDayEx = today + 1; }
  else if (period === 'custom') {
    const a = f.from ? parseDay(f.from) : null;
    const b = f.to ? parseDay(f.to) : null;
    if (a === null && b === null) { /* behaves like 'all' */ }
    else {
      fromDay = a;
      toDayEx = (b === null ? today : b) + 1;
      if (fromDay !== null && toDayEx <= fromDay) { const t = fromDay; fromDay = toDayEx - 1; toDayEx = t + 1; } // swapped bounds
    }
  }
  const at = (/** @type {number|null} */ d) => (d === null ? null : dayStartMs(d, tz));
  const len = fromDay !== null && toDayEx !== null ? toDayEx - fromDay : null;
  return {
    fromMs: at(fromDay), toMs: at(toDayEx),
    prevFromMs: len !== null && fromDay !== null ? at(fromDay - len) : null,
    prevToMs: len !== null && fromDay !== null ? at(fromDay) : null,
  };
}

/**
 * Period as ISO UTC instants bounded by LOCAL day boundaries. from inclusive, to EXCLUSIVE, null = open.
 * Periods: today, 7/14/30/90 (N local days ending today, inclusive), all, custom (from/to are local dates, inclusive;
 * missing `to` = today; missing both = all). Default (no period) = all.
 * @param {Filters} filters @param {Date | number | string} [now] @param {string} [tz] IANA zone, default = system
 * @returns {{ from: string | null, to: string | null, prevFrom: string | null, prevTo: string | null }}
 */
export function resolvePeriod(filters, now, tz) {
  const r = resolveRangeMs(filters, { now, tz });
  const iso = (/** @type {number|null} */ v) => (v === null ? null : new Date(v).toISOString());
  return { from: iso(r.fromMs), to: iso(r.toMs), prevFrom: iso(r.prevFromMs), prevTo: iso(r.prevToMs) };
}

/** @param {string[] | undefined} a */
const toSet = (a) => (a && a.length ? new Set(a) : null);

/**
 * Selects event indices (into ds.events) that pass the filters inside an explicit range.
 * @param {Dataset} ds @param {Filters} f @param {Range} range
 * @returns {number[]}
 */
export function selectEventIdx(ds, f, range) {
  const ix = getIndex(ds);
  const ev = ds.events || [];
  const projects = toSet(f.project), repos = toSet(f.repo), branches = toSet(f.branch);
  const agents = toSet(f.agent), sessions = toSet(f.session), models = toSet(f.model);
  /** @type {Set<string> | null} */
  let allowedProjects = null;
  if (projects || repos) {
    allowedProjects = new Set();
    for (const [id, key] of ix.repoKeyOf) if ((!projects || projects.has(id)) && (!repos || repos.has(key))) allowedProjects.add(id);
    if (projects) for (const id of projects) if (!ix.repoKeyOf.has(id) && !repos) allowedProjects.add(id); // unknown project ids still match event.projectId
  }
  const { fromMs, toMs } = range;
  /** @type {number[]} */
  const out = [];
  for (let i = 0; i < ev.length; i++) {
    const t = ix.tsMs[i];
    if (t !== t) continue;
    if (fromMs !== null && t < fromMs) continue;
    if (toMs !== null && t >= toMs) continue;
    const e = ev[i];
    if (allowedProjects && !allowedProjects.has(e.projectId)) continue;
    if (sessions && !sessions.has(e.sessionId)) continue;
    if (agents && !agents.has(e.agentId)) continue;
    if (models && !models.has(e.model)) continue;
    if (branches) {
      const b = e.gitBranch ?? ix.sessionById.get(e.sessionId)?.gitBranch;
      if (b === undefined || !branches.has(b)) continue;
    }
    out.push(i);
  }
  if (f.costMin === undefined && f.costMax === undefined) return out;
  /** @type {Map<string, {sum: number, priced: number}>} */
  const per = new Map();
  for (const i of out) {
    const e = ev[i];
    let s = per.get(e.sessionId);
    if (!s) { s = { sum: 0, priced: 0 }; per.set(e.sessionId, s); }
    if (isPriced(e)) { s.sum += /** @type {number} */ (e.costUsd); s.priced++; }
  }
  const lo = f.costMin ?? -Infinity, hi = f.costMax ?? Infinity;
  return out.filter((i) => {
    const s = /** @type {{sum: number, priced: number}} */ (per.get(ev[i].sessionId));
    return s.priced > 0 && s.sum >= lo && s.sum <= hi;
  });
}

/** An event is priced iff it has a numeric cost and is not flagged unknown. null is never treated as 0. @param {PricedEvent} e */
export function isPriced(e) { return typeof e.costUsd === 'number' && e.costUsd === e.costUsd && e.costState !== 'unknown_price'; }

/**
 * Events passing all event-level filters, including the period resolved with opts.now / opts.tz.
 * @param {Dataset} ds @param {Filters} f @param {TimeOpts} [opts] @returns {PricedEvent[]}
 */
export function applyEventFilters(ds, f, opts = {}) {
  const r = resolveRangeMs(f || {}, opts);
  const ev = ds.events || [];
  return selectEventIdx(ds, f || {}, r).map((i) => ev[i]);
}

/** Attributed cost of an activity: null if no usable attribution/usage or all its requests were unpriced. @param {import('../types.d.ts').AttributionRow | undefined} a */
export function attributedCost(a) {
  const u = a?.usage;
  if (!u || a?.confidence === 'unattributed') return null;
  if (u.requests > 0 && u.unpricedRequests >= u.requests) return null;
  return typeof u.usd === 'number' ? u.usd : null;
}

/** True when any filter that only activities understand is set. @param {Filters} f */
export function hasActivityFilters(f) {
  return !!(f.category?.length || f.status?.length || f.q || f.branch?.length || f.agent?.length || f.session?.length || f.model?.length || f.costMin !== undefined || f.costMax !== undefined);
}

/**
 * Selects activities passing all filters within an explicit range. Activities carrying an invalid ts are dropped.
 * @param {Dataset} ds @param {Filters} f @param {Range} range @returns {ActivityRow[]}
 */
export function selectActivities(ds, f, range) {
  const ix = getIndex(ds);
  const projects = toSet(f.project), repos = toSet(f.repo), branches = toSet(f.branch);
  const agents = toSet(f.agent), sessions = toSet(f.session), models = toSet(f.model);
  const cats = toSet(f.category), statuses = toSet(f.status);
  const q = f.q ? f.q.toLowerCase() : null;
  const costBound = f.costMin !== undefined || f.costMax !== undefined;
  const lo = f.costMin ?? -Infinity, hi = f.costMax ?? Infinity;
  const needAttr = !!(branches || agents || sessions || models || costBound);
  return (ds.activities || []).filter((a) => {
    const t = Date.parse(a.ts);
    if (t !== t) return false;
    if (range.fromMs !== null && t < range.fromMs) return false;
    if (range.toMs !== null && t >= range.toMs) return false;
    if (projects && !projects.has(a.projectId)) return false;
    if (repos && !repos.has(/** @type {string} */ (ix.repoKeyOf.get(a.projectId)))) return false;
    if (cats && !cats.has(a.category)) return false;
    if (statuses && !(a.status && statuses.has(a.status))) return false;
    if (q && !((a.title || '').toLowerCase().includes(q) || (a.summary || '').toLowerCase().includes(q) || (a.files || []).some((x) => x.toLowerCase().includes(q)))) return false;
    if (needAttr) {
      const at = ix.attribByHandoff.get(a.handoffId);
      const sid = at?.sessionId;
      if (sessions && !(sid && sessions.has(sid))) return false;
      if (branches) {
        const b = sid ? ix.sessionById.get(sid)?.gitBranch ?? ds.sessionMeta?.[sid]?.gitBranch : undefined;
        if (!b || !branches.has(b)) return false;
      }
      if (agents) {
        const set = sid ? ix.sessionAgents.get(sid) : undefined;
        if (!set || ![...agents].some((x) => set.has(x))) return false;
      }
      if (models && !(at?.usage?.models || []).some((m) => models.has(m))) return false;
      if (costBound) {
        const c = attributedCost(at);
        if (c === null || c < lo || c > hi) return false;
      }
    }
    return true;
  });
}

/**
 * Activities passing all activity-level filters, including the resolved period.
 * @param {Dataset} ds @param {Filters} f @param {TimeOpts} [opts] @returns {ActivityRow[]}
 */
export function applyActivityFilters(ds, f, opts = {}) {
  return selectActivities(ds, f || {}, resolveRangeMs(f || {}, opts));
}

export { DAY_MS, offsetMs };
