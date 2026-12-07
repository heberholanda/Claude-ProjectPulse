// @ts-check
import { ProjectResolver } from '../resolvers/project-resolver.mjs';
import { resolveAgent } from '../resolvers/agent-resolver.mjs';
import { calculateCost } from '../pricing/cost-calculator.mjs';
import { correlate } from '../correlation/correlator.mjs';
import { deriveModel, baseName } from './model.mjs';

/**
 * @typedef {import('../types.d.ts').Dataset} Dataset
 * @typedef {import('../types.d.ts').PricedEvent} PricedEvent
 * @typedef {import('../types.d.ts').PricingTable} PricingTable
 * @typedef {import('../cache/store.mjs').CacheState} CacheState
 */

const byStr = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Builds the queryable Dataset from persisted state. Costs are computed HERE with the given pricing table
 * (nothing monetary is persisted), so a pricing change never needs a JSONL rescan. Output is fully sorted
 * so identical inputs give deep-equal datasets.
 * With `opts.consume` the raw events are removed from `state.events` while they are priced, so the raw and priced
 * copies never coexist (the caller must reload the state before using its events again).
 * @param {CacheState} state @param {{ table: PricingTable, version: string, issues?: string[] }} pricing @param {number} nowMs
 * @param {{ consume?: boolean }} [opts]
 * @returns {Dataset}
 */
export function buildDataset(state, pricing, nowMs, opts = {}) {
  const resolver = new ProjectResolver();
  const model = deriveModel(state, resolver);

  /** @type {PricedEvent[]} */
  const events = [];
  for (const [id, ev] of state.events) {
    const c = calculateCost(ev, pricing.table);
    const agent = model.agentByFile.get(ev.source.file)
      ?? resolveAgent({ sessionId: ev.sessionId, kind: ev.agentId === 'main' ? 'main' : 'subagent', agentId: ev.agentId });
    events.push({
      ...ev, agentId: agent.id, projectId: model.projectIdOfEvent(ev), costUsd: c.usd, costState: c.state,
      agentRole: agent.role, ...(agent.type ? { agentType: agent.type } : {}),
    });
    if (opts.consume) state.events.delete(id);
  }
  events.sort((a, b) => byStr(a.ts, b.ts) || byStr(a.id, b.id));

  const roots = Object.entries(state.handoffRoots).sort((a, b) => byStr(a[0], b[0]));
  const handoffs = roots.flatMap(([root, r]) => r.handoffs.map((h) => ({ ...h, projectId: resolver.resolve(root).id })));
  handoffs.sort((a, b) => byStr(a.ts, b.ts) || byStr(a.id, b.id));
  /** @type {Map<string, any[]>} */
  const actMap = new Map();
  for (const [root, r] of roots) {
    const pid = resolver.resolve(root).id;
    for (const a of r.activities) {
      let l = actMap.get(a.handoffId);
      if (!l) actMap.set(a.handoffId, (l = []));
      l.push({ ...a, projectId: pid });
    }
  }
  const activities = handoffs.flatMap((h) => actMap.get(h.id) ?? []);

  const spans = model.sessions.filter((s) => s.startTs && s.endTs).map((s) => ({ sessionId: s.id, firstTs: s.startTs, lastTs: s.endTs, projectId: s.projectId }));
  const evidence = state.evidence.slice().sort((a, b) => byStr(a.ts, b.ts) || byStr(a.filePath, b.filePath) || byStr(a.sessionId, b.sessionId) || (a.source.offset ?? 0) - (b.source.offset ?? 0));
  const costOf = (/** @type {PricedEvent} */ e) => ({ usd: e.costUsd, kind: /** @type {const} */ ('api_equivalent'), state: e.costState, pricingVersion: pricing.version });
  const corr = correlate({
    handoffs, evidence, events, sessions: spans,
    projectIdOfRoot: (root) => resolver.resolve(root).id,
    costOf: /** @type {any} */ (costOf),
  });
  const u = corr.unassigned;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    pricingVersion: pricing.version,
    projects: model.projects, sessions: model.sessions, agents: model.agents, events, handoffs, activities,
    attributions: corr.attributions.slice().sort((a, b) => byStr(a.handoffId, b.handoffId)),
    unassigned: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, requests: u.requests, usd: u.usd, unpricedRequests: u.unpricedRequests },
    sessionMeta: model.sessionMeta,
    errors: [
      ...state.errors.map((e) => ({ source: `${baseName(e.source)}${e.offset !== undefined ? '@' + e.offset : ''}`, reason: e.reason })),
      ...(pricing.issues ?? []).map((reason) => ({ source: 'pricing', reason })),
    ].sort((a, b) => byStr(a.source, b.source) || byStr(a.reason, b.reason)),
  };
}

/**
 * Reconciliation helper for diagnostics and tests: attributed + unassigned vs the total.
 * @param {Dataset} ds @returns {{ ok: boolean, totalRequests: number, attributedRequests: number, unassignedRequests: number, deltaUsd: number }}
 */
export function reconcileDataset(ds) {
  let totalUsd = 0;
  for (const e of ds.events) if (e.costUsd !== null) totalUsd += e.costUsd;
  const attributedRequests = ds.attributions.reduce((n, a) => n + (a.usage?.requests ?? 0), 0);
  const attributedUsd = ds.attributions.reduce((n, a) => n + (a.usage?.usd ?? 0), 0);
  const deltaUsd = totalUsd - attributedUsd - ds.unassigned.usd;
  return { ok: attributedRequests + ds.unassigned.requests === ds.events.length && Math.abs(deltaUsd) < 1e-6, totalRequests: ds.events.length, attributedRequests, unassignedRequests: ds.unassigned.requests, deltaUsd };
}
