// Pure formatting helpers (en-US). Money is number | null; null renders as an em dash, never as $0.

const DASH = '\u2014';
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

const usdSmall = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
const usdBig = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const intF = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const pctF = new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 0, maximumFractionDigits: 1 });
const compactF = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export function usd(n) {
  if (!isNum(n)) return DASH;
  return Math.abs(n) >= 100 ? usdBig.format(n) : usdSmall.format(n);
}

export function int(n) {
  return isNum(n) ? intF.format(n) : DASH;
}

/** 1.2K style compaction: 1234 -> "1.2k", 3_400_000 -> "3.4M". */
export function compact(n) {
  if (!isNum(n)) return DASH;
  if (Math.abs(n) < 1000) return intF.format(n);
  return compactF.format(n).replace('K', 'k');
}

/** Ratio (0..1) to percentage string. */
export function pct(n) {
  return isNum(n) ? pctF.format(n) : DASH;
}

function toDate(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function date(v) {
  const d = toDate(v);
  if (!d) return DASH;
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

export function dateTime(v) {
  const d = toDate(v);
  if (!d) return DASH;
  return d.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Milliseconds to "2h 05m", "3m 12s", "850 ms". */
export function duration(ms) {
  if (!isNum(ms) || ms < 0) return DASH;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

export const fmt = { usd, int, compact, pct, date, dateTime, duration };
