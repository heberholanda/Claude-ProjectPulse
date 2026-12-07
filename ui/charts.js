// ProjectPulse chart library: PURE functions that return SVG / HTML markup strings.
// No DOM access, no external requests. Colours come from CSS classes (see views/charts.css)
// so they follow the light/dark theme. Every untrusted string goes through esc().

export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Finite number or null. */
export function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const r2 = (n) => (Number.isFinite(n) ? String(Math.round(n * 100) / 100) : '0');
const NCOLORS = 8; // categorical palette size; index 7 is the neutral "Other"

export function compactNumber(v) {
  const n = num(v);
  if (n === null) return '—';
  const a = Math.abs(n);
  const t = (x) => String(Math.round(x * 100) / 100);
  if (a >= 1e9) return t(n / 1e9) + 'B';
  if (a >= 1e6) return t(n / 1e6) + 'M';
  if (a >= 1e3) return t(n / 1e3) + 'k';
  return t(n);
}

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  const n = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return n * p;
}

/** Nice axis ticks from 0 to >= max. */
export function niceTicks(max, count = 4) {
  if (!(Number.isFinite(max) && max > 0)) return { ticks: [0, 1], max: 1 };
  const step = niceStep(max / count);
  const n = Math.max(1, Math.ceil(max / step - 1e-9));
  const ticks = [];
  for (let i = 0; i <= n; i++) ticks.push(Number((i * step).toFixed(10)));
  return { ticks, max: ticks[ticks.length - 1] };
}

function trunc(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function emptyState(o, text) {
  const label = String(o.label || 'Chart');
  const msg = text || o.emptyText || 'No data for this selection';
  return `<div class="pp-empty" role="img" aria-label="${esc(label)}: ${esc(msg)}">${esc(msg)}</div>`;
}

function srTable(caption, headers, rows) {
  const head = headers.map((h) => `<th scope="col">${esc(h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<th scope="row">${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join('')}</tr>`).join('');
  return `<table class="pp-sr"><caption>${esc(caption)}</caption><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function wrap(o, W, H, inner, table, summary, natural) {
  const label = String(o.label || 'Chart') + (summary ? '. ' + summary : '');
  const cls = natural ? 'pp-chart pp-natural' : 'pp-chart';
  const size = natural ? ` width="${r2(W)}" height="${r2(H)}"` : '';
  return `<figure class="${cls}"><svg class="pp-svg" viewBox="0 0 ${r2(W)} ${r2(H)}"${size} role="img" aria-label="${esc(label)}" preserveAspectRatio="xMidYMid meet">${inner}</svg>${table}</figure>`;
}

const cIdx = (i) => ((Number.isInteger(i) && i >= 0 ? i : 0) % NCOLORS);

function yAxis(ticks, y, left, right, fmt) {
  return ticks
    .map((t) => `<line class="pp-grid" x1="${r2(left)}" x2="${r2(right)}" y1="${r2(y(t))}" y2="${r2(y(t))}"/><text class="pp-ax" x="${r2(left - 6)}" y="${r2(y(t) + 3.5)}" text-anchor="end">${esc(fmt(t))}</text>`)
    .join('');
}

function xAxis(labels, xAt, plotW, top, xLabel) {
  const maxLabels = Math.max(2, Math.floor(plotW / 54));
  const step = Math.max(1, Math.ceil(labels.length / maxLabels));
  let out = '';
  for (let i = 0; i < labels.length; i += step) {
    out += `<text class="pp-ax" x="${r2(xAt(i))}" y="${r2(top + 15)}" text-anchor="middle">${esc(xLabel(labels[i], i))}</text>`;
  }
  return out;
}

/** ViewBox size for full-width time series: follows the available content width so text keeps a readable scale. */
export function wideDims(viewport) {
  const vw = viewport > 0 ? viewport : (typeof window !== 'undefined' ? window.innerWidth : 1200);
  const side = vw > 700 ? (vw > 1050 ? (vw > 900 ? 248 : 200) : 220) : 0;
  const avail = Math.min(vw - side, 1680) - 48 - 34;
  const width = Math.round(Math.max(320, Math.min(1500, avail)) / 20) * 20;
  const height = width < 600 ? Math.round(width * 0.62) : Math.round(Math.max(240, Math.min(320, width * 0.2)) / 10) * 10;
  return { width, height };
}

const narrow = () => typeof window !== 'undefined' && window.innerWidth <= 700;

function layout(o, ticks, fmt) {
  const W = o.width > 0 ? o.width : (narrow() ? 400 : 640);
  const H = o.height > 0 ? o.height : (narrow() ? 230 : 260);
  const widest = Math.max(...ticks.map((t) => fmt(t).length), 1);
  const left = Math.max(34, Math.min(80, widest * 6.4 + 12));
  const m = { left, right: 12, top: 10, bottom: 26 };
  return { W, H, m, pw: W - m.left - m.right, ph: H - m.top - m.bottom };
}

const fmtOf = (o) => (typeof o.yFormat === 'function' ? (v) => String(o.yFormat(v)) : compactNumber);
const xlOf = (o) => (typeof o.xLabel === 'function' ? (l, i) => String(o.xLabel(l, i)) : (l) => String(l));

function normSeries(o, labels) {
  return (Array.isArray(o.series) ? o.series : []).map((s, i) => ({
    name: String(s && s.name != null ? s.name : `Series ${i + 1}`),
    color: cIdx(s && Number.isInteger(s.color) ? s.color : i),
    values: labels.map((_, j) => num(s && s.values ? s.values[j] : null)),
  }));
}

/** Line chart: { labels:[string], series:[{name, values:[number|null], color?}], yFormat, xLabel, label } */
export function lineChart(o = {}) {
  const labels = (Array.isArray(o.labels) ? o.labels : []).map(String);
  const series = normSeries(o, labels);
  if (!labels.length || !series.some((s) => s.values.some((v) => v !== null))) return emptyState(o);
  const fmt = fmtOf(o);
  const max = Math.max(0, ...series.flatMap((s) => s.values.filter((v) => v !== null)));
  const { ticks, max: top } = niceTicks(max);
  const { W, H, m, pw, ph } = layout(o, ticks, fmt);
  const n = labels.length;
  const xAt = (i) => (n === 1 ? m.left + pw / 2 : m.left + (pw * i) / (n - 1));
  const y = (v) => m.top + ph - (ph * v) / top;
  let g = yAxis(ticks, y, m.left, m.left + pw, fmt) + xAxis(labels, xAt, pw, m.top + ph, xlOf(o));
  g += `<line class="pp-axis" x1="${r2(m.left)}" x2="${r2(m.left + pw)}" y1="${r2(y(0))}" y2="${r2(y(0))}"/>`;
  for (const s of series) {
    let d = '';
    let pen = false;
    s.values.forEach((v, i) => {
      if (v === null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${r2(xAt(i))} ${r2(y(v))}`;
      pen = true;
    });
    g += `<path class="pp-line pp-s${s.color}" d="${d}" fill="none"/>`;
    if (n <= 31) {
      s.values.forEach((v, i) => {
        if (v !== null) g += `<circle class="pp-dot pp-f${s.color}" cx="${r2(xAt(i))}" cy="${r2(y(v))}" r="${n === 1 ? 4 : 2.5}"/>`;
      });
    }
  }
  const colW = n === 1 ? pw : pw / (n - 1);
  labels.forEach((l, i) => {
    const tip = [l].concat(series.map((s) => `${s.name}: ${s.values[i] === null ? '—' : fmt(s.values[i])}`)).join('\n');
    g += `<rect class="pp-hit" x="${r2(xAt(i) - colW / 2)}" y="${r2(m.top)}" width="${r2(colW)}" height="${r2(ph)}"><title>${esc(tip)}</title></rect>`;
  });
  const table = srTable(o.label || 'Chart', ['Label'].concat(series.map((s) => s.name)), labels.map((l, i) => [l].concat(series.map((s) => (s.values[i] === null ? '' : fmt(s.values[i]))))));
  return wrap(o, W, H, g, table, `${series.length} series, ${n} points`);
}

/** Bar chart: { items:[{label, value, color?, title?}], horizontal, yFormat, label } */
export function barChart(o = {}) {
  const items = (Array.isArray(o.items) ? o.items : []).map((it, i) => ({ label: String(it && it.label != null ? it.label : ''), value: Math.max(0, num(it && it.value) ?? 0), raw: num(it && it.value), color: cIdx(it && Number.isInteger(it.color) ? it.color : o.colorIndex || 0), title: it && it.title ? String(it.title) : null }));
  if (!items.length || !items.some((i) => i.value > 0)) return emptyState(o);
  const fmt = fmtOf(o);
  const { ticks, max: top } = niceTicks(Math.max(...items.map((i) => i.value)));
  const tipOf = (it) => it.title || `${it.label}: ${it.raw === null ? '—' : fmt(it.raw)}`;
  const table = srTable(o.label || 'Chart', ['Label', 'Value'], items.map((it) => [it.label, it.raw === null ? '' : fmt(it.raw)]));
  if (o.horizontal) {
    // Horizontal bars sit in half-width cards: a narrower viewBox keeps the labels readable instead of scaling them down.
    const W = o.width > 0 ? o.width : (narrow() ? 360 : 520);
    const rowH = 26;
    const labelW = Math.min(170, Math.max(60, Math.max(...items.map((i) => Math.min(i.label.length, 26))) * 6.2 + 12));
    const H = items.length * rowH + 24;
    const pw = W - labelW - 70;
    let g = '';
    items.forEach((it, i) => {
      const yy = 6 + i * rowH;
      const w = (pw * it.value) / top;
      g += `<text class="pp-ax" x="${r2(labelW - 6)}" y="${r2(yy + 14)}" text-anchor="end">${esc(trunc(it.label, 26))}</text>`;
      g += `<rect class="pp-bar pp-f${it.color}" x="${r2(labelW)}" y="${r2(yy + 2)}" width="${r2(Math.max(w, it.value > 0 ? 1 : 0))}" height="16" rx="2"><title>${esc(tipOf(it))}</title></rect>`;
      g += `<text class="pp-val" x="${r2(labelW + w + 5)}" y="${r2(yy + 14)}">${esc(it.raw === null ? '—' : fmt(it.raw))}</text>`;
    });
    g += `<line class="pp-axis" x1="${r2(labelW)}" x2="${r2(labelW)}" y1="4" y2="${r2(H - 18)}"/>`;
    return wrap(o, W, H, g, table, `${items.length} bars`);
  }
  const { W, H, m, pw, ph } = layout(o, ticks, fmt);
  const n = items.length;
  const slot = pw / n;
  const bw = Math.max(1, Math.min(48, slot - 2));
  const xAt = (i) => m.left + slot * i + slot / 2;
  const y = (v) => m.top + ph - (ph * v) / top;
  let g = yAxis(ticks, y, m.left, m.left + pw, fmt) + xAxis(items.map((i) => i.label), xAt, pw, m.top + ph, xlOf(o));
  g += `<line class="pp-axis" x1="${r2(m.left)}" x2="${r2(m.left + pw)}" y1="${r2(y(0))}" y2="${r2(y(0))}"/>`;
  items.forEach((it, i) => {
    const h = (ph * it.value) / top;
    g += `<rect class="pp-bar pp-f${it.color}" x="${r2(xAt(i) - bw / 2)}" y="${r2(y(it.value))}" width="${r2(bw)}" height="${r2(h)}" rx="${bw > 6 ? 2 : 0}"><title>${esc(tipOf(it))}</title></rect>`;
    g += `<rect class="pp-hit" x="${r2(m.left + slot * i)}" y="${r2(m.top)}" width="${r2(slot)}" height="${r2(ph)}"><title>${esc(tipOf(it))}</title></rect>`;
  });
  return wrap(o, W, H, g, table, `${n} bars`);
}

/** Stacked bars: { labels, series:[{name, values, color?}], yFormat, xLabel, label } */
export function stackedBarChart(o = {}) {
  const labels = (Array.isArray(o.labels) ? o.labels : []).map(String);
  const series = normSeries(o, labels).map((s) => ({ ...s, values: s.values.map((v) => (v === null ? 0 : Math.max(0, v))) }));
  const totals = labels.map((_, i) => series.reduce((a, s) => a + s.values[i], 0));
  if (!labels.length || !totals.some((t) => t > 0)) return emptyState(o);
  const fmt = fmtOf(o);
  const { ticks, max: top } = niceTicks(Math.max(...totals));
  const { W, H, m, pw, ph } = layout(o, ticks, fmt);
  const n = labels.length;
  const slot = pw / n;
  const bw = Math.max(1, Math.min(40, slot - 2));
  const xAt = (i) => m.left + slot * i + slot / 2;
  const y = (v) => m.top + ph - (ph * v) / top;
  let g = yAxis(ticks, y, m.left, m.left + pw, fmt) + xAxis(labels, xAt, pw, m.top + ph, xlOf(o));
  g += `<line class="pp-axis" x1="${r2(m.left)}" x2="${r2(m.left + pw)}" y1="${r2(y(0))}" y2="${r2(y(0))}"/>`;
  labels.forEach((l, i) => {
    let acc = 0;
    const tip = [l].concat(series.map((s) => `${s.name}: ${fmt(s.values[i])}`), [`Total: ${fmt(totals[i])}`]).join('\n');
    for (const s of series) {
      const v = s.values[i];
      if (v <= 0) continue;
      const y1 = y(acc + v);
      const h = y(acc) - y1;
      g += `<rect class="pp-seg pp-f${s.color}" x="${r2(xAt(i) - bw / 2)}" y="${r2(y1)}" width="${r2(bw)}" height="${r2(h)}"><title>${esc(tip)}</title></rect>`;
      acc += v;
    }
    g += `<rect class="pp-hit" x="${r2(m.left + slot * i)}" y="${r2(m.top)}" width="${r2(slot)}" height="${r2(ph)}"><title>${esc(tip)}</title></rect>`;
  });
  const table = srTable(o.label || 'Chart', ['Label'].concat(series.map((s) => s.name), ['Total']), labels.map((l, i) => [l].concat(series.map((s) => fmt(s.values[i])), [fmt(totals[i])])));
  return wrap(o, W, H, g, table, `${series.length} stacked series, ${n} bars`);
}

function polar(cx, cy, r, a) {
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}

/** Donut: { items:[{label, value, color?}], valueFormat, center:{value,caption}, label } */
export function donutChart(o = {}) {
  const items = (Array.isArray(o.items) ? o.items : [])
    .map((it, i) => ({ label: String(it && it.label != null ? it.label : ''), value: num(it && it.value), color: cIdx(it && Number.isInteger(it.color) ? it.color : i) }))
    .filter((it) => it.value !== null && it.value > 0);
  const total = items.reduce((a, b) => a + b.value, 0);
  if (!items.length || !(total > 0)) return emptyState(o);
  const fmt = typeof o.valueFormat === 'function' ? (v) => String(o.valueFormat(v)) : compactNumber;
  const S = 200, cx = 100, cy = 100, R = 92, r = 58;
  let g = '';
  let a0 = -Math.PI / 2;
  items.forEach((it) => {
    const frac = it.value / total;
    const tip = `${it.label}: ${fmt(it.value)} (${r2(frac * 100)}%)`;
    if (frac >= 0.9999) {
      g += `<circle class="pp-ring pp-s${it.color}" cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke-width="${R - r}"><title>${esc(tip)}</title></circle>`;
      return;
    }
    const a1 = a0 + frac * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const [x0, y0] = polar(cx, cy, R, a0), [x1, y1] = polar(cx, cy, R, a1);
    const [x2, y2] = polar(cx, cy, r, a1), [x3, y3] = polar(cx, cy, r, a0);
    g += `<path class="pp-seg pp-f${it.color}" d="M${r2(x0)} ${r2(y0)}A${R} ${R} 0 ${large} 1 ${r2(x1)} ${r2(y1)}L${r2(x2)} ${r2(y2)}A${r} ${r} 0 ${large} 0 ${r2(x3)} ${r2(y3)}Z"><title>${esc(tip)}</title></path>`;
    a0 = a1;
  });
  if (o.center) {
    g += `<text class="pp-center" x="${cx}" y="${cy + 2}" text-anchor="middle">${esc(o.center.value)}</text>`;
    if (o.center.caption) g += `<text class="pp-ax" x="${cx}" y="${cy + 18}" text-anchor="middle">${esc(o.center.caption)}</text>`;
  }
  const table = srTable(o.label || 'Chart', ['Label', 'Value', 'Share'], items.map((it) => [it.label, fmt(it.value), r2((it.value / total) * 100) + '%']));
  return wrap({ ...o, width: S }, S, S, g, table, `${items.length} segments`);
}

/** Heatmap matrix: { rows:[string], cols:[string], values:[[number]], valueFormat, label } */
export function heatmap(o = {}) {
  const rows = (Array.isArray(o.rows) ? o.rows : []).map(String);
  const cols = (Array.isArray(o.cols) ? o.cols : []).map(String);
  const vals = rows.map((_, r) => cols.map((_, c) => Math.max(0, num(o.values && o.values[r] ? o.values[r][c] : null) ?? 0)));
  const max = Math.max(0, ...vals.flat());
  if (!rows.length || !cols.length || !(max > 0)) return emptyState(o);
  const fmt = typeof o.valueFormat === 'function' ? (v) => String(o.valueFormat(v)) : compactNumber;
  const gap = 2;
  const cell = Math.max(22, Math.min(44, Math.floor(480 / cols.length) - gap));
  const left = Math.min(90, Math.max(...rows.map((r) => r.length), 1) * 6.4 + 10);
  const W = left + cols.length * (cell + gap) + 6;
  const H = rows.length * (cell + gap) + 26;
  let g = '';
  const every = cols.length > 12 ? 3 : 1;
  cols.forEach((c, ci) => {
    if (ci % every === 0) g += `<text class="pp-ax" x="${r2(left + ci * (cell + gap) + cell / 2)}" y="${r2(H - 8)}" text-anchor="middle">${esc(c)}</text>`;
  });
  rows.forEach((rn, ri) => {
    g += `<text class="pp-ax" x="${r2(left - 6)}" y="${r2(ri * (cell + gap) + cell / 2 + 4)}" text-anchor="end">${esc(rn)}</text>`;
    cols.forEach((cn, ci) => {
      const v = vals[ri][ci];
      const op = v > 0 ? 0.15 + 0.85 * (v / max) : 1;
      g += `<rect class="${v > 0 ? 'pp-heat' : 'pp-zero'}" x="${r2(left + ci * (cell + gap))}" y="${r2(ri * (cell + gap))}" width="${cell}" height="${cell}" rx="3" fill-opacity="${r2(op)}"><title>${esc(`${rn} ${cn}: ${fmt(v)}`)}</title></rect>`;
    });
  });
  const table = srTable(o.label || 'Chart', ['Row'].concat(cols), rows.map((rn, ri) => [rn].concat(vals[ri].map(fmt))));
  return wrap(o, W, H, g, table, `${rows.length} by ${cols.length} grid, peak ${fmt(max)}`, true);
}

const DAY = 86400000;
function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s ?? ''));
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Number.isFinite(t) ? t : null;
}
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** GitHub-style grid: { days:[{date,count}], weeks, end:'YYYY-MM-DD', label } */
export function calendarHeatmap(o = {}) {
  const map = new Map();
  for (const d of Array.isArray(o.days) ? o.days : []) {
    const t = parseDate(d && d.date);
    const c = num(d && d.count);
    if (t !== null && c !== null) map.set(t, (map.get(t) || 0) + Math.max(0, c));
  }
  const max = Math.max(0, ...map.values());
  if (!map.size || !(max > 0)) return emptyState(o);
  const weeks = Math.max(1, Math.min(53, Math.floor(o.weeks) || 26));
  const endT = parseDate(o.end) ?? Math.max(...map.keys());
  const dow = (new Date(endT).getUTCDay() + 6) % 7; // Monday = 0
  const startT = endT - dow * DAY - (weeks - 1) * 7 * DAY;
  const gap = 3, left = 30, top = 16;
  const cell = o.width > 0 ? Math.max(11, Math.min(26, Math.floor((o.width - left - 4) / weeks) - gap)) : 11;
  const W = left + weeks * (cell + gap) + 4;
  const H = top + 7 * (cell + gap) + 2;
  let g = '';
  ['Mon', '', 'Wed', '', 'Fri', '', ''].forEach((d, i) => {
    if (d) g += `<text class="pp-ax" x="${left - 5}" y="${r2(top + i * (cell + gap) + 9)}" text-anchor="end">${d}</text>`;
  });
  let lastMonth = -1;
  const rows = [];
  for (let w = 0; w < weeks; w++) {
    const wt = startT + w * 7 * DAY;
    const mo = new Date(wt).getUTCMonth();
    if (mo !== lastMonth && (w === 0 || new Date(wt).getUTCDate() <= 7)) {
      g += `<text class="pp-ax" x="${r2(left + w * (cell + gap))}" y="10">${MONTHS[mo]}</text>`;
      lastMonth = mo;
    }
    for (let d = 0; d < 7; d++) {
      const t = wt + d * DAY;
      if (t > endT) continue;
      const c = map.get(t) || 0;
      const lvl = c <= 0 ? 0 : Math.max(1, Math.min(4, Math.ceil((4 * c) / max)));
      if (c > 0) rows.push([iso(t), String(c)]);
      g += `<rect class="pp-day pp-l${lvl}" x="${r2(left + w * (cell + gap))}" y="${r2(top + d * (cell + gap))}" width="${cell}" height="${cell}" rx="2"><title>${esc(`${iso(t)}: ${c}`)}</title></rect>`;
    }
  }
  const table = srTable(o.label || 'Chart', ['Date', 'Count'], rows);
  return wrap(o, W, H, g, table, `last ${weeks} weeks, peak ${max} per day`, true);
}

/** Tiny inline trend: { values:[number|null], label } */
export function sparkline(o = {}) {
  const vals = (Array.isArray(o.values) ? o.values : []).map(num);
  const pts = vals.filter((v) => v !== null);
  const label = String(o.label || 'Trend');
  if (!pts.length) return `<span class="pp-spark-empty" role="img" aria-label="${esc(label)}: no data">—</span>`;
  const W = 80, H = 22;
  const lo = Math.min(...pts), hi = Math.max(...pts);
  const span = hi - lo || 1;
  const n = vals.length;
  const x = (i) => (n === 1 ? W / 2 : 2 + ((W - 4) * i) / (n - 1));
  const y = (v) => (hi === lo ? H / 2 : H - 3 - ((H - 6) * (v - lo)) / span);
  let d = '', pen = false;
  vals.forEach((v, i) => {
    if (v === null) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${r2(x(i))} ${r2(y(v))}`;
    pen = true;
  });
  const last = pts[pts.length - 1];
  const li = vals.lastIndexOf(last);
  return `<svg class="pp-spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${label}: min ${compactNumber(lo)}, max ${compactNumber(hi)}, last ${compactNumber(last)}`)}"><path class="pp-line pp-s0" d="${d}" fill="none"/><circle class="pp-dot pp-f0" cx="${r2(x(li))}" cy="${r2(y(last))}" r="2.5"/></svg>`;
}

/** HTML legend: items:[{name, color?}] */
export function legend(items) {
  const list = (Array.isArray(items) ? items : []).filter((i) => i && i.name != null);
  if (list.length < 2) return '';
  return `<ul class="pp-legend">${list.map((it, i) => `<li><span class="pp-sw pp-b${cIdx(Number.isInteger(it.color) ? it.color : i)}" aria-hidden="true"></span>${esc(it.name)}</li>`).join('')}</ul>`;
}

// ---- shared table helpers used by the views ----

/** Stable sort; null/undefined always last regardless of direction. */
export function sortRows(rows, key, dir = 'desc') {
  const sign = dir === 'asc' ? 1 : -1;
  const get = typeof key === 'function' ? key : (r) => r[key];
  return rows
    .map((r, i) => ({ r, i, v: get(r) }))
    .sort((a, b) => {
      const an = a.v === null || a.v === undefined || (typeof a.v === 'number' && !Number.isFinite(a.v));
      const bn = b.v === null || b.v === undefined || (typeof b.v === 'number' && !Number.isFinite(b.v));
      if (an || bn) return an && bn ? a.i - b.i : an ? 1 : -1;
      const c = typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : String(a.v).localeCompare(String(b.v));
      return c ? c * sign : a.i - b.i;
    })
    .map((x) => x.r);
}

/**
 * Sortable table markup. columns:[{key, label, num?, text(row)?, html(row)?}]
 * `text` output is escaped here; `html` must be built from escaped parts by the caller.
 * Header buttons carry data-table and data-key for delegated click handling.
 */
export function dataTable({ id, caption, columns, rows, sort }) {
  const head = columns
    .map((c) => {
      const active = sort && sort.key === c.key;
      const aria = active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      const arrow = active ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';
      return `<th scope="col" aria-sort="${aria}"${c.num ? ' class="pp-num"' : ''}><button type="button" class="pp-sort" data-table="${esc(id)}" data-key="${esc(c.key)}">${esc(c.label)}${arrow}</button></th>`;
    })
    .join('');
  const body = rows
    .map((r) => `<tr>${columns.map((c) => `<td${c.num ? ' class="pp-num"' : ''}>${c.html ? c.html(r) : esc(c.text ? c.text(r) : r[c.key])}</td>`).join('')}</tr>`)
    .join('');
  return `<div class="pp-tablewrap" tabindex="0" role="region" aria-label="${esc(caption || 'Table')}"><table class="pp-table"><caption class="pp-sr">${esc(caption || '')}</caption><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${columns.length}" class="pp-muted">No rows</td></tr>`}</tbody></table></div>`;
}
