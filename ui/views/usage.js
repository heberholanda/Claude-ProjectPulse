// Usage and costs view. Driven by /api/usage with the current filters.
// Every cost shown is an API-equivalent estimate. Conventions used for the static escaping check:
// each template interpolation is esc(...), a *Html(...) helper, or a chart/table builder call.
import { esc, lineChart, barChart, stackedBarChart, donutChart, legend, dataTable, sortRows, wideDims } from '../charts.js';

export { sortRows };

const CSS_HREF = '/views/charts.css';
export const ESTIMATE_LABEL = 'API-equivalent estimate';
const DASH = '—';

// ---------- pure helpers (exported for tests) ----------

export function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function shortDate(d) {
  const s = String(d ?? '');
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(5, 10) : s;
}

/** Delta of a metric against the previous period. kind 'ratio' reports percentage points. */
export function computeDelta(cur, prev, kind = 'value') {
  if (!isNum(cur) || !isNum(prev)) return null;
  if (kind === 'ratio') {
    const pp = (cur - prev) * 100;
    const dir = Math.abs(pp) < 0.05 ? 'flat' : pp > 0 ? 'up' : 'down';
    return { dir, pct: null, text: `${pp >= 0 ? '+' : '-'}${Math.abs(pp).toFixed(1)} pp` };
  }
  if (prev === 0) return cur === 0 ? { dir: 'flat', pct: 0, text: '0%' } : { dir: 'up', pct: null, text: 'new' };
  const pct = ((cur - prev) / Math.abs(prev)) * 100;
  const dir = Math.abs(pct) < 0.05 ? 'flat' : pct > 0 ? 'up' : 'down';
  return { dir, pct, text: `${pct >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(1)}%` };
}

/** Distinguish normal, unattributed (no project/agent link) and unknown (unrecognised model) labels. */
export function labelFor(kind, raw) {
  const s = raw === null || raw === undefined ? '' : String(raw).trim();
  const low = s.toLowerCase();
  if (kind === 'model') {
    if (!s || low === 'unknown' || low === '<unknown>') return { text: 'Unknown model', kind: 'unknown' };
    return { text: s, kind: 'normal' };
  }
  if (!s || low === 'unattributed') return { text: 'Unattributed', kind: 'unattributed' };
  return { text: s, kind: 'normal' };
}

const TOKEN_KEYS = new Set(['totalTokens', 'input', 'output', 'cacheRead', 'cacheWrite']);

const KPI_DEFS = [
  ['costUsd', 'Total estimated cost', 'money'],
  ['totalTokens', 'Total tokens', 'int'],
  ['input', 'Input tokens', 'int'],
  ['output', 'Output tokens', 'int'],
  ['cacheRead', 'Cache read tokens', 'int'],
  ['cacheWrite', 'Cache creation tokens', 'int'],
  ['requests', 'Total requests', 'int'],
  ['activeSessions', 'Active sessions', 'int'],
  ['activeAgents', 'Agent runs', 'int'],
  ['avgDailyCostUsd', 'Average daily cost', 'money'],
  ['avgSessionCostUsd', 'Average cost per session', 'money'],
  ['cacheHitRatio', 'Cache utilization', 'ratio'],
];

const SECONDARY = new Set(['activeAgents']);
const INFO = {
  activeAgents: 'Agents and sub-agents (runs). Counts every agent and sub-agent run in the period, so a single session can add many. It is not a count of distinct agents and is not comparable with Active sessions.',
  cacheRead: 'Cache reads re-send the earlier conversation on every request, so they are far larger than fresh input and output tokens. They are billed at a much lower rate.',
};
export const CACHE_NOTE = 'Cache reads dominate token totals because every request re-reads the earlier conversation from the prompt cache. They are cheap per token, so the chart above mostly shows cache reads. The chart below leaves them out so input, output and cache creation stay visible.';

export function moneyText(fmt, v) {
  return isNum(v) ? String(fmt.usd(v)) : DASH;
}

/** KPI tile descriptors from an /api/usage response. */
export function buildKpis(data, fmt) {
  const k = (data && data.kpis) || {};
  const p = (data && data.previous) || {};
  return KPI_DEFS.map(([key, label, type]) => {
    const v = isNum(k[key]) ? k[key] : null;
    let value;
    if (v === null) value = DASH;
    else if (type === 'money') value = String(fmt.usd(v));
    else if (type === 'ratio') value = String(fmt.pct(v));
    else if (TOKEN_KEYS.has(key) && v >= 1e6) value = String(fmt.compact(v)); // 25.2B instead of a number that wraps the tile
    else value = String(fmt.int(v));
    const note = [];
    if (TOKEN_KEYS.has(key) && v !== null && v >= 1e6) note.push(`${fmt.int(v)} exactly`);
    if (type === 'money') note.push(ESTIMATE_LABEL);
    if (key === 'costUsd' && isNum(k.unpricedRequests) && k.unpricedRequests > 0) note.push(`excludes ${fmt.int(k.unpricedRequests)} unpriced requests`);
    const info = INFO[key] || '';
    return { key, label, type, info, secondary: SECONDARY.has(key), value, note: note.join(', '), delta: computeDelta(v, isNum(p[key]) ? p[key] : null, type === 'ratio' ? 'ratio' : 'value') };
  });
}

/** Names of models without a price, from byModel (priced === false). */
export function unpricedModels(data) {
  return ((data && data.byModel) || []).filter((m) => m && m.priced === false).map((m) => labelFor('model', m.model).text);
}

/** Keep the top n rows by value, fold the rest into one "Other" row. */
export function foldTop(rows, n) {
  if (rows.length <= n) return rows;
  const head = rows.slice(0, n);
  const rest = rows.slice(n);
  return head.concat([{ label: 'Other', value: rest.reduce((a, r) => a + (isNum(r.value) ? r.value : 0), 0), other: true }]);
}

/** Normalised rows for model / project / agent breakdowns. */
export function breakdownRows(list, kind) {
  const rows = (Array.isArray(list) ? list : []).map((r) => {
    const raw = kind === 'model' ? r.model : kind === 'project' ? (r.project ?? r.projectName ?? r.name ?? r.projectId) : (r.agent ?? r.label ?? r.name ?? r.agentId);
    const l = labelFor(kind, raw);
    const costUsd = isNum(r.costUsd) ? r.costUsd : null;
    return { label: l.text, labelKind: l.kind, costUsd, tokens: isNum(r.tokens) ? r.tokens : 0, requests: isNum(r.requests) ? r.requests : 0, priced: r.priced !== false && costUsd !== null };
  });
  const total = rows.reduce((a, r) => a + (r.costUsd || 0), 0);
  return rows.map((r) => ({ ...r, share: r.costUsd !== null && total > 0 ? r.costUsd / total : null }));
}

/** Rows to draw as bars: only priced entries with a cost, top 7 plus Other. */
export function costBars(rows) {
  const priced = sortRows(rows.filter((r) => r.costUsd !== null && r.costUsd > 0), 'costUsd', 'desc').map((r) => ({ label: r.label, value: r.costUsd }));
  return foldTop(priced, 7).map((r, i) => ({ ...r, color: r.other ? 7 : i }));
}

export function comparisonRows(data, fmt) {
  const k = (data && data.kpis) || {};
  const p = (data && data.previous) || {};
  return KPI_DEFS.map(([key, label, type]) => ({
    key,
    label,
    current: isNum(k[key]) ? k[key] : null,
    previous: isNum(p[key]) ? p[key] : null,
    delta: computeDelta(isNum(k[key]) ? k[key] : null, isNum(p[key]) ? p[key] : null, type === 'ratio' ? 'ratio' : 'value'),
    type,
  })).map((r) => ({ ...r, change: r.delta && isNum(r.delta.pct) ? r.delta.pct : null, fmt }));
}

// ---------- markup builders (all escape) ----------

function badgeHtml(kind) {
  if (kind === 'unattributed') return '<span class="pp-badge" title="Usage that could not be linked to a project or agent">unattributed</span>';
  if (kind === 'unknown') return '<span class="pp-badge" title="Model name not recognised">unknown</span>';
  return '';
}

function deltaHtml(d) {
  if (!d) return '<span class="pp-delta">no previous data</span>';
  const arrowHtml = d.dir === 'up' ? '▲' : d.dir === 'down' ? '▼' : '▬';
  return `<span class="pp-delta"><span aria-hidden="true">${arrowHtml}</span> ${esc(d.text)} vs previous period</span>`;
}

function kpiNoteHtml(note) {
  return note ? `<div class="pp-kpi-note">${esc(note)}</div>` : '';
}

function infoHtml(t) {
  if (!t.info) return '';
  return ` <span class="pp-info" tabindex="0" role="img" aria-label="${esc(t.info)}" title="${esc(t.info)}">i</span>`;
}

function kpiHtml(t) {
  return `<div class="pp-kpi"><span class="pp-kpi-label">${esc(t.label)}${infoHtml(t)}</span><span class="pp-kpi-value">${esc(t.value)}</span>${deltaHtml(t.delta)}${kpiNoteHtml(t.note)}</div>`;
}

function noteHtml(note) {
  return note ? `<p class="pp-note">${esc(note)}</p>` : '';
}

function cardHtml(title, note, innerHtml, wide) {
  const sizeClassHtml = wide === 'tall' ? ' pp-tall' : wide ? ' pp-wide' : '';
  return `<section class="pp-card${sizeClassHtml}"><h2>${esc(title)}</h2>${noteHtml(note)}${innerHtml}</section>`;
}

function warnHtml(data) {
  const k = data.kpis || {};
  if (!(k.unpricedRequests > 0)) return '';
  const models = unpricedModels(data);
  const cov = isNum(k.coverage) ? ` Price coverage: ${(k.coverage * 100).toFixed(1)}% of requests.` : '';
  const modelsText = models.length ? ` Unpriced models: ${models.join(', ')}.` : '';
  return `<div class="pp-warn" role="alert"><strong>Incomplete cost coverage.</strong> ${esc(k.unpricedRequests)} requests have no known price and are excluded from every cost figure.${esc(cov)}${esc(modelsText)}</div>`;
}

export function modelColumns(fmt) {
  return [
    { key: 'label', label: 'Model', html: (r) => `${esc(r.label)}${badgeHtml(r.labelKind)}${r.priced ? '' : '<span class="pp-badge pp-unpriced">unpriced</span>'}` },
    { key: 'costUsd', label: 'Est. cost', num: true, text: (r) => moneyText(fmt, r.costUsd) },
    { key: 'share', label: 'Share', num: true, text: (r) => (isNum(r.share) ? fmt.pct(r.share) : DASH) },
    { key: 'tokens', label: 'Tokens', num: true, text: (r) => fmt.int(r.tokens) },
    { key: 'requests', label: 'Requests', num: true, text: (r) => fmt.int(r.requests) },
  ];
}

export function sessionColumns(fmt) {
  return [
    { key: 'title', label: 'Session', html: (r) => esc(r.title || '(untitled)') },
    { key: 'projectName', label: 'Project', html: (r) => { const l = labelFor('project', r.projectName); return `${esc(l.text)}${badgeHtml(l.kind)}`; } },
    { key: 'costUsd', label: 'Est. cost', num: true, text: (r) => moneyText(fmt, r.costUsd) },
    { key: 'tokens', label: 'Tokens', num: true, text: (r) => fmt.int(r.tokens) },
    { key: 'requests', label: 'Requests', num: true, text: (r) => fmt.int(r.requests) },
  ];
}

export function comparisonColumns(fmt) {
  const show = (r, v) => (v === null ? DASH : r.type === 'money' ? fmt.usd(v) : r.type === 'ratio' ? fmt.pct(v) : fmt.int(v));
  return [
    { key: 'label', label: 'Metric', text: (r) => r.label },
    { key: 'current', label: 'Current', num: true, text: (r) => show(r, r.current) },
    { key: 'previous', label: 'Previous', num: true, text: (r) => show(r, r.previous) },
    { key: 'change', label: 'Change', num: true, text: (r) => (r.delta ? r.delta.text : DASH) },
  ];
}

// ---------- view ----------

let state = null;

function ensureCss() {
  if (typeof document === 'undefined') return;
  if (document.head.querySelector('link[data-pp-charts]')) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = CSS_HREF;
  l.setAttribute('data-pp-charts', '');
  document.head.appendChild(l);
}

function sortedFor(id, rows, defKey) {
  const s = state.sort[id] || (state.sort[id] = { key: defKey, dir: defKey === 'label' || defKey === 'title' ? 'asc' : 'desc' });
  return { rows: sortRows(rows, s.key, s.dir), sort: s };
}

function tableFor(id, caption, columns, rows, defKey) {
  const s = sortedFor(id, rows, defKey);
  return dataTable({ id, caption, columns, rows: s.rows, sort: s.sort });
}

function bodyHtml(data, ctx) {
  const fmt = ctx.fmt;
  const daily = Array.isArray(data.daily) ? data.daily : [];
  const labels = daily.map((d) => d.date);
  const modelRows = breakdownRows(data.byModel, 'model');
  const projectRows = breakdownRows(data.byProject, 'project');
  const agentRows = breakdownRows(data.byAgent, 'agent');
  const sessions = (Array.isArray(data.topSessions) ? data.topSessions : []).map((s) => ({ ...s, costUsd: isNum(s.costUsd) ? s.costUsd : null }));
  const kpis = buildKpis(data, fmt);
  const cmp = comparisonRows(data, fmt);
  const moneyFmt = (v) => String(fmt.usd(v));
  const cacheDaily = (data.cacheEfficiency && data.cacheEfficiency.daily) || [];
  const overall = data.cacheEfficiency && data.cacheEfficiency.overall;
  const k = data.kpis || {};
  const p = data.previous || {};
  const noCache = (o) => (isNum(o.totalTokens) && isNum(o.cacheRead) ? o.totalTokens - o.cacheRead : null);
  const mini = (label, key, f) => {
    const val = (o) => (key === 'noCache' ? noCache(o) : isNum(o[key]) ? o[key] : null);
    const items = [{ label: 'Previous', value: val(p), color: 7 }, { label: 'Current', value: val(k), color: 0 }];
    return `<div>${barChart({ items, yFormat: f, label, width: 340, height: 200 })}<p class="pp-note">${esc(label)}</p></div>`;
  };
  const tokenSeries = [
    { name: 'Input', values: daily.map((d) => d.input) },
    { name: 'Output', values: daily.map((d) => d.output) },
    { name: 'Cache read', values: daily.map((d) => d.cacheRead) },
    { name: 'Cache creation', values: daily.map((d) => d.cacheWrite) },
  ];
  const tokenSeriesNoCache = [tokenSeries[0], tokenSeries[1], { ...tokenSeries[3], color: 3 }];
  const wd = wideDims();
  const parts = [];
  const headlineHtml = kpis.filter((t) => !t.secondary).map((t) => kpiHtml(t)).join('');
  const secondaryHtml = kpis.filter((t) => t.secondary).map((t) => kpiHtml(t)).join('');
  const countHtml = String(kpis.length);
  parts.push(`<div class="pp-kpis pp-n${countHtml}">${headlineHtml}${secondaryHtml}</div>`);
  parts.push('<div class="pp-grid2">');
  parts.push(cardHtml('Daily cost', `${ESTIMATE_LABEL}. Days without a price show a gap, not zero.`, lineChart({ labels, series: [{ name: 'Estimated cost', values: daily.map((d) => d.costUsd) }], yFormat: moneyFmt, xLabel: shortDate, label: 'Daily estimated cost', width: wd.width, height: wd.height }), true));
  parts.push(cardHtml('Daily tokens', `Input, output and cache tokens per day. ${CACHE_NOTE}`, stackedBarChart({ labels, series: tokenSeries, xLabel: shortDate, label: 'Daily tokens' }) + legend(tokenSeries)));
  parts.push(cardHtml('Daily tokens excluding cache reads', 'Input, output and cache creation tokens per day, on their own scale.', stackedBarChart({ labels, series: tokenSeriesNoCache, xLabel: shortDate, label: 'Daily tokens excluding cache reads' }) + legend(tokenSeriesNoCache)));
  const bars = costBars(modelRows);
  parts.push(cardHtml('Cost by model', `${ESTIMATE_LABEL}. Unpriced models appear in the table only.`, `<div class="pp-donut">${donutChart({ items: bars, valueFormat: moneyFmt, center: { value: moneyText(fmt, k.costUsd), caption: 'estimated' }, label: 'Estimated cost by model' })}</div>${legend(bars.map((b) => ({ name: b.label, color: b.color })))}${tableFor('model', 'Cost by model', modelColumns(fmt), modelRows, 'costUsd')}`, 'tall'));
  parts.push(cardHtml('Cost by project', `${ESTIMATE_LABEL}. Unattributed usage could not be linked to a project.`, barChart({ items: costBars(projectRows), horizontal: true, yFormat: moneyFmt, label: 'Estimated cost by project' })));
  parts.push(cardHtml('Cost by agent', `${ESTIMATE_LABEL}. Unattributed usage could not be linked to an agent.`, barChart({ items: costBars(agentRows), horizontal: true, yFormat: moneyFmt, label: 'Estimated cost by agent' })));
  parts.push(cardHtml('Top projects', 'Sort by clicking a column header.', tableFor('project', 'Top projects', modelColumns(fmt).map((c, i) => (i === 0 ? { ...c, label: 'Project', html: (r) => `${esc(r.label)}${badgeHtml(r.labelKind)}` } : c)), projectRows, 'costUsd')));
  parts.push(cardHtml('Agents', 'Sort by clicking a column header.', tableFor('agent', 'Agents', modelColumns(fmt).map((c, i) => (i === 0 ? { ...c, label: 'Agent', html: (r) => `${esc(r.label)}${badgeHtml(r.labelKind)}` } : c)), agentRows, 'costUsd')));
  parts.push(cardHtml('Top sessions by cost', `${ESTIMATE_LABEL}. Sessions without a price show a dash.`, tableFor('session', 'Top sessions by cost', sessionColumns(fmt), sessions, 'costUsd'), true));
  parts.push(cardHtml('Period comparison', 'Current period against the previous period of equal length.', `<div class="pp-minis">${mini('Estimated cost', 'costUsd', moneyFmt)}${mini('Total tokens (mostly cache reads)', 'totalTokens', undefined)}${mini('Tokens excluding cache reads', 'noCache', undefined)}${mini('Requests', 'requests', undefined)}</div>${tableFor('compare', 'Period comparison', comparisonColumns(fmt), cmp, 'label')}`, true));
  parts.push(cardHtml('Cache efficiency over time', `Cache read share of input-side tokens. Overall: ${isNum(overall) ? fmt.pct(overall) : DASH}. Days without tokens show a gap.`, lineChart({ labels: cacheDaily.map((d) => d.date), series: [{ name: 'Cache hit ratio', values: cacheDaily.map((d) => (isNum(d.ratio) ? d.ratio * 100 : null)), color: 2 }], yFormat: (v) => `${Math.round(v)}%`, xLabel: shortDate, label: 'Cache efficiency over time', width: wd.width, height: wd.height }), true));
  parts.push('</div>');
  return parts.join('');
}

function shellHtml(innerHtml) {
  return `<div class="pp-view"><div class="pp-head"><h1>Usage and costs</h1><span class="pp-chip">${esc(ESTIMATE_LABEL)}</span></div><p class="pp-note">Costs are computed from token counts and a pricing table. They estimate what the same usage would cost at API list prices, not what you were billed. "Unattributed" means usage not linked to a project or agent; "unknown" means a model name the pricing table does not recognise.</p>${innerHtml}</div>`;
}

function isEmpty(data) {
  const k = (data && data.kpis) || {};
  return !data || !data.kpis || (!(k.requests > 0) && !(k.totalTokens > 0));
}

async function load(container, ctx) {
  const token = ++state.token;
  container.innerHTML = shellHtml('<div class="pp-state" role="status">Loading usage data...</div>');
  try {
    const data = await ctx.api('/api/usage', ctx.filters);
    if (!state || token !== state.token) return;
    state.data = data;
    paint(container, ctx);
  } catch (e) {
    if (!state || token !== state.token) return;
    state.data = null;
    container.innerHTML = shellHtml(`<div class="pp-state" role="alert">Could not load usage data: ${esc(e && e.message ? e.message : e)}<br><button type="button" class="pp-btn" data-action="retry">Retry</button></div>`);
  }
}

function paint(container, ctx, focus) {
  const data = state.data;
  if (isEmpty(data)) {
    container.innerHTML = shellHtml('<div class="pp-state" role="status">No usage recorded for the current filters. Try a wider period or clear some filters.</div>');
    return;
  }
  container.innerHTML = shellHtml(warnHtml(data) + bodyHtml(data, ctx));
  if (focus) {
    for (const b of container.querySelectorAll('.pp-sort')) {
      if (b.dataset.table === focus.table && b.dataset.key === focus.key) { b.focus(); break; }
    }
  }
}

export async function render(container, ctx) {
  destroy();
  ensureCss();
  state = { token: 0, data: null, sort: {}, container, off: null, onClick: null };
  state.onClick = (ev) => {
    const t = ev.target && ev.target.closest ? ev.target.closest('button') : null;
    if (!t || !container.contains(t)) return;
    if (t.dataset.action === 'retry') { load(container, ctx); return; }
    if (t.classList.contains('pp-sort')) {
      const id = t.dataset.table, key = t.dataset.key;
      const cur = state.sort[id];
      state.sort[id] = cur && cur.key === key ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'label' || key === 'title' || key === 'projectName' ? 'asc' : 'desc' };
      if (state.data) paint(container, ctx, { table: id, key });
    }
  };
  container.addEventListener('click', state.onClick);
  const vw = () => (typeof window !== 'undefined' ? window.innerWidth : 0);
  let bucket = Math.round(vw() / 100);
  let timer = 0;
  state.onResize = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { const b = Math.round(vw() / 100); if (state && state.data && b !== bucket) { bucket = b; paint(container, ctx); } }, 200);
  };
  if (typeof window !== 'undefined') window.addEventListener('resize', state.onResize);
  const off = ctx.onFilters(() => { if (state) load(container, ctx); });
  state.off = typeof off === 'function' ? off : null;
  await load(container, ctx);
}

export function destroy() {
  if (!state) return;
  if (state.off) state.off();
  if (state.onResize && typeof window !== 'undefined') window.removeEventListener('resize', state.onResize);
  if (state.container && state.onClick) state.container.removeEventListener('click', state.onClick);
  state = null;
}
