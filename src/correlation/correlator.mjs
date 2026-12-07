// @ts-check
/** @typedef {import('../types').Handoff} Handoff */
/** @typedef {import('../types').UsageEvent} UsageEvent */
/** @typedef {import('../types').HandoffWriteEvidence} HandoffWriteEvidence */
/** @typedef {import('../types').CostResult} CostResult */

const GRACE_MS = 60_000; // the handoff name only has HH:MM: the real instant may fall up to 59 s later

/** @param {string} p */
const norm = p => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * @typedef {{ sessionId: string, firstTs: string, lastTs: string, projectId?: string }} SessionSpan
 * @typedef {{ input:number, output:number, cacheRead:number, cacheWrite:number, requests:number, usd:number, unpricedRequests:number, models:string[] }} UsageSum
 * @typedef {{
 *   handoffId: string, sessionId?: string,
 *   confidence: 'high'|'medium'|'low'|'unattributed',
 *   evidence: string[], window?: { fromTs: string, toTs: string },
 *   usage?: UsageSum
 * }} Attribution
 */

/** @returns {UsageSum} */
const emptySum = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, usd: 0, unpricedRequests: 0, models: [] });

/**
 * @param {UsageSum} s @param {UsageEvent} e @param {(e: UsageEvent) => CostResult} costOf
 */
function add(s, e, costOf) {
  s.input += e.input; s.output += e.output; s.cacheRead += e.cacheRead; s.cacheWrite += e.cacheWrite5m + e.cacheWrite1h;
  s.requests++;
  const c = costOf(e);
  if (c.usd === null) s.unpricedRequests++; else s.usd += c.usd;
  if (!s.models.includes(e.model)) s.models.push(e.model);
}

/**
 * Atribui consumo incremental a cada handoff.
 * Invariante: soma(handoffs) + soma(unassigned) == total dos eventos de entrada (checado em `reconcile`).
 * @param {{
 *   handoffs: Handoff[], evidence: HandoffWriteEvidence[], events: UsageEvent[], sessions: SessionSpan[],
 *   projectIdOfRoot: (root: string) => string|undefined, costOf: (e: UsageEvent) => CostResult
 * }} input
 */
export function correlate({ handoffs, evidence, events, sessions, projectIdOfRoot, costOf }) {
  /** @type {Map<string, Attribution>} */
  const byHandoff = new Map();
  /** @type {Map<string, { handoff: Handoff, anchor: number }[]>} */
  const perSession = new Map();

  for (const h of handoffs) {
    const ev = evidence
      .filter(w => norm(w.filePath) === norm(h.absPath) || norm(w.filePath).endsWith('/' + norm(h.relPath)))
      .sort((a, b) => a.ts.localeCompare(b.ts))[0];
    /** @type {Attribution} */
    let a = { handoffId: h.id, confidence: 'unattributed', evidence: [] };
    let anchor = Date.parse(h.ts) + (h.tsPrecision === 'minute' ? GRACE_MS - 1 : 0);

    if (ev) {
      a = { handoffId: h.id, sessionId: ev.sessionId, confidence: 'high', evidence: [`tool_use Write/Edit of ${h.relPath} in session ${ev.sessionId}`] };
      anchor = Date.parse(ev.ts);
    } else {
      const pid = projectIdOfRoot(h.projectRoot);
      const t = Date.parse(h.ts);
      const cands = sessions.filter(s => (!pid || !s.projectId || s.projectId === pid) && Date.parse(s.firstTs) <= t + GRACE_MS && t <= Date.parse(s.lastTs) + GRACE_MS);
      if (cands.length === 1) a = { handoffId: h.id, sessionId: cands[0].sessionId, confidence: 'medium', evidence: ['file time within the window of the only project session'] };
      else if (cands.length > 1) {
        const best = cands.sort((x, y) => Math.abs(Date.parse(x.lastTs) - t) - Math.abs(Date.parse(y.lastTs) - t))[0];
        a = { handoffId: h.id, sessionId: best.sessionId, confidence: 'low', evidence: [`${cands.length} concurrent sessions; picked the one that ended closest`] };
      } else a.evidence.push('no project session covers the file time');
    }
    byHandoff.set(h.id, a);
    if (a.sessionId) (perSession.get(a.sessionId) ?? perSession.set(a.sessionId, []).get(a.sessionId))?.push({ handoff: h, anchor });
  }

  /** @type {Map<string, UsageEvent[]>} */
  const evBySession = new Map();
  for (const e of events) (evBySession.get(e.sessionId) ?? evBySession.set(e.sessionId, []).get(e.sessionId))?.push(e);

  const unassigned = emptySum();
  /** @type {Map<string, UsageSum>} */
  const sessionTail = new Map();
  const spanOf = new Map(sessions.map(s => [s.sessionId, s]));

  for (const [sid, evs] of evBySession) {
    const list = (perSession.get(sid) ?? []).sort((x, y) => x.anchor - y.anchor);
    const sorted = [...evs].sort((x, y) => x.ts.localeCompare(y.ts));
    let prev = spanOf.has(sid) ? Date.parse(/** @type {SessionSpan} */ (spanOf.get(sid)).firstTs) - 1 : -Infinity;
    let i = 0;
    for (const item of list) {
      const a = /** @type {Attribution} */ (byHandoff.get(item.handoff.id));
      const sum = emptySum();
      while (i < sorted.length && Date.parse(sorted[i].ts) <= item.anchor) {
        if (Date.parse(sorted[i].ts) > prev) add(sum, sorted[i], costOf);
        i++;
      }
      a.window = { fromTs: new Date(Math.max(prev, 0)).toISOString(), toTs: new Date(item.anchor).toISOString() };
      a.usage = sum;
      prev = item.anchor;
    }
    const tail = emptySum();
    for (; i < sorted.length; i++) add(tail, sorted[i], costOf); // after the last handoff: still in progress
    sessionTail.set(sid, tail);
    for (const k of /** @type {const} */ (['input', 'output', 'cacheRead', 'cacheWrite', 'requests', 'usd', 'unpricedRequests'])) unassigned[k] += tail[k];
    for (const m of tail.models) if (!unassigned.models.includes(m)) unassigned.models.push(m);
  }

  const attributions = [...byHandoff.values()];
  return { attributions, unassigned, sessionTail, reconcile: () => reconcile(events, attributions, unassigned, costOf) };
}

/** Verifica que nada foi contado duas vezes nem perdido. @returns {{ ok: boolean, totalRequests: number, attributedRequests: number, unassignedRequests: number, deltaUsd: number }} */
function reconcile(events, attributions, unassigned, costOf) {
  const total = emptySum();
  for (const e of events) add(total, e, costOf);
  const attributedRequests = attributions.reduce((n, a) => n + (a.usage?.requests ?? 0), 0);
  const attributedUsd = attributions.reduce((n, a) => n + (a.usage?.usd ?? 0), 0);
  const deltaUsd = total.usd - attributedUsd - unassigned.usd;
  return { ok: attributedRequests + unassigned.requests === total.requests && Math.abs(deltaUsd) < 1e-9, totalRequests: total.requests, attributedRequests, unassignedRequests: unassigned.requests, deltaUsd };
}
