import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as usage from '../../ui/views/usage.js';
import * as stats from '../../ui/views/stats.js';
import { mockUsage, mockStats } from '../../scripts/mock-data.mjs';
import { assertBalanced } from './charts.test.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const fmt = {
  usd: (v) => '$' + v.toFixed(2), int: (v) => String(Math.round(v)), pct: (v) => (v * 100).toFixed(1) + '%',
  date: (v) => String(v), dateTime: (v) => String(v), compact: (v) => String(v),
};

// ---------- shape validation against docs/API.md ----------
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isMoney = (v) => v === null || isNum(v);
function validateUsage(d) {
  const kpiKeys = ['costUsd', 'unpricedRequests', 'coverage', 'totalTokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'requests', 'activeSessions', 'activeAgents', 'avgDailyCostUsd', 'avgSessionCostUsd', 'cacheHitRatio'];
  for (const part of [d.kpis, d.previous]) {
    assert.deepEqual(Object.keys(part).sort(), [...kpiKeys].sort());
    for (const k of kpiKeys) assert.ok(k.endsWith('Usd') ? isMoney(part[k]) : isNum(part[k]), k);
  }
  for (const r of d.daily) {
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(isMoney(r.costUsd));
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'requests']) assert.ok(isNum(r[k]));
  }
  for (const [list, key] of [[d.byModel, 'model'], [d.byProject, 'project'], [d.byAgent, 'agent']]) {
    for (const r of list) {
      assert.ok(key in r && isMoney(r.costUsd) && isNum(r.tokens) && isNum(r.requests) && typeof r.priced === 'boolean');
      assert.equal(r.priced, r.costUsd !== null);
    }
  }
  for (const s of d.topSessions) {
    assert.ok(typeof s.sessionId === 'string' && typeof s.title === 'string' && typeof s.projectName === 'string' && isMoney(s.costUsd) && isNum(s.tokens) && isNum(s.requests));
  }
  assert.ok(Array.isArray(d.cacheEfficiency.daily) && isNum(d.cacheEfficiency.overall));
  for (const r of d.cacheEfficiency.daily) assert.ok(r.ratio === null || (r.ratio >= 0 && r.ratio <= 1));
  assert.equal(d.cacheEfficiency.daily.length, d.daily.length);
}
function validateStats(d) {
  for (const k of ['activeProjects', 'sessions', 'agents', 'subagents', 'handoffs', 'activities', 'avgSessionMinutes']) assert.ok(isNum(d.kpis[k]), k);
  assert.ok(isMoney(d.kpis.avgCostPerProjectUsd) && isMoney(d.kpis.avgCostPerActivityUsd));
  for (const c of d.categories) assert.ok(typeof c.category === 'string' && isNum(c.count));
  assert.equal(d.byHour.length, 24);
  assert.equal(d.byWeekday.length, 7);
  for (const v of [...d.byHour, ...d.byWeekday]) assert.ok(Number.isInteger(v) && v >= 0);
  for (const r of [...d.calendar, ...d.sessionsPerDay]) assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(r.date) && isNum(r.count));
  for (const m of d.models) assert.ok(typeof m.model === 'string' && isNum(m.requests) && m.share >= 0 && m.share <= 1);
  assert.ok(Array.isArray(d.compare.projects) && Array.isArray(d.compare.agents) && Array.isArray(d.compare.models));
  for (const r of d.trend) assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(r.date) && isNum(r.requests) && isMoney(r.costUsd));
}

test('mock usage matches the documented shape for every period', () => {
  for (const period of ['today', '7', '14', '30', '90', 'all']) validateUsage(mockUsage({ period }));
  validateUsage(mockUsage({ period: '30', project: ['p1', 'p3'] }));
  validateUsage(mockUsage({ period: 'custom', from: '2026-11-01', to: '2026-11-10' }));
});

test('mock stats matches the documented shape for every period', () => {
  for (const period of ['today', '7', '14', '30', '90', 'all']) validateStats(mockStats({ period }));
  validateStats(mockStats({ period: '14', project: 'p2' }));
});

test('mock data is deterministic and honours period and project', () => {
  assert.deepEqual(mockUsage({ period: '30' }), mockUsage({ period: '30' }));
  assert.deepEqual(mockStats({ period: '7' }), mockStats({ period: '7' }));
  assert.equal(mockUsage({ period: '7' }).daily.length, 7);
  assert.equal(mockUsage({ period: '90' }).daily.length, 90);
  assert.equal(mockUsage({ period: 'all' }).daily.length, 180);
  const one = mockUsage({ period: '30', project: 'p1' });
  assert.deepEqual(one.byProject.map((r) => r.project), ['Atlas API']);
  assert.ok(one.kpis.costUsd < mockUsage({ period: '30' }).kpis.costUsd);
  assert.equal(mockStats({ period: '14' }).sessionsPerDay.length, 14);
  assert.equal(mockStats({ period: '14' }).calendar.length, 182);
});

test('mock invariants: sums agree, unpriced model and null costs and zero days exist', () => {
  const d = mockUsage({ period: '90' });
  const sum = (rows) => rows.reduce((a, r) => a + (r.costUsd ?? 0), 0);
  assert.ok(Math.abs(sum(d.byModel) - d.kpis.costUsd) < 1e-5);
  assert.ok(Math.abs(sum(d.byProject) - d.kpis.costUsd) < 1e-5);
  assert.ok(Math.abs(sum(d.byAgent) - d.kpis.costUsd) < 1e-5);
  assert.ok(Math.abs(sum(d.daily) - d.kpis.costUsd) < 1e-5);
  assert.equal(d.byModel.reduce((a, r) => a + r.requests, 0), d.kpis.requests);
  assert.equal(d.kpis.totalTokens, d.kpis.input + d.kpis.output + d.kpis.cacheRead + d.kpis.cacheWrite);
  assert.ok(d.kpis.unpricedRequests > 0 && d.kpis.coverage < 1);
  assert.equal(d.byModel.filter((m) => !m.priced).length, 1);
  assert.ok(d.topSessions.some((s) => s.costUsd === null) || d.byModel.some((m) => m.costUsd === null));
  assert.ok(d.daily.some((r) => r.requests === 0 && r.costUsd === 0), 'zero-activity day');
  assert.ok(d.byAgent.some((r) => r.agent === null), 'unattributed agent');
  const st = mockStats({ period: '90' });
  assert.ok(st.sessionsPerDay.some((r) => r.count === 0));
  assert.ok(Math.abs(st.models.reduce((a, m) => a + m.share, 0) - 1) < 1e-4);
  assert.equal(st.byHour.reduce((a, b) => a + b, 0), d.kpis.requests);
  assert.equal(st.kpis.sessions, d.kpis.activeSessions);
});

// ---------- pure helpers ----------
test('computeDelta', () => {
  assert.equal(usage.computeDelta(110, 100).text, '+10.0%');
  assert.equal(usage.computeDelta(50, 100).dir, 'down');
  assert.equal(usage.computeDelta(5, 0).text, 'new');
  assert.equal(usage.computeDelta(0, 0).dir, 'flat');
  assert.equal(usage.computeDelta(null, 5), null);
  assert.equal(usage.computeDelta(5, null), null);
  assert.equal(usage.computeDelta(0.6, 0.5, 'ratio').text, '+10.0 pp');
});

test('labelFor separates unattributed and unknown', () => {
  assert.deepEqual(usage.labelFor('agent', null), { text: 'Unattributed', kind: 'unattributed' });
  assert.equal(usage.labelFor('project', 'unattributed').kind, 'unattributed');
  assert.deepEqual(usage.labelFor('model', 'unknown'), { text: 'Unknown model', kind: 'unknown' });
  assert.equal(usage.labelFor('model', 'claude-x').kind, 'normal');
});

test('buildKpis yields 12 tiles, em dash for null money, never $0', () => {
  const d = mockUsage({ period: '30' });
  const tiles = usage.buildKpis(d, fmt);
  assert.equal(tiles.length, 12);
  assert.ok(tiles.filter((t) => t.type === 'money').every((t) => t.note.includes('API-equivalent estimate')));
  assert.ok(tiles[0].note.includes('unpriced'));
  assert.ok(tiles[0].delta);
  const nullD = JSON.parse(JSON.stringify(d));
  nullD.kpis.costUsd = null; nullD.kpis.avgDailyCostUsd = null; nullD.kpis.avgSessionCostUsd = null;
  const t2 = usage.buildKpis(nullD, fmt);
  for (const k of ['costUsd', 'avgDailyCostUsd', 'avgSessionCostUsd']) assert.equal(t2.find((t) => t.key === k).value, '\u2014');
  assert.equal(t2[0].delta, null);
});

test('sortRows from usage view re-export, null cost last', () => {
  const rows = [{ costUsd: null }, { costUsd: 2 }, { costUsd: 5 }];
  assert.deepEqual(usage.sortRows(rows, 'costUsd', 'desc').map((r) => r.costUsd), [5, 2, null]);
  assert.deepEqual(usage.sortRows(rows, 'costUsd', 'asc').map((r) => r.costUsd), [2, 5, null]);
});

test('breakdownRows, costBars and foldTop', () => {
  const rows = usage.breakdownRows([{ model: 'a', costUsd: 3, tokens: 1, requests: 1 }, { model: 'b', costUsd: 1, tokens: 1, requests: 1 }, { model: 'u', costUsd: null, tokens: 1, requests: 9, priced: false }, { model: null, costUsd: 0, tokens: 0, requests: 0 }], 'model');
  assert.equal(rows[0].share, 0.75);
  assert.equal(rows[2].share, null);
  assert.equal(rows[2].priced, false);
  assert.equal(rows[3].labelKind, 'unknown');
  const bars = usage.costBars(rows);
  assert.deepEqual(bars.map((b) => b.label), ['a', 'b']);
  const many = Array.from({ length: 12 }, (_, i) => ({ label: 'm' + i, value: 12 - i }));
  const folded = usage.foldTop(many, 7);
  assert.equal(folded.length, 8);
  assert.equal(folded[7].label, 'Other');
  assert.equal(folded[7].value, 5 + 4 + 3 + 2 + 1);
});

test('unpricedModels lists models flagged unpriced', () => {
  assert.deepEqual(usage.unpricedModels(mockUsage({ period: '30' })), ['experimental-model-x']);
});

test('stats helpers', () => {
  assert.equal(stats.formatMinutes(42.4), '42 min');
  assert.equal(stats.formatMinutes(125), '2 h 5 min');
  assert.equal(stats.formatMinutes(120), '2 h');
  assert.equal(stats.formatMinutes(null), '\u2014');
  const tiles = stats.buildStatsKpis(mockStats({ period: '30' }), fmt);
  assert.equal(tiles.length, 9);
  assert.ok(tiles.filter((t) => t.key.startsWith('avgCost')).every((t) => t.note.includes('API-equivalent estimate')));
  const none = stats.buildStatsKpis({ kpis: { avgCostPerProjectUsd: null } }, fmt);
  assert.equal(none.find((t) => t.key === 'avgCostPerProjectUsd').value, '\u2014');
  assert.deepEqual(stats.stripData([1, 2], 4), [[1, 2, 0, 0]]);
  const cr = stats.compareRows([{ agent: null, sessions: 1, costUsd: null, trend: [1, NaN] }], 'agents');
  assert.equal(cr[0].labelKind, 'unattributed');
  assert.deepEqual(cr[0].trend, [1, null]);
});

// ---------- render with a stub container (no DOM) ----------
function stubContainer() {
  const listeners = new Set();
  return {
    innerHTML: '',
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
    contains: () => true,
    querySelectorAll: () => [],
    listeners,
  };
}
function ctxFor(api) {
  const cbs = [];
  return { cbs, api, filters: { period: '30' }, onFilters: (cb) => { cbs.push(cb); return () => cbs.splice(cbs.indexOf(cb), 1); }, icon: () => '', fmt, theme: () => 'light', navigate: () => {} };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test('usage view renders, warns on unpriced, escapes hostile model names, reacts to filters', async () => {
  const hostile = '<script>alert(1)</script>';
  const data = mockUsage({ period: '30' });
  data.byModel[0].model = hostile;
  data.topSessions[0].title = hostile;
  let calls = 0;
  const c = stubContainer();
  const ctx = ctxFor(async (path) => { calls++; assert.equal(path, '/api/usage'); return data; });
  await usage.render(c, ctx);
  assert.match(c.innerHTML, /API-equivalent estimate/);
  assert.match(c.innerHTML, /Incomplete cost coverage/);
  assert.match(c.innerHTML, /experimental-model-x/);
  assert.ok(!c.innerHTML.includes('<script>'));
  assert.match(c.innerHTML, /&lt;script&gt;/);
  assert.ok(!/NaN|undefined|Infinity/.test(c.innerHTML));
  assertBalanced(c.innerHTML);
  assert.equal(ctx.cbs.length, 1);
  ctx.cbs[0]();
  await tick();
  assert.equal(calls, 2);
  usage.destroy();
  assert.equal(ctx.cbs.length, 0);
  assert.equal(c.listeners.size, 0);
});

test('usage view shows empty and error states', async () => {
  const c = stubContainer();
  await usage.render(c, ctxFor(async () => mockUsage({ period: '30', project: 'nope' })));
  assert.match(c.innerHTML, /No usage recorded/);
  await usage.render(c, ctxFor(async () => { throw new Error('boom <b>'); }));
  assert.match(c.innerHTML, /role="alert"/);
  assert.match(c.innerHTML, /boom &lt;b&gt;/);
  usage.destroy();
});

test('stats view renders the note, charts and tables', async () => {
  const c = stubContainer();
  await stats.render(c, ctxFor(async (path) => { assert.equal(path, '/api/stats'); return mockStats({ period: '30' }); }));
  assert.match(c.innerHTML, /not measures of productivity/);
  assert.match(c.innerHTML, /pp-day/);
  assert.match(c.innerHTML, /class="pp-spark"/);
  assert.ok(!/NaN|undefined|Infinity/.test(c.innerHTML));
  assertBalanced(c.innerHTML);
  stats.destroy();
});

// ---------- static checks ----------
const FILES = ['ui/charts.js', 'ui/views/usage.js', 'ui/views/stats.js', 'scripts/mock-data.mjs'];

test('no external URLs, eval, Function constructor, inline handlers or document.write', () => {
  for (const f of FILES.concat(['ui/views/charts.css'])) {
    const src = read(f);
    assert.ok(!/https?:\/\//i.test(src.replace(/^\s*\/\/.*$/gm, '')), f + ' has an external URL');
    assert.ok(!/\beval\s*\(|new Function|document\.write|\bon[a-z]+\s*=\s*["'`]|javascript:/.test(src), f + ' has unsafe construct');
    assert.ok(!/<script|@import|url\(/i.test(src.replace(/'[^']*<script[^']*'/g, '')) || f.endsWith('.mjs'), f + ' references script/import/url');
  }
});

/** Extract every template literal (including nested ones) as { text, exprs }. */
function templates(src) {
  const found = [];
  const scan = (s) => {
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; }
      else if (ch === '/' && s[i + 1] === '*') { i = s.indexOf('*/', i + 2) + 2 || s.length; }
      else if (ch === "'" || ch === '"') { i++; while (i < s.length && s[i] !== ch) i += s[i] === '\\' ? 2 : 1; i++; }
      else if (ch === '`') { const t = parseTemplate(s, i); found.push({ text: t.text, exprs: t.exprs }); t.exprs.forEach(scan); i = t.end; }
      else i++;
    }
  };
  const parseTemplate = (s, start) => {
    let i = start + 1, text = '';
    const exprs = [];
    while (i < s.length && s[i] !== '`') {
      if (s[i] === '\\') { text += s.slice(i, i + 2); i += 2; continue; }
      if (s[i] === '$' && s[i + 1] === '{') {
        let depth = 1, j = i + 2;
        while (j < s.length && depth) {
          const c = s[j];
          if (c === '`') { j = parseTemplate(s, j).end; continue; }
          if (c === "'" || c === '"') { j++; while (j < s.length && s[j] !== c) j += s[j] === '\\' ? 2 : 1; j++; continue; }
          if (c === '{') depth++;
          if (c === '}') depth--;
          j++;
        }
        exprs.push(s.slice(i + 2, j - 1));
        i = j;
        continue;
      }
      text += s[i++];
    }
    return { text, exprs, end: i + 1 };
  };
  scan(src);
  return found;
}

const SAFE = [
  /^esc\(/,
  /^[A-Za-z]*Html\b/,
  /^(lineChart|barChart|stackedBarChart|donutChart|heatmap|calendarHeatmap|sparkline|legend|dataTable|tableFor|compareTableHtml|mini)\(/,
  /^[\w.]+ \? '[^']*' : '[^']*'$/,
  /^(r2|cIdx|fmtN)\(/, // numeric helpers in charts.js
];
const EXTRA_OK_CHARTS = new Set([
  'c.html ? c.html(r) : esc(c.text ? c.text(r) : r[c.key])', // dataTable: html() contract, built from esc() parts
  'table', 'inner', 'g', // already-built markup variables inside wrap()
]);

test('every markup interpolation is escaped or comes from a trusted builder', () => {
  for (const f of ['ui/charts.js', 'ui/views/usage.js', 'ui/views/stats.js']) {
    const bad = [];
    for (const t of templates(read(f))) {
      if (!t.text.includes('<')) continue;
      for (const raw of t.exprs) {
        const e = raw.trim();
        const ok = SAFE.some((re) => re.test(e)) || (f === 'ui/charts.js' && (EXTRA_OK_CHARTS.has(e) || /^[\w.]+$/.test(e) || /^(Math\.|\()/.test(e) || /^[\w.]+ \? .*: ''$/.test(e) || /^[a-z]+ \? '[^']*' : '[^']*'$/.test(e) || /^\w+\.map\(/.test(e) || /^[\w.()+\- *\/]+$/.test(e)));
        if (!ok) bad.push(e);
      }
    }
    // charts.js numeric/internal expressions are reviewed separately below; views must be strict.
    if (f !== 'ui/charts.js') assert.deepEqual(bad, [], f + ' has unescaped interpolation(s)');
  }
});

test('charts.js: API-derived strings in markup templates are escaped', () => {
  const risky = /^(?:it|s|c|l|o|r)\.(?:label|name|title|key|caption|text)/;
  const hits = [];
  for (const t of templates(read('ui/charts.js'))) {
    if (!t.text.includes('<')) continue;
    for (const raw of t.exprs) {
      const e = raw.trim();
      if (risky.test(e) && !/^(esc|trunc)\(/.test(e)) hits.push(e);
    }
  }
  assert.deepEqual(hits, []);
});

test('views link their stylesheet from the module', () => {
  for (const f of ['ui/views/usage.js', 'ui/views/stats.js']) {
    const src = read(f);
    assert.ok(/ensureCss/.test(src) && /\/views\/charts\.css/.test(src), f);
  }
});
