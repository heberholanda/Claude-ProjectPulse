import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { boot, tmp } from './helpers.mjs';

test('static: serves allowlisted files with correct types and headers', async () => {
  const t = await boot();
  try {
    await writeFile(join(t.ui, 'a.css'), 'body{}');
    await writeFile(join(t.ui, 'i.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await writeFile(join(t.ui, 'd.json'), '{}');
    const cases = [['/', 'text/html; charset=utf-8'], ['/index.html', 'text/html; charset=utf-8'], ['/app.js', 'text/javascript; charset=utf-8'], ['/a.css', 'text/css; charset=utf-8'],
      ['/i.svg', 'image/svg+xml'], ['/d.json', 'application/json; charset=utf-8'], ['/views/a.js', 'text/javascript; charset=utf-8']];
    for (const [p, type] of cases) {
      const r = await t.get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers['content-type'], type, p);
      assert.equal(r.headers['cache-control'], 'no-cache');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    }
    const head = await t.req('/app.js', { method: 'HEAD', headers: t.cookie });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], '9');
    const post = await t.req('/app.js', { method: 'POST', headers: t.cookie });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET, HEAD');
  } finally { await t.done(); }
});

test('static: extension allowlist, dotfiles, directories and traversal are blocked', async () => {
  const t = await boot();
  try {
    await writeFile(join(t.ui, 'x.txt'), 'no');
    await writeFile(join(t.ui, 'x.mjs'), 'no');
    await writeFile(join(t.ui, '.secret.json'), '{}');
    await writeFile(join(t.dir, 'outside.json'), '{"secret":1}');
    for (const p of ['/x.txt', '/x.mjs', '/.secret.json', '/views', '/views/', '/missing.js', '/%2e%2e/outside.json', '/..%2foutside.json', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/views/..%2f..%2foutside.json', '/..%5coutside.json', '/views%5c..%5c..%5coutside.json', '/app.js%00.txt', '/app.js%00', '/%00', '/%zz', '//app.js', '/app.js::$DATA']) {
      const r = await t.get(p);
      assert.ok([404, 400].includes(r.status), `${p} -> ${r.status}`);
      assert.ok(!r.body.includes('secret'), p);
    }
    const raw = await t.req('/../outside.json', { headers: t.cookie });
    assert.equal(raw.status, 404); // WHATWG URL normalises, still never leaves uiDir
  } finally { await t.done(); }
});

test('static: symlink escape is blocked', async (ctx) => {
  const t = await boot();
  try {
    const outside = await tmp();
    await writeFile(join(outside, 'leak.js'), 'LEAK');
    try { await symlink(outside, join(t.ui, 'link'), 'junction'); } catch { ctx.skip('symlinks unavailable'); return; }
    await symlink(join(outside, 'leak.js'), join(t.ui, 'leakfile.js')).catch(() => {});
    for (const p of ['/link/leak.js', '/leakfile.js']) {
      const r = await t.get(p);
      assert.equal(r.status, 404, p);
      assert.ok(!r.body.includes('LEAK'));
    }
    await rm(outside, { recursive: true, force: true });
  } finally { await t.done(); }
});

test('static: requires the session cookie', async () => {
  const t = await boot();
  try { assert.equal((await t.req('/app.js')).status, 401); } finally { await t.done(); }
});
