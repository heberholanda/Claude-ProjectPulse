// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPricing, buildTable } from '../../src/pricing/pricing-provider.mjs';
import { calculateCost, aggregateCost } from '../../src/pricing/cost-calculator.mjs';
import { calibrate } from '../../src/pricing/calibrate.mjs';

const realData = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'pricing');
const ev = (model, o = {}) => ({ model, input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, ...o });

async function setup(override) {
  const dir = await mkdtemp(join(tmpdir(), 'pp-pricing-'));
  await copyFile(join(realData, 'pricing.v1.json'), join(dir, 'pricing.v1.json'));
  const overridePath = join(dir, 'pricing.override.json');
  if (override !== undefined) await writeFile(overridePath, typeof override === 'string' ? override : JSON.stringify(override));
  return { dir, overridePath };
}
const entry = (match, input, matchType = 'prefix') => ({ match, matchType, provenance: 'test', price: { input, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 } });

test('exact known values', async () => {
  const { table } = await loadPricing({ dataDir: realData });
  assert.equal(calculateCost(ev('claude-opus-5-5', { input: 1e6 }), table).usd, 4);
  assert.equal(calculateCost(ev('claude-sonnet-5-5', { output: 1e6 }), table).usd, 10);
});

test('5m and 1h cache writes priced separately', async () => {
  const { table } = await loadPricing({ dataDir: realData });
  assert.equal(calculateCost(ev('claude-opus-5-5', { cacheWrite5m: 1e6 }), table).usd, 5);
  assert.equal(calculateCost(ev('claude-opus-5-5', { cacheWrite1h: 1e6 }), table).usd, 8);
  assert.equal(calculateCost(ev('claude-opus-5-5', { cacheRead: 1e6 }), table).usd, 0.2);
});

test('unknown model gives null/unknown_price, never 0; zero tokens known model gives 0 ok', async () => {
  const { table } = await loadPricing({ dataDir: realData });
  const r = calculateCost(ev('claude-unknown-9-9', { input: 1000 }), table);
  assert.equal(r.usd, null);
  assert.equal(r.state, 'unknown_price');
  const z = calculateCost(ev('claude-opus-5-5'), table);
  assert.equal(z.usd, 0);
  assert.equal(z.state, 'ok');
  assert.equal(r.pricingVersion, table.version);
});

test('date and context suffixes resolve via prefix; no false prefix on digits', async () => {
  const { lookup } = await loadPricing({ dataDir: realData });
  assert.equal(lookup('claude-opus-5-5-20261201')?.match, 'claude-opus-5-5');
  assert.equal(lookup('claude-opus-5-5[1m]')?.match, 'claude-opus-5-5');
  assert.equal(lookup('claude-opus-5-50'), null);
  assert.equal(lookup('claude-opus-4-8')?.match, 'claude-opus-4-8');
  assert.equal(lookup('claude-fable-5-10'), null);
  assert.equal(lookup('claude-haiku-5-5')?.match, 'claude-haiku-5-5');
  assert.equal(lookup(''), null);
});

test('lookup: exact beats prefix, longest prefix wins', () => {
  const { table } = buildTable([entry('claude-x', 1), entry('claude-x-fast', 2), entry('claude-x-fast-1', 3, 'exact')]);
  const find = (m) => table.models.find((e) => e.match === m);
  assert.ok(find('claude-x'));
  // use provider lookup through calculateCost
  assert.equal(calculateCost(ev('claude-x-fast-1', { input: 1e6 }), table).usd, 3);
  assert.equal(calculateCost(ev('claude-x-fast-2', { input: 1e6 }), table).usd, 2);
  assert.equal(calculateCost(ev('claude-x-slow', { input: 1e6 }), table).usd, 1);
});

test('override wins by match and changes the version', async () => {
  const base = await loadPricing({ dataDir: realData });
  const { dir, overridePath } = await setup({ models: [entry('claude-opus-5-5', 99), entry('claude-unknown-9-9', 1)] });
  const o = await loadPricing({ dataDir: dir, overridePath });
  assert.deepEqual(o.issues, []);
  assert.equal(calculateCost(ev('claude-opus-5-5', { input: 1e6 }), o.table).usd, 99);
  assert.equal(calculateCost(ev('claude-unknown-9-9', { input: 1e6 }), o.table).usd, 1);
  assert.notEqual(o.version, base.version);
  assert.match(base.version, /^pricing\.v1@[0-9a-f]{12}$/);
  const again = await loadPricing({ dataDir: dir, overridePath });
  assert.equal(again.version, o.version);
  const missing = await loadPricing({ dataDir: dir, overridePath: join(dir, 'nope.json') });
  assert.equal(missing.version, base.version);
});

test('invalid entries are rejected without dropping the whole table', async () => {
  const bad = [
    { ...entry('bad-neg', -1) },
    { ...entry('bad-nan', NaN) },
    { match: 'bad-shape', matchType: 'prefix', provenance: 'x' },
    { ...entry('bad-type', 1, 'regex') },
  ];
  const { dir, overridePath } = await setup({ models: [...bad, entry('good', 5)] });
  const r = await loadPricing({ dataDir: dir, overridePath });
  assert.equal(r.issues.length, 4);
  assert.ok(r.issues.some((i) => i.includes('bad-neg')));
  assert.equal(r.lookup('good')?.price.input, 5);
  assert.ok(r.lookup('claude-opus-5-5'));
  assert.equal(r.lookup('bad-neg'), null);
});

test('corrupt override JSON reports an issue and keeps base table', async () => {
  const { dir, overridePath } = await setup('{not json');
  const r = await loadPricing({ dataDir: dir, overridePath });
  assert.equal(r.issues.length, 1);
  assert.ok(r.lookup('claude-sonnet-5-5'));
});

test('aggregateCost with mixed models and coverage', async () => {
  const { table } = await loadPricing({ dataDir: realData });
  const a = aggregateCost([
    ev('claude-opus-5-5', { input: 1e6 }),
    ev('claude-sonnet-5-5', { input: 1e6, webSearch: 3 }),
    ev('claude-unknown-9-9', { input: 5 }),
    ev('claude-unknown-9-9', { input: 5 }),
  ], table);
  assert.equal(a.usd, 6);
  assert.equal(a.pricedCount, 2);
  assert.equal(a.unpricedCount, 2);
  assert.deepEqual(a.unpricedByModel, { 'claude-unknown-9-9': 2 });
  assert.equal(a.coverage, 0.5);
  assert.equal(a.uncostedWebSearch, 3);
  assert.equal(aggregateCost([], table).coverage, 1);
});

test('floating point: many tiny events sum without drift', async () => {
  const { table } = await loadPricing({ dataDir: realData });
  const events = Array.from({ length: 100000 }, () => ev('claude-sonnet-5-5', { input: 1 })); // 2e-6 each
  const a = aggregateCost(events, table);
  assert.ok(Math.abs(a.usd - 0.2) < 1e-12);
});

// ---- calibrate ----
function lcg(seed) { let s = seed; return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; }
function synth(prices, n, noise, rnd, zeroCols = []) {
  return Array.from({ length: n }, () => {
    const u = {
      inputTokens: Math.floor(rnd() * 5e4), outputTokens: Math.floor(rnd() * 3e4), cacheReadInputTokens: Math.floor(rnd() * 8e5),
      cacheCreationEphemeral5mInputTokens: Math.floor(rnd() * 1e5), cacheCreationEphemeral1hInputTokens: Math.floor(rnd() * 2e5), webSearchRequests: 0,
    };
    for (const z of zeroCols) u[z] = 0;
    const cost = (u.inputTokens * prices.input + u.outputTokens * prices.output + u.cacheReadInputTokens * prices.cacheRead +
      u.cacheCreationEphemeral5mInputTokens * prices.cacheWrite5m + u.cacheCreationEphemeral1hInputTokens * prices.cacheWrite1h) / 1e6;
    return { modelUsage: { m: { ...u, costUSD: cost * (1 + (rnd() - 0.5) * 2 * noise) } } };
  });
}

test('calibrate recovers prices from noisy synthetic data', () => {
  const p = { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 };
  const [r] = calibrate(synth(p, 40, 0.0005, lcg(7)));
  assert.equal(r.reliable, true);
  assert.equal(r.n, 40);
  for (const k of Object.keys(p)) assert.ok(Math.abs(r.prices[k] - p[k]) / p[k] < 0.02, `${k}=${r.prices[k]}`);
  assert.ok(r.relError < 0.005);
});

test('calibrate rejects collinear data and does not propose prices', () => {
  const rnd = lcg(3);
  const states = Array.from({ length: 30 }, () => {
    const t = Math.floor(rnd() * 1e5) + 1000;
    return { modelUsage: { m: { inputTokens: t, outputTokens: t * 2, cacheReadInputTokens: t * 3, cacheCreationEphemeral5mInputTokens: t * 4, cacheCreationEphemeral1hInputTokens: t * 5, webSearchRequests: 0, costUSD: t * 1e-5 } } };
  });
  const [r] = calibrate(states);
  assert.equal(r.reliable, false);
  assert.equal(r.prices, null);
});

test('calibrate: too few samples, missing variation, and bad fit are unreliable', () => {
  const p = { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 };
  assert.equal(calibrate(synth(p, 5, 0, lcg(1)))[0].reliable, false);
  const nv = calibrate(synth(p, 30, 0, lcg(1), ['cacheCreationEphemeral1hInputTokens']))[0];
  assert.equal(nv.reliable, false);
  assert.equal(nv.prices, null);
  const noisy = calibrate(synth(p, 40, 0.3, lcg(2)))[0];
  assert.equal(noisy.reliable, false);
  assert.equal(noisy.prices, null);
});

test('Fable 5.1, Fable 5.2 and Opus 4.8: known cost for 1M tokens of each type', async () => {
  const { table } = await loadPricing({ dataDir: realData });
  const cases = {
    'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 },
    'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
    'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  };
  for (const [model, prices] of Object.entries(cases)) {
    for (const [k, v] of Object.entries(prices)) {
      assert.equal(calculateCost(ev(model, { [k]: 1e6 }), table).usd, v, `${model} ${k}`);
    }
  }
});

test('Haiku 5.5 uses the base tier up to 100k prompt tokens and the long-context tier above it, per request', async () => {
  const { table } = await loadPricing({ dataDir: realData });
  // 1M output tokens with a small prompt: base 0.50
  assert.equal(calculateCost(ev('claude-haiku-5-5', { output: 1e6 }), table).usd, 0.5);
  // the prompt counts input + cache reads + cache writes: 60k + 60k > 100k flips the whole request to the long-context tier
  const long = calculateCost(ev('claude-haiku-5-5', { input: 1e6, cacheRead: 60_000, cacheWrite5m: 60_000 }), table).usd;
  assert.ok(Math.abs(long - (1e6 * 0.5 + 60_000 * 0.05 + 60_000 * 0.625) / 1e6) < 1e-12);
  // exactly at the threshold stays on the base tier
  assert.equal(calculateCost(ev('claude-haiku-5-5', { input: 100_000 }), table).usd, 100_000 * 0.10 / 1e6);
});

test('a malformed long-context tier is rejected without dropping the whole table', async () => {
  const { buildTable } = await import('../../src/pricing/pricing-provider.mjs');
  const bad = { match: 'x-model', matchType: 'exact', provenance: 't', price: { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1, longContext: { thresholdTokens: -5, price: {} } } };
  const { table, issues } = buildTable([bad]);
  assert.equal(table.models.length, 0);
  assert.ok(issues.some(i => i.includes('longContext')));
});
