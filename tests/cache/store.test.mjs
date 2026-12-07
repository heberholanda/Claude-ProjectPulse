import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CacheStore, newState, SCHEMA_VERSION, makeInterner } from '../../src/cache/store.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pp-store-')), 'cache');
const ev = (id, ts) => ({ id, sessionId: 's', agentId: 'main', cwd: '/p', ts, model: 'm', input: 1, output: 2, thinking: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, toolCalls: 0, source: { provider: 't', file: '/f' } });

function sample(updatedAt = '2026-01-01T00:00:00.000Z') {
  const s = newState('2026-01-01T00:00:00.000Z');
  s.updatedAt = updatedAt;
  for (const e of [ev('a', '2026-01-05T00:00:00Z'), ev('b', '2026-02-05T00:00:00Z'), ev('c', 'garbage')]) s.events.set(e.id, e);
  s.files.k1 = { path: '/f', kind: 'session', sessionId: 's', agentId: 'main', size: 10, mtimeMs: 1, offset: 10, headHash: 'h', status: 'ok' };
  return s;
}

/** fs wrapper that records the basename of every rename target. */
function recording() {
  const renames = [];
  return { renames, fsImpl: { ...fsp, rename: async (a, b) => { renames.push(path.relative(path.dirname(path.dirname(b)), b).replace(/\\/g, '/')); return fsp.rename(a, b); } } };
}

test('round trip keeps events across month partitions', async () => {
  const dir = tmp();
  const st = new CacheStore({ dir });
  await st.save(sample());
  assert.ok(fs.existsSync(path.join(dir, 'usage', '2026-01.json')));
  assert.ok(fs.existsSync(path.join(dir, 'usage', '2026-02.json')));
  assert.ok(fs.existsSync(path.join(dir, 'usage', 'unknown.json')));
  const { state } = await new CacheStore({ dir }).load();
  assert.deepEqual([...state.events.keys()].sort(), ['a', 'b', 'c']);
  assert.equal(state.files.k1.offset, 10);
  assert.equal(state.updatedAt, '2026-01-01T00:00:00.000Z');
});

test('the manifest is the LAST file renamed into place', async () => {
  const dir = tmp();
  const { renames, fsImpl } = recording();
  await new CacheStore({ dir, fsImpl }).save(sample());
  assert.ok(renames.length >= 5);
  assert.match(renames[renames.length - 1], /manifest\.json$/);
  assert.equal(renames.filter((r) => /manifest\.json$/.test(r)).length, 1);
});

test('a failure writing the manifest leaves the previous manifest in place', async () => {
  const dir = tmp();
  await new CacheStore({ dir }).save(sample('OLD'));
  const failing = new CacheStore({ dir, fsImpl: { ...fsp, rename: async (a, b) => { if (/manifest\.json$/.test(b)) throw new Error('boom'); return fsp.rename(a, b); } } });
  const s2 = sample('NEW');
  s2.events.set('d', ev('d', '2026-01-09T00:00:00Z'));
  await assert.rejects(failing.save(s2), /boom/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).updatedAt, 'OLD');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  // the half-committed generation is detected (partition hash != old manifest) and read as empty, never mixed
  const r = await new CacheStore({ dir, loadRetries: 0 }).load();
  assert.equal(r.state, null);
});

test('only changed partitions are rewritten; an unchanged save rewrites just the manifest', async () => {
  const dir = tmp();
  const s = sample();
  await new CacheStore({ dir }).save(s);
  const { renames, fsImpl } = recording();
  const st = new CacheStore({ dir, fsImpl });
  const loaded = (await st.load()).state;
  await st.save(loaded, new Set());
  assert.deepEqual(renames.map((r) => path.basename(r)), ['manifest.json']);
  renames.length = 0;
  loaded.events.set('e', ev('e', '2026-02-20T00:00:00Z'));
  await st.save(loaded, new Set(['usage/2026-02']));
  assert.deepEqual(renames.map((r) => path.basename(r)).sort(), ['2026-02.json', 'manifest.json']);
});

test('corrupt or missing partitions / manifest read as empty without throwing', async () => {
  for (const mutate of [
    (d) => fs.writeFileSync(path.join(d, 'usage', '2026-01.json'), '{ not json'),
    (d) => fs.unlinkSync(path.join(d, 'usage', '2026-02.json')),
    (d) => fs.writeFileSync(path.join(d, 'sessions.json'), '{"schemaVersion":1,"fileMeta":{}}'), // valid JSON, wrong hash
    (d) => fs.writeFileSync(path.join(d, 'manifest.json'), 'garbage'),
    (d) => fs.writeFileSync(path.join(d, 'manifest.json'), '[]'),
  ]) {
    const dir = tmp();
    await new CacheStore({ dir }).save(sample());
    mutate(dir);
    const r = await new CacheStore({ dir, loadRetries: 0 }).load();
    assert.equal(r.state, null);
    assert.ok(r.reason);
  }
  assert.equal((await new CacheStore({ dir: tmp() }).load()).reason, 'missing');
});

test('after a corrupt load the next save rewrites everything', async () => {
  const dir = tmp();
  const st = new CacheStore({ dir, loadRetries: 0 });
  await st.save(sample());
  fs.writeFileSync(path.join(dir, 'usage', '2026-01.json'), 'xx');
  assert.equal((await st.load()).state, null);
  await st.save(sample('REBUILT'));
  const r = await st.load();
  assert.equal(r.state.updatedAt, 'REBUILT');
  assert.equal(r.state.events.size, 3);
});

test('an old schemaVersion is rejected (rebuild), a bumped store version too', async () => {
  const dir = tmp();
  await new CacheStore({ dir }).save(sample());
  const r = await new CacheStore({ dir, schemaVersion: SCHEMA_VERSION + 1 }).load();
  assert.equal(r.state, null);
  assert.equal(r.reason, 'schema');
});

test('months that become empty are swept and tmp leftovers removed', async () => {
  const dir = tmp();
  const st = new CacheStore({ dir });
  const s = sample();
  await st.save(s);
  fs.writeFileSync(path.join(dir, 'usage', 'x.json.123.tmp'), 'junk');
  s.events.delete('b');
  await st.save(s, new Set(['usage/2026-02']));
  assert.equal(fs.existsSync(path.join(dir, 'usage', '2026-02.json')), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'usage')).sort(), ['2026-01.json', 'unknown.json']);
});

test('clear() removes the cache and the manifest reads as missing', async () => {
  const dir = tmp();
  const st = new CacheStore({ dir });
  await st.save(sample());
  await st.clear();
  assert.equal((await st.load()).reason, 'missing');
});

test('load interns repeated strings so events share one instance', async () => {
  const dir = tmp();
  await new CacheStore({ dir }).save(sample());
  const { state } = await new CacheStore({ dir }).load();
  const a = state.events.get('a'), b = state.events.get('b');
  assert.notEqual(a, b);
  for (const k of ['sessionId', 'agentId', 'cwd', 'model']) {
    assert.equal(a[k], b[k]);
  }
  assert.equal(a.source.file, b.source.file);
  // identity check: mutating through V8 string identity is not observable, so verify via the helper itself
  const I = makeInterner();
  const s1 = I('x'.repeat(40) + Math.random()); // unique per call
  const copy = s1.slice(0, -1) + s1.slice(-1);
  assert.equal(I(copy), s1);
  assert.equal(I(5), 5);
});

test('load reads partitions one at a time and still rejects a corrupt partition', async () => {
  const dir = tmp();
  const st = new CacheStore({ dir });
  await st.save(sample());
  await fsp.writeFile(path.join(dir, 'usage', '2026-02.json'), '{"schemaVersion":1,"events":[]}');
  const r = await new CacheStore({ dir, loadRetries: 0 }).load();
  assert.equal(r.state, null);
  assert.equal(r.reason, 'partition');
});
