// @ts-check
// Local-time helpers. `tz` is an IANA zone name; empty/undefined/invalid = the system zone.
// Offsets are cached per 15-minute UTC bucket so converting 150k timestamps stays cheap.

export const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const BUCKET = 900000;

/** @type {Map<string, Intl.DateTimeFormat | null>} */
const fmts = new Map();
/** @type {Map<string, Map<number, number>>} */
const offsets = new Map();

/** @param {string | undefined | null} tz @returns {string} normalized zone ('' = system) */
export function normalizeTz(tz) {
  if (!tz) return '';
  let f = fmts.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    } catch { f = null; }
    fmts.set(tz, f);
  }
  return f ? tz : '';
}

/** @param {string} tz normalized @param {number} ms bucket-aligned */
function computeOffset(tz, ms) {
  if (!tz) return -new Date(ms).getTimezoneOffset() * 60000;
  const f = /** @type {Intl.DateTimeFormat} */ (fmts.get(tz));
  /** @type {Record<string, number>} */
  const p = {};
  for (const part of f.formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - ms;
}

/** Offset (local - UTC) in ms at the instant `ms`. @param {string} tz normalized */
export function offsetMs(tz, ms) {
  let c = offsets.get(tz);
  if (!c) { c = new Map(); offsets.set(tz, c); }
  const b = Math.floor(ms / BUCKET);
  let v = c.get(b);
  if (v === undefined) { v = computeOffset(tz, b * BUCKET); c.set(b, v); }
  return v;
}

/** Local day number (days since 1970-01-01 of the local calendar date). */
export function dayOf(ms, tz) { return Math.floor((ms + offsetMs(tz, ms)) / DAY_MS); }
/** Local hour 0-23. */
export function hourOf(ms, tz) { const l = ms + offsetMs(tz, ms); return Math.floor((((l % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS); }
/** Weekday of a local day number, Monday = 0 ... Sunday = 6 (1970-01-01 was a Thursday). */
export function weekdayOfDay(day) { return (((day + 3) % 7) + 7) % 7; }

/** @type {Map<number, string>} */
const dayStrs = new Map();
/** 'YYYY-MM-DD' of a local day number. */
export function dayStr(day) {
  let s = dayStrs.get(day);
  if (s === undefined) { s = new Date(day * DAY_MS).toISOString().slice(0, 10); dayStrs.set(day, s); }
  return s;
}
/** Local 'YYYY-MM-DD' of an instant. */
export function localDate(ms, tz) { return dayStr(dayOf(ms, tz)); }

/** Parses 'YYYY-MM-DD' (extra time suffix ignored) to a day number, or null if not a real date. @param {string} s */
export function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(t);
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return t / DAY_MS;
}

/** UTC instant (ms) of local midnight at the start of a local day. */
export function dayStartMs(day, tz) {
  const u0 = day * DAY_MS;
  let u = u0 - offsetMs(tz, u0);
  u = u0 - offsetMs(tz, u);
  return u;
}
