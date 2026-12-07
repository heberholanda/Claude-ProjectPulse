// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryUsage, queryStats, queryTimeline, queryProjects } from '../../src/stats/aggregator.mjs';
import { genDataset } from './builder.mjs';

test('150k-event dataset: every query stays well under the generous bound (target < 300 ms warm)', () => {
  const ds = genDataset({ events: 150000, sessions: 400, projects: 8, days: 90, seed: 5 });
  const o = { now: '2026-12-07T15:00:00Z', tz: 'America/Sao_Paulo' };
  const filters = { period: /** @type {const} */ ('90'), project: ['p1', 'p2', 'p3'] };
  queryUsage(ds, {}, o); // cold: builds indices
  const timed = /** @type {[string, () => unknown][]} */ ([
    ['usage', () => queryUsage(ds, filters, o)],
    ['usage-all', () => queryUsage(ds, {}, o)],
    ['stats', () => queryStats(ds, filters, o)],
    ['timeline', () => queryTimeline(ds, { q: 'task' }, o)],
    ['projects', () => queryProjects(ds, filters, o)],
  ]);
  for (const [name, fn] of timed) {
    const t0 = performance.now();
    fn();
    const ms = performance.now() - t0;
    console.log(`# perf ${name}: ${ms.toFixed(0)} ms`);
    assert.ok(ms < 1500, `${name} took ${ms} ms`);
  }
});
