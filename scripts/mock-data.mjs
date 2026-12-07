// Deterministic synthetic responses for /api/usage and /api/stats (shapes from docs/API.md).
// Used by UI tests and for developing the views without a backend. Same inputs, same output.

const END_DEFAULT = '2026-12-07';
const DAY = 86400000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const r6 = (n) => Math.round(n * 1e6) / 1e6;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const parse = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null; };
const list = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);

const PROJECTS = [
  { id: 'p1', name: 'Atlas API', weight: 0.9 },
  { id: 'p2', name: 'Web Console', weight: 0.7 },
  { id: 'p3', name: 'Data Pipeline', weight: 0.55 },
  { id: 'p4', name: 'Docs Site', weight: 0.35 },
];
// USD per million tokens. The experimental model deliberately has no price.
const MODELS = [
  { name: 'claude-opus-4', w: 0.2, price: { i: 15, o: 75, cr: 1.5, cw: 18.75 } },
  { name: 'claude-sonnet-4', w: 0.5, price: { i: 3, o: 15, cr: 0.3, cw: 3.75 } },
  { name: 'claude-haiku-4', w: 0.22, price: { i: 1, o: 5, cr: 0.1, cw: 1.25 } },
  { name: 'experimental-model-x', w: 0.08, price: null },
];
const AGENTS = ['main', 'code-reviewer', 'test-runner', 'doc-writer', null]; // null = unattributed
const CATEGORIES = ['feature', 'bugfix', 'refactor', 'tests', 'docs', 'config'];
const VERBS = ['Implement', 'Fix', 'Refactor', 'Review', 'Document', 'Investigate', 'Tune'];
const NOUNS = ['auth flow', 'cache layer', 'export job', 'search index', 'billing report', 'settings page', 'retry logic'];

function pick(rng, arr, weight) {
  const total = arr.reduce((a, x) => a + weight(x), 0);
  let x = rng() * total;
  for (const it of arr) { x -= weight(it); if (x <= 0) return it; }
  return arr[arr.length - 1];
}

function periodSpec(filters = {}) {
  const p = String(filters.period ?? '30');
  let n = 30;
  let end = parse(filters.to) ?? parse(END_DEFAULT);
  if (p === 'today') n = 1;
  else if (p === 'all') n = 180;
  else if (p === 'custom') {
    const f = parse(filters.from);
    const t = parse(filters.to);
    if (f !== null && t !== null && t >= f) n = Math.min(365, Math.round((t - f) / DAY) + 1);
  } else if (Number.isFinite(+p) && +p > 0) n = Math.min(365, Math.round(+p));
  if (p !== 'custom') end = parse(END_DEFAULT);
  return { n, end };
}

function genSessions(startT, endT, filters) {
  const projFilter = list(filters.project);
  const modelFilter = list(filters.model);
  const out = [];
  for (let t = startT; t <= endT; t += DAY) {
    const date = iso(t);
    const wd = (new Date(t).getUTCDay() + 6) % 7;
    for (const p of PROJECTS) {
      if (projFilter.length && !projFilter.includes(p.id) && !projFilter.includes(p.name)) continue;
      const rng = mulberry32(hash(`${p.id}|${date}`));
      const active = rng() < (wd < 5 ? 0.78 * p.weight + 0.15 : 0.12 * p.weight);
      if (!active) continue;
      const count = 1 + Math.floor(rng() * 3);
      for (let s = 0; s < count; s++) {
        const model = pick(rng, MODELS, (m) => m.w);
        const agent = pick(rng, AGENTS, (a) => (a === 'main' ? 5 : a === null ? 0.7 : 1.5));
        const requests = 5 + Math.floor(rng() * 56);
        const input = Math.round(requests * (800 + rng() * 2200));
        const output = Math.round(requests * (150 + rng() * 750));
        const cacheRead = Math.round(requests * (5000 + rng() * 25000));
        const cacheWrite = Math.round(requests * (200 + rng() * 1800));
        const pr = model.price;
        const costUsd = pr ? r6((input * pr.i + output * pr.o + cacheRead * pr.cr + cacheWrite * pr.cw) / 1e6) : null;
        const title = `${VERBS[Math.floor(rng() * VERBS.length)]} ${NOUNS[Math.floor(rng() * NOUNS.length)]}`;
        const hour = Math.min(23, Math.max(0, Math.round(13 + (rng() + rng() + rng() - 1.5) * 7)));
        const acts = Math.floor(rng() * 6);
        const activities = Array.from({ length: acts }, () => ({ category: CATEGORIES[Math.floor(rng() * CATEGORIES.length)], attributed: rng() < 0.85 }));
        const sess = {
          id: `s-${p.id}-${date}-${s}`, title, projectId: p.id, projectName: p.name, agent, model: model.name, priced: !!pr,
          date, hour, wd, minutes: 8 + Math.floor(rng() * 112), handoff: rng() < 0.6, activities,
          requests, input, output, cacheRead, cacheWrite, costUsd,
        };
        if (modelFilter.length && !modelFilter.includes(sess.model)) continue;
        out.push(sess);
      }
    }
  }
  return out;
}

function sumCost(rows) {
  const priced = rows.filter((r) => r.costUsd !== null);
  return priced.length ? r6(priced.reduce((a, r) => a + r.costUsd, 0)) : null;
}

function kpisFor(rows, days) {
  const requests = rows.reduce((a, r) => a + r.requests, 0);
  const unpricedRequests = rows.filter((r) => r.costUsd === null).reduce((a, r) => a + r.requests, 0);
  const input = rows.reduce((a, r) => a + r.input, 0);
  const output = rows.reduce((a, r) => a + r.output, 0);
  const cacheRead = rows.reduce((a, r) => a + r.cacheRead, 0);
  const cacheWrite = rows.reduce((a, r) => a + r.cacheWrite, 0);
  const costUsd = rows.length ? sumCost(rows) : 0;
  const pricedSessions = rows.filter((r) => r.costUsd !== null).length;
  const denom = input + cacheRead + cacheWrite;
  return {
    costUsd, unpricedRequests,
    coverage: requests ? r6((requests - unpricedRequests) / requests) : 1,
    totalTokens: input + output + cacheRead + cacheWrite, input, output, cacheRead, cacheWrite, requests,
    activeSessions: rows.length,
    activeAgents: new Set(rows.filter((r) => r.agent).map((r) => r.agent)).size,
    avgDailyCostUsd: costUsd === null ? null : r6(costUsd / days),
    avgSessionCostUsd: pricedSessions ? r6(costUsd / pricedSessions) : null,
    cacheHitRatio: denom ? r6(cacheRead / denom) : 0,
  };
}

function breakdown(rows, keyFn, name) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return [...m.entries()].map(([k, rs]) => {
    const costUsd = sumCost(rs);
    return { [name]: k, costUsd, tokens: rs.reduce((a, r) => a + r.input + r.output + r.cacheRead + r.cacheWrite, 0), requests: rs.reduce((a, r) => a + r.requests, 0), priced: costUsd !== null };
  }).sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.requests - a.requests);
}

function window2(filters) {
  const { n, end } = periodSpec(filters);
  const curStart = end - (n - 1) * DAY;
  const prevStart = curStart - n * DAY;
  const calStart = end - 181 * DAY;
  const all = genSessions(Math.min(prevStart, calStart), end, filters);
  return { n, end, curStart, prevStart, all };
}

export function mockUsage(filters = {}) {
  const { n, end, curStart, prevStart, all } = window2(filters);
  const cur = all.filter((s) => s.date >= iso(curStart) && s.date <= iso(end));
  const prev = all.filter((s) => s.date >= iso(prevStart) && s.date < iso(curStart));
  const daily = [];
  const cacheDaily = [];
  for (let i = 0; i < n; i++) {
    const date = iso(curStart + i * DAY);
    const rs = cur.filter((s) => s.date === date);
    const k = kpisFor(rs, 1);
    daily.push({ date, costUsd: rs.length && k.costUsd === null ? null : (k.costUsd ?? 0), input: k.input, output: k.output, cacheRead: k.cacheRead, cacheWrite: k.cacheWrite, requests: k.requests });
    const denom = k.input + k.cacheRead + k.cacheWrite;
    cacheDaily.push({ date, ratio: denom ? r6(k.cacheRead / denom) : null });
  }
  const kpis = kpisFor(cur, n);
  const topSessions = cur
    .map((s) => ({ sessionId: s.id, title: s.title, projectName: s.projectName, costUsd: s.costUsd, tokens: s.input + s.output + s.cacheRead + s.cacheWrite, requests: s.requests }))
    .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1))
    .slice(0, 10);
  return {
    kpis,
    previous: kpisFor(prev, n),
    daily,
    byModel: breakdown(cur, (s) => s.model, 'model'),
    byProject: breakdown(cur, (s) => s.projectName, 'project'),
    byAgent: breakdown(cur, (s) => s.agent, 'agent'),
    topSessions,
    cacheEfficiency: { daily: cacheDaily, overall: kpis.cacheHitRatio },
  };
}

export function mockStats(filters = {}) {
  const { n, end, curStart, all } = window2(filters);
  const cur = all.filter((s) => s.date >= iso(curStart) && s.date <= iso(end));
  const agents = new Set(cur.filter((s) => s.agent).map((s) => s.agent));
  const acts = cur.flatMap((s) => s.activities);
  const attributed = acts.filter((a) => a.attributed).length;
  const cost = cur.length ? sumCost(cur) : 0;
  const projects = new Set(cur.map((s) => s.projectId));
  const kpis = {
    activeProjects: projects.size,
    sessions: cur.length,
    agents: agents.size,
    subagents: [...agents].filter((a) => a !== 'main').length,
    handoffs: cur.filter((s) => s.handoff).length,
    activities: acts.length,
    avgSessionMinutes: cur.length ? Math.round((cur.reduce((a, s) => a + s.minutes, 0) / cur.length) * 10) / 10 : 0,
    avgCostPerProjectUsd: cost === null || !projects.size ? null : r6(cost / projects.size),
    avgCostPerActivityUsd: cost === null || !attributed ? null : r6(cost / attributed),
  };
  const catMap = new Map();
  for (const a of acts) catMap.set(a.category, (catMap.get(a.category) || 0) + 1);
  const byHour = Array(24).fill(0);
  const byWeekday = Array(7).fill(0);
  for (const s of cur) { byHour[s.hour] += s.requests; byWeekday[s.wd] += s.requests; }
  const calMap = new Map();
  const calEnd = end;
  for (const s of all) calMap.set(s.date, (calMap.get(s.date) || 0) + s.requests);
  const calendar = [];
  for (let i = 0; i < 182; i++) { const date = iso(calEnd - (181 - i) * DAY); calendar.push({ date, count: calMap.get(date) || 0 }); }
  const sessionsPerDay = [];
  const trend = [];
  for (let i = 0; i < n; i++) {
    const date = iso(curStart + i * DAY);
    const rs = cur.filter((s) => s.date === date);
    sessionsPerDay.push({ date, count: rs.length });
    const k = kpisFor(rs, 1);
    trend.push({ date, requests: k.requests, costUsd: rs.length && k.costUsd === null ? null : (k.costUsd ?? 0) });
  }
  const totalReq = cur.reduce((a, s) => a + s.requests, 0);
  const buckets = Math.min(10, n);
  const trendOf = (rows) => Array.from({ length: buckets }, (_, b) => {
    const lo = Math.floor((b * n) / buckets), hi = Math.floor(((b + 1) * n) / buckets);
    return rows.filter((s) => { const di = Math.round((parse(s.date) - curStart) / DAY); return di >= lo && di < hi; }).reduce((a, s) => a + s.requests, 0);
  });
  const cmp = (keyFn, name) => {
    const m = new Map();
    for (const s of cur) { const k = keyFn(s); if (!m.has(k)) m.set(k, []); m.get(k).push(s); }
    return [...m.entries()].map(([k, rs]) => ({
      [name]: k, sessions: rs.length, activities: rs.reduce((a, s) => a + s.activities.length, 0), requests: rs.reduce((a, s) => a + s.requests, 0), costUsd: sumCost(rs), trend: trendOf(rs),
    })).sort((a, b) => b.requests - a.requests);
  };
  const models = cmp((s) => s.model, 'model').map((m) => ({ model: m.model, requests: m.requests, share: totalReq ? r6(m.requests / totalReq) : 0 }));
  return {
    kpis,
    categories: [...catMap.entries()].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count),
    byHour, byWeekday, calendar, sessionsPerDay, models,
    compare: { projects: cmp((s) => s.projectName, 'project'), agents: cmp((s) => s.agent, 'agent'), models: cmp((s) => s.model, 'model') },
    trend,
  };
}
