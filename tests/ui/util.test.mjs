import test from 'node:test';
import assert from 'node:assert/strict';
import { esc, cleanFilters, filtersToParams, paramsToFilters, buildHash, parseHash, sameFilters } from '../../ui/util.js';

test('esc escapes HTML-significant characters and handles null', () => {
  assert.equal(esc('<img src=x onerror="a()">'), '&lt;img src=x onerror=&quot;a()&quot;&gt;');
  assert.equal(esc(`a&b'c\`d`), 'a&amp;b&#39;c&#96;d');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(0), '0');
  assert.equal(esc('plain'), 'plain');
});

test('esc output cannot break out of a quoted attribute', () => {
  const out = esc('" autofocus onfocus="alert(1)');
  assert.ok(!out.includes('"'));
});

test('filters round-trip through the query string', () => {
  const f = { project: ['p1', 'p 2'], agent: ['a'], period: 'custom', from: '2026-01-01', to: '2026-02-01', costMin: 0.5, costMax: 10, q: 'cache & retry' };
  const qs = filtersToParams(f).toString();
  assert.deepEqual(paramsToFilters(qs), f);
});

test('cleanFilters drops defaults, junk and invalid values', () => {
  assert.deepEqual(cleanFilters({ period: 'all', q: '  ', project: [], from: '2026-01-01' }), {});
  assert.deepEqual(cleanFilters({ period: 'bogus', costMin: 'abc', costMax: -1 }), {});
  assert.deepEqual(cleanFilters({ period: '7', from: '2026-01-01' }), { period: '7' });
  assert.deepEqual(cleanFilters({ project: 'x', model: ['m', 'm'] }), { project: ['x'], model: ['m'] });
  assert.deepEqual(cleanFilters({ period: 'custom', from: 'not-a-date', to: '2026-03-04' }), { period: 'custom', to: '2026-03-04' });
});

test('repeatable keys serialize as repeated params', () => {
  assert.equal(filtersToParams({ agent: ['a', 'b'] }).toString(), 'agent=a&agent=b');
});

test('hash building and parsing', () => {
  assert.equal(buildHash('usage', {}), '#/usage');
  assert.equal(buildHash('nonsense', {}), '#/projects');
  const h = buildHash('stats', { period: '30', model: ['m1'] });
  assert.equal(h, '#/stats?model=m1&period=30');
  assert.deepEqual(parseHash(h), { route: 'stats', filters: { period: '30', model: ['m1'] } });
  assert.deepEqual(parseHash('#/usage'), { route: 'usage', filters: null });
  assert.deepEqual(parseHash(''), { route: 'projects', filters: null });
  assert.deepEqual(parseHash('#/zzz?period=7'), { route: 'projects', filters: { period: '7' } });
});

test('sameFilters ignores key order and empty values', () => {
  assert.ok(sameFilters({ period: '7', q: 'x' }, { q: 'x', period: '7', agent: [] }));
  assert.ok(!sameFilters({ period: '7' }, { period: '14' }));
});
