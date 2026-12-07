// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFilters, resolvePeriod, applyEventFilters, applyActivityFilters } from '../../src/stats/filters.mjs';
import { emptyDataset, ev, proj, sess, agent, act, attr } from './builder.mjs';

const TZ = 'America/Sao_Paulo'; // UTC-3, no DST

test('parseFilters: repeatable keys, numbers, unknown keys, never throws', () => {
  const sp = new URLSearchParams('project=a&project=b&project=a&model= m1 &period=30&costMin=1.5&costMax=abc&q=%20Foo%20&bogus=1&from=2026-02-30&to=2026-03-01');
  assert.deepEqual(parseFilters(sp), { project: ['a', 'b'], model: ['m1'], period: '30', costMin: 1.5, q: 'Foo', to: '2026-03-01' });
  assert.deepEqual(parseFilters({ branch: ['x', 7], period: 'weird', costMin: -3, agent: 'z', evil: {} }), { branch: ['x', '7'], agent: ['z'] });
  for (const bad of [null, undefined, 5, 'str', [], { project: { a: 1 } }]) assert.doesNotThrow(() => parseFilters(/** @type {any} */ (bad)));
  assert.deepEqual(parseFilters(null), {});
});

test('resolvePeriod: local-day boundaries in a non-UTC zone around midnight', () => {
  // 01:30Z on Dec 7 = 22:30 on Dec 6 in Sao Paulo
  const now = '2026-12-07T01:30:00Z';
  assert.deepEqual(resolvePeriod({ period: 'today' }, now, TZ), { from: '2026-12-06T03:00:00.000Z', to: '2026-12-07T03:00:00.000Z', prevFrom: '2026-12-05T03:00:00.000Z', prevTo: '2026-12-06T03:00:00.000Z' });
  // in UTC the same instant is already Dec 7
  assert.equal(resolvePeriod({ period: 'today' }, now, 'UTC').from, '2026-12-07T00:00:00.000Z');
  assert.deepEqual(resolvePeriod({ period: '7' }, now, TZ), { from: '2026-11-30T03:00:00.000Z', to: '2026-12-07T03:00:00.000Z', prevFrom: '2026-11-23T03:00:00.000Z', prevTo: '2026-11-30T03:00:00.000Z' });
  // just after local midnight the window rolls
  assert.equal(resolvePeriod({ period: 'today' }, '2026-12-07T03:00:00Z', TZ).from, '2026-12-07T03:00:00.000Z');
  assert.equal(resolvePeriod({ period: 'today' }, '2026-12-07T02:59:59Z', TZ).from, '2026-12-06T03:00:00.000Z');
  for (const p of /** @type {const} */ (['14', '30', '90'])) {
    const r = resolvePeriod({ period: p }, now, TZ);
    assert.equal((Date.parse(/** @type {string} */ (r.to)) - Date.parse(/** @type {string} */ (r.from))) / 86400000, Number(p));
    assert.equal(r.prevTo, r.from);
  }
});

test('resolvePeriod: all and custom', () => {
  const now = '2026-12-07T12:00:00Z';
  assert.deepEqual(resolvePeriod({ period: 'all' }, now, TZ), { from: null, to: null, prevFrom: null, prevTo: null });
  assert.deepEqual(resolvePeriod({}, now, TZ), { from: null, to: null, prevFrom: null, prevTo: null });
  // inclusive local dates, 3 days; previous = 3 days before
  assert.deepEqual(resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-12' }, now, TZ), { from: '2026-11-10T03:00:00.000Z', to: '2026-11-13T03:00:00.000Z', prevFrom: '2026-11-07T03:00:00.000Z', prevTo: '2026-11-10T03:00:00.000Z' });
  // missing to = today, missing both = all, swapped bounds are fixed
  assert.equal(resolvePeriod({ period: 'custom', from: '2026-12-05' }, now, TZ).to, '2026-12-08T03:00:00.000Z');
  assert.equal(resolvePeriod({ period: 'custom' }, now, TZ).from, null);
  assert.equal(resolvePeriod({ period: 'custom', from: '2026-11-12', to: '2026-11-10' }, now, TZ).from, '2026-11-10T03:00:00.000Z');
});

function dsFilters() {
  const ds = emptyDataset();
  ds.projects = [proj({ id: 'p1', name: 'Alpha', gitRemote: 'github.com/o/alpha' }), proj({ id: 'p2', name: 'Beta' })];
  ds.sessions = [sess({ id: 's1', projectId: 'p1', gitBranch: 'main' }), sess({ id: 's2', projectId: 'p2', gitBranch: 'dev' })];
  ds.agents = [agent({ id: 'a1', sessionId: 's1' }), agent({ id: 'a2', sessionId: 's2' })];
  ds.events = [
    ev({ id: 'e1', projectId: 'p1', sessionId: 's1', agentId: 'a1', model: 'm1', gitBranch: 'main', costUsd: 1 }),
    ev({ id: 'e2', projectId: 'p2', sessionId: 's2', agentId: 'a2', model: 'm2', gitBranch: 'dev', costUsd: 5 }),
    ev({ id: 'e3', projectId: 'p2', sessionId: 's2', agentId: 'a2', model: 'm3', gitBranch: 'dev', costUsd: null }),
  ];
  return ds;
}

test('event filters: each dimension and AND combination', () => {
  const ds = dsFilters();
  const ids = (/** @type {any} */ f) => applyEventFilters(ds, f).map((e) => e.id).sort();
  assert.deepEqual(ids({}), ['e1', 'e2', 'e3']);
  assert.deepEqual(ids({ project: ['p2'] }), ['e2', 'e3']);
  assert.deepEqual(ids({ repo: ['github.com/o/alpha'] }), ['e1']);
  assert.deepEqual(ids({ repo: ['Beta'] }), ['e2', 'e3']); // no remote -> project name
  assert.deepEqual(ids({ branch: ['dev'] }), ['e2', 'e3']);
  assert.deepEqual(ids({ agent: ['a1'] }), ['e1']);
  assert.deepEqual(ids({ session: ['s2'], model: ['m2', 'm3'] }), ['e2', 'e3']);
  assert.deepEqual(ids({ project: ['p2'], model: ['m2'] }), ['e2']);
  assert.deepEqual(ids({ project: ['p1'], model: ['m2'] }), []);
  assert.deepEqual(ids({ category: ['bugfix'], q: 'zzz' }), ['e1', 'e2', 'e3']); // activity-only keys ignored for usage
});

test('event cost bounds are per-session totals; fully unpriced sessions are excluded', () => {
  const ds = dsFilters();
  ds.events.push(ev({ id: 'e4', projectId: 'p1', sessionId: 's3', agentId: 'a3', costUsd: null }));
  const ids = (/** @type {any} */ f) => applyEventFilters(ds, f).map((e) => e.id).sort();
  assert.deepEqual(ids({ costMin: 2 }), ['e2', 'e3']);        // s2 total 5 (e3 unpriced adds nothing)
  assert.deepEqual(ids({ costMax: 2 }), ['e1']);              // s3 has unknown cost -> excluded
  assert.deepEqual(ids({ costMin: 1, costMax: 5 }), ['e1', 'e2', 'e3']);
  assert.deepEqual(ids({ costMin: 1, model: ['m2'] }), ['e2']); // bound evaluated within other filters
  assert.deepEqual(ids({ costMin: 5.01 }), []);
});

test('event period filter uses local days', () => {
  const ds = emptyDataset();
  ds.events = [ev({ id: 'a', ts: '2026-12-06T02:59:59Z' }), ev({ id: 'b', ts: '2026-12-06T03:00:00Z' }), ev({ id: 'c', ts: '2026-12-07T02:59:59Z' }), ev({ id: 'd', ts: '2026-12-07T03:00:00Z' }), ev({ id: 'bad', ts: 'nope' })];
  const now = '2026-12-07T01:30:00Z';
  assert.deepEqual(applyEventFilters(ds, { period: 'today' }, { now, tz: TZ }).map((e) => e.id), ['b', 'c']);
  assert.deepEqual(applyEventFilters(ds, { period: 'custom', from: '2026-12-06', to: '2026-12-06' }, { tz: TZ }).map((e) => e.id), ['b', 'c']);
  assert.deepEqual(applyEventFilters(ds, {}, { tz: TZ }).map((e) => e.id), ['a', 'b', 'c', 'd']); // invalid ts ignored
});

test('activity filters: category/status/q, attribution-based keys, cost bounds', () => {
  const ds = dsFilters();
  ds.activities = [
    act({ id: 'x1', handoffId: 'h1', projectId: 'p1', category: 'bugfix', status: 'done', title: 'Fix Login', summary: 'auth', files: ['src/Auth.mjs'] }),
    act({ id: 'x2', handoffId: 'h2', projectId: 'p2', category: 'feature', status: 'pending', title: 'Chart', summary: 'Heatmap widget', files: ['ui/charts.js'] }),
    act({ id: 'x3', handoffId: 'h3', projectId: 'p2', category: 'feature', title: 'No attribution' }),
    act({ id: 'x4', handoffId: 'h4', projectId: 'p2', category: 'feature', title: 'Unpriced' }),
  ];
  ds.attributions = [
    attr({ handoffId: 'h1', sessionId: 's1', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1, usd: 1, unpricedRequests: 0, models: ['m1'] } }),
    attr({ handoffId: 'h2', sessionId: 's2', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, requests: 2, usd: 5, unpricedRequests: 1, models: ['m2', 'm3'] } }),
    attr({ handoffId: 'h4', sessionId: 's2', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, requests: 2, usd: 0, unpricedRequests: 2, models: ['m3'] } }),
  ];
  const ids = (/** @type {any} */ f) => applyActivityFilters(ds, f).map((a) => a.id).sort();
  assert.deepEqual(ids({}), ['x1', 'x2', 'x3', 'x4']);
  assert.deepEqual(ids({ category: ['bugfix'] }), ['x1']);
  assert.deepEqual(ids({ status: ['pending'] }), ['x2']);
  assert.deepEqual(ids({ q: 'LOGIN' }), ['x1']);
  assert.deepEqual(ids({ q: 'heatmap' }), ['x2']);
  assert.deepEqual(ids({ q: 'charts.JS' }), ['x2']);
  assert.deepEqual(ids({ project: ['p2'] }), ['x2', 'x3', 'x4']);
  assert.deepEqual(ids({ repo: ['Beta'] }), ['x2', 'x3', 'x4']);
  assert.deepEqual(ids({ session: ['s2'] }), ['x2', 'x4']);
  assert.deepEqual(ids({ model: ['m3'] }), ['x2', 'x4']);
  assert.deepEqual(ids({ branch: ['main'] }), ['x1']);
  assert.deepEqual(ids({ agent: ['a2'] }), ['x2', 'x4']);
  assert.deepEqual(ids({ costMin: 2 }), ['x2']);               // null-cost activities excluded when a bound is set
  assert.deepEqual(ids({ costMax: 10 }), ['x1', 'x2']);
  assert.deepEqual(ids({ category: ['feature'], costMin: 0 }), ['x2']);
});
