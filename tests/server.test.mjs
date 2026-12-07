import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server/server.mjs';
import { doctor, satisfiesCaret } from '../src/doctor.mjs';

const tmp = () => mkdtemp(join(tmpdir(), 'pp-test-'));
// fetch cannot override Host; use raw http.request.
const req = (port, path, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path, headers }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: b }));
  }).on('error', reject);
});

test('server: security and routes', async () => {
  const dir = await tmp();
  const ui = await tmp();
  await writeFile(join(ui, 'index.html'), '<!doctype html><title>t</title><a href="#/projects">projects</a> <a href="#/usage">usage</a> <a href="#/stats">stats</a>');
  const s = await startServer({ dataDir: dir, uiDir: ui });
  try {
    assert.equal(s.server.address().address, '127.0.0.1');
    const info = JSON.parse(await readFile(join(dir, 'server.json'), 'utf8'));
    assert.deepEqual([info.port, info.token, info.pid], [s.port, s.token, process.pid]);

    assert.equal((await req(s.port, '/', { Host: 'evil.com' })).status, 421);
    assert.equal((await req(s.port, '/', { Origin: 'http://evil.com' })).status, 403);
    assert.equal((await req(s.port, '/')).status, 401);
    assert.equal((await req(s.port, '/?t=errado')).status, 401);

    const r = await req(s.port, `/?t=${s.token}`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/');
    const cookie = r.headers['set-cookie'][0];
    assert.match(cookie, /pp_token=.*HttpOnly.*SameSite=Strict.*Path=\//);
    const c = { Cookie: cookie.split(';')[0] };

    const home = await req(s.port, '/', c);
    assert.equal(home.status, 200);
    assert.match(home.body, /#\/projects.*#\/usage.*#\/stats/s);
    assert.match(home.headers['content-security-policy'], /^default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
    assert.equal(home.headers['x-content-type-options'], 'nosniff');
    assert.equal(home.headers['referrer-policy'], 'no-referrer');
    assert.equal(home.headers['access-control-allow-origin'], undefined);

    const h = JSON.parse((await req(s.port, '/api/health', { ...c, Host: `localhost:${s.port}` })).body);
    assert.equal(h.ok, true);
    assert.equal(h.pid, process.pid);
    assert.ok(h.doctor.autoHandoff);
    assert.equal((await req(s.port, '/nothing', c)).status, 404);
  } finally { await s.close(); await rm(ui, { recursive: true, force: true }); }
  await assert.rejects(access(join(dir, 'server.json')));
  await rm(dir, { recursive: true, force: true });
});

test('server: shuts down when idle', async () => {
  const dir = await tmp();
  const s = await startServer({ dataDir: dir, idleMinutes: 0.01 }); // 600 ms
  await Promise.race([s.closed, new Promise((_, j) => setTimeout(() => j(new Error('did not shut down')), 5000))]);
  await assert.rejects(access(join(dir, 'server.json')));
  await rm(dir, { recursive: true, force: true });
});

test('semver caret ^0.1.0', () => {
  for (const [v, ok] of [['0.1.0', true], ['0.1.9', true], ['0.2.0', false], ['0.0.9', false], ['1.0.0', false], ['0.1.0-beta', false]])
    assert.equal(satisfiesCaret(v), ok, v);
});

async function fixture(plugins, enabled) {
  const dir = await tmp();
  await mkdir(join(dir, 'plugins'));
  await writeFile(join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: enabled }));
  return dir;
}
const noCli = async () => { throw new Error('no claude'); };
const ID = 'auto-handoff@auto-handoff';
const inst = (version) => ({ [ID]: [{ scope: 'user', version, installPath: '/x' }] });

test('doctor via files: ok, missing, disabled, version_mismatch, unknown', async () => {
  const cases = [
    [inst('0.1.2'), { [ID]: true }, 'ok'],
    [{}, {}, 'missing'],
    [inst('0.1.2'), { [ID]: false }, 'disabled'],
    [inst('0.3.0'), { [ID]: true }, 'version_mismatch'],
  ];
  for (const [p, e, state] of cases) {
    const dir = await fixture(p, e);
    const d = await doctor({ configDir: dir, runCli: noCli });
    assert.equal(d.autoHandoff.state, state);
    assert.equal(d.autoHandoff.source, 'file');
    await rm(dir, { recursive: true, force: true });
  }
  const empty = await tmp();
  assert.equal((await doctor({ configDir: empty, runCli: noCli })).autoHandoff.state, 'unknown');
  await rm(empty, { recursive: true, force: true });
});

test('doctor via CLI', async () => {
  const run = (list) => async () => JSON.stringify(list);
  const d = await doctor({ runCli: run([{ id: ID, version: '0.1.0', enabled: true, installPath: '/p' }]) });
  assert.equal(d.autoHandoff.state, 'ok');
  assert.equal(d.autoHandoff.source, 'cli');
  assert.equal((await doctor({ runCli: run([{ id: ID, version: '0.1.0', enabled: false }]) })).autoHandoff.state, 'disabled');
  assert.equal((await doctor({ runCli: run([]) })).autoHandoff.state, 'missing');
  assert.equal(d.node.ok, true);
});
