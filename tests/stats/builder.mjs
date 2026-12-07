// @ts-check
// Synthetic Dataset builder. Synthetic data only: nothing here comes from a real session.

/** @typedef {import('../../src/types.d.ts').Dataset} Dataset */

/** Deterministic PRNG. @param {number} seed */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function emptyDataset() {
  /** @type {Dataset} */
  const ds = {
    generatedAt: '2026-01-01T00:00:00.000Z', pricingVersion: 'test', projects: [], sessions: [], agents: [], events: [],
    handoffs: [], activities: [], attributions: [],
    unassigned: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, usd: 0, unpricedRequests: 0 },
    sessionMeta: {}, errors: [],
  };
  return ds;
}

let seq = 0;
/** @param {Partial<import('../../src/types.d.ts').PricedEvent>} [o] @returns {import('../../src/types.d.ts').PricedEvent} */
export function ev(o = {}) {
  const id = o.id ?? `m${++seq}`;
  const costUsd = o.costUsd === undefined ? 1 : o.costUsd;
  return {
    id, sessionId: 's1', agentId: 'a1', cwd: '/x', ts: '2026-12-01T12:00:00.000Z', model: 'model-a',
    input: 100, output: 50, thinking: 0, cacheRead: 300, cacheWrite5m: 40, cacheWrite1h: 10, webSearch: 0, toolCalls: 0,
    source: { provider: 'test', file: '/x.jsonl' }, projectId: 'p1', costState: costUsd === null ? 'unknown_price' : 'ok',
    agentRole: 'main', ...o, costUsd,
  };
}

/** @param {Partial<import('../../src/types.d.ts').Project>} [o] */
export const proj = (o = {}) => ({ id: 'p1', name: 'Alpha', rootPaths: ['/a'], branches: ['main'], kind: /** @type {const} */ ('repo'), ...o });
/** @param {Partial<import('../../src/types.d.ts').Session>} [o] */
export const sess = (o = {}) => ({ id: 's1', agentKind: /** @type {const} */ ('claude-code'), projectId: 'p1', cwd: '/a', startTs: '2026-12-01T10:00:00.000Z', endTs: '2026-12-01T13:00:00.000Z', files: [], ...o });
/** @param {Partial<import('../../src/types.d.ts').Agent>} [o] */
export const agent = (o = {}) => ({ id: 'a1', sessionId: 's1', role: /** @type {const} */ ('main'), ...o });
/** @param {Partial<import('../../src/types.d.ts').ActivityRow>} [o] */
export const act = (o = {}) => ({ id: `act${++seq}`, handoffId: 'h1', title: 'Do thing', summary: 'Summary', category: /** @type {const} */ ('feature'), categoryConfidence: /** @type {const} */ ('rule'), files: [], ts: '2026-12-01T12:00:00.000Z', sectionRef: 's', projectId: 'p1', ...o });
/** @param {Partial<import('../../src/types.d.ts').AttributionRow>} [o] */
export const attr = (o = {}) => ({ handoffId: 'h1', sessionId: 's1', confidence: /** @type {const} */ ('high'), evidence: ['write'], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, requests: 2, usd: 2, unpricedRequests: 0, models: ['model-a'] }, ...o });

/**
 * Larger generated dataset (multi-project, subagents, unpriced model, handoffs + attributions).
 * @param {{ seed?: number, events?: number, days?: number, projects?: number, sessions?: number, end?: string }} [o]
 */
export function genDataset(o = {}) {
  const r = rng(o.seed ?? 1);
  const nEv = o.events ?? 2000, days = o.days ?? 40, nProj = o.projects ?? 3, nSess = o.sessions ?? 30;
  const end = Date.parse(o.end ?? '2026-12-07T15:00:00Z');
  const ds = emptyDataset();
  const models = ['model-a', 'model-b', 'model-unpriced'];
  const price = { 'model-a': 3e-6, 'model-b': 1e-5 };
  for (let p = 0; p < nProj; p++) ds.projects.push(proj({ id: `p${p}`, name: `Proj${p}`, gitRemote: p === 0 ? 'github.com/x/proj0' : undefined, branches: ['main', 'dev'] }));
  for (let s = 0; s < nSess; s++) {
    const pid = `p${s % nProj}`;
    const start = end - Math.floor(r() * days) * 86400000 - Math.floor(r() * 80000000);
    ds.sessions.push(sess({ id: `s${s}`, projectId: pid, startTs: new Date(start).toISOString(), endTs: new Date(start + 3600000).toISOString(), gitBranch: s % 2 ? 'main' : 'dev', title: `Session ${s}` }));
    ds.agents.push(agent({ id: `a${s}`, sessionId: `s${s}` }));
    ds.agents.push(agent({ id: `a${s}-sub`, sessionId: `s${s}`, role: 'subagent', type: 'explore' }));
  }
  for (let i = 0; i < nEv; i++) {
    const s = Math.floor(r() * nSess);
    const session = ds.sessions[s];
    const t = Date.parse(session.startTs) + Math.floor(r() * 7200000);
    const model = models[Math.floor(r() * models.length)];
    const input = Math.floor(r() * 2000), output = Math.floor(r() * 800), cacheRead = Math.floor(r() * 20000), w5 = Math.floor(r() * 500), w1 = Math.floor(r() * 100);
    const unit = /** @type {Record<string, number>} */ (price)[model];
    const cost = unit === undefined ? null : (input + output * 5 + cacheRead * 0.1 + w5 * 1.25 + w1 * 2) * unit;
    const sub = r() < 0.3;
    ds.events.push(ev({ id: `e${i}`, sessionId: session.id, agentId: sub ? `a${s}-sub` : `a${s}`, agentRole: sub ? 'subagent' : 'main', projectId: session.projectId, gitBranch: session.gitBranch, ts: new Date(t).toISOString(), model, input, output, cacheRead, cacheWrite5m: w5, cacheWrite1h: w1, costUsd: cost }));
  }
  const cats = /** @type {const} */ (['feature', 'bugfix', 'tests', 'documentation']);
  for (let h = 0; h < nSess; h++) {
    const session = ds.sessions[h];
    const ts = session.endTs;
    ds.handoffs.push({ id: `h${h}`, projectId: session.projectId, projectRoot: '/a', relPath: `docs/h${h}.md`, absPath: `/a/docs/h${h}.md`, tsLocalRaw: '', ts, tsPrecision: 'minute', mtimeMs: 0, size: 1, contentHash: `x${h}`, title: `Handoff ${h}`, sections: {}, parseStatus: 'ok' });
    for (let k = 0; k < 2; k++) ds.activities.push(act({ id: `act-${h}-${k}`, handoffId: `h${h}`, projectId: session.projectId, ts, category: cats[(h + k) % 4], status: k ? 'pending' : 'done', title: `Task ${h}-${k}`, files: [`src/f${h}.mjs`] }));
    const evs = ds.events.filter((e) => e.sessionId === session.id);
    const usd = evs.reduce((a, e) => a + (e.costUsd ?? 0), 0);
    ds.attributions.push(attr({ handoffId: `h${h}`, sessionId: session.id, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, requests: evs.length, usd, unpricedRequests: evs.filter((e) => e.costUsd === null).length, models: [...new Set(evs.map((e) => e.model))] } }));
  }
  return ds;
}
