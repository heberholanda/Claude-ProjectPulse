// Projects view: project overview cards, timeline grouped by day, and the handoff detail panel.
// All dynamic text goes through esc(). The ONLY raw insertion is the server-sanitized `html` field of /api/handoff/:id.
import { esc } from '../util.js';

const PAGE = 25;
const CATEGORY = {
  feature: ['bolt', 'green'], bugfix: ['bug', 'red'], refactor: ['wrench', 'slate'], architecture: ['sitemap', 'blue'],
  infrastructure: ['settings', 'blue'], database: ['database', 'slate'], tests: ['flask', 'blue'], documentation: ['book', 'amber'],
  security: ['shield', 'red'], decision: ['flag', 'amber'], pending: ['hourglass', 'amber'], blocker: ['ban', 'red'],
  review: ['check', 'green'], deployment: ['rocket', 'green'], other: ['tag', 'slate'],
};
const STATUS_LABEL = { done: 'Done', in_progress: 'In progress', pending: 'Pending', blocked: 'Blocked' };
const SUBVIEWS = [['timeline', 'Timeline', 'home'], ['agents', 'Agents', 'users'], ['milestones', 'Milestones', 'flag'], ['files', 'Files', 'file']];

let st = null; // module state, reset by render()/destroy()

function dayLabel(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ''));
  const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(d);
  return Number.isNaN(dt.getTime()) ? String(d || 'Unknown date') : dt.toLocaleDateString('en-US', { dateStyle: 'full' });
}
const tokenTotal = (t) => (t ? (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0) : null);
const shortId = (s) => String(s || '').slice(0, 8);
const catLabel = (c) => String(c || 'other').replace(/^./, (x) => x.toUpperCase());

export async function render(container, ctx) {
  destroy();
  const { icon, fmt } = ctx;
  st = { sub: 'timeline', shown: PAGE, timeline: null, projects: null, selected: null, selectedCard: null, tab: 'summary', handoffs: new Map(), localAgent: '', cardsOpen: false, drawerOpen: false, loadToken: 0, detailToken: 0, off: [] };
  const S = st;

  // ---- shell
  container.innerHTML = `<div class="pv">
    <div class="pv-top">
      <div class="view-head"><h2 id="pv-title">Timeline</h2><small id="pv-count" class="muted"></small></div>
      <p class="cost-note"><b>API-equivalent estimate</b>: costs below are computed from token usage and list prices, not billed amounts. A dash means the price is unknown.</p>
    </div>
    <div class="pv-cards" id="pv-cards" hidden></div>
    <div class="pv-main">
      <div id="pv-body"></div>
    </div>
    <div class="pv-detail" id="pv-drawer"><button type="button" class="drawer-close" data-close aria-label="Close handoff detail">${icon('close', 16)} Close</button><section class="detail" id="pv-detail" aria-label="Handoff detail" aria-live="polite"></section></div>
    <div class="pv-backdrop" id="pv-backdrop" data-close hidden></div>
  </div>`;
  const body = container.querySelector('#pv-body');
  const cardsEl = container.querySelector('#pv-cards');
  const drawer = container.querySelector('#pv-drawer');
  const backdrop = container.querySelector('#pv-backdrop');
  const detail = container.querySelector('#pv-detail');
  const titleEl = container.querySelector('#pv-title');
  const countEl = container.querySelector('#pv-count');

  // ---- sub navigation (sidebar slot provided by app.js, else inline)
  let nav = ctx.subnav;
  if (!nav) { nav = document.createElement('div'); nav.className = 'subnav inline'; container.prepend(nav); }
  const renderNav = () => {
    nav.innerHTML = SUBVIEWS.map(([k, l, ic]) => `<button type="button" data-sub="${esc(k)}"${S.sub === k ? ' aria-current="true"' : ''}>${icon(ic, 16)} ${esc(l)}</button>`).join('');
  };
  const onNav = (e) => {
    const b = e.target.closest('[data-sub]');
    if (!b) return;
    S.sub = b.dataset.sub; S.shown = PAGE; renderNav(); renderBody();
  };
  nav.addEventListener('click', onNav);
  S.off.push(() => { nav.removeEventListener('click', onNav); if (nav.classList.contains('inline')) nav.remove(); else nav.innerHTML = ''; });
  renderNav();

  // ---- templates
  const catIcon = (cat) => {
    const [ic, tone] = CATEGORY[cat] || CATEGORY.other;
    return `<span class="category-icon ${esc(tone)}" aria-hidden="true">${icon(ic, 24)}</span>`;
  };
  const confBadgeHtml = (card) => {
    const c = (card.attribution && card.attribution.confidence) || 'unattributed';
    return `<span class="conf ${esc(c)}" title="Attribution confidence">${esc(c)}</span>`;
  };
  const costHtml = (card) => {
    const basis = card.costBasis === 'incremental' ? 'incremental' : 'unattributed';
    return `<span class="cost" title="API-equivalent estimate">${esc(fmt.usd(card.costUsd))}</span> <small class="muted">API-equivalent estimate, ${esc(basis)}</small> ${confBadgeHtml(card)}`;
  };
  const metaHtml = (c) => {
    const parts = [`<span>${icon('calendar', 14)} ${esc(fmt.dateTime(c.ts))}</span>`];
    if (c.projectName) parts.push(`<span>${icon('folder', 14)} ${esc(c.projectName)}</span>`);
    if (c.agent) parts.push(`<span>${icon('user', 14)} ${esc(c.agent)}</span>`);
    if (c.sessionId) parts.push(`<span title="${esc(c.sessionId)}">${icon('comment', 14)} ${esc(shortId(c.sessionId))}</span>`);
    if (c.model) parts.push(`<span>${icon('cube', 14)} ${esc(c.model)}</span>`);
    const files = c.files || [];
    if (files.length) parts.push(`<span title="${esc(files.join('\n'))}">${icon('file', 14)} ${esc(files.length)} file${files.length === 1 ? '' : 's'}</span>`);
    const partsHtml = parts.join('');
    return `<div class="meta">${partsHtml}</div>`;
  };
  const cardHtml = (c) => {
    const tot = tokenTotal(c.tokens);
    const selected = S.selectedCard === c.id;
    const tagsHtml = `<span class="tag">${esc(catLabel(c.category))}</span>${c.status ? `<span class="tag status-${esc(c.status)}">${esc(STATUS_LABEL[c.status] || c.status)}</span>` : ''}`;
    return `<article class="entry${selected ? ' selected' : ''}" data-card="${esc(c.id)}"${selected ? ' aria-current="true"' : ''}>
      <div class="entry-head">${catIcon(c.category)}<div class="entry-heading">
        <div class="row"><h3><button type="button" class="entry-title" data-open="${esc(c.id)}">${esc(c.title)}</button></h3>${tagsHtml}</div>
        ${c.summary ? `<p class="entry-sum">${esc(c.summary)}</p>` : ''}
        ${metaHtml(c)}</div></div>
      <div class="meta foot"><span>${icon('layers', 14)} ${tot === null ? 'No token data' : esc(fmt.compact(tot)) + ' tokens'}</span><span>${icon('dollar', 14)} ${costHtml(c)}</span>
        <button type="button" class="linklike" data-open="${esc(c.id)}">${icon('book', 14)} View handoff</button></div>
    </article>`;
  };
  const stateBox = (kind, msg, extraHtml = '') => `<div class="${esc(kind)}" role="${kind === 'error-box' ? 'alert' : 'status'}">${esc(msg)} ${extraHtml}</div>`;

  // ---- data
  const allCards = () => (S.timeline ? S.timeline.days.flatMap((d) => d.items || []) : []);
  const visibleCards = () => (S.localAgent ? allCards().filter((c) => (c.agent || 'Unidentified') === S.localAgent) : allCards());

  async function load() {
    const token = ++S.loadToken;
    cardsEl.hidden = true;
    body.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
    countEl.textContent = '';
    try {
      const [projects, timeline] = await Promise.all([ctx.api('/api/projects'), ctx.api('/api/timeline')]);
      if (token !== S.loadToken) return;
      S.projects = Array.isArray(projects) ? projects : [];
      S.timeline = { total: timeline.total || 0, days: Array.isArray(timeline.days) ? timeline.days : [] };
      S.shown = PAGE;
      renderBody();
    } catch (e) {
      if (token !== S.loadToken) return;
      S.projects = null; S.timeline = null;
      cardsEl.hidden = true;
      body.innerHTML = stateBox('error-box', `Could not load data: ${e.message}`, '<button type="button" data-act2="retry">Retry</button>');
    }
  }

  // ---- body renderers
  function projectCards() {
    if (!S.projects || !S.projects.length) return '';
    const selectedProjects = new Set(ctx.filters.project || []);
    const cardsHtml = S.projects.map((p) => {
      const t = p.tokens || {};
      const total = tokenTotal(t);
      const recent = (p.recent && p.recent[0]) || null;
      const days = p.lastTs ? (Date.now() - Date.parse(p.lastTs)) / 86400000 : Infinity;
      const status = days <= 7 ? 'Active' : days <= 30 ? 'Quiet' : 'Inactive';
      const sel = selectedProjects.has(p.id);
      const moreBranchesHtml = (p.branches || []).length > 3 ? `<small class="muted">+${esc((p.branches || []).length - 3)}</small>` : '';
      return `<article class="pcard${sel ? ' selected' : ''}">
        <h3>${icon('folder', 18)} <button type="button" class="entry-title" data-project="${esc(p.id)}" aria-pressed="${sel ? 'true' : 'false'}" title="Filter the timeline by ${esc(p.name)}">${esc(p.name)}</button></h3>
        <small class="muted">${esc(p.gitRemote ? p.gitRemote : (p.rootPaths && p.rootPaths[0]) || 'No repository')}</small>
        <div class="row row-top"><span class="tag">${esc(status)}</span>${(p.branches || []).slice(0, 3).map((b) => `<span class="chip">${icon('branch', 12)} ${esc(b)}</span>`).join('')}${moreBranchesHtml}</div>
        <dl>
          <dt>First activity</dt><dd>${esc(fmt.date(p.firstTs))}</dd>
          <dt>Last activity</dt><dd>${esc(fmt.date(p.lastTs))}</dd>
          <dt>Sessions</dt><dd>${esc(fmt.int(p.sessions))}</dd>
          <dt>Agents</dt><dd>${esc(fmt.int(p.agents))}</dd>
          <dt>Handoffs</dt><dd>${esc(fmt.int(p.handoffs))}</dd>
          <dt>Tokens</dt><dd>${esc(fmt.compact(total))}</dd>
          <dt>Cost, API-equivalent estimate</dt><dd><b>${esc(fmt.usd(p.costUsd))}</b></dd>
        </dl>
        ${p.unpricedRequests > 0 ? `<div class="warn-box">${icon('warning', 14)} ${esc(fmt.int(p.unpricedRequests))} requests have no known price and are not in this total.</div>` : ''}
        ${recent ? `<div class="recent">${icon('clock', 13)} Recent: ${esc(recent.title)} <span class="muted">(${esc(fmt.date(recent.ts))})</span></div>` : ''}
      </article>`;
    }).join('');
    return `<div class="cards-head"><h3 class="sect">Projects</h3><button type="button" class="linklike cards-toggle" data-act2="cards-toggle" aria-expanded="${esc(S.cardsOpen)}" hidden></button></div><div class="cards">${cardsHtml}</div>`;
  }

  function timelineHtml(cards) {
    if (!cards.length) {
      return stateBox('empty', 'No activities match the current filters.', '<button type="button" data-act2="clear">Clear filters</button>');
    }
    const slice = cards.slice(0, S.shown);
    const byDay = new Map();
    for (const c of slice) {
      const key = String(c.ts || '').slice(0, 10);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(c);
    }
    const daysHtml = [...byDay].map(([d, items]) => `<div class="day"><h2>${esc(dayLabel(d))}</h2>${items.map(cardHtml).join('')}</div>`).join('');
    const moreHtml = cards.length > S.shown
      ? `<div class="more"><button type="button" class="primary" data-act2="more">Load more (${esc(cards.length - S.shown)} remaining)</button></div>` : '';
    return daysHtml + moreHtml;
  }

  function groupBy(cards, keyFn) {
    const m = new Map();
    for (const c of cards) {
      const k = keyFn(c);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(c);
    }
    return m;
  }
  const sumCost = (cards) => (cards.some((c) => c.costUsd !== null && c.costUsd !== undefined) ? cards.reduce((t, c) => t + (c.costUsd || 0), 0) : null);

  function agentsHtml(cards) {
    if (!cards.length) return stateBox('empty', 'No agents match the current filters.');
    const rowsHtml = [...groupBy(cards, (c) => c.agent || 'Unidentified')].sort((a, b) => b[1].length - a[1].length).map(([agent, items]) => {
      const sessions = new Set(items.map((c) => c.sessionId).filter(Boolean)).size;
      const last = items.reduce((m, c) => (c.ts > m ? c.ts : m), '');
      return `<tr><td><button type="button" class="linklike" data-agent="${esc(agent)}">${icon('user', 14)} ${esc(agent)}</button></td><td>${esc(fmt.int(items.length))}</td><td>${esc(fmt.int(sessions))}</td><td>${esc(fmt.dateTime(last))}</td><td>${esc(fmt.usd(sumCost(items)))}</td></tr>`;
    }).join('');
    return `<div class="costpanel"><table><caption class="sr-only">Agents in the current timeline</caption><thead><tr><th scope="col">Agent</th><th scope="col">Activities</th><th scope="col">Sessions</th><th scope="col">Last activity</th><th scope="col">Cost (API-equivalent estimate)</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
      <p class="cost-note">Select an agent to view only its activities in the timeline.</p>`;
  }

  function milestonesHtml(cards) {
    const ms = cards.filter((c) => ['decision', 'deployment', 'review'].includes(c.category) || /milestone|release|delivery|launch|ship/i.test(c.title || ''));
    if (!ms.length) return stateBox('empty', 'No milestones found. Decisions, deployments, reviews and items titled as milestones or releases appear here.');
    return timelineHtml(ms);
  }

  function filesHtml(cards) {
    const m = new Map();
    for (const c of cards) for (const f of c.files || []) {
      const e = m.get(f) || { count: 0, last: c };
      e.count += 1;
      if (c.ts > e.last.ts) e.last = c;
      m.set(f, e);
    }
    if (!m.size) return stateBox('empty', 'No files are linked to the activities in view.');
    const rowsHtml = [...m].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1)).slice(0, 300).map(([f, e]) =>
      `<tr><td><button type="button" class="linklike" data-open="${esc(e.last.id)}">${icon('file', 14)} ${esc(f)}</button></td><td>${esc(fmt.int(e.count))}</td><td>${esc(fmt.dateTime(e.last.ts))}</td></tr>`).join('');
    return `<div class="costpanel"><table><thead><tr><th scope="col">File</th><th scope="col">Activities</th><th scope="col">Last touched</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>${m.size > 300 ? '<p class="cost-note">Showing the 300 most touched files.</p>' : ''}`;
  }

  // Fit project cards to the available width: fill each row, avoid a lone orphan card, and show one row until expanded.
  function layoutCards() {
    const grid = cardsEl.querySelector('.cards');
    if (!grid) return;
    const list = [...grid.children];
    const n = list.length;
    const w = grid.clientWidth;
    if (!n || !w) return;
    const min = 250, gap = 12;
    let cols = Math.min(6, Math.max(1, Math.floor((w + gap) / (min + gap))));
    if (n <= cols) cols = n;
    else if (n <= 12) {
      let c = cols;
      while (c > 1 && n % c !== 0) c -= 1;
      if (c >= 2 && c >= Math.ceil(cols / 2)) cols = c;
    }
    grid.dataset.cols = String(cols);
    grid.classList.toggle('few', n <= 2);
    const limit = cols * 2; // two rows stay visible; more are folded behind the toggle
    const more = n > limit;
    list.forEach((el, i) => { el.hidden = more && !S.cardsOpen && i >= limit && !el.classList.contains('selected'); });
    const tg = cardsEl.querySelector('.cards-toggle');
    if (tg) {
      tg.hidden = !more;
      tg.textContent = S.cardsOpen ? 'Show fewer projects' : `Show all ${fmt.int(n)} projects`;
      tg.setAttribute('aria-expanded', String(S.cardsOpen));
    }
  }
  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    let raf = 0;
    ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(layoutCards); });
    ro.observe(cardsEl);
    S.off.push(() => { ro.disconnect(); cancelAnimationFrame(raf); });
  }

  function renderBody() {
    if (!S.timeline) return;
    const cards = visibleCards();
    const label = SUBVIEWS.find((x) => x[0] === S.sub)[1];
    titleEl.textContent = label;
    countEl.textContent = `${fmt.int(cards.length)} of ${fmt.int(S.timeline.total)} activities`;
    const chip = S.localAgent ? `<div class="row chip-row"><span class="chip">${icon('user', 12)} Agent: ${esc(S.localAgent)}</span><button type="button" class="linklike" data-act2="clear-agent">Clear agent</button></div>` : '';
    let html;
    if (S.sub === 'agents') html = agentsHtml(cards);
    else if (S.sub === 'milestones') html = chip + milestonesHtml(cards);
    else if (S.sub === 'files') html = filesHtml(cards);
    else html = chip + `<h3 class="sect">Activity</h3>` + timelineHtml(cards);
    const showCards = !['agents', 'milestones', 'files'].includes(S.sub);
    cardsEl.hidden = !showCards;
    container.querySelector('.pv').classList.toggle('no-detail', S.sub === 'agents' || S.sub === 'files');
    const cardsHtml = showCards ? projectCards() : '';
    cardsEl.innerHTML = cardsHtml;
    layoutCards();
    body.innerHTML = html;
  }

  // ---- detail panel
  function renderDetailEmpty() {
    detail.innerHTML = `<div class="empty">${icon('book', 22)}<p>Select an activity to see its handoff.</p></div>`;
  }

  function renderDetail() {
    const h = S.handoffs.get(S.selected);
    if (!h) return;
    const sel = h.activities && h.activities.find((a) => a.id === S.selectedCard);
    const first = sel || (h.activities && h.activities[0]) || null;
    const cat = first ? first.category : 'other';
    const attr = h.attribution || {};
    const conf = attr.confidence || 'unattributed';
    const tabs = [['summary', 'Summary', 'file'], ['full', 'Full content', 'book'], ['raw', 'Raw file', 'code']];
    let panelHtml;
    if (S.tab === 'raw') {
      panelHtml = `<pre>${esc(h.raw)}</pre>`;
    } else if (S.tab === 'full') {
      // Server-sanitized HTML (see docs/API.md). Never insert any other untrusted string without esc().
      const serverSanitizedHtml = h.html || '';
      panelHtml = serverSanitizedHtml ? `<div class="md">${serverSanitizedHtml}</div>` : '<p class="muted">No rendered content available.</p>';
    } else {
      const actsHtml = (h.activities || []).map((a) => {
        const fileChipsHtml = (a.files || []).length ? `<div class="chips chips-top">${a.files.map((f) => `<span class="chip">${esc(f)}</span>`).join('')}</div>` : '';
        return `<div class="mini-act${a.id === S.selectedCard ? ' selected' : ''}">
          <div class="row"><strong>${esc(a.title)}</strong><span class="tag">${esc(catLabel(a.category))}</span>${a.status ? `<span class="tag status-${esc(a.status)}">${esc(STATUS_LABEL[a.status] || a.status)}</span>` : ''}</div>
          ${a.summary ? `<p>${esc(a.summary)}</p>` : ''}
          ${fileChipsHtml}
          <div class="meta foot"><span>${icon('dollar', 14)} ${costHtml(a)}</span>${a.model ? `<span>${icon('cube', 14)} ${esc(a.model)}</span>` : ''}</div>
        </div>`;
      }).join('');
      const evidenceHtml = (attr.evidence || []).map((e) => `<li>${esc(e)}</li>`).join('');
      const evidenceBlockHtml = evidenceHtml ? `<h4>Attribution evidence</h4><ul>${evidenceHtml}</ul>` : '';
      panelHtml = `<dl class="kv">
          <dt>Project</dt><dd>${esc(h.projectName)}</dd>
          <dt>File</dt><dd><code>${esc(h.relPath)}</code></dd>
          <dt>Parse status</dt><dd>${esc(h.parseStatus)}</dd>
          <dt>Cost attribution</dt><dd><span class="conf ${esc(conf)}">${esc(conf)}</span> <small class="muted">cost figures are API-equivalent estimates</small></dd>
        </dl>
        ${evidenceBlockHtml}
        <h4 class="act-head">Activities (${esc((h.activities || []).length)})</h4>
        ${actsHtml || '<p class="muted">No activities were extracted from this handoff.</p>'}`;
    }
    detail.innerHTML = `<div class="entry-head detail-head">${catIcon(cat)}<div class="entry-heading"><h2>${esc(h.title)}</h2>
        <div class="meta"><span>${icon('calendar', 14)} ${esc(fmt.dateTime(h.ts))}</span><span>${icon('folder', 14)} ${esc(h.projectName)}</span></div></div>
        <span class="tag">${esc(catLabel(cat))}</span></div>
      <div class="tabs" role="tablist" aria-label="Handoff views">${tabs.map(([k, l, ic]) =>
        `<button type="button" role="tab" id="tab-${esc(k)}" data-tab="${esc(k)}" aria-selected="${esc(S.tab === k)}" aria-controls="tabpanel" tabindex="${S.tab === k ? '0' : '-1'}">${icon(ic, 15)} ${esc(l)}</button>`).join('')}</div>
      <div class="content" id="tabpanel" role="tabpanel" aria-labelledby="tab-${esc(S.tab)}">${panelHtml}</div>`;
  }

  async function openHandoff(cardId) {
    const card = allCards().find((c) => c.id === cardId);
    if (!card) return;
    S.selectedCard = cardId;
    S.selected = card.handoffId;
    S.tab = 'summary';
    const token = ++S.detailToken;
    // update the selection highlight without rebuilding the list (keeps focus)
    for (const el of body.querySelectorAll('.entry')) {
      const on = el.dataset.card === cardId;
      el.classList.toggle('selected', on);
      if (on) el.setAttribute('aria-current', 'true'); else el.removeAttribute('aria-current');
    }
    if (S.handoffs.has(card.handoffId)) { renderDetail(); revealDetail(); return; }
    detail.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div>';
    revealDetail();
    try {
      const h = await ctx.api(`/api/handoff/${encodeURIComponent(card.handoffId)}`, null);
      if (token !== S.detailToken) return;
      S.handoffs.set(card.handoffId, h);
      renderDetail();
    } catch (e) {
      if (token !== S.detailToken) return;
      detail.innerHTML = stateBox('error-box', `Could not load the handoff: ${e.message}`, `<button type="button" data-open="${esc(cardId)}">Retry</button>`);
    }
  }
  // Below 1180px the detail panel opens as an overlay drawer (Escape, close button, backdrop, focus trap and focus return).
  const mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 1180px)') : null;
  const isDrawerMode = () => !!(mq && mq.matches);
  let opener = null;
  function openDrawer() {
    if (!isDrawerMode()) return;
    if (!S.drawerOpen) opener = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    S.drawerOpen = true;
    drawer.classList.add('open');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-label', 'Handoff detail');
    backdrop.hidden = false;
    document.body.classList.add('drawer-open');
    drawer.scrollTop = 0;
    drawer.querySelector('.drawer-close').focus();
  }
  function closeDrawer(restore = true) {
    if (!S.drawerOpen) return;
    S.drawerOpen = false;
    drawer.classList.remove('open');
    drawer.removeAttribute('role');
    drawer.removeAttribute('aria-modal');
    drawer.removeAttribute('aria-label');
    backdrop.hidden = true;
    document.body.classList.remove('drawer-open');
    if (restore && opener && opener.isConnected) opener.focus();
    opener = null;
  }
  function revealDetail() { openDrawer(); }
  const onDrawerKey = (e) => {
    if (!S.drawerOpen) return;
    if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); return; }
    if (e.key !== 'Tab') return;
    const f = [...drawer.querySelectorAll('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"]), summary')].filter((x) => x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (!drawer.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  const onClose = (e) => { if (e.target.closest('[data-close]')) closeDrawer(); };
  document.addEventListener('keydown', onDrawerKey);
  drawer.addEventListener('click', onClose);
  backdrop.addEventListener('click', onClose);
  const onMq = () => { if (!isDrawerMode()) closeDrawer(false); };
  if (mq && mq.addEventListener) mq.addEventListener('change', onMq);
  S.off.push(() => {
    document.removeEventListener('keydown', onDrawerKey); drawer.removeEventListener('click', onClose); backdrop.removeEventListener('click', onClose);
    if (mq && mq.removeEventListener) mq.removeEventListener('change', onMq);
    closeDrawer(false);
  });

  // ---- events (delegated)
  const onBody = (e) => {
    const t = e.target;
    const open = t.closest('[data-open]');
    if (open) { openHandoff(open.dataset.open); return; }
    const proj = t.closest('[data-project]');
    if (proj) {
      const id = proj.dataset.project;
      const cur = new Set(ctx.filters.project || []);
      if (cur.has(id)) cur.delete(id); else cur.add(id);
      ctx.setFilters({ ...ctx.filters, project: [...cur] });
      return;
    }
    const ag = t.closest('[data-agent]');
    if (ag) { S.localAgent = ag.dataset.agent; S.sub = 'timeline'; S.shown = PAGE; renderNav(); renderBody(); return; }
    const act = t.closest('[data-act2]');
    if (act) {
      const a = act.dataset.act2;
      if (a === 'more') {
        const before = S.shown; S.shown += PAGE; renderBody();
        const next = body.querySelectorAll('.entry')[before];
        if (next) next.querySelector('button')?.focus();
      } else if (a === 'cards-toggle') { S.cardsOpen = !S.cardsOpen; layoutCards(); }
      else if (a === 'retry') load();
      else if (a === 'clear') ctx.setFilters({});
      else if (a === 'clear-agent') { S.localAgent = ''; renderBody(); }
      return;
    }
    const card = t.closest('.entry');
    if (card && card.dataset.card) openHandoff(card.dataset.card);
  };
  body.addEventListener('click', onBody);
  cardsEl.addEventListener('click', onBody);
  const onDetail = (e) => {
    // In-document anchors inside a rendered handoff must never change the app route (the hash is the router).
    const anchor = e.target.closest('a[href^="#"]');
    if (anchor) {
      e.preventDefault();
      let id = (anchor.getAttribute('href') || '').slice(1);
      try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
      if (id) {
        const target = [...detail.querySelectorAll('[id]')].find((n) => n.id === id || n.id === `user-content-${id}`);
        if (target) target.scrollIntoView({ block: 'start' });
      }
      return;
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) { S.tab = tab.dataset.tab; renderDetail(); detail.querySelector(`#tab-${S.tab}`)?.focus(); return; }
    const open = e.target.closest('[data-open]');
    if (open) openHandoff(open.dataset.open);
  };
  const onDetailKey = (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) || !e.target.matches('[role=tab]')) return;
    const keys = ['summary', 'full', 'raw'];
    let i = keys.indexOf(S.tab);
    if (e.key === 'ArrowRight') i = (i + 1) % keys.length;
    else if (e.key === 'ArrowLeft') i = (i + keys.length - 1) % keys.length;
    else i = e.key === 'Home' ? 0 : keys.length - 1;
    e.preventDefault();
    S.tab = keys[i]; renderDetail(); detail.querySelector(`#tab-${S.tab}`)?.focus();
  };
  detail.addEventListener('click', onDetail);
  detail.addEventListener('keydown', onDetailKey);
  S.off.push(() => { body.removeEventListener('click', onBody); cardsEl.removeEventListener('click', onBody); detail.removeEventListener('click', onDetail); detail.removeEventListener('keydown', onDetailKey); });

  S.off.push(ctx.onFilters(() => { closeDrawer(false); S.handoffs.clear(); S.selected = null; S.selectedCard = null; renderDetailEmpty(); load(); }));

  renderDetailEmpty();
  await load();
}

export function destroy() {
  if (!st) return;
  st.loadToken += 1; st.detailToken += 1;
  for (const f of st.off) { try { f(); } catch { /* ignore */ } }
  st = null;
}
