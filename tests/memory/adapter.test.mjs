// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AutoHandoffProvider } from '../../src/providers/memory/auto-handoff-adapter.mjs';

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'handoffs');
const tmp = () => mkdtempSync(path.join(tmpdir(), 'pp-memory-'));

test('discover finds handoffs from the fixture folder and links cards by id', async () => {
  const root = tmp();
  try {
    mkdirSync(path.join(root, 'docs'), { recursive: true });
    cpSync(FX, path.join(root, 'docs', 'handoffs'), { recursive: true });
    const p = new AutoHandoffProvider();
    const { handoffs, activities } = await p.scan([root]);
    assert.equal(handoffs.length, 8);
    assert.equal(new Set(handoffs.map((h) => h.id)).size, 8);
    assert.ok(handoffs.every((h) => h.relPath.startsWith('docs/handoffs/')));
    const ids = new Set(handoffs.map((h) => h.id));
    assert.ok(activities.length > 10 && activities.every((a) => ids.has(a.handoffId)));
    assert.deepEqual((await p.discover([root])).map((h) => h.id), handoffs.map((h) => h.id));
    const h = handoffs.find((x) => x.relPath.endsWith('sample-en.md'));
    assert.ok(h);
    assert.equal(await p.readBody(h), readFileSync(path.join(FX, '2026-01-15-0930-sample-en.md'), 'utf8'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing folder and missing root are tolerated', async () => {
  const root = tmp();
  try {
    const p = new AutoHandoffProvider();
    assert.deepEqual(await p.discover([root, path.join(root, 'nope')]), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('custom dirs option', async () => {
  const root = tmp();
  try {
    mkdirSync(path.join(root, 'notes'));
    writeFileSync(path.join(root, 'notes', '2026-03-01-1000-a.md'), '# A\n## Goal\nx\n');
    assert.equal((await new AutoHandoffProvider({ dirs: ['notes'] }).discover([root])).length, 1);
    assert.equal((await new AutoHandoffProvider().discover([root])).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('symlinks escaping the root are ignored; readBody rejects outside paths', async (t) => {
  const root = tmp(); const outside = tmp();
  try {
    mkdirSync(path.join(root, 'docs', 'handoffs'), { recursive: true });
    writeFileSync(path.join(outside, 'secret.md'), '# Secret\n');
    writeFileSync(path.join(root, 'docs', 'handoffs', '2026-03-02-1000-ok.md'), '# Ok\n## Goal\nx\n');
    try {
      symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'docs', 'handoffs', '2026-03-03-1000-leak.md'));
    } catch { t.diagnostic('symlink not permitted on this OS; link part skipped'); }
    const p = new AutoHandoffProvider();
    const hs = await p.discover([root]);
    assert.deepEqual(hs.map((h) => h.relPath), ['docs/handoffs/2026-03-02-1000-ok.md']);

    // Forged handoff pointing outside the root.
    const forged = { ...hs[0], absPath: path.join(outside, 'secret.md') };
    await assert.rejects(p.readBody(forged));
    // Forged traversal through ..
    await assert.rejects(p.readBody({ ...hs[0], absPath: path.join(root, 'docs', '..', '..', path.basename(outside), 'secret.md') }));
    // Unknown root.
    await assert.rejects(new AutoHandoffProvider().readBody(hs[0]));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('a dir that is a symlink out of the root is skipped', async (t) => {
  const root = tmp(); const outside = tmp();
  try {
    writeFileSync(path.join(outside, '2026-03-04-1000-x.md'), '# X\n');
    mkdirSync(path.join(root, 'docs'));
    try { symlinkSync(outside, path.join(root, 'docs', 'handoffs'), 'junction'); } catch { t.skip('symlink not permitted'); return; }
    assert.deepEqual(await new AutoHandoffProvider().discover([root]), []);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});
