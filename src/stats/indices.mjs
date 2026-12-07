// @ts-check
// Lazy per-dataset indices, cached in a WeakMap. A Dataset is treated as IMMUTABLE: a refresh
// must produce a new object (mutating one in place leaves stale indices).
import { dayOf, hourOf } from './tz.mjs';

/** @typedef {import('../types.d.ts').Dataset} Dataset */

/**
 * @typedef {object} Index
 * @property {Dataset} ds
 * @property {Float64Array} tsMs  parsed event timestamps (NaN = invalid, such events are ignored everywhere)
 * @property {Map<string, import('../types.d.ts').Project>} projectById
 * @property {Map<string, string>} repoKeyOf   projectId -> gitRemote or project name
 * @property {Map<string, import('../types.d.ts').Session>} sessionById
 * @property {Map<string, import('../types.d.ts').Agent>} agentById
 * @property {Map<string, Set<string>>} sessionAgents  sessionId -> agent ids
 * @property {Map<string, import('../types.d.ts').AttributionRow>} attribByHandoff
 * @property {Map<string, {day: Int32Array, hour: Uint8Array}>} cols per-tz local day/hour columns
 */

/** @type {WeakMap<object, Index>} */
const cache = new WeakMap();

/** @param {Dataset} ds @returns {Index} */
export function getIndex(ds) {
  let ix = cache.get(ds);
  if (ix) return ix;
  const events = ds.events || [];
  const tsMs = new Float64Array(events.length);
  for (let i = 0; i < events.length; i++) tsMs[i] = Date.parse(events[i].ts);
  const projectById = new Map();
  const repoKeyOf = new Map();
  for (const p of ds.projects || []) { projectById.set(p.id, p); repoKeyOf.set(p.id, p.gitRemote || p.name); }
  const sessionById = new Map();
  for (const s of ds.sessions || []) sessionById.set(s.id, s);
  const agentById = new Map();
  const sessionAgents = new Map();
  for (const a of ds.agents || []) {
    agentById.set(a.id, a);
    let set = sessionAgents.get(a.sessionId);
    if (!set) { set = new Set(); sessionAgents.set(a.sessionId, set); }
    set.add(a.id);
  }
  const attribByHandoff = new Map();
  for (const a of ds.attributions || []) attribByHandoff.set(a.handoffId, a);
  ix = { ds, tsMs, projectById, repoKeyOf, sessionById, agentById, sessionAgents, attribByHandoff, cols: new Map() };
  cache.set(ds, ix);
  return ix;
}

/** Local day / hour per event for a zone, computed once per (dataset, tz). @param {Index} ix @param {string} tz normalized */
export function getCols(ix, tz) {
  let c = ix.cols.get(tz);
  if (c) return c;
  const n = ix.tsMs.length;
  const day = new Int32Array(n);
  const hour = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = ix.tsMs[i];
    if (t !== t) continue;
    day[i] = dayOf(t, tz);
    hour[i] = hourOf(t, tz);
  }
  c = { day, hour };
  ix.cols.set(tz, c);
  return c;
}
