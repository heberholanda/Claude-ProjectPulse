// ProjectPulse shell: hash router, global filters (URL + localStorage), status bar, theme.
// View modules (ui/views/<name>.js) export `async function render(container, ctx)` and `function destroy()`.
import { icon } from './icons.js';
import { fmt } from './fmt.js';
import { esc, cleanFilters, filtersToParams, buildHash, parseHash, sameFilters, LIST_KEYS } from './util.js';

const VIEWS = {
  projects: () => import('./views/projects.js'),
  usage: () => import('./views/usage.js'),
  stats: () => import('./views/stats.js'),
};
const TITLES = {
  projects: ['Projects', 'Handoff timeline, agent activity and estimated usage', 'layers'],
  usage: ['Usage & Costs', 'Tokens and API-equivalent cost estimates', 'dollar'],
  stats: ['Stats', 'Activity and resource-use metrics', 'chart'],
};
const LS_FILTERS = 'pulse-filters';
const LS_THEME = 'pulse-theme';
const PERIOD_BUTTONS = [['today', 'Today'], ['7', 'Last 7 days'], ['14', 'Last 14 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['all', 'All time'], ['custom', 'Custom range']];
const FILTER_DEFS = [
  ['project', 'Project', 'projects'], ['repo', 'Repository', 'repos'], ['branch', 'Branch', 'branches'],
  ['agent', 'Agent', 'agents'], ['session', 'Session', 'sessions'], ['model', 'Model', 'models'],
  ['category', 'Category', 'categories'], ['status', 'Status', 'statuses'],
];

const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

// ---------------------------------------------------------------- state
let route = 'projects';
let filters = {};
let options = {};
let status = null;
let statusError = '';
let loadToken = 0;
let currentMod = null;
const listeners = new Set();
const openGroups = new Set();
let errorsOpen = false;
let lastStatusHtml = '';
let pollTimer = 0;

// ---------------------------------------------------------------- api
function toQuery(params) {
  if (!params) return '';
  if (params instanceof URLSearchParams) return params.toString();
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) for (const x of v) p.append(k, String(x));
    else p.set(k, String(v));
  }
  return p.toString();
}

/** Same-origin JSON request. `params` undefined = current filters; null = no query string. */
async function request(path, params, opts = {}) {
  const method = opts.method || 'GET';
  const qs = toQuery(params === undefined ? filtersToParams(filters) : params);
  const url = method === 'GET' && qs ? `${path}?${qs}` : path;
  const headers = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-ProjectPulse'] = '1';
  let res;
  try {
    res = await fetch(url, { method, headers, credentials: 'same-origin' });
  } catch (e) {
    const err = new Error('Could not reach the local ProjectPulse server.');
    if (!opts.quiet) showBanner(err.message);
    throw err;
  }
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok) {
    let msg = (body && (body.error || body.message)) || `Request failed (HTTP ${res.status}).`;
    if (res.status === 401) msg = 'Session not authorized. Reopen the link printed by the ProjectPulse server.';
    const err = new Error(msg);
    err.status = res.status;
    if (!opts.quiet) showBanner(`${path}: ${msg}`);
    throw err;
  }
  return body;
}

function api(path, params, opts) { return request(path, params, opts); }

function showBanner(msg) {
  const b = $('banner');
  b.innerHTML = `<span>${icon('warning', 16)} ${esc(msg)}</span><button type="button" data-act="dismiss-banner">Dismiss</button>`;
  b.hidden = false;
}
function clearBanner() { $('banner').hidden = true; }

// ---------------------------------------------------------------- theme
function isDark() { return document.body.classList.contains('dark'); }
function renderTheme() {
  const b = $('theme');
  b.innerHTML = `${icon('sun', 28)}${icon('moon', 28)}`;
  b.setAttribute('aria-pressed', String(isDark()));
  b.setAttribute('aria-label', isDark() ? 'Switch to light theme' : 'Switch to dark theme');
}
function setTheme(dark) {
  document.body.classList.toggle('dark', dark);
  store.set(LS_THEME, dark ? 'dark' : 'light');
  renderTheme();
  window.dispatchEvent(new CustomEvent('pp:theme', { detail: dark ? 'dark' : 'light' }));
}

// ---------------------------------------------------------------- filters
function persistFilters() { store.set(LS_FILTERS, JSON.stringify(filters)); }

function writeHash() {
  const want = buildHash(route, filters);
  if (location.hash !== want) history.replaceState(null, '', want);
  updateNav();
}

function setFilters(next) {
  const clean = cleanFilters(next);
  if (sameFilters(clean, filters)) return;
  filters = clean;
  persistFilters();
  writeHash();
  syncFilterUI();
  notify();
}

function notify() {
  for (const cb of [...listeners]) {
    try { cb(structuredClone(filters)); } catch (e) { console.error(e); }
  }
}

function normOpt(o) {
  if (o === null || o === undefined) return null;
  if (typeof o !== 'object') return { value: String(o), label: String(o) };
  const value = String(o.id ?? o.value ?? o.name ?? '');
  if (!value) return null;
  let label = o.label ?? o.name ?? o.title ?? value;
  if (o.startTs && o.title) label = `${o.title} (${fmt.date(o.startTs)})`;
  return { value, label: String(label) };
}

function buildFilters() {
  const groupsHtml = FILTER_DEFS.map(([key, label, optKey]) => {
    const opts = (options[optKey] || []).map(normOpt).filter(Boolean);
    const boxes = opts.map((o, i) => `<label for="f-${esc(key)}-${esc(i)}"><input type="checkbox" id="f-${esc(key)}-${esc(i)}" data-key="${esc(key)}" value="${esc(o.value)}"> <span>${esc(o.label)}</span></label>`).join('');
    return `<div class="fgroup"><details class="multi" data-group="${esc(key)}"${openGroups.has(key) ? ' open' : ''}><summary><span>${esc(label)}</span><span class="count" data-count="${esc(key)}"></span></summary><div class="opts">${boxes || '<small class="muted">No options</small>'}</div></details></div>`;
  }).join('');
  const periodsHtml = PERIOD_BUTTONS.map(([v, l]) => `<button type="button" data-period="${esc(v)}" aria-pressed="false">${esc(l)}</button>`).join('');
  $('filters').innerHTML = `
    <label for="f-q">Search text</label>
    <input type="search" id="f-q" data-field="q" placeholder="Search activities" autocomplete="off">
    <div class="flabel" id="f-period-label">Period</div>
    <div class="period" role="group" aria-labelledby="f-period-label">${periodsHtml}</div>
    <div class="row2" id="f-custom" hidden>
      <div><label for="f-from">From</label><input type="date" id="f-from" data-field="from"></div>
      <div><label for="f-to">To</label><input type="date" id="f-to" data-field="to"></div>
    </div>
    <div class="row2">
      <div><label for="f-cmin">Min cost (USD)</label><input type="number" id="f-cmin" data-field="costMin" min="0" step="0.01" inputmode="decimal"></div>
      <div><label for="f-cmax">Max cost (USD)</label><input type="number" id="f-cmax" data-field="costMax" min="0" step="0.01" inputmode="decimal"></div>
    </div>
    <div class="flabel scope-label">Scope</div>
    ${groupsHtml}
    <div class="actions"><button type="button" data-act="clear-filters">${icon('close', 14)} Clear filters</button></div>`;
  syncFilterUI();
}

function syncFilterUI() {
  const root = $('filters');
  if (!root.firstElementChild) return;
  const active = document.activeElement;
  const setVal = (sel, v) => { const el = root.querySelector(sel); if (el && el !== active) el.value = v ?? ''; };
  setVal('[data-field=q]', filters.q);
  setVal('[data-field=from]', filters.from);
  setVal('[data-field=to]', filters.to);
  setVal('[data-field=costMin]', filters.costMin);
  setVal('[data-field=costMax]', filters.costMax);
  const period = filters.period || 'all';
  for (const b of root.querySelectorAll('[data-period]')) b.setAttribute('aria-pressed', String(b.dataset.period === period));
  $('f-custom').hidden = period !== 'custom';
  for (const key of LIST_KEYS) {
    const sel = new Set(filters[key] || []);
    for (const cb of root.querySelectorAll(`input[data-key="${key}"]`)) cb.checked = sel.has(cb.value);
    const c = root.querySelector(`[data-count="${esc(key)}"]`);
    if (c) c.textContent = sel.size ? `${sel.size} selected` : 'All';
  }
}

let debounce = 0;
function onFilterInput(e) {
  const f = e.target.closest('[data-field]');
  if (!f) return;
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    const next = { ...filters };
    const k = f.dataset.field;
    if (k === 'from' || k === 'to') {
      next[k] = f.value;
      if (f.value) next.period = 'custom';
    } else next[k] = f.value;
    setFilters(next);
  }, f.dataset.field === 'q' || f.type === 'number' ? 350 : 0);
}

function onFilterChange(e) {
  const cb = e.target.closest('input[data-key]');
  if (!cb) return;
  const key = cb.dataset.key;
  const vals = [...$('filters').querySelectorAll(`input[data-key="${key}"]:checked`)].map((x) => x.value);
  setFilters({ ...filters, [key]: vals });
}

// ---------------------------------------------------------------- nav + router
function updateNav() {
  $('nav').innerHTML = Object.entries(TITLES).map(([r, [label, , ic]]) =>
    `<a class="navlink" href="${esc(buildHash(r, filters))}"${r === route ? ' aria-current="page"' : ''}>${icon(ic, 18)} ${esc(label)}</a>`).join('');
}

function setTitles() {
  const [t, s] = TITLES[route];
  $('page-title').textContent = t;
  $('page-sub').textContent = s;
  document.title = `${t} - ProjectPulse`;
}

async function loadView(name) {
  const token = ++loadToken;
  if (currentMod && typeof currentMod.destroy === 'function') {
    try { currentMod.destroy(); } catch (e) { console.error(e); }
  }
  currentMod = null;
  listeners.clear();
  $('subnav').innerHTML = '';
  clearBanner();
  const view = $('view');
  if (isBuilding(status)) { buildingShown = true; view.innerHTML = buildingHtml(status); return; }
  buildingShown = false;
  view.innerHTML = '<div class="loading" role="status">Loading...</div>';
  let mod;
  try {
    mod = await VIEWS[name]();
  } catch (e) {
    if (token !== loadToken) return;
    view.innerHTML = `<div class="error-box" role="alert">This view could not be loaded (${esc(name)}).</div>`;
    console.error(e);
    return;
  }
  if (token !== loadToken) return;
  currentMod = mod;
  view.innerHTML = '';
  try {
    await mod.render(view, ctx);
  } catch (e) {
    if (token !== loadToken) return;
    view.innerHTML = `<div class="error-box" role="alert">${icon('warning', 18)} The view failed to render: ${esc(e && e.message)}</div>`;
    console.error(e);
  }
}

function onHash() {
  const { route: r, filters: f } = parseHash(location.hash);
  let changed = false;
  if (f && !sameFilters(f, filters)) {
    filters = f; persistFilters(); changed = true; syncFilterUI();
  }
  const routeChanged = r !== route;
  route = r;
  setTitles();
  writeHash();
  if (routeChanged) { lastLive = ''; $('live').textContent = `${TITLES[route][0]} view`; loadView(route); }
  else if (changed) notify();
}

function navigate(r) {
  const next = buildHash(r, filters);
  if (r === route && location.hash === next) return;
  location.hash = next;
}

const ctx = {
  api,
  get filters() { return filters; },
  onFilters(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  icon,
  fmt,
  theme: () => (isDark() ? 'dark' : 'light'),
  navigate,
  // Extras (not in the base contract): sidebar slot for view sub-navigation, and a way to change filters.
  subnav: null,
  setFilters,
};

// ---------------------------------------------------------------- status bar
let buildingShown = false;
let lastLive = '';

/** First run: nothing cached yet. Otherwise views keep showing their data while a refresh runs. */
function isBuilding(s) {
  if (!s) return false;
  return s.cache === 'empty' || (!!s.refresh && s.refresh.state === 'running' && !s.updatedAt);
}

function buildingHtml(s) {
  const r = (s && s.refresh) || {};
  if (r.state !== 'running') {
    const failed = r.state === 'failed';
    return `<div class="building" role="status"><h2>${failed ? 'The cache could not be built' : 'No data yet'}</h2>
      <p>${failed ? esc(r.error || 'The last refresh failed.') + ' ' : ''}The cache is empty. Use Refresh to build it from your Claude Code data.</p>
      <p><button type="button" class="primary" data-act="refresh">${icon('refresh', 14)} Refresh</button></p></div>`;
  }
  const done = Number(r.filesDone) || 0;
  const total = Number(r.filesTotal) || 0;
  const pctv = total ? Math.min(100, Math.round((100 * done) / total)) : 0;
  const progHtml = total
    ? `<p><span class="progress wide" role="progressbar" aria-label="Cache build progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${esc(pctv)}"><i style="width:${esc(pctv)}%"></i></span></p><p>${esc(fmt.int(done))} of ${esc(fmt.int(total))} files processed (${esc(pctv)}%)</p>`
    : '<p>Scanning your Claude Code files...</p>';
  return `<div class="building" role="status"><h2>${icon('database', 22)} Building the cache</h2>
    <p>Building the cache from your Claude Code data (first run can take about a minute).</p>${progHtml}
    <p class="muted">Charts and tables appear here when it finishes. Your original files are not modified.</p></div>`;
}

function announce(msg) {
  if (!msg || msg === lastLive) return;
  lastLive = msg;
  $('live').textContent = msg;
}

function liveMessage(prev, cur) {
  if (!cur) return '';
  const was = prev && prev.refresh && prev.refresh.state;
  const now = cur.refresh && cur.refresh.state;
  if (now === 'running' && was !== 'running') return 'Refresh started.';
  if (was === 'running' && now === 'failed') return 'Refresh failed.';
  if (was === 'running' && now !== 'running') return 'Refresh finished. Data updated.';
  if (now === 'failed' && was !== 'failed' && prev) return 'Refresh failed.';
  return '';
}
function isBusy(s) { return !!s && (s.cache === 'refreshing' || (s.refresh && s.refresh.state === 'running')); }

function pill(cls, text) { return `<span class="pill ${esc(cls)}">${esc(text)}</span>`; }

function unpricedList(p) {
  const u = p && p.unpricedByModel;
  if (!u) return [];
  if (Array.isArray(u)) return u.map((x) => (typeof x === 'object' ? `${x.model} (${fmt.int(x.requests ?? x.count)})` : String(x)));
  return Object.entries(u).map(([m, n]) => `${m} (${fmt.int(Number(n))})`);
}

function errorLines(s) {
  const lines = [];
  if (s.refresh && s.refresh.error) lines.push(`Last refresh error: ${s.refresh.error}`);
  const d = s.doctor;
  const add = (x) => {
    if (x == null) return;
    if (typeof x === 'string') lines.push(x);
    else if (Array.isArray(x)) x.forEach(add);
    else if (typeof x === 'object') {
      if (x.message || x.reason || x.name) lines.push([x.name, x.message || x.reason, x.hint].filter(Boolean).join(': '));
      else for (const [k, v] of Object.entries(x)) if (typeof v !== 'object') lines.push(`${k}: ${v}`);
    }
  };
  add(d && (d.errors || d.problems || d.checks || d));
  return lines.slice(0, 40);
}

function renderStatus() {
  const bar = $('statusbar');
  let html;
  if (!status) {
    html = statusError ? `<span class="item">${pill('err', 'Status unavailable')} ${esc(statusError)}</span>` : '<span class="item">Loading status...</span>';
  } else {
    const s = status;
    const busy = isBusy(s);
    const r = s.refresh || {};
    const cacheCls = s.cache === 'fresh' ? 'ok' : 'warn';
    let refreshHtml;
    if (r.state === 'running') {
      const pctv = r.filesTotal ? Math.round((100 * (r.filesDone || 0)) / r.filesTotal) : 0;
      refreshHtml = `${pill('warn', 'Refreshing')} <span class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${esc(pctv)}"><i style="width:${esc(pctv)}%"></i></span> ${esc(fmt.int(r.filesDone || 0))}/${esc(fmt.int(r.filesTotal || 0))} files`;
    } else if (r.state === 'failed') refreshHtml = pill('err', 'Refresh failed');
    else refreshHtml = pill('ok', 'Idle');
    const rec = s.records || {};
    const recText = `${fmt.int(rec.events)} events, ${fmt.int(rec.handoffs)} handoffs`;
    const recTitle = `Events ${fmt.int(rec.events)}, sessions ${fmt.int(rec.sessions)}, handoffs ${fmt.int(rec.handoffs)}, activities ${fmt.int(rec.activities)}, projects ${fmt.int(rec.projects)}`;
    const nerr = Number(s.errors) || 0;
    const errBtnHtml = nerr > 0
      ? `<button type="button" class="linklike" data-act="toggle-errors" aria-expanded="${esc(errorsOpen)}" aria-controls="status-detail">${pill('err', `${fmt.int(nerr)} collection errors`)}</button>`
      : pill('ok', '0 collection errors');
    const p = s.pricing || {};
    const unpriced = unpricedList(p);
    const cov = typeof p.coverage === 'number' ? p.coverage : null;
    const priceWarnHtml = (cov !== null && cov < 1) || unpriced.length
      ? `<span class="item" title="${esc(unpriced.length ? 'No price for: ' + unpriced.join(', ') : 'Some requests have no known price.')}">${pill('warn', `Pricing coverage ${cov !== null ? fmt.pct(cov) : 'incomplete'}`)} <small>${esc(unpriced.length ? 'No price for: ' + unpriced.join(', ') : 'Some requests have no known price.')}</small></span>`
      : '';
    const lines = errorLines(s);
    const listHtml = lines.length ? `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : '';
    const errDetailHtml = errorsOpen && nerr > 0
      ? `<div class="status-detail" id="status-detail"><strong>${esc(fmt.int(nerr))} source records could not be read.</strong> They are skipped and never counted as $0.${listHtml}</div>`
      : '';
    html = `
      <span class="item" title="Last updated">${icon('clock', 14)} <span class="lbl">Last updated</span> <b>${esc(s.updatedAt ? fmt.dateTime(s.updatedAt) : 'never')}</b></span>
      <span class="item" title="Cache status">${icon('database', 14)} <span class="lbl">Cache</span> ${pill(cacheCls, s.cache || 'unknown')}</span>
      <span class="item" title="Refresh status">${icon('refresh', 14)} <span class="lbl">Refresh</span> ${refreshHtml}</span>
      <span class="item item-proc" title="${esc(recTitle)}"><span class="lbl">Processed</span> <b>${esc(recText)}</b></span>
      <span class="item">${errBtnHtml}</span>
      ${priceWarnHtml}
      <span class="btns"><button type="button" class="btn-sm primary" data-act="refresh" title="Refresh" aria-label="Refresh"${busy ? ' disabled' : ''}>${icon('refresh', 14)} <span class="lbl">Refresh</span></button>
      <button type="button" class="btn-sm" data-act="rebuild" title="Rebuild cache" aria-label="Rebuild cache"${busy ? ' disabled' : ''}>${icon('database', 14)} <span class="lbl">Rebuild cache</span></button></span>
      ${errDetailHtml}`;
  }
  if (html !== lastStatusHtml) {
    const act = document.activeElement && bar.contains(document.activeElement) ? document.activeElement.dataset.act : null;
    bar.innerHTML = html;
    lastStatusHtml = html;
    if (act) { const again = bar.querySelector(`[data-act="${act}"]:not(:disabled)`); if (again) again.focus(); }
  }
}

async function pollStatus() {
  clearTimeout(pollTimer);
  const wasBusy = isBusy(status);
  const prev = status;
  try {
    const s = await request('/api/status', null, { quiet: true });
    status = s;
    statusError = '';
  } catch (e) {
    statusError = e.message;
  }
  renderStatus();
  announce(liveMessage(prev, status));
  if (buildingShown) {
    if (isBuilding(status)) $('view').innerHTML = buildingHtml(status);
    else await dataChanged();
  } else if (wasBusy && status && !isBusy(status)) await dataChanged();
  pollTimer = setTimeout(pollStatus, isBusy(status) ? 2000 : 15000);
}

async function dataChanged() {
  await loadOptions();
  loadView(route);
}

async function startAction(path) {
  try {
    const s = await request(path, null, { method: 'POST' });
    const prev = status;
    status = { ...(status || {}), ...s };
    renderStatus();
    announce(liveMessage(prev, status));
    if (buildingShown && isBuilding(status)) $('view').innerHTML = buildingHtml(status);
    clearTimeout(pollTimer);
    pollTimer = setTimeout(pollStatus, 1000);
  } catch { /* banner already shown */ }
}

function confirmRebuild() {
  const d = $('dialog');
  dialogOpener = document.activeElement;
  d.innerHTML = `<h2 id="dialog-title">Rebuild the cache?</h2>
    <p>This drops the local cache and reprocesses every session and handoff file from scratch. It can take a while, and numbers may be incomplete until it finishes. Your original files are not modified.</p>
    <div class="actions"><button type="button" data-act="dialog-cancel" autofocus>Cancel</button><button type="button" class="danger" data-act="dialog-confirm">Rebuild cache</button></div>`;
  if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
  const first = d.querySelector('[data-act="dialog-cancel"]');
  if (first) first.focus();
}
let dialogOpener = null;
function closeDialog() {
  const d = $('dialog');
  if (typeof d.close === 'function') d.close(); else { d.removeAttribute('open'); restoreDialogFocus(); }
}
function restoreDialogFocus() {
  const back = $('statusbar').querySelector('[data-act="rebuild"]:not(:disabled)') || $('statusbar').querySelector('[data-act="refresh"]:not(:disabled)') || (dialogOpener && dialogOpener.isConnected ? dialogOpener : null) || $('view');
  back.focus();
}

// ---------------------------------------------------------------- events
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act],[data-period]');
  if (!t) return;
  if (t.dataset.period) {
    const p = t.dataset.period;
    const next = { ...filters, period: p };
    if (p !== 'custom') { delete next.from; delete next.to; }
    setFilters(next);
    return;
  }
  switch (t.dataset.act) {
    case 'dismiss-banner': clearBanner(); break;
    case 'clear-filters': setFilters({}); break;
    case 'toggle-errors': errorsOpen = !errorsOpen; renderStatus(); break;
    case 'refresh': startAction('/api/refresh'); break;
    case 'rebuild': confirmRebuild(); break;
    case 'dialog-cancel': closeDialog(); break;
    case 'dialog-confirm': closeDialog(); startAction('/api/rebuild'); break;
    default: break;
  }
});
// Dialog: the native modal traps focus and closes on Escape; restore focus on close, close on backdrop click,
// and keep Tab inside the dialog if showModal is unavailable.
$('dialog').addEventListener('close', restoreDialogFocus);
$('dialog').addEventListener('click', (e) => { if (e.target === $('dialog')) closeDialog(); });
$('dialog').addEventListener('keydown', (e) => {
  const d = $('dialog');
  if (e.key === 'Escape') { e.preventDefault(); closeDialog(); return; }
  if (e.key !== 'Tab') return;
  const items = [...d.querySelectorAll('button:not(:disabled)')];
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
// Skip link: the hash is the router, so move focus instead of navigating.
$('skip').addEventListener('click', (e) => { e.preventDefault(); $('view').focus(); $('view').scrollIntoView({ block: 'start' }); });
$('theme').addEventListener('click', () => setTheme(!isDark()));
$('filters').addEventListener('input', onFilterInput);
$('filters').addEventListener('change', (e) => {
  if (e.target.matches('input[type=date]')) onFilterInput(e);
  onFilterChange(e);
});
$('filters').addEventListener('toggle', (e) => {
  const g = e.target.dataset && e.target.dataset.group;
  if (!g) return;
  if (e.target.open) openGroups.add(g); else openGroups.delete(g);
}, true);
window.addEventListener('hashchange', onHash);

async function loadOptions() {
  try { options = (await request('/api/filters', null)) || {}; } catch { options = options || {}; }
  buildFilters();
}

// ---------------------------------------------------------------- boot
async function boot() {
  $('brand').innerHTML = `${icon('layers', 34)}<span>Project<span class="accent">Pulse</span></span>`;
  setTheme(store.get(LS_THEME) === 'dark');
  const fromHash = parseHash(location.hash);
  let saved = null;
  try { saved = JSON.parse(store.get(LS_FILTERS) || 'null'); } catch { saved = null; }
  filters = fromHash.filters || cleanFilters(saved || {});
  route = fromHash.route;
  ctx.subnav = $('subnav');
  const narrow = window.matchMedia ? window.matchMedia('(max-width: 700px)') : null;
  if (narrow && narrow.matches) $('filters-box').open = false;
  setTitles();
  writeHash();
  buildFilters();
  renderStatus();
  loadOptions();
  await pollStatus(); // status first, so a first run shows the build state instead of empty charts
  loadView(route);
}
boot();
