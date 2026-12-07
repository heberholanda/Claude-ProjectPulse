// @ts-check
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** @typedef {import('../types.d.ts').PricingTable} PricingTable */
/** @typedef {import('../types.d.ts').PriceRow} PriceRow */

const REQUIRED = /** @type {const} */ (['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']);

/**
 * Validate one model entry. Returns an error string or null.
 * @param {any} e
 * @returns {string|null}
 */
export function validateEntry(e) {
  if (!e || typeof e !== 'object') return 'entry is not an object';
  if (typeof e.match !== 'string' || e.match.length === 0) return 'match must be a non-empty string';
  if (e.matchType !== 'exact' && e.matchType !== 'prefix') return `matchType must be 'exact' or 'prefix' (${e.match})`;
  if (typeof e.provenance !== 'string') return `provenance must be a string (${e.match})`;
  const p = e.price;
  if (!p || typeof p !== 'object') return `price missing (${e.match})`;
  for (const k of REQUIRED) {
    if (typeof p[k] !== 'number' || !Number.isFinite(p[k]) || p[k] < 0) return `price.${k} must be a finite number >= 0 (${e.match})`;
  }
  if (p.webSearchPerRequest !== undefined && (typeof p.webSearchPerRequest !== 'number' || !Number.isFinite(p.webSearchPerRequest) || p.webSearchPerRequest < 0)) {
    return `price.webSearchPerRequest must be a finite number >= 0 (${e.match})`;
  }
  const lc = p.longContext;
  if (lc !== undefined) {
    if (!lc || typeof lc !== 'object' || !Number.isFinite(lc.thresholdTokens) || lc.thresholdTokens <= 0) return `price.longContext.thresholdTokens must be a positive number (${e.match})`;
    for (const k of REQUIRED) {
      if (typeof lc.price?.[k] !== 'number' || !Number.isFinite(lc.price[k]) || lc.price[k] < 0) return `price.longContext.price.${k} must be a finite number >= 0 (${e.match})`;
    }
  }
  return null;
}

/** @param {any} v @returns {any} */
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    /** @type {Record<string, any>} */ const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
    return o;
  }
  return v;
}

/**
 * @param {string} path
 * @returns {Promise<{data:any, error:string|null, missing:boolean}>}
 */
async function readJson(path) {
  let txt;
  try { txt = await readFile(path, 'utf8'); }
  catch (/** @type {any} */ err) { return { data: null, error: err.code === 'ENOENT' ? null : `cannot read ${path}: ${err.code ?? 'error'}`, missing: true }; }
  try { return { data: JSON.parse(txt), error: null, missing: false }; }
  catch { return { data: null, error: `invalid JSON in ${path}`, missing: false }; }
}

/**
 * Merge entries (override wins by `match`), validate, compute version.
 * @param {any[]} base @param {any[]} [override]
 * @returns {{ table: PricingTable, issues: string[] }}
 */
export function buildTable(base, override = []) {
  /** @type {string[]} */ const issues = [];
  /** @type {Map<string, any>} */ const map = new Map();
  for (const [src, list] of /** @type {[string, any[]][]} */ ([['base', base], ['override', override]])) {
    for (const e of list) {
      const err = validateEntry(e);
      if (err) { issues.push(`${src}: ${err}`); continue; }
      map.set(e.match, e);
    }
  }
  const models = [...map.values()].sort((a, b) => (a.match < b.match ? -1 : a.match > b.match ? 1 : 0));
  const hash = createHash('sha256').update(JSON.stringify(canon({ currency: 'USD', models }))).digest('hex').slice(0, 12);
  return { table: { version: `pricing.v1@${hash}`, currency: 'USD', models }, issues };
}

/**
 * @param {PricingTable} table
 * @param {string} model
 * @returns {PricingTable['models'][number] | null}
 */
export function lookupIn(table, model) {
  if (typeof model !== 'string' || !model) return null;
  const exact = table.models.find((m) => m.matchType === 'exact' && m.match === model);
  if (exact) return exact;
  let best = null;
  for (const m of table.models) {
    if (m.matchType !== 'prefix' || !model.startsWith(m.match)) continue;
    const next = model[m.match.length];
    const boundary = next === undefined || !/[A-Za-z0-9]/.test(next) || !/[A-Za-z0-9]$/.test(m.match);
    if (!boundary) continue; // 'claude-opus-5-5' must not match 'claude-opus-5-50'
    if (!best || m.match.length > best.match.length) best = m;
  }
  return best;
}

/**
 * Load the plugin table and merge the user's override.
 * @param {{dataDir: string, overridePath?: string}} opts
 */
export async function loadPricing({ dataDir, overridePath }) {
  /** @type {string[]} */ const issues = [];
  const b = await readJson(join(dataDir, 'pricing.v1.json'));
  if (b.error) issues.push(b.error);
  if (b.missing && !b.error) issues.push('base pricing.v1.json not found');
  const baseList = Array.isArray(b.data?.models) ? b.data.models : [];
  if (b.data && !Array.isArray(b.data.models)) issues.push('base: "models" must be an array');

  let overrideList = [];
  if (overridePath) {
    const o = await readJson(overridePath);
    if (o.error) issues.push(o.error);
    else if (!o.missing) {
      if (Array.isArray(o.data?.models)) overrideList = o.data.models;
      else issues.push('override: "models" must be an array');
    }
  }
  const { table, issues: bi } = buildTable(baseList, overrideList);
  issues.push(...bi);
  return {
    table,
    version: table.version,
    issues,
    /** @param {string} model */
    lookup: (model) => lookupIn(table, model),
  };
}
