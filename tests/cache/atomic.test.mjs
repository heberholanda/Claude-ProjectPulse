import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic, withRetry } from '../../src/cache/atomic.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pp-atomic-'));

test('writes the content and leaves no temp file', async () => {
  const d = tmp();
  const f = path.join(d, 'sub', 'a.json');
  await writeFileAtomic(f, '{"a":1}');
  assert.equal(fs.readFileSync(f, 'utf8'), '{"a":1}');
  assert.deepEqual(fs.readdirSync(path.join(d, 'sub')), ['a.json']);
});

test('a failing rename keeps the previous content and removes the temp file', async () => {
  const d = tmp();
  const f = path.join(d, 'a.json');
  await writeFileAtomic(f, 'OLD');
  const fsImpl = { ...fsp, rename: async () => { throw Object.assign(new Error('boom'), { code: 'EIO' }); } };
  await assert.rejects(writeFileAtomic(f, 'NEW', { fsImpl }), /boom/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'OLD');
  assert.deepEqual(fs.readdirSync(d), ['a.json']);
});

test('a failure while writing never exposes a partial target', async () => {
  const d = tmp();
  const f = path.join(d, 'a.json');
  const fsImpl = {
    ...fsp,
    open: async (/** @type {string} */ p, /** @type {string} */ m) => {
      const fh = await fsp.open(p, m);
      return Object.assign(fh, { writeFile: async () => { await fh.write('PAR'); throw new Error('disk full'); } });
    },
  };
  await assert.rejects(writeFileAtomic(f, 'NEW CONTENT', { fsImpl }), /disk full/);
  assert.deepEqual(fs.readdirSync(d), []); // neither a target nor a *.tmp
});

test('transient EPERM/EBUSY on rename is retried', async () => {
  const d = tmp();
  const f = path.join(d, 'a.json');
  let n = 0;
  const fsImpl = { ...fsp, rename: async (/** @type {string} */ a, /** @type {string} */ b) => { if (n++ < 3) throw Object.assign(new Error('locked'), { code: n % 2 ? 'EPERM' : 'EBUSY' }); return fsp.rename(a, b); } };
  await writeFileAtomic(f, 'X', { fsImpl, delayMs: 1 });
  assert.equal(n, 4);
  assert.equal(fs.readFileSync(f, 'utf8'), 'X');
});

test('withRetry gives up on non-transient errors and after the retry budget', async () => {
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw Object.assign(new Error('x'), { code: 'ENOENT' }); }), /x/);
  assert.equal(n, 1);
  n = 0;
  await assert.rejects(withRetry(async () => { n++; throw Object.assign(new Error('y'), { code: 'EPERM' }); }, { retries: 2, delayMs: 1 }), /y/);
  assert.equal(n, 3);
});
