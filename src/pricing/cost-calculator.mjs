// @ts-check
import { lookupIn } from './pricing-provider.mjs';

/** @typedef {import('../types.d.ts').PricingTable} PricingTable */
/** @typedef {import('../types.d.ts').UsageEvent} UsageEvent */
/** @typedef {import('../types.d.ts').CostResult} CostResult */

/** @typedef {Pick<UsageEvent,'model'|'input'|'output'|'cacheRead'|'cacheWrite5m'|'cacheWrite1h'> & {webSearch?: number}} CostableEvent */

/**
 * API-equivalent cost. Unknown model => usd null (NEVER 0).
 * Web search is counted only if the table has webSearchPerRequest; otherwise it is not costed.
 * Thinking tokens are already inside output (verified against cost-state) and are not added.
 * @param {CostableEvent} event @param {PricingTable} table @returns {CostResult}
 */
export function calculateCost(event, table) {
  const entry = lookupIn(table, event.model);
  if (!entry) return { usd: null, kind: 'api_equivalent', state: 'unknown_price', pricingVersion: table.version };
  const num = (/** @type {any} */ n) => (Number.isFinite(n) ? n : 0);
  // Long-context tier is decided per request from the whole prompt (input + cache reads + cache writes).
  const lc = entry.price.longContext;
  const prompt = num(event.input) + num(event.cacheRead) + num(event.cacheWrite5m) + num(event.cacheWrite1h);
  const p = lc && prompt > lc.thresholdTokens ? lc.price : entry.price;
  const usd =
    (num(event.input) * p.input +
      num(event.output) * p.output +
      num(event.cacheRead) * p.cacheRead +
      num(event.cacheWrite5m) * p.cacheWrite5m +
      num(event.cacheWrite1h) * p.cacheWrite1h) / 1e6 +
    (p.webSearchPerRequest ? num(event.webSearch) * p.webSearchPerRequest : 0);
  return { usd, kind: 'api_equivalent', state: 'ok', pricingVersion: table.version };
}

/**
 * @param {CostableEvent[]} events @param {PricingTable} table
 * @returns {{usd:number, pricedCount:number, unpricedCount:number, unpricedByModel:Record<string,number>, coverage:number, uncostedWebSearch:number}}
 * `usd` is unrounded; round only when presenting. `uncostedWebSearch` = web search requests with no price (UI should flag).
 */
export function aggregateCost(events, table) {
  let usd = 0, comp = 0, pricedCount = 0, unpricedCount = 0, uncostedWebSearch = 0;
  /** @type {Record<string, number>} */ const unpricedByModel = {};
  for (const ev of events) {
    const r = calculateCost(ev, table);
    if (r.usd === null) {
      unpricedCount++;
      unpricedByModel[ev.model] = (unpricedByModel[ev.model] ?? 0) + 1;
      continue;
    }
    pricedCount++;
    // Kahan summation: keeps float error negligible over many events.
    const y = r.usd - comp, t = usd + y;
    comp = (t - usd) - y;
    usd = t;
    const entry = lookupIn(table, ev.model);
    if (!entry?.price.webSearchPerRequest && ev.webSearch) uncostedWebSearch += ev.webSearch;
  }
  const total = pricedCount + unpricedCount;
  return { usd, pricedCount, unpricedCount, unpricedByModel, coverage: total === 0 ? 1 : pricedCount / total, uncostedWebSearch };
}
