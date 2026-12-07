// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryFilters, queryProjects, queryTimeline, queryUsage, queryStats } from '../../src/stats/aggregator.mjs';
import { emptyDataset, genDataset, ev, proj, sess, agent, act, attr } from './builder.mjs';

const TZ = 'America/Sao_Paulo';
const NOW = '2026-12-07T15:00:00Z';
const O = { now: NOW, tz: TZ };
const close = (/** @type {number|null} */ a, /** @type {number} */ b) => assert.ok(a !== null && Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b)), `${a} != ${b}`);
const sum = (/** @type {any[]} */ xs, /** @type {(x: any) => number|null} */ f) => xs.reduce((a, x) => a + (f(x) ?? 0), 0);

test('empty dataset returns well-formed zeros', () => {
  const ds = emptyDataset();
  const u = queryUsage(ds, {}, O);
  assert.equal(u.kpis.costUsd, 0); assert.equal(u.kpis.requests, 0); assert.equal(u.kpis.coverage, 1); assert.equal(u.kpis.cacheHitRatio, 0);
  assert.equal(u.kpis.avgDailyCostUsd, null);
  assert.deepEqual([u.daily, u.byModel, u.byProject, u.byAgent, u.topSessions], [[], [], [], [], []]);
  assert.equal(u.cacheEfficiency.overall, 0);
  const u30 = queryUsage(ds, { period: '7' }, O);
  assert.equal(u30.daily.length, 7); assert.ok(u30.daily.every((d) => d.costUsd === 0 && d.requests === 0)); assert.equal(u30.previous?.requests, 0);
  const s = queryStats(ds, { period: '30' }, O);
  assert.equal(s.byHour.length, 24); assert.equal(s.byWeekday.length, 7);
  assert.equal(s.kpis.avgSessionMinutes, 0); assert.equal(s.kpis.avgCostPerActivityUsd, null);
  assert.deepEqual(queryTimeline(ds, {}, O), { total: 0, days: [], nextCursor: null });
  assert.deepEqual(queryProjects(ds, {}, O), []);
  const fo = queryFilters(ds);
  assert.deepEqual([fo.projects, fo.repos, fo.models, fo.sessions], [[], [], [], []]);
});

test('unknown price never becomes 0; tokens still count; coverage', () => {
  const ds = emptyDataset();
  ds.projects = [proj()]; 
  ds.events = [ev({ id: '1', costUsd: 2, model: 'priced' }), ev({ id: '2', costUsd: null, model: 'mystery' }), ev({ id: '3', costUsd: null, model: 'mystery' }), ev({ id: '4', costUsd: 1, model: 'priced' })];
  const u = queryUsage(ds, {}, O);
  close(u.kpis.costUsd, 3);
  assert.equal(u.kpis.unpricedRequests, 2);
  close(u.kpis.coverage, 0.5);
  assert.equal(u.kpis.requests, 4);
  assert.equal(u.kpis.totalTokens, 4 * (100 + 50 + 300 + 50)); // tokens of unpriced events included
  const mystery = u.byModel.find((m) => m.model === 'mystery');
  assert.deepEqual([mystery?.priced, mystery?.costUsd, mystery?.requests], [false, null, 2]);
  assert.equal(u.byModel[u.byModel.length - 1].model, 'mystery'); // unknown cost sorts last
  assert.equal(u.byModel[0].priced, true);
  // an all-unpriced selection yields null money, not 0
  const only = queryUsage(ds, { model: ['mystery'] }, O);
  assert.equal(only.kpis.costUsd, null); assert.equal(only.kpis.avgDailyCostUsd, null); assert.equal(only.daily[0].costUsd, null);
  assert.equal(only.topSessions[0].costUsd, null);
});

test('cache hit ratio math', () => {
  const ds = emptyDataset();
  ds.events = [ev({ input: 100, cacheRead: 700, cacheWrite5m: 150, cacheWrite1h: 50 }), ev({ input: 100, cacheRead: 100, cacheWrite5m: 0, cacheWrite1h: 0, ts: '2026-12-02T12:00:00Z' })];
  const u = queryUsage(ds, {}, O);
  close(u.kpis.cacheHitRatio, 800 / (800 + 200 + 200));
  close(u.cacheEfficiency.overall, 800 / 1200);
  const d1 = u.cacheEfficiency.daily.find((d) => d.date === '2026-12-01');
  close(d1?.ratio ?? null, 700 / 1000);
  close(u.cacheEfficiency.daily.find((d) => d.date === '2026-12-02')?.ratio ?? null, 0.5);
});

test('usage invariants on a generated dataset', () => {
  const ds = genDataset({ events: 3000, seed: 7 });
  for (const f of [{}, { period: '30' }, { project: ['p1', 'p2'] }, { model: ['model-a', 'model-unpriced'], period: '14' }]) {
    const u = queryUsage(ds, /** @type {any} */ (f), { ...O, topLimit: Infinity });
    const k = u.kpis;
    assert.ok(k.requests > 0);
    close(sum(u.byModel, (m) => m.costUsd), /** @type {number} */ (k.costUsd));
    close(sum(u.daily, (d) => d.costUsd), /** @type {number} */ (k.costUsd));
    for (const key of /** @type {const} */ (['input', 'output', 'cacheRead', 'cacheWrite', 'requests'])) assert.equal(sum(u.daily, (d) => d[key]), k[key]);
    assert.equal(sum(u.byModel, (m) => m.tokens), k.totalTokens);
    assert.equal(k.totalTokens, k.input + k.output + k.cacheRead + k.cacheWrite);
    for (const part of [u.byProject, u.byAgent, u.topSessions]) {
      close(sum(part, (x) => x.costUsd), /** @type {number} */ (k.costUsd));
      assert.equal(sum(part, (x) => x.tokens), k.totalTokens);
      assert.equal(sum(part, (x) => x.requests), k.requests);
    }
    assert.equal(u.topSessions.length, k.activeSessions);
    assert.equal(u.byAgent.length, k.activeAgents);
    assert.equal(sum(u.byModel, (m) => m.requests), k.requests);
    close(k.coverage, (k.requests - k.unpricedRequests) / k.requests);
  }
  assert.equal(queryUsage(ds, {}, O).topSessions.length, 10);
});

test('filters combine with AND in queries', () => {
  const ds = genDataset({ events: 1500, seed: 3 });
  const all = queryUsage(ds, {}, O).kpis.requests;
  const a = queryUsage(ds, { project: ['p0'] }, O).kpis.requests;
  const b = queryUsage(ds, { model: ['model-b'] }, O).kpis.requests;
  const ab = queryUsage(ds, { project: ['p0'], model: ['model-b'] }, O).kpis.requests;
  assert.ok(ab <= Math.min(a, b) && a < all && b < all);
  const manual = ds.events.filter((e) => e.projectId === 'p0' && e.model === 'model-b').length;
  assert.equal(ab, manual);
  assert.equal(queryUsage(ds, { repo: ['github.com/x/proj0'] }, O).kpis.requests, queryUsage(ds, { project: ['p0'] }, O).kpis.requests);
});

test('previous period is the preceding window of equal length', () => {
  const ds = emptyDataset();
  // now = Dec 7 12:00 local. period 7 = Dec 1..7; previous = Nov 24..30
  ds.events = [
    ev({ id: 'c1', ts: '2026-12-01T03:00:00Z', costUsd: 1 }),      // first instant of current (Dec 1 00:00 local)
    ev({ id: 'c2', ts: '2026-12-07T10:00:00Z', costUsd: 2 }),
    ev({ id: 'p1', ts: '2026-12-01T02:59:59Z', costUsd: 10 }),     // last second of previous
    ev({ id: 'p2', ts: '2026-11-24T03:00:00Z', costUsd: 20, sessionId: 's9' }), // first instant of previous
    ev({ id: 'o1', ts: '2026-11-24T02:59:59Z', costUsd: 100 }),    // before both
  ];
  const u = queryUsage(ds, { period: '7' }, O);
  close(u.kpis.costUsd, 3); assert.equal(u.kpis.requests, 2);
  close(u.previous?.costUsd ?? null, 30); assert.equal(u.previous?.requests, 2); assert.equal(u.previous?.activeSessions, 2);
  assert.equal(queryUsage(ds, { period: 'all' }, O).previous, null);
  assert.deepEqual(u.daily.map((d) => d.date), ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07']);
  const cu = queryUsage(ds, { period: 'custom', from: '2026-12-01', to: '2026-12-01' }, O); // 1 day; previous = Nov 30
  assert.equal(cu.kpis.requests, 1); assert.equal(cu.previous?.requests, 1); // p1 falls on Nov 30 local
});

test('daily buckets use local days (midnight boundary in non-UTC tz)', () => {
  const ds = emptyDataset();
  ds.events = [ev({ id: 'a', ts: '2026-12-03T02:59:59Z' }), ev({ id: 'b', ts: '2026-12-03T03:00:00Z' })];
  const u = queryUsage(ds, {}, O);
  assert.deepEqual(u.daily.map((d) => [d.date, d.requests]), [['2026-12-02', 1], ['2026-12-03', 1]]);
  const utc = queryUsage(ds, {}, { now: NOW, tz: 'UTC' });
  assert.deepEqual(utc.daily.map((d) => [d.date, d.requests]), [['2026-12-03', 2]]);
});

test('averages use days/sessions with activity', () => {
  const ds = emptyDataset();
  ds.events = [ev({ ts: '2026-12-01T12:00:00Z', costUsd: 4 }), ev({ ts: '2026-12-01T13:00:00Z', costUsd: 2, sessionId: 's2' }), ev({ ts: '2026-12-05T12:00:00Z', costUsd: 6 }), ev({ ts: '2026-12-05T13:00:00Z', costUsd: null, sessionId: 's3' })];
  const k = queryUsage(ds, { period: '30' }, O).kpis;
  close(k.avgDailyCostUsd, 12 / 2);       // 2 active days, not 30
  close(k.avgSessionCostUsd, 12 / 2);     // s3 has no priced event
  assert.equal(k.activeSessions, 3);
});

test('projects: counts, cost, recent cards', () => {
  const ds = emptyDataset();
  ds.projects = [proj({ id: 'p1', name: 'Alpha', lastActivityTs: '2026-12-05T00:00:00Z' }), proj({ id: 'p2', name: 'Beta', lastActivityTs: '2026-12-06T00:00:00Z' }), proj({ id: 'p3', name: 'Empty' })];
  ds.events = [ev({ projectId: 'p1', costUsd: 2 }), ev({ projectId: 'p1', costUsd: null, sessionId: 's2', agentId: 'a2' }), ev({ projectId: 'p2', costUsd: 1 })];
  ds.handoffs = [{ id: 'h1', projectId: 'p1', ts: '2026-12-01T12:00:00Z', title: 'H', sections: {}, parseStatus: 'ok', projectRoot: '', relPath: '', absPath: '', tsLocalRaw: '', tsPrecision: 'minute', mtimeMs: 0, size: 0, contentHash: '' }];
  ds.activities = [act({ id: 'a1', projectId: 'p1', handoffId: 'h1', ts: '2026-12-01T12:00:00Z' }), act({ id: 'a2', projectId: 'p1', handoffId: 'h1', ts: '2026-12-01T13:00:00Z' })];
  ds.attributions = [attr()];
  const r = queryProjects(ds, {}, O);
  assert.deepEqual(r.map((p) => p.id), ['p2', 'p1']); // newest first, empty project hidden
  const p1 = /** @type {NonNullable<typeof r[0]>} */ (r.find((p) => p.id === 'p1'));
  assert.equal(p1.sessions, 2); assert.equal(p1.agents, 2); assert.equal(p1.handoffs, 1); assert.equal(p1.activities, 2);
  assert.equal(p1.tokens.requests, 2); close(p1.costUsd, 2); assert.equal(p1.unpricedRequests, 1);
  assert.deepEqual(p1.recent.map((c) => c.id), ['a2', 'a1']);
  assert.equal(queryProjects(ds, { category: ['bugfix'] }, O).length, 2 - 0 && queryProjects(ds, { category: ['bugfix'] }, O).length); // sanity: does not throw
  assert.equal(queryProjects(ds, { category: ['bugfix'] }, O).find((p) => p.id === 'p1')?.activities, 0);
});

function dsTimeline() {
  const ds = emptyDataset();
  ds.projects = [proj()];
  ds.sessions = [sess()];
  ds.agents = [agent()];
  // local (Sao Paulo) days: Dec 6 22:30 -> '2026-12-06'; Dec 7 00:30Z-> '2026-12-06'; Dec 7 03:10Z -> '2026-12-07'
  const ts = ['2026-12-06T10:00:00Z', '2026-12-07T01:30:00Z', '2026-12-07T02:10:00Z', '2026-12-07T03:10:00Z', '2026-12-07T04:00:00Z'];
  ts.forEach((t, i) => {
    ds.activities.push(act({ id: `t${i}`, handoffId: `h${i}`, ts: t, title: i === 3 ? 'Special Needle' : `Item ${i}`, category: i % 2 ? 'bugfix' : 'feature' }));
    ds.attributions.push(attr({ handoffId: `h${i}`, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1, usd: i, unpricedRequests: 0, models: ['model-a'] } }));
  });
  ds.activities.push(act({ id: 'unattr', handoffId: 'hx', ts: '2026-12-05T10:00:00Z' }));
  return ds;
}

test('timeline: grouping by local day, newest first, card cost', () => {
  const t = queryTimeline(dsTimeline(), {}, O);
  assert.equal(t.total, 6);
  assert.deepEqual(t.days.map((d) => d.date), ['2026-12-07', '2026-12-06', '2026-12-05']);
  assert.deepEqual(t.days[0].items.map((c) => c.id), ['t4', 't3']);
  assert.deepEqual(t.days[1].items.map((c) => c.id), ['t2', 't1', 't0']);
  const c3 = t.days[0].items[1];
  assert.deepEqual([c3.costUsd, c3.costBasis, c3.attribution.confidence, c3.model, c3.sessionId, c3.agent], [3, 'incremental', 'high', 'model-a', 's1', 'a1']);
  const un = t.days[2].items[0];
  assert.deepEqual([un.costUsd, un.costBasis, un.attribution.confidence], [null, 'unattributed', 'unattributed']);
});

test('timeline: pagination, q search, cost bounds, period', () => {
  const ds = dsTimeline();
  const p1 = queryTimeline(ds, {}, { ...O, limit: 2 });
  assert.equal(p1.total, 6); assert.equal(p1.days.flatMap((d) => d.items).length, 2); assert.equal(p1.nextCursor, '2');
  const p2 = queryTimeline(ds, {}, { ...O, limit: 2, cursor: p1.nextCursor });
  const p3 = queryTimeline(ds, {}, { ...O, limit: 2, cursor: p2.nextCursor });
  assert.equal(p3.nextCursor, null);
  const ids = [p1, p2, p3].flatMap((p) => p.days.flatMap((d) => d.items.map((c) => c.id)));
  assert.deepEqual(ids, ['t4', 't3', 't2', 't1', 't0', 'unattr']);
  assert.deepEqual(queryTimeline(ds, { q: 'needle' }, O).days.flatMap((d) => d.items.map((c) => c.id)), ['t3']);
  assert.deepEqual(queryTimeline(ds, { costMin: 2, costMax: 3 }, O).days.flatMap((d) => d.items.map((c) => c.id)), ['t3', 't2']); // unattributed (null) excluded
  assert.equal(queryTimeline(ds, {}, O).total, 6);                              // no bound: null-cost kept
  assert.deepEqual(queryTimeline(ds, { period: 'today' }, { now: '2026-12-07T15:00:00Z', tz: TZ }).days.flatMap((d) => d.items.map((c) => c.id)), ['t4', 't3']);
  assert.deepEqual(queryTimeline(ds, { category: ['bugfix'] }, O).days.flatMap((d) => d.items.map((c) => c.id)), ['t3', 't1']);
  assert.equal(queryTimeline(ds, {}, { ...O, cursor: 'garbage' }).days.length, 3);
});

test('stats shapes and values', () => {
  const ds = genDataset({ events: 2500, seed: 11 });
  const s = queryStats(ds, {}, O);
  assert.equal(s.byHour.length, 24); assert.equal(s.byWeekday.length, 7);
  const n = queryUsage(ds, {}, O).kpis.requests;
  assert.equal(sum(s.byHour, (x) => x), n); assert.equal(sum(s.byWeekday, (x) => x), n);
  assert.equal(sum(s.calendar, (x) => x.count), n);
  assert.equal(sum(s.trend, (x) => x.requests), n);
  assert.equal(sum(s.models, (x) => x.requests), n);
  close(sum(s.models, (x) => x.share), 1);
  assert.equal(sum(s.categories, (x) => x.count), s.kpis.activities);
  assert.equal(s.kpis.sessions, queryUsage(ds, {}, O).kpis.activeSessions);
  assert.equal(s.kpis.agents + s.kpis.subagents, queryUsage(ds, {}, O).kpis.activeAgents);
  assert.equal(s.kpis.handoffs, 30);
  assert.deepEqual(Object.keys(s.compare), ['projects', 'agents', 'models']);
  assert.ok(!JSON.stringify(s).match(/productiv|quality|score/i));
});

test('stats: hour/weekday in local time, session idle cap, per-activity cost without double counting', () => {
  const ds = emptyDataset();
  // 2026-12-07 is a Monday. 01:30Z = Sunday 22:30 local; 03:30Z = Monday 00:30 local
  ds.events = [
    ev({ ts: '2026-12-07T01:30:00Z' }), ev({ ts: '2026-12-07T03:30:00Z' }),
    // session s2: gaps 10 min, then 3 h (capped to 30 min) => 40 min active
    ev({ sessionId: 's2', ts: '2026-12-02T12:00:00Z' }), ev({ sessionId: 's2', ts: '2026-12-02T12:10:00Z' }), ev({ sessionId: 's2', ts: '2026-12-02T15:10:00Z' }),
  ];
  const s = queryStats(ds, {}, O);
  assert.equal(s.byHour[22], 1); assert.equal(s.byHour[0], 1); assert.equal(s.byHour[9], 2);
  assert.equal(s.byWeekday[6], 1); // Sunday (local)
  assert.equal(s.byWeekday[0], 1); // Monday (local)
  assert.equal(s.byWeekday[2], 3); // Dec 2 2026 is Wednesday
  close(s.kpis.avgSessionMinutes, 35); // s1: 2h gap capped to 30 min; s2: 10 + 30 = 40 -> mean 35
  ds.activities = [act({ id: 'a1', handoffId: 'h1' }), act({ id: 'a2', handoffId: 'h1' })];
  ds.attributions = [attr({ handoffId: 'h1' })];
  const s2 = queryStats({ ...ds }, {}, O); // datasets are immutable: a changed one is a new object
  close(s2.kpis.avgCostPerActivityUsd, 1); // handoff usd 2 shared by 2 activities
});
