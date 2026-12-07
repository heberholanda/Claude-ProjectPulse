// Stats view: activity and resource-use metrics from /api/stats. Not productivity or quality scores.
// Escaping convention (checked statically): every markup interpolation is esc(...), a *Html helper
// or a chart/table builder call.
import { esc, barChart, lineChart, heatmap, calendarHeatmap, sparkline, dataTable, sortRows, wideDims } from '../charts.js';
import { isNum, shortDate, labelFor, ESTIMATE_LABEL } from './usage.js';

const CSS_HREF = '/views/charts.css';
const DASH = '—';
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const NOT_PRODUCTIVITY_NOTE = 'These are activity and resource-use metrics. They are not measures of productivity, effort or code quality.';

// ---------- pure helpers (exported for tests) ----------

export function formatMinutes(m) {
  if (!isNum(m)) return DASH;
  const t = Math.round(m);
  if (t < 60) return `${t} min`;
  const h = Math.floor(t / 60);
  const r = t % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

/** KPI tile descriptors from an /api/stats response. */
export function buildStatsKpis(data, fmt) {
  const k = (data && data.kpis) || {};
  const int = (key) => (isNum(k[key]) ? String(fmt.int(k[key])) : DASH);
  const money = (key) => (isNum(k[key]) ? String(fmt.usd(k[key])) : DASH);
  return [
    { key: 'activeProjects', label: 'Active projects', value: int('activeProjects'), note: '' },
    { key: 'sessions', label: 'Sessions', value: int('sessions'), note: '' },
    { key: 'agents', label: 'Agents', value: int('agents'), note: '' },
    { key: 'subagents', label: 'Sub-agents', value: int('subagents'), note: '' },
    { key: 'handoffs', label: 'Handoffs', value: int('handoffs'), note: '' },
    { key: 'activities', label: 'Activities', value: int('activities'), note: '' },
    { key: 'avgSessionMinutes', label: 'Average session duration', value: formatMinutes(k.avgSessionMinutes), note: '' },
    { key: 'avgCostPerProjectUsd', label: 'Average cost per project', value: money('avgCostPerProjectUsd'), note: ESTIMATE_LABEL },
    { key: 'avgCostPerActivityUsd', label: 'Average cost per attributed activity', value: money('avgCostPerActivityUsd'), note: `${ESTIMATE_LABEL}, attributed activities only` },
  ];
}

/** Normalised comparison rows for projects / agents / models. */
export function compareRows(list, kind) {
  return (Array.isArray(list) ? list : []).map((r) => {
    const raw = kind === 'models' ? r.model : kind === 'projects' ? (r.project ?? r.projectName ?? r.name) : (r.agent ?? r.label ?? r.name);
    const l = labelFor(kind === 'models' ? 'model' : kind === 'projects' ? 'project' : 'agent', raw);
    return {
      label: l.text,
      labelKind: l.kind,
      sessions: isNum(r.sessions) ? r.sessions : null,
      activities: isNum(r.activities) ? r.activities : null,
      requests: isNum(r.requests) ? r.requests : null,
      costUsd: isNum(r.costUsd) ? r.costUsd : null,
      trend: Array.isArray(r.trend) ? r.trend.map((v) => (isNum(v) ? v : null)) : [],
    };
  });
}

/** Matrix + labels for a one-row heatmap, always padded to the expected length. */
export function stripData(counts, n) {
  const arr = Array.from({ length: n }, (_, i) => (Array.isArray(counts) && isNum(counts[i]) ? counts[i] : 0));
  return [arr];
}

// ---------- markup ----------

function badgeHtml(kind) {
  if (kind === 'unattributed') return '<span class="pp-badge" title="Not linked to a project or agent">unattributed</span>';
  if (kind === 'unknown') return '<span class="pp-badge" title="Model name not recognised">unknown</span>';
  return '';
}

function kpiNoteHtml(note) {
  return note ? `<div class="pp-kpi-note">${esc(note)}</div>` : '';
}

function noteHtml(note) {
  return note ? `<p class="pp-note">${esc(note)}</p>` : '';
}

function cardHtml(title, note, innerHtml, wide) {
  return `<section class="pp-card${wide ? ' pp-wide' : ''}"><h2>${esc(title)}</h2>${noteHtml(note)}${innerHtml}</section>`;
}

function shellHtml(innerHtml) {
  return `<div class="pp-view"><div class="pp-head"><h1>Stats</h1></div><p class="pp-note">${esc(NOT_PRODUCTIVITY_NOTE)}</p>${innerHtml}</div>`;
}

function compareColumns(fmt, nameLabel) {
  return [
    { key: 'label', label: nameLabel, html: (r) => `${esc(r.label)}${badgeHtml(r.labelKind)}` },
    { key: 'sessions', label: 'Sessions', num: true, text: (r) => (r.sessions === null ? DASH : fmt.int(r.sessions)) },
    { key: 'activities', label: 'Activities', num: true, text: (r) => (r.activities === null ? DASH : fmt.int(r.activities)) },
    { key: 'requests', label: 'Requests', num: true, text: (r) => (r.requests === null ? DASH : fmt.int(r.requests)) },
    { key: 'costUsd', label: 'Est. cost', num: true, text: (r) => (r.costUsd === null ? DASH : fmt.usd(r.costUsd)) },
    { key: 'trend', label: 'Trend', html: (r) => sparkline({ values: r.trend, label: `${r.label} trend` }) },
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

function compareTableHtml(id, nameLabel, rows, fmt) {
  const s = state.sort[id] || (state.sort[id] = { key: 'requests', dir: 'desc' });
  const sortKey = s.key === 'trend' ? 'requests' : s.key;
  return dataTable({ id, caption: `Comparison by ${nameLabel.toLowerCase()}`, columns: compareColumns(fmt, nameLabel), rows: sortRows(rows, sortKey, s.dir), sort: s });
}

function bodyHtml(data, ctx) {
  const fmt = ctx.fmt;
  const kpis = buildStatsKpis(data, fmt);
  const kpisHtml = kpis.map((t) => `<div class="pp-kpi"><span class="pp-kpi-label">${esc(t.label)}</span><span class="pp-kpi-value">${esc(t.value)}</span>${kpiNoteHtml(t.note)}</div>`).join('');
  const cats = (data.categories || []).map((c, i) => ({ label: String(c.category ?? 'uncategorized'), value: c.count, color: i % 7 }));
  const models = (data.models || []).map((m, i) => ({ label: labelFor('model', m.model).text, value: isNum(m.share) ? m.share * 100 : null, color: i % 7, title: `${labelFor('model', m.model).text}: ${fmt.int(m.requests)} requests (${isNum(m.share) ? (m.share * 100).toFixed(1) : '0'}%)` }));
  const spd = (data.sessionsPerDay || []).map((d) => ({ label: d.date, value: d.count }));
  const trend = Array.isArray(data.trend) ? data.trend : [];
  const cmp = data.compare || {};
  const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
  const wd = wideDims();
  const parts = [];
  const countHtml = String(kpis.length);
  parts.push(`<div class="pp-kpis pp-n${countHtml}">${kpisHtml}</div>`);
  parts.push('<div class="pp-grid2">');
  parts.push(cardHtml('Activity by category', 'Handoff activities grouped by classified category.', barChart({ items: cats, horizontal: true, label: 'Activity by category' })));
  parts.push(cardHtml('Most used models', 'Share of requests per model.', barChart({ items: models, horizontal: true, yFormat: (v) => `${Math.round(v * 10) / 10}%`, label: 'Most used models' })));
  parts.push(cardHtml('Busiest hours', 'Requests by hour of day (local time), all days combined. Darker means more.', heatmap({ rows: ['All days'], cols: hours, values: stripData(data.byHour, 24), label: 'Busiest hours of the day' })));
  parts.push(cardHtml('Busiest weekdays', 'Requests by weekday, Monday first.', heatmap({ rows: ['All hours'], cols: WEEKDAYS, values: stripData(data.byWeekday, 7), label: 'Busiest weekdays' })));
  parts.push(cardHtml('Activity calendar', 'Requests per day over the last 26 weeks.', calendarHeatmap({ days: data.calendar, weeks: 26, width: wd.width, label: 'Activity calendar' }), true));
  parts.push(cardHtml('Sessions per day', 'Days with no sessions show no bar.', barChart({ items: spd, xLabel: shortDate, label: 'Sessions per day', width: wd.width, height: wd.height }), true));
  parts.push(cardHtml('Historical trend: requests', 'Requests per day.', lineChart({ labels: trend.map((d) => d.date), series: [{ name: 'Requests', values: trend.map((d) => d.requests) }], xLabel: shortDate, label: 'Requests per day' })));
  parts.push(cardHtml('Historical trend: estimated cost', `${ESTIMATE_LABEL}. Days without a price show a gap.`, lineChart({ labels: trend.map((d) => d.date), series: [{ name: 'Estimated cost', values: trend.map((d) => d.costUsd), color: 1 }], yFormat: (v) => String(fmt.usd(v)), xLabel: shortDate, label: 'Estimated cost per day' })));
  parts.push(cardHtml('Compare projects', `${ESTIMATE_LABEL}. Sort by clicking a header.`, compareTableHtml('cmpProjects', 'Project', compareRows(cmp.projects, 'projects'), fmt), true));
  parts.push(cardHtml('Compare agents', `${ESTIMATE_LABEL}. Unattributed means not linked to an agent.`, compareTableHtml('cmpAgents', 'Agent', compareRows(cmp.agents, 'agents'), fmt), true));
  parts.push(cardHtml('Compare models', `${ESTIMATE_LABEL}. Unpriced models show a dash.`, compareTableHtml('cmpModels', 'Model', compareRows(cmp.models, 'models'), fmt), true));
  parts.push('</div>');
  return parts.join('');
}

function isEmpty(data) {
  const k = (data && data.kpis) || {};
  return !data || !data.kpis || (!(k.sessions > 0) && !(k.activities > 0) && !(k.activeProjects > 0));
}

function paint(container, ctx, focus) {
  if (isEmpty(state.data)) {
    container.innerHTML = shellHtml('<div class="pp-state" role="status">No activity for the current filters. Try a wider period or clear some filters.</div>');
    return;
  }
  container.innerHTML = shellHtml(bodyHtml(state.data, ctx));
  if (focus) {
    for (const b of container.querySelectorAll('.pp-sort')) {
      if (b.dataset.table === focus.table && b.dataset.key === focus.key) { b.focus(); break; }
    }
  }
}

async function load(container, ctx) {
  const token = ++state.token;
  container.innerHTML = shellHtml('<div class="pp-state" role="status">Loading stats...</div>');
  try {
    const data = await ctx.api('/api/stats', ctx.filters);
    if (!state || token !== state.token) return;
    state.data = data;
    paint(container, ctx);
  } catch (e) {
    if (!state || token !== state.token) return;
    state.data = null;
    container.innerHTML = shellHtml(`<div class="pp-state" role="alert">Could not load stats: ${esc(e && e.message ? e.message : e)}<br><button type="button" class="pp-btn" data-action="retry">Retry</button></div>`);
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
      state.sort[id] = cur && cur.key === key ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'label' ? 'asc' : 'desc' };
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
