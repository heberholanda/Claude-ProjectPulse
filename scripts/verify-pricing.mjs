// @ts-check
// Compares computed cost vs cost-state costUSD per model; prints calibration proposals (never writes).
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadPricing } from '../src/pricing/pricing-provider.mjs';
import { calculateCost } from '../src/pricing/cost-calculator.mjs';
import { lookupIn } from '../src/pricing/pricing-provider.mjs';
import { calibrate } from '../src/pricing/calibrate.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const projects = join(cfg, 'projects');
const { table, issues } = await loadPricing({ dataDir: join(root, 'data', 'pricing'), overridePath: join(cfg, 'pricing.override.json') });
console.log(`pricing version: ${table.version}`);
for (const i of issues) console.log(`issue: ${i}`);

/** @type {Map<string, any>} */ const bySession = new Map();
for (const d of await readdir(projects, { withFileTypes: true }).catch(() => [])) {
  if (!d.isDirectory()) continue;
  for (const f of await readdir(join(projects, d.name))) {
    if (!f.endsWith('.jsonl')) continue;
    const rl = createInterface({ input: createReadStream(join(projects, d.name, f), { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.startsWith('{"type":"cost-state"')) continue;
      try { const o = JSON.parse(line); bySession.set(o.sessionId ?? `anon-${bySession.size}`, o); } catch { /* skip malformed */ }
    }
  }
}
const states = [...bySession.values()];
console.log(`cost-state sessions (deduped by sessionId): ${states.length}`);

/** @type {Record<string,{n:number, real:number, calc:number, unpriced:number}>} */ const agg = {};
for (const cs of states) {
  for (const [model, u] of Object.entries(cs.modelUsage ?? {})) {
    const a = (agg[model] ??= { n: 0, real: 0, calc: 0, unpriced: 0, bounds: /** @type {any} */ (null) });
    a.n++;
    const real = /** @type {any} */ (u).costUSD;
    const uu = /** @type {any} */ (u);
    // cost-state is an aggregate: it has no per-request prompt length, so a long-context tier cannot be applied to it.
    // For such models compute the two bounds (all requests on the base tier / all on the long tier) and check the real cost lies between them.
    const tiered = lookupIn(table, model)?.price.longContext;
    if (tiered) {
      const e = { model, input: uu.inputTokens, output: uu.outputTokens, cacheRead: uu.cacheReadInputTokens, cacheWrite5m: uu.cacheCreationEphemeral5mInputTokens, cacheWrite1h: uu.cacheCreationEphemeral1hInputTokens, webSearch: uu.webSearchRequests };
      const price = lookupIn(table, model).price;
      const cost = (/** @type {any} */ pr) => (e.input * pr.input + e.output * pr.output + e.cacheRead * pr.cacheRead + e.cacheWrite5m * pr.cacheWrite5m + e.cacheWrite1h * pr.cacheWrite1h) / 1e6;
      a.bounds = { lo: (a.bounds?.lo ?? 0) + cost(price), hi: (a.bounds?.hi ?? 0) + cost(tiered.price) };
      a.real += real;
      continue;
    }
    const r = calculateCost({ model, input: uu.inputTokens, output: uu.outputTokens, cacheRead: uu.cacheReadInputTokens, cacheWrite5m: uu.cacheCreationEphemeral5mInputTokens, cacheWrite1h: uu.cacheCreationEphemeral1hInputTokens, webSearch: uu.webSearchRequests }, table);
    a.real += real;
    if (r.usd === null) a.unpriced++; else a.calc += r.usd;
  }
}
console.log('\nmodel | sessions | real USD | calc USD | rel.err');
for (const [m, a] of Object.entries(agg).sort()) {
  if (a.bounds) { const ok = a.real >= a.bounds.lo && a.real <= a.bounds.hi; console.log(`${m} | ${a.n} | ${a.real.toFixed(4)} | bounds ${a.bounds.lo.toFixed(4)}..${a.bounds.hi.toFixed(4)} | ${ok ? 'within bounds (tier not verifiable on aggregates)' : 'OUTSIDE bounds'}`); continue; }
  if (a.unpriced === a.n) { console.log(`${m} | ${a.n} | ${a.real.toFixed(4)} | unknown_price | n/a`); continue; }
  const err = a.real ? Math.abs(a.calc - a.real) / a.real : 0;
  console.log(`${m} | ${a.n} | ${a.real.toFixed(4)} | ${a.calc.toFixed(4)} | ${(err * 100).toFixed(3)}%${a.unpriced ? ` (${a.unpriced} unpriced)` : ''}`);
}
console.log('\ncalibration (proposal only, nothing written):');
for (const c of calibrate(states)) {
  const p = c.prices ? Object.entries(c.prices).map(([k, v]) => `${k}=${v.toFixed(3)}`).join(' ') : '-';
  console.log(`${c.model} n=${c.n} relError=${c.relError === null ? 'n/a' : (c.relError * 100).toFixed(3) + '%'} reliable=${c.reliable}${c.reason ? ` (${c.reason})` : ''} ${c.reliable ? p : ''}`);
}
