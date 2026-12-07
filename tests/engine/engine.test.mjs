import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Engine } from '../../src/engine/engine.mjs';
import { reconcileDataset, buildDataset } from '../../src/engine/dataset.mjs';
import { ClaudeJsonlProvider } from '../../src/providers/session/claude-jsonl-provider.mjs';
import { makeEnv, makeEngine, line, spyProvider, writeLines, append, writeHandoff, sleep } from './helpers.mjs';

/** Runs `fn` with a fresh environment and always cleans up. */
const withEnv = (name, fn) => test(name, async () => {
  const env = makeEnv();
  try { await fn(env); } finally { env.cleanup(); }
});

const T = (min) => new Date(Date.parse('2026-01-10T10:00:00Z') + min * 60_000).toISOString();

withEnv('first refresh builds a dataset; unknown model stays null cost, known model is priced', async (env) => {
  writeLines(env.sessionFile('s1'), [
    line(env, { id: 'm1', ts: T(0), sessionId: 's1', usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }),
    line(env, { id: 'm2', ts: T(1), sessionId: 's1', model: 'claude-test-1' }),
  ]);
  const e = makeEngine(env);
  assert.equal(e.status().cache, 'empty');
  assert.equal((await e.refresh()).status, 'ok');
  const ds = await e.getDataset();
  assert.equal(ds.events.length, 2);
  const [m1, m2] = ds.events;
  assert.equal(m1.costState, 'ok');
  assert.equal(m1.costUsd, 4); // 1M input tokens at the Opus 5.5 input price
  assert.equal(m2.costUsd, null);
  assert.equal(m2.costState, 'unknown_price');
  assert.equal(ds.unassigned.unpricedRequests, 1);
  assert.equal(ds.sessions.length, 1);
  assert.equal(ds.projects.length, 1);
  assert.equal(ds.projects[0].kind, 'repo');
  assert.equal(m1.agentRole, 'main');
  assert.equal(m1.agentId, 'main:s1');
  assert.equal(e.status().records.events, 2);
  assert.equal(e.status().cache, 'fresh');
});

withEnv('TTL: fresh -> stale with an injected clock, ensureFresh refreshes only when expired', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  let t = Date.parse('2026-06-01T00:00:00Z');
  const e = makeEngine(env, { now: () => t, ttlSeconds: 60 });
  assert.equal(e.status().cache, 'empty');
  await e.ensureFresh(); // empty => refresh
  assert.equal(e.status().cache, 'fresh');
  const first = e.status().updatedAt;
  t += 59_000;
  assert.equal(e.status().cache, 'fresh');
  await e.ensureFresh();
  assert.equal(e.status().updatedAt, first); // not expired: no refresh
  t += 2_000;
  assert.equal(e.status().cache, 'stale');
  await e.ensureFresh();
  assert.equal(e.status().cache, 'fresh');
  assert.notEqual(e.status().updatedAt, first);
});

withEnv('ttlSeconds is configurable', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  let t = Date.parse('2026-06-01T00:00:00Z');
  const e = makeEngine(env, { now: () => t, ttlSeconds: 5 });
  await e.refresh();
  t += 6_000;
  assert.equal(e.status().cache, 'stale');
  assert.equal(e.status().ttlSeconds, 5);
});

withEnv('two engines on one dataDir produce ONE refresher (ensureFresh)', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  const p1 = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }), { scanDelayMs: 150 });
  const p2 = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }), { scanDelayMs: 150 });
  const e1 = makeEngine(env, { sessionProvider: p1 });
  const e2 = makeEngine(env, { sessionProvider: p2 });
  await Promise.all([e1.ensureFresh(), e2.ensureFresh()]);
  assert.equal(p1.calls.listFiles + p2.calls.listFiles, 1);
  assert.equal(p1.calls.scan + p2.calls.scan, 1);
  // the loser serves the winner's cache
  assert.equal((await e1.getDataset()).events.length, 1);
  assert.equal((await e2.getDataset()).events.length, 1);
  assert.equal(fs.existsSync(path.join(env.dataDir, 'cache', 'lock')), false);
});

withEnv('explicit refresh() on two engines: the second waits, then reuses the peer result', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  const p1 = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }), { scanDelayMs: 100 });
  const p2 = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }), { scanDelayMs: 100 });
  const e1 = makeEngine(env, { sessionProvider: p1 });
  const e2 = makeEngine(env, { sessionProvider: p2 });
  const [r1, r2] = await Promise.all([e1.refresh(), e2.refresh()]);
  assert.equal(p1.calls.listFiles + p2.calls.listFiles, 1);
  assert.deepEqual([r1.status, r2.status].sort(), ['ok', 'skipped']);
});

withEnv('a stale lock (dead pid) is taken over by a refresh', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString());
  fs.mkdirSync(path.join(env.dataDir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(env.dataDir, 'cache', 'lock'), JSON.stringify({ pid: dead, token: 'dead', startedAt: Date.now(), heartbeat: Date.now() }));
  const e = makeEngine(env);
  assert.notEqual(e.status().cache, 'refreshing'); // a dead owner does not count as refreshing
  assert.equal((await e.refresh()).status, 'ok');
  assert.equal((await e.getDataset()).events.length, 1);
});

withEnv('a live lock held by someone else shows as refreshing and blocks ensureFresh', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  fs.mkdirSync(path.join(env.dataDir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(env.dataDir, 'cache', 'lock'), JSON.stringify({ pid: process.pid, token: 'peer', startedAt: Date.now(), heartbeat: Date.now() }));
  const p = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }));
  const e = new Engine({ configDir: env.configDir, dataDir: env.dataDir, sessionProvider: p });
  assert.equal(e.status().cache, 'refreshing');
  await e.ensureFresh();
  assert.equal(p.calls.listFiles, 0);
});

withEnv('incremental refresh reads only the appended bytes', async (env) => {
  const f = env.sessionFile('s1');
  writeLines(f, [line(env, { id: 'm1', ts: T(0), sessionId: 's1' }), line(env, { id: 'm2', ts: T(1), sessionId: 's1' })]);
  writeLines(env.sessionFile('s2'), [line(env, { id: 'm9', ts: T(2), sessionId: 's2' })]);
  const e = makeEngine(env);
  await e.refresh();
  const total = fs.statSync(f).size + fs.statSync(env.sessionFile('s2')).size;
  assert.equal(e.lastRun.bytesRead, total);
  assert.equal(e.lastRun.newEvents, 3);

  await e.refresh(); // nothing changed
  assert.equal(e.lastRun.bytesRead, 0);
  assert.equal(e.lastRun.filesUnchanged, 2);

  const extra = line(env, { id: 'm3', ts: T(3), sessionId: 's1' }) + '\n';
  append(f, extra);
  await e.refresh();
  assert.equal(e.lastRun.bytesRead, Buffer.byteLength(extra));
  assert.equal(e.lastRun.filesScanned, 1);
  assert.equal(e.lastRun.filesUnchanged, 1);
  assert.equal(e.lastRun.newEvents, 1);
  assert.equal((await e.getDataset()).events.length, 4);
});

withEnv('incremental refresh rewrites only the changed partitions', async (env) => {
  const f = env.sessionFile('s1');
  writeLines(f, [line(env, { id: 'm1', ts: '2026-01-10T10:00:00Z', sessionId: 's1' }), line(env, { id: 'm2', ts: '2026-02-10T10:00:00Z', sessionId: 's1' })]);
  const e = makeEngine(env);
  await e.refresh();
  const jan = path.join(env.dataDir, 'cache', 'usage', '2026-01.json');
  const feb = path.join(env.dataDir, 'cache', 'usage', '2026-02.json');
  const before = { jan: fs.statSync(jan).mtimeMs, feb: fs.statSync(feb).mtimeMs };
  await sleep(30);
  append(f, line(env, { id: 'm3', ts: '2026-02-11T10:00:00Z', sessionId: 's1' }) + '\n');
  await e.refresh();
  assert.equal(fs.statSync(jan).mtimeMs, before.jan);
  assert.ok(fs.statSync(feb).mtimeMs > before.feb);
});

withEnv('partial last line is not consumed until completed', async (env) => {
  const f = env.sessionFile('s1');
  const l1 = line(env, { id: 'm1', ts: T(0), sessionId: 's1' });
  const l2 = line(env, { id: 'm2', ts: T(1), sessionId: 's1' });
  fs.writeFileSync(f, l1 + '\n' + l2.slice(0, 40));
  const e = makeEngine(env);
  await e.refresh();
  assert.deepEqual((await e.getDataset()).events.map((x) => x.id), ['m1']);
  append(f, l2.slice(40) + '\n');
  await e.refresh();
  assert.deepEqual((await e.getDataset()).events.map((x) => x.id), ['m1', 'm2']);
  assert.equal((await e.getDataset()).errors.length, 0);
});

withEnv('truncated file: its events are dropped and the file is rescanned from 0; compactions are not double counted', async (env) => {
  const f = env.sessionFile('s1');
  const compact = JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: 's1', timestamp: T(2) });
  writeLines(f, [line(env, { id: 'a', ts: T(0), sessionId: 's1' }), line(env, { id: 'b', ts: T(1), sessionId: 's1' }), compact, line(env, { id: 'c', ts: T(3), sessionId: 's1' })]);
  const e = makeEngine(env);
  await e.refresh();
  assert.equal((await e.getDataset()).sessionMeta.s1.compactions, 1);
  writeLines(f, [line(env, { id: 'a', ts: T(0), sessionId: 's1' }), compact]); // shorter, same head
  await e.refresh();
  const ds = await e.getDataset();
  assert.equal(e.lastRun.filesTruncated, 1);
  assert.deepEqual(ds.events.map((x) => x.id), ['a']);
  assert.equal(ds.sessionMeta.s1.compactions, 1);
});

withEnv('replaced file (same path, different content) is reprocessed', async (env) => {
  const f = env.sessionFile('s1');
  writeLines(f, [line(env, { id: 'old1', ts: T(0), sessionId: 's1' })]);
  const e = makeEngine(env);
  await e.refresh();
  writeLines(f, [line(env, { id: 'new1', ts: T(0), sessionId: 's1' }), line(env, { id: 'new2', ts: T(1), sessionId: 's1' }), line(env, { id: 'new3', ts: T(2), sessionId: 's1' })]);
  await e.refresh();
  assert.equal(e.lastRun.filesTruncated, 1);
  assert.deepEqual((await e.getDataset()).events.map((x) => x.id), ['new1', 'new2', 'new3']);
});

withEnv('deleted file keeps its history (keepMissing) and is flagged missing', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  writeLines(env.sessionFile('s2'), [line(env, { id: 'm2', ts: T(1), sessionId: 's2' })]);
  const e = makeEngine(env);
  await e.refresh();
  fs.unlinkSync(env.sessionFile('s1'));
  await e.refresh();
  assert.equal(e.lastRun.filesMissing, 1);
  assert.deepEqual((await e.getDataset()).events.map((x) => x.id), ['m1', 'm2']);
  const manifest = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'cache', 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.values(manifest.files).map((x) => x.status).sort(), ['missing', 'ok']);
  // survives a new process too
  const e2 = makeEngine(env);
  assert.deepEqual((await e2.getDataset()).events.map((x) => x.id), ['m1', 'm2']);
});

withEnv('deleted file with keepMissing=false is forgotten', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  writeLines(env.sessionFile('s2'), [line(env, { id: 'm2', ts: T(1), sessionId: 's2' })]);
  const e = makeEngine(env, { keepMissing: false });
  await e.refresh();
  fs.unlinkSync(env.sessionFile('s1'));
  await e.refresh();
  const ds = await e.getDataset();
  assert.deepEqual(ds.events.map((x) => x.id), ['m2']);
  assert.deepEqual(ds.sessions.map((x) => x.id), ['s2']);
});

withEnv('global dedup across files: first wins, alsoSeenIn recorded; subagent role resolved', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'dup', ts: T(0), sessionId: 's1' })]);
  writeLines(env.subagentFile('s1', 'ab'), [line(env, { id: 'dup', ts: T(0), sessionId: 's1' }), line(env, { id: 'only-sub', ts: T(1), sessionId: 's1' })]);
  const e = makeEngine(env);
  await e.refresh();
  const ds = await e.getDataset();
  assert.equal(ds.events.length, 2);
  const dup = ds.events.find((x) => x.id === 'dup');
  assert.equal(dup.alsoSeenIn.length, 1);
  assert.equal(ds.events.find((x) => x.id === 'only-sub').agentRole, 'subagent');
  assert.deepEqual(ds.agents.map((a) => a.role).sort(), ['main', 'subagent']);
  assert.equal(ds.sessions.length, 1);
  assert.equal(ds.sessions[0].files.length, 2);
});

withEnv('pricing change recomputes costs WITHOUT rescanning the JSONL', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1', usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })]);
  const spy = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }));
  const override = path.join(env.dataDir, 'pricing.override.json');
  const e = makeEngine(env, { sessionProvider: spy, pricingOverridePath: override });
  await e.refresh();
  const ds1 = await e.getDataset();
  assert.equal(ds1.events[0].costUsd, 4);
  const scans = spy.calls.scan, lists = spy.calls.listFiles;
  fs.writeFileSync(override, JSON.stringify({ models: [{ match: 'claude-opus-5-5', matchType: 'prefix', price: { input: 10, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, provenance: 'test override' }] }));
  const ds2 = await e.getDataset();
  assert.equal(ds2.events[0].costUsd, 10);
  assert.notEqual(ds2.pricingVersion, ds1.pricingVersion);
  assert.equal(spy.calls.scan, scans);
  assert.equal(spy.calls.listFiles, lists);
  // and a brand-new engine on the same cache sees the new price with no scan at all
  const spy2 = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }));
  const e2 = makeEngine(env, { sessionProvider: spy2, pricingOverridePath: override });
  assert.equal((await e2.getDataset()).events[0].costUsd, 10);
  assert.equal(spy2.calls.scan, 0);
});

withEnv('getDataset / status are read-only: nothing is written on read interactions', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  await makeEngine(env).refresh();
  const snap = () => fs.readdirSync(path.join(env.dataDir, 'cache'), { recursive: true }).map((f) => { const p = path.join(env.dataDir, 'cache', f); return fs.statSync(p).isFile() ? `${f}:${fs.statSync(p).mtimeMs}:${fs.statSync(p).size}` : f; }).sort();
  const e = makeEngine(env);
  const before = snap();
  await sleep(20);
  e.status(); await e.getDataset(); await e.getDataset(); e.status();
  assert.deepEqual(snap(), before);
});

withEnv('handoffs: discovered per project root, evidence gives high confidence, attributed + unassigned == total', async (env) => {
  const hdir = path.join(env.projDir, 'docs', 'handoffs');
  writeHandoff(hdir, '2026-01-10-1200-first.md');
  const h1Ts = new Date(2026, 0, 10, 12, 0).toISOString(); // file names are local time
  const at = (min) => new Date(Date.parse(h1Ts) + min * 60_000).toISOString();
  const writeCall = [{ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: path.join(hdir, '2026-01-10-1200-first.md').replace(/\\/g, '/') } }];
  writeLines(env.sessionFile('s1'), [
    line(env, { id: 'a', ts: at(-30), sessionId: 's1' }),
    line(env, { id: 'b', ts: at(-5), sessionId: 's1' }),
    line(env, { id: 'c', ts: at(0), sessionId: 's1', content: writeCall }),
    line(env, { id: 'd', ts: at(20), sessionId: 's1', model: 'claude-test-1' }), // after the handoff, unknown price
  ]);
  const e = makeEngine(env);
  await e.refresh();
  const ds = await e.getDataset();
  assert.equal(ds.handoffs.length, 1);
  assert.equal(ds.handoffs[0].projectId, ds.projects[0].id);
  assert.ok(ds.activities.length > 0);
  assert.ok(ds.activities.every((a) => a.projectId === ds.projects[0].id));
  const att = ds.attributions[0];
  assert.equal(att.confidence, 'high');
  assert.equal(att.usage.requests, 3);
  assert.equal(ds.unassigned.requests, 1);
  assert.equal(ds.unassigned.unpricedRequests, 1);
  const rec = reconcileDataset(ds);
  assert.ok(rec.ok, JSON.stringify(rec));
  assert.equal(att.usage.requests + ds.unassigned.requests, ds.events.length);
  const sum = (k) => att.usage[k] + ds.unassigned[k];
  assert.equal(sum('output'), ds.events.reduce((n, x) => n + x.output, 0));
});

withEnv('handoff files are re-read only when mtime/size change; readHandoffBody is path-safe', async (env) => {
  const hdir = path.join(env.projDir, 'docs', 'handoffs');
  writeHandoff(hdir, '2026-01-10-1200-first.md');
  writeLines(env.sessionFile('s1'), [line(env, { id: 'a', ts: T(0), sessionId: 's1' })]);
  const mem = new (await import('../../src/providers/memory/auto-handoff-adapter.mjs')).AutoHandoffProvider();
  let scans = 0;
  const origScan = mem.scan.bind(mem);
  mem.scan = async (r) => { scans++; return origScan(r); };
  const e = makeEngine(env, { memoryProvider: mem });
  await e.refresh();
  assert.equal(scans, 1);
  await e.refresh();
  assert.equal(scans, 1);
  assert.equal(e.lastRun.handoffRootsReused, 1);
  writeHandoff(hdir, '2026-01-10-1200-first.md', 'CHANGED AND LONGER');
  await e.refresh();
  assert.equal(scans, 2);
  const ds = await e.getDataset();
  assert.match(await e.readHandoffBody(ds.handoffs[0].id), /CHANGED AND LONGER/);
  // a fresh engine (provider never scanned this root) can still serve the body
  const e2 = makeEngine(env);
  assert.match(await e2.readHandoffBody(ds.handoffs[0].id), /Test goal/);
  for (const bad of ['../../etc/passwd', path.join(hdir, '2026-01-10-1200-first.md'), '', 'nope']) {
    await assert.rejects(e2.readHandoffBody(bad));
  }
});

withEnv('system-kind projects are kept but flagged and their handoffs are never scanned', async (env) => {
  const os = await import('node:os');
  const sysDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-sys-'));
  try {
    writeHandoff(path.join(sysDir, 'docs', 'handoffs'), '2026-01-10-1200-sys.md');
    writeLines(env.sessionFile('s1'), [line(env, { id: 'a', ts: T(0), sessionId: 's1', extra: { cwd: sysDir } })]);
    const e = makeEngine(env);
    await e.refresh();
    const ds = await e.getDataset();
    assert.equal(ds.projects.length, 1);
    assert.equal(ds.projects[0].kind, 'system');
    assert.equal(ds.handoffs.length, 0);
    assert.equal(ds.events.length, 1);
  } finally { fs.rmSync(sysDir, { recursive: true, force: true }); }
});

withEnv('a failed refresh preserves the previous dataset and cache, with a sanitized error', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  const spy = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }));
  const e = makeEngine(env, { sessionProvider: spy });
  await e.refresh();
  const before = structuredClone(await e.getDataset());
  const manifestBefore = fs.readFileSync(path.join(env.dataDir, 'cache', 'manifest.json'), 'utf8');
  append(env.sessionFile('s1'), line(env, { id: 'm2', ts: T(1), sessionId: 's1' }) + '\n');
  spy.state.failList = true;
  const r = await e.refresh();
  assert.equal(r.status, 'failed');
  const st = e.status();
  assert.equal(st.refresh.state, 'failed');
  assert.ok(st.refresh.error);
  assert.ok(!st.refresh.error.includes(env.configDir), st.refresh.error);
  assert.ok(!/secret content/.test(st.refresh.error), st.refresh.error);
  assert.deepEqual(await e.getDataset(), before);
  assert.equal(fs.readFileSync(path.join(env.dataDir, 'cache', 'manifest.json'), 'utf8'), manifestBefore);
  assert.equal(fs.existsSync(path.join(env.dataDir, 'cache', 'lock')), false);
  // recovers on the next run
  spy.state.failList = false;
  assert.equal((await e.refresh()).status, 'ok');
  assert.equal(e.status().refresh.state, 'idle');
  assert.equal((await e.getDataset()).events.length, 2);
});

withEnv('a failure while persisting keeps serving the previous in-memory dataset', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'm1', ts: T(0), sessionId: 's1' })]);
  let fail = false;
  const fsp = (await import('node:fs/promises')).default;
  const fsImpl = { ...fsp, rename: async (a, b) => { if (fail && /manifest\.json$/.test(b)) throw Object.assign(new Error('EIO on ' + b), { code: 'EIO' }); return fsp.rename(a, b); } };
  const e = makeEngine(env, { fsImpl });
  await e.refresh();
  const before = await e.getDataset();
  append(env.sessionFile('s1'), line(env, { id: 'm2', ts: T(1), sessionId: 's1' }) + '\n');
  fail = true;
  assert.equal((await e.refresh()).status, 'failed');
  assert.deepEqual(await e.getDataset(), before);
  fail = false;
  assert.equal((await e.refresh()).status, 'ok');
  assert.equal((await e.getDataset()).events.length, 2);
  assert.equal((await makeEngine(env).getDataset()).events.length, 2);
});

withEnv('rebuild equals a fresh refresh (deep-equal datasets)', async (env) => {
  const hdir = path.join(env.projDir, 'docs', 'handoffs');
  writeHandoff(hdir, '2026-01-10-1200-first.md');
  const call = [{ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: path.join(hdir, '2026-01-10-1200-first.md') } }];
  writeLines(env.sessionFile('s1'), [line(env, { id: 'a', ts: T(0), sessionId: 's1' }), line(env, { id: 'b', ts: T(5), sessionId: 's1', content: call })]);
  writeLines(env.subagentFile('s1', 'zz'), [line(env, { id: 'a', ts: T(0), sessionId: 's1' }), line(env, { id: 'sub', ts: T(2), sessionId: 's1', model: 'claude-test-1' })]);
  const e = makeEngine(env);
  await e.refresh();
  append(env.sessionFile('s1'), line(env, { id: 'c', ts: T(9), sessionId: 's1' }) + '\n');
  await e.refresh();
  const incremental = await e.getDataset();
  await e.rebuild();
  const rebuilt = await e.getDataset();
  const other = makeEngine({ ...env, dataDir: path.join(env.root, 'data2') });
  await other.refresh();
  const fresh = await other.getDataset();
  assert.deepEqual(rebuilt, fresh);
  assert.deepEqual(rebuilt, incremental);
  assert.equal(rebuilt.events.length, 4);
});

withEnv('a corrupt partition is recovered by a full rebuild on the next refresh', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'a', ts: '2026-01-10T10:00:00Z', sessionId: 's1' })]);
  const e = makeEngine(env);
  await e.refresh();
  const expected = await e.getDataset();
  fs.writeFileSync(path.join(env.dataDir, 'cache', 'usage', '2026-01.json'), '{ corrupt');
  const e2 = makeEngine(env);
  assert.equal((await e2.getDataset()).events.length, 0); // reads as empty, never throws
  assert.equal(e2.status().cache, 'empty');
  await e2.ensureFresh();
  assert.deepEqual(await e2.getDataset(), expected);
  assert.equal((await makeEngine(env).getDataset()).events.length, 1);
});

withEnv('a schemaVersion bump rebuilds from the transcripts', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'a', ts: '2026-01-10T10:00:00Z', sessionId: 's1' })]);
  await makeEngine(env).refresh();
  const mp = path.join(env.dataDir, 'cache', 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
  m.schemaVersion = 0;
  fs.writeFileSync(mp, JSON.stringify(m));
  const spy = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }));
  const e = makeEngine(env, { sessionProvider: spy });
  assert.equal((await e.getDataset()).events.length, 0);
  await e.ensureFresh();
  assert.equal((await e.getDataset()).events.length, 1);
  assert.equal(spy.calls.scan, 1);
  assert.equal(JSON.parse(fs.readFileSync(mp, 'utf8')).schemaVersion, 1);
});

withEnv('progress is reported (filesDone/filesTotal) through onProgress and status()', async (env) => {
  for (let i = 0; i < 5; i++) writeLines(env.sessionFile(`s${i}`), [line(env, { id: `m${i}`, ts: T(i), sessionId: `s${i}` })]);
  const seen = [];
  let midStatus = null;
  const e = makeEngine(env, { onProgress: (p) => { seen.push(p); if (p.phase === 'scan' && p.filesDone === 3) midStatus = e.status(); } });
  await e.refresh();
  assert.equal(seen.at(-1).phase, 'commit');
  assert.ok(seen.some((p) => p.phase === 'scan' && p.filesDone === 5 && p.filesTotal === 5));
  assert.equal(midStatus?.cache, 'refreshing');
  assert.equal(midStatus?.refresh.state, 'running');
  assert.equal(midStatus?.refresh.filesTotal, 5);
  assert.equal(e.status().refresh.filesDone, 5);
});

withEnv('malformed lines are counted as errors without content; later lines still parse', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'a', ts: T(0), sessionId: 's1' }), '{"type":"assistant", broken SECRET-TEXT', line(env, { id: 'b', ts: T(1), sessionId: 's1' })]);
  const e = makeEngine(env);
  await e.refresh();
  const ds = await e.getDataset();
  assert.equal(ds.events.length, 2);
  assert.equal(ds.errors.length, 1);
  assert.equal(e.status().errors, 1);
  assert.ok(!JSON.stringify(ds.errors).includes('SECRET'));
  assert.ok(!JSON.stringify(ds.errors).includes(env.root));
});

withEnv('concurrent refresh() calls on one engine coalesce', async (env) => {
  writeLines(env.sessionFile('s1'), [line(env, { id: 'a', ts: T(0), sessionId: 's1' })]);
  const spy = spyProvider(new ClaudeJsonlProvider({ configDir: env.configDir }), { scanDelayMs: 50 });
  const e = makeEngine(env, { sessionProvider: spy });
  const [a, b] = await Promise.all([e.refresh(), e.refresh(), e.ensureFresh()]);
  assert.equal(a, b);
  assert.equal(spy.calls.listFiles, 1);
});

test('engine without an explicit configDir falls back to CLAUDE_CONFIG_DIR and then ~/.claude (regression)', async () => {
  const { Engine } = await import('../../src/engine/engine.mjs');
  const env = makeEnv();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = env.configDir;
    const viaEnv = new Engine({ dataDir: env.dataDir });
    assert.equal(viaEnv.configDir, env.configDir);
    assert.notEqual((await viaEnv.refresh()).status, 'failed');
    delete process.env.CLAUDE_CONFIG_DIR;
    const viaHome = new Engine({ dataDir: env.dataDir });
    assert.ok(viaHome.configDir.endsWith('.claude'));
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    env.cleanup();
  }
});

withEnv('buildDataset with consume releases the raw events but gives the same dataset; engine reloads them for the next refresh', async (env) => {
  writeLines(env.sessionFile('s1'), [
    line(env, { id: 'm1', ts: T(0), sessionId: 's1' }),
    line(env, { id: 'm2', ts: T(1), sessionId: 's1' }),
  ]);
  const e = makeEngine(env);
  await e.refresh();
  // fresh view of the persisted state, built twice: kept vs consumed
  const { state: s1 } = await e.store.load();
  const { state: s2 } = await e.store.load();
  const pricing = { table: { version: 't', currency: 'USD', models: [] }, version: 't' };
  const kept = buildDataset(s1, pricing, 0);
  const eaten = buildDataset(s2, pricing, 0, { consume: true });
  assert.equal(s1.events.size, 2);
  assert.equal(s2.events.size, 0);
  assert.deepEqual(eaten, kept);
  // through the engine: dataset, then a refresh with new data must not lose the earlier events
  const e2 = makeEngine(env);
  assert.equal((await e2.getDataset()).events.length, 2);
  append(env.sessionFile('s1'), line(env, { id: 'm3', ts: T(2), sessionId: 's1' }) + '\n');
  await e2.refresh();
  assert.deepEqual((await e2.getDataset()).events.map((x) => x.id), ['m1', 'm2', 'm3']);
  assert.equal(e2.status().records.events, 3);
});
