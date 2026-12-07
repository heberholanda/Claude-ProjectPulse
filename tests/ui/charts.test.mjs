import test from 'node:test';
import assert from 'node:assert/strict';
import { esc, niceTicks, lineChart, barChart, stackedBarChart, donutChart, heatmap, calendarHeatmap, sparkline, legend, sortRows, dataTable } from '../../ui/charts.js';

const HOSTILE = '<img src=x onerror=alert(1)>"&\'';

/** Throws unless every opened tag is closed in order. Void/self-closing tags are skipped. */
export function assertBalanced(markup) {
  const stack = [];
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m;
  while ((m = re.exec(markup))) {
    const [, close, name, , self] = m;
    if (self) continue;
    if (close) {
      const top = stack.pop();
      assert.equal(top, name, `unbalanced: expected </${top}> got </${name}>`);
    } else stack.push(name);
  }
  assert.deepEqual(stack, [], 'unclosed tags: ' + stack.join(','));
}

function assertClean(markup) {
  assert.equal(typeof markup, 'string');
  assert.ok(!/NaN|undefined|Infinity|\bnull\b/.test(markup), 'bad token in: ' + markup.slice(0, 200));
  assertBalanced(markup);
  assert.ok(!/<img/i.test(markup), 'hostile markup leaked');
}

const labels = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'];

test('esc escapes the five characters', () => {
  assert.equal(esc(HOSTILE), '&lt;img src=x onerror=alert(1)&gt;&quot;&amp;&#39;');
  assert.equal(esc(null), '');
  assert.equal(esc(5), '5');
});

test('niceTicks returns increasing ticks covering max', () => {
  for (const max of [0, -3, NaN, 0.0042, 1, 7, 99, 1234567]) {
    const { ticks, max: top } = niceTicks(max);
    assert.ok(ticks.length >= 2 && ticks[0] === 0);
    assert.ok(top >= Math.max(0, Number.isFinite(max) ? max : 0));
    for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] > ticks[i - 1]);
  }
});

test('lineChart renders well-formed SVG with fallback table', () => {
  const out = lineChart({ labels, series: [{ name: 'A', values: [1, 2, null, 4] }, { name: 'B', values: [0, 1, 2, 3] }], label: 'Cost' });
  assertClean(out);
  assert.match(out, /role="img"/);
  assert.match(out, /aria-label="Cost/);
  assert.match(out, /viewBox="0 0 640 260"/);
  assert.match(out, /<table class="pp-sr">/);
  assert.match(out, /<title>/);
});

test('charts escape hostile labels and names', () => {
  const outs = [
    lineChart({ labels: [HOSTILE, 'b'], series: [{ name: HOSTILE, values: [1, 2] }], label: HOSTILE }),
    barChart({ items: [{ label: HOSTILE, value: 3 }], label: HOSTILE }),
    barChart({ items: [{ label: HOSTILE, value: 3 }], horizontal: true, label: HOSTILE }),
    stackedBarChart({ labels: [HOSTILE], series: [{ name: HOSTILE, values: [3] }], label: HOSTILE }),
    donutChart({ items: [{ label: HOSTILE, value: 3 }, { label: 'x', value: 1 }], label: HOSTILE, center: { value: HOSTILE, caption: HOSTILE } }),
    heatmap({ rows: [HOSTILE], cols: [HOSTILE], values: [[2]], label: HOSTILE }),
    legend([{ name: HOSTILE }, { name: 'b' }]),
    sparkline({ values: [1, 2], label: HOSTILE }),
    dataTable({ id: HOSTILE, caption: HOSTILE, columns: [{ key: HOSTILE, label: HOSTILE }], rows: [{ [HOSTILE]: HOSTILE }], sort: null }),
    lineChart({ label: HOSTILE }),
  ];
  for (const o of outs) assertClean(o);
});

test('empty, one-point and all-zero series do not break', () => {
  const empties = [
    lineChart({}), lineChart({ labels: [], series: [] }), lineChart({ labels, series: [{ name: 'A', values: [null, null, null, null] }] }),
    barChart({}), barChart({ items: [{ label: 'a', value: 0 }] }), stackedBarChart({ labels, series: [{ name: 'a', values: [0, 0, 0, 0] }] }),
    donutChart({ items: [{ label: 'a', value: 0 }] }), heatmap({ rows: ['a'], cols: ['b'], values: [[0]] }), calendarHeatmap({ days: [] }), calendarHeatmap({ days: [{ date: '2026-01-01', count: 0 }] }),
  ];
  for (const e of empties) { assertClean(e); assert.match(e, /pp-empty/); }
  const ones = [
    lineChart({ labels: ['x'], series: [{ name: 'A', values: [5] }] }),
    lineChart({ labels: ['x'], series: [{ name: 'A', values: [0] }, { name: 'B', values: [3] }] }),
    barChart({ items: [{ label: 'x', value: 5 }] }),
    stackedBarChart({ labels: ['x'], series: [{ name: 'A', values: [5] }, { name: 'B', values: [2] }] }),
    donutChart({ items: [{ label: 'x', value: 5 }] }),
    calendarHeatmap({ days: [{ date: '2026-01-01', count: 3 }], weeks: 1 }),
    sparkline({ values: [3] }), sparkline({ values: [] }), sparkline({ values: [0, 0, 0] }), sparkline({ values: [null, 2, null] }),
  ];
  for (const o of ones) assertClean(o);
  assert.match(donutChart({ items: [{ label: 'x', value: 5 }] }), /pp-ring/);
});

test('non-finite inputs never reach the output', () => {
  const bad = [NaN, Infinity, -Infinity, undefined, null, 'x'];
  const outs = [
    lineChart({ labels: bad.map((_, i) => 'l' + i), series: [{ name: 'A', values: bad }, { name: 'B', values: [1, 2, 3, 4, 5, 6] }] }),
    barChart({ items: bad.map((v, i) => ({ label: 'l' + i, value: v })).concat([{ label: 'ok', value: 2 }]) }),
    stackedBarChart({ labels: ['a', 'b'], series: [{ name: 'A', values: [NaN, 3] }] }),
    donutChart({ items: [{ label: 'a', value: NaN }, { label: 'b', value: 2 }, { label: 'c', value: -1 }] }),
    heatmap({ rows: ['a'], cols: ['b', 'c'], values: [[NaN, 2]] }),
    calendarHeatmap({ days: [{ date: 'bogus', count: 2 }, { date: '2026-02-01', count: NaN }, { date: '2026-02-02', count: 4 }] }),
  ];
  for (const o of outs) assertClean(o);
});

test('output is deterministic', () => {
  const args = { labels, series: [{ name: 'A', values: [1, 2, 3, 4] }] };
  assert.equal(lineChart(args), lineChart(args));
  const d = { days: [{ date: '2026-03-01', count: 2 }, { date: '2026-03-05', count: 9 }], weeks: 8 };
  assert.equal(calendarHeatmap(d), calendarHeatmap(d));
});

test('bar and stacked charts draw one rect per positive datum', () => {
  const b = barChart({ items: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }, { label: 'c', value: 0 }] });
  assert.equal((b.match(/class="pp-bar /g) || []).length, 3);
  const s = stackedBarChart({ labels: ['a', 'b'], series: [{ name: 'x', values: [1, 0] }, { name: 'y', values: [2, 2] }] });
  assert.equal((s.match(/class="pp-seg /g) || []).length, 3);
});

test('donut segments reflect shares in the fallback table', () => {
  const d = donutChart({ items: [{ label: 'a', value: 3 }, { label: 'b', value: 1 }] });
  assert.match(d, /75%/);
  assert.match(d, /25%/);
});

test('heatmap and calendar produce expected cell counts', () => {
  const h = heatmap({ rows: ['r1', 'r2'], cols: ['a', 'b', 'c'], values: [[1, 2, 3], [0, 0, 5]] });
  assert.equal((h.match(/<rect class="pp-(heat|zero)"/g) || []).length, 6);
  assert.equal((h.match(/class="pp-zero"/g) || []).length, 2);
  const c = calendarHeatmap({ days: [{ date: '2026-03-02', count: 4 }], weeks: 4, end: '2026-03-08' });
  assert.equal((c.match(/class="pp-day /g) || []).length, 28);
  assert.match(c, /pp-l4/);
});

test('legend needs at least two entries', () => {
  assert.equal(legend([{ name: 'only' }]), '');
  assert.match(legend([{ name: 'a' }, { name: 'b' }]), /<ul class="pp-legend">/);
});

test('sortRows is stable, handles nulls last and strings', () => {
  const rows = [{ id: 1, v: 5 }, { id: 2, v: null }, { id: 3, v: 9 }, { id: 4, v: 5 }];
  assert.deepEqual(sortRows(rows, 'v', 'desc').map((r) => r.id), [3, 1, 4, 2]);
  assert.deepEqual(sortRows(rows, 'v', 'asc').map((r) => r.id), [1, 4, 3, 2]);
  assert.deepEqual(sortRows([{ n: 'b' }, { n: 'a' }], 'n', 'asc').map((r) => r.n), ['a', 'b']);
});

test('dataTable renders accessible sort buttons and aria-sort', () => {
  const t = dataTable({ id: 't', caption: 'c', columns: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B', num: true }], rows: [{ a: 'x', b: 1 }], sort: { key: 'b', dir: 'asc' } });
  assertClean(t);
  assert.match(t, /<button type="button" class="pp-sort" data-table="t" data-key="a">/);
  assert.match(t, /aria-sort="ascending"/);
  assert.match(t, /aria-sort="none"/);
  assertClean(dataTable({ id: 't', columns: [{ key: 'a', label: 'A' }], rows: [], sort: null }));
});
