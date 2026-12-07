import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, SYN_ID } from './helpers.mjs';

const CSRF = { 'X-ProjectPulse': '1' };

test('api: data routes, shapes, ensureFresh and filter passthrough', async () => {
  const t = await boot();
  try {
    for (const [path, expected] of [
      ['/api/filters', { projects: [] }], ['/api/projects', [{ id: 'p1' }]], ['/api/timeline', { total: 0, days: [] }],
      ['/api/usage', { kpis: {} }], ['/api/stats', { kpis: {} }],
    ]) {
      const before = t.calls.ensureFresh;
      const r = await t.get(path);
      assert.equal(r.status, 200, path);
      assert.match(r.headers['content-type'], /^application\/json/);
      assert.deepEqual(r.json(), expected, path);
      assert.equal(t.calls.ensureFresh, before + 1, `${path} calls ensureFresh`);
      assert.equal(r.headers['x-projectpulse-cache'], 'fresh');
    }
    t.calls.queries.length = 0;
    await t.get('/api/projects?project=a&project=b&q=hello%20world&bogus=%ZZ');
    assert.deepEqual(t.calls.queries[0].filters, { project: ['a', 'b'], q: 'hello world' });
    await t.get('/api/timeline?limit=5&cursor=abc');
    assert.deepEqual(t.calls.queries.at(-1).opts, { limit: 5, cursor: 'abc' });
    await t.get('/api/timeline?limit=99999999');
    assert.equal(t.calls.queries.at(-1).opts.limit, 1000);
    await t.get('/api/timeline?limit=junk');
    assert.equal(t.calls.queries.at(-1).opts.limit, 200);
  } finally { await t.done(); }
});

test('api: status includes engine status, pricing coverage and doctor', async () => {
  const t = await boot();
  try {
    const b = (await t.get('/api/status')).json();
    assert.equal(b.cache, 'fresh');
    assert.equal(b.pricing.version, 'v-test');
    assert.equal(b.pricing.coverage, 0.5);
    assert.deepEqual(b.pricing.unpricedByModel, { 'm-new': 2 });
    assert.deepEqual(b.doctor, { ok: true });
    assert.equal((await t.get('/api/health')).json().ok, true);
  } finally { await t.done(); }
});

test('api: status answers even if the dataset never resolves', async () => {
  const t = await boot({ engine: { getDataset: () => new Promise(() => {}) } });
  try {
    const r = await t.get('/api/status');
    assert.equal(r.status, 200);
    assert.equal(r.json().pricing, null);
  } finally { await t.done(); }
});

test('api: handoff is sanitized, never returns paths, rejects bad ids', async () => {
  const t = await boot();
  try {
    const r = await t.get(`/api/handoff/${SYN_ID}`);
    assert.equal(r.status, 200);
    const b = r.json();
    assert.match(b.raw, /<script>alert\(1\)<\/script>/);
    assert.ok(!/<script/i.test(b.html));
    assert.match(b.html, /&lt;script&gt;/);
    assert.equal(b.projectName, 'Synthetic Project');
    assert.equal(b.relPath, 'docs/handoffs/sample.md');
    assert.equal(b.activities.length, 1);
    assert.equal(b.activities[0].costBasis, 'incremental');
    assert.equal(b.attribution.confidence, 'high');
    assert.ok(!r.body.includes('secret'), 'no absolute path in body');
    assert.ok(!('absPath' in b));

    for (const bad of ['..', '..%2f..%2fetc%2fpasswd', '%2e%2e%2f', 'zz', 'ABCDEF1234', 'a1b2c3d', `${SYN_ID}%00`, `${SYN_ID}.md`, 'a'.repeat(65), 'C%3A%5Cwindows', '']) {
      const x = await t.get(`/api/handoff/${bad}`);
      assert.ok([400, 404].includes(x.status), `${bad} -> ${x.status}`);
      assert.ok(!/secret|passwd|windows/.test(x.body.replace(/"error":"[^"]*"/, '')) );
    }
    // well-formed but unknown id -> 404 generic, engine error text (with a path) is not leaked
    const unknown = await t.get('/api/handoff/00000000deadbeef');
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.json(), { error: 'not found' });
  } finally { await t.done(); }
});

test('api: engine failure while reading a handoff body does not leak details', async () => {
  const t = await boot({ engine: { readHandoffBody: async () => { throw new Error('ENOENT C:\\secret\\abs\\sample.md'); } } });
  try {
    const r = await t.get(`/api/handoff/${SYN_ID}`);
    assert.equal(r.status, 404);
    assert.ok(!r.body.includes('secret'));
  } finally { await t.done(); }
});

test('api: internal errors are generic (no stack, no paths)', async () => {
  const t = await boot({ queries: { queryUsage: () => { throw new Error('boom at C:\\secret\\abs\\x.mjs:12'); } } });
  try {
    const r = await t.get('/api/usage');
    assert.equal(r.status, 500);
    assert.deepEqual(r.json(), { error: 'internal error' });
    const r2 = await t.get('/api/projects');
    assert.equal(r2.status, 200);
  } finally { await t.done(); }
});

test('api: refresh/rebuild require header + cookie, do not await the work', async () => {
  const t = await boot();
  try {
    assert.equal((await t.post('/api/refresh')).status, 403, 'no CSRF header');
    assert.equal((await t.post('/api/rebuild')).status, 403);
    assert.equal((await t.post('/api/refresh', { headers: CSRF, auth: false })).status, 401, 'no cookie');
    assert.equal((await t.post('/api/refresh', { headers: { 'X-ProjectPulse': '0' } })).status, 403);
    assert.equal(t.calls.refresh + t.calls.rebuild, 0);

    // refresh() never resolves in the fake: the request must still return
    const r = await t.post('/api/refresh', { headers: CSRF });
    assert.equal(r.status, 202);
    assert.equal(r.json().cache, 'fresh');
    assert.equal(t.calls.refresh, 1);
    const r2 = await t.post('/api/rebuild', { headers: { ...CSRF, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r2.status, 202);
    assert.equal(t.calls.rebuild, 1);
    // refresh already running (fake flips state) -> not started again
    await t.post('/api/refresh', { headers: CSRF });
    assert.equal(t.calls.refresh, 1);

    assert.equal((await t.post('/api/rebuild', { headers: { ...CSRF, 'Content-Type': 'text/plain' }, body: 'x' })).status, 415);
    assert.equal((await t.post('/api/rebuild', { headers: { ...CSRF, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=b' })).status, 415);
    assert.equal((await t.post('/api/rebuild', { headers: CSRF, body: 'x' })).status, 415);
    assert.equal((await t.post('/api/rebuild', { headers: { ...CSRF, 'Content-Type': 'application/json' }, body: 'x'.repeat(70_000) })).status, 413);
    assert.equal(t.calls.rebuild, 1);
  } finally { await t.done(); }
});

test('api: cross-origin POST is rejected even with header and cookie', async () => {
  const t = await boot();
  try {
    const r = await t.post('/api/refresh', { headers: { ...CSRF, Origin: 'http://evil.com' } });
    assert.equal(r.status, 403);
    assert.equal(t.calls.refresh, 0);
  } finally { await t.done(); }
});

test('api: 404 for unknown routes, 405 for wrong methods, 414 for huge URL', async () => {
  const t = await boot();
  try {
    for (const p of ['/api', '/api/', '/api/nope', '/api/handoff', '/api/handoff/a/b', '/api/projects/x']) {
      const r = await t.get(p);
      assert.ok([404, 400].includes(r.status), `${p} ${r.status}`);
      assert.match(r.headers['content-type'] ?? '', /json/);
    }
    for (const [m, p] of [['POST', '/api/projects'], ['POST', '/api/status'], ['PUT', '/api/usage'], ['DELETE', '/api/stats'], ['GET', '/api/refresh'], ['GET', '/api/rebuild'], ['PATCH', `/api/handoff/${SYN_ID}`], ['POST', '/api/health']]) {
      const r = await t.req(p, { method: m, headers: { ...t.cookie, ...CSRF } });
      assert.equal(r.status, 405, `${m} ${p}`);
      assert.ok(r.headers.allow);
    }
    const long = await t.get(`/api/projects?q=${'a'.repeat(5000)}`);
    assert.equal(long.status, 414);
    assert.equal((await t.req('/api/projects', { headers: {} })).status, 401);
  } finally { await t.done(); }
});

test('api: no engine injected -> data routes 503 but health still works', async () => {
  const { startServer } = await import('../../src/server/server.mjs');
  const { tmp, request } = await import('./helpers.mjs');
  const dir = await tmp();
  const s = await startServer({ dataDir: dir, uiDir: dir, doctorFn: async () => ({}) });
  try {
    const r = await request(s.port, `/?t=${s.token}`);
    const c = { Cookie: r.headers['set-cookie'][0].split(';')[0] };
    assert.equal((await request(s.port, '/api/health', { headers: c })).status, 200);
    assert.equal((await request(s.port, '/api/projects', { headers: c })).status, 503);
  } finally { await s.close(); }
});
