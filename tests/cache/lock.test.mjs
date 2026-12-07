import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FileLock } from '../../src/cache/lock.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pp-lock-'));
const LOCK_MOD = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cache/lock.mjs')).href;

/** A pid that is certainly dead: a child that already exited. */
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(r.stdout.toString());
}

test('only one holder at a time; release frees it', async () => {
  const f = path.join(tmp(), 'lock');
  const a = new FileLock({ file: f }), b = new FileLock({ file: f });
  assert.equal(await a.tryAcquire(), true);
  assert.equal(await b.tryAcquire(), false);
  assert.equal(b.isLockedSync(), true);
  await a.release();
  assert.equal(fs.existsSync(f), false);
  assert.equal(await b.tryAcquire(), true);
  await b.release();
});

test('a lock whose pid is dead is stale and gets taken over', async () => {
  const f = path.join(tmp(), 'lock');
  const now = Date.now();
  fs.writeFileSync(f, JSON.stringify({ pid: deadPid(), token: 'old', startedAt: now, heartbeat: now }));
  const l = new FileLock({ file: f });
  assert.equal(l.isLockedSync(), false);
  assert.equal(await l.tryAcquire(), true);
  assert.notEqual(JSON.parse(fs.readFileSync(f, 'utf8')).token, 'old');
  await l.release();
});

test('a live pid with a heartbeat older than 2x TTL is stale; a fresh heartbeat is not', async () => {
  const f = path.join(tmp(), 'lock');
  let t = 1_000_000;
  fs.writeFileSync(f, JSON.stringify({ pid: process.pid, token: 'x', startedAt: t, heartbeat: t }));
  const l = new FileLock({ file: f, ttlMs: 1000, now: () => t });
  t += 1900; // < 2x TTL
  assert.equal(await l.tryAcquire(), false);
  t += 200; // > 2x TTL
  assert.equal(await l.tryAcquire(), true);
  await l.release();
});

test('the heartbeat is refreshed while the lock is held', async () => {
  const f = path.join(tmp(), 'lock');
  let t = 5000;
  const l = new FileLock({ file: f, ttlMs: 1000, now: () => t });
  await l.tryAcquire();
  t = 9000;
  await l.heartbeat();
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).heartbeat, 9000);
  await l.release();
});

test('release does not remove a lock that someone else took over', async () => {
  const f = path.join(tmp(), 'lock');
  const l = new FileLock({ file: f });
  await l.tryAcquire();
  fs.writeFileSync(f, JSON.stringify({ pid: process.pid, token: 'other', startedAt: 1, heartbeat: Date.now() }));
  await l.release();
  assert.equal(fs.existsSync(f), true);
});

test('across processes: a live holder blocks, a killed holder is taken over', async () => {
  const f = path.join(tmp(), 'lock');
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { FileLock } from ${JSON.stringify(LOCK_MOD)}; const l = new FileLock({ file: ${JSON.stringify(f)} }); if (await l.tryAcquire()) { console.log('held'); setInterval(() => {}, 1000); }`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('child exited early'))); });
  const mine = new FileLock({ file: f });
  assert.equal(await mine.tryAcquire(), false);
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  assert.equal(await mine.tryAcquire(), true); // dead pid => stale
  await mine.release();
});

test('a lock still held at process exit is released by the exit hook', async () => {
  const f = path.join(tmp(), 'lock');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { FileLock } from ${JSON.stringify(LOCK_MOD)}; const l = new FileLock({ file: ${JSON.stringify(f)} }); await l.tryAcquire();`]);
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(f), false);
});
