// DOM-free helpers shared by app.js and the views: escaping and filter (de)serialization.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

/** Escape any value for safe insertion into HTML text or a quoted attribute. */
export function esc(s) {
  return String(s ?? '').replace(/[&<>"'`]/g, (c) => ESC[c]);
}

export const LIST_KEYS = ['project', 'repo', 'branch', 'agent', 'session', 'model', 'category', 'status'];
export const PERIODS = ['today', '7', '14', '30', '90', 'all', 'custom'];
export const ROUTES = ['projects', 'usage', 'stats'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Normalize arbitrary input into a clean Filters object (unknown or invalid fields dropped). */
export function cleanFilters(f = {}) {
  const out = {};
  for (const k of LIST_KEYS) {
    const v = [].concat(f[k] ?? []).map(String).filter(Boolean);
    if (v.length) out[k] = [...new Set(v)];
  }
  if (PERIODS.includes(f.period) && f.period !== 'all') out.period = f.period;
  if (out.period === 'custom') {
    if (DATE_RE.test(f.from || '')) out.from = f.from;
    if (DATE_RE.test(f.to || '')) out.to = f.to;
  }
  for (const k of ['costMin', 'costMax']) {
    if (f[k] === '' || f[k] == null) continue;
    const n = Number(f[k]);
    if (Number.isFinite(n) && n >= 0) out[k] = n;
  }
  const q = typeof f.q === 'string' ? f.q.trim() : '';
  if (q) out.q = q;
  return out;
}

/** Filters -> URLSearchParams (repeatable keys for lists). */
export function filtersToParams(filters) {
  const f = cleanFilters(filters);
  const p = new URLSearchParams();
  for (const k of LIST_KEYS) for (const v of f[k] || []) p.append(k, v);
  for (const k of ['period', 'from', 'to', 'costMin', 'costMax', 'q']) if (f[k] !== undefined) p.set(k, String(f[k]));
  return p;
}

/** URLSearchParams (or query string) -> Filters. */
export function paramsToFilters(params) {
  const p = typeof params === 'string' ? new URLSearchParams(params) : params;
  const f = {};
  for (const k of LIST_KEYS) {
    const v = p.getAll(k);
    if (v.length) f[k] = v;
  }
  for (const k of ['period', 'from', 'to', 'costMin', 'costMax', 'q']) {
    const v = p.get(k);
    if (v !== null) f[k] = v;
  }
  return cleanFilters(f);
}

/** Build "#/route?filters" hash. */
export function buildHash(route, filters) {
  const r = ROUTES.includes(route) ? route : 'projects';
  const qs = filtersToParams(filters).toString();
  return `#/${r}${qs ? '?' + qs : ''}`;
}

/** Parse a location hash into { route, filters }. */
export function parseHash(hash) {
  const h = String(hash || '').replace(/^#\/?/, '');
  const i = h.indexOf('?');
  const name = (i < 0 ? h : h.slice(0, i)).replace(/\/.*$/, '');
  const route = ROUTES.includes(name) ? name : 'projects';
  return { route, filters: i < 0 ? null : paramsToFilters(h.slice(i + 1)) };
}

/** True when two filter objects are equivalent. */
export function sameFilters(a, b) {
  return filtersToParams(a).toString() === filtersToParams(b).toString();
}
