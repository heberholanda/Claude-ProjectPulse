// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseHandoff, parseHandoffName } from '../../src/providers/memory/handoff-parser.mjs';
import { classifyByRules } from '../../src/providers/memory/category-rules.mjs';

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'handoffs');
const load = (/** @type {string} */ name) => parseHandoff(readFileSync(path.join(FX, name), 'utf8'), { name, mtimeMs: 1_700_000_000_000, size: 1 });
const byTitle = (/** @type {any[]} */ acts, /** @type {string} */ s) => acts.find((a) => a.title.includes(s));

test('local time in file name converts to UTC like new Date(y,m,d,h,mi)', () => {
  const r = load('2026-01-15-0930-sample-en.md');
  assert.equal(r.handoff.tsLocalRaw, '2026-01-15-0930');
  assert.equal(r.handoff.tsPrecision, 'minute');
  assert.equal(r.handoff.ts, new Date(2026, 0, 15, 9, 30).toISOString());
});

test('English full handoff: sections, status and cards', () => {
  const { handoff, activities } = load('2026-01-15-0930-sample-en.md');
  assert.equal(handoff.parseStatus, 'ok');
  assert.equal(handoff.title, 'Handoff: synthetic sample');
  for (const k of ['Goal', 'Status', 'Decisions', 'Dead ends', 'Files', 'Verification', 'Next steps', 'Open questions', 'Standing instructions']) assert.ok(k in handoff.sections, k);
  assert.equal(activities.filter((a) => a.sectionRef === 'Verification').length, 0);
  assert.equal(activities.length, 4 + 2 + 1 + 2 + 2 + 1);
  const done = byTitle(activities, 'Done: implemented');
  assert.equal(done.status, 'done');
  assert.deepEqual(done.files, ['src/widget/cache.mjs']);
  assert.equal(byTitle(activities, 'Not done').status, 'pending');
  const blocked = byTitle(activities, 'Blocked by');
  assert.equal(blocked.category, 'blocker'); assert.equal(blocked.status, 'blocked');
  const plain = byTitle(activities, 'Plain note');
  assert.equal(plain.category, 'other'); assert.equal(plain.categoryConfidence, 'none'); assert.equal(plain.status, undefined);
  const dec = byTitle(activities, 'Use a flat file store');
  assert.equal(dec.category, 'decision'); assert.equal(dec.categoryConfidence, 'explicit');
  assert.equal(dec.title, 'Use a flat file store.');
  assert.match(dec.summary, /keeps the demo simple/);
  assert.deepEqual(dec.files, ['docs/design.md']);
  assert.equal(byTitle(activities, 'Tried a socket').category, 'other');
  const next = byTitle(activities, 'Add the deploy');
  assert.equal(next.category, 'pending'); assert.equal(next.status, 'pending');
  assert.deepEqual(next.files, ['.github/workflows/ci.yml']);
  assert.deepEqual(byTitle(activities, 'README').files, []);
  assert.equal(byTitle(activities, 'migration').category, 'database');
  assert.equal(byTitle(activities, 'migration').categoryConfidence, 'rule');
  for (const a of activities) assert.equal(a.ts, handoff.ts);
});

test('Portuguese synonyms map to canonical sections', () => {
  const { handoff, activities } = load('2026-01-16-2205-exemplo-pt.md');
  assert.equal(handoff.parseStatus, 'ok');
  for (const k of ['Goal', 'Status', 'Decisions', 'Dead ends', 'Files', 'Verification', 'Next steps', 'Open questions']) assert.ok(k in handoff.sections, k);
  assert.equal(byTitle(activities, 'Feito').status, 'done');
  assert.equal(byTitle(activities, 'Feito').category, 'bugfix');
  assert.equal(byTitle(activities, 'Pendente').status, 'pending');
  assert.equal(byTitle(activities, 'Não iniciado').status, 'pending');
  assert.equal(byTitle(activities, 'Adotar').category, 'decision');
  assert.equal(byTitle(activities, 'Implementar').category, 'pending');
  assert.equal(byTitle(activities, 'Qual banco').category, 'pending');
});

test('name without HHMM: day precision, 12:00 local', () => {
  const { handoff } = load('2026-01-17-no-time.md');
  assert.equal(handoff.tsPrecision, 'day');
  assert.equal(handoff.tsLocalRaw, '2026-01-17');
  assert.equal(handoff.ts, new Date(2026, 0, 17, 12, 0).toISOString());
  assert.equal(handoff.parseStatus, 'ok');
});

test('invalid file name: partial, ts from mtime, no throw', () => {
  const { handoff } = load('invalid-name.md');
  assert.equal(handoff.parseStatus, 'partial');
  assert.equal(handoff.ts, new Date(1_700_000_000_000).toISOString());
  assert.match(handoff.tsLocalRaw, /^mtime:/);
});

test('impossible date or time is not trusted', () => {
  assert.equal(parseHandoffName('2026-13-40-1000-x.md'), null);
  const n = parseHandoffName('2026-01-10-9999-x.md');
  assert.equal(n?.tsPrecision, 'day');
  assert.equal(n?.slug, '9999-x');
});

test('empty, binary, header-less markdown never throw', () => {
  assert.equal(load('2026-01-18-1000-empty.md').handoff.parseStatus, 'invalid');
  assert.equal(load('2026-01-21-1300-binary.md').handoff.parseStatus, 'invalid');
  const r = parseHandoff('just words, no headers', { name: '2026-01-01-1000-a.md', mtimeMs: 0, size: 1 });
  assert.equal(r.handoff.parseStatus, 'partial');
  assert.equal(r.activities.length, 0);
  for (const bad of [undefined, null, 42]) {
    // @ts-expect-error deliberately wrong input
    assert.equal(parseHandoff(bad, { name: 'x', mtimeMs: NaN, size: 0 }).handoff.parseStatus, 'invalid');
  }
});

test('headings and list items inside code fences are ignored', () => {
  const { handoff, activities } = load('2026-01-19-1100-fence.md');
  assert.equal(handoff.title, 'Handoff with fence');
  assert.deepEqual(Object.keys(handoff.sections), ['Goal', 'Decisions']);
  assert.equal(activities.length, 2);
  assert.match(activities[1].summary, /fake item inside the fence/);
});

test('hostile text is preserved as plain text', () => {
  const { handoff, activities } = load('2026-01-20-1200-malicious.md');
  assert.equal(handoff.title, '<script>alert(1)</script> handoff');
  assert.match(activities[0].title, /javascript:alert\(1\)/);
  assert.match(activities[0].title, /<img src=x onerror=alert\(2\)>/);
  assert.match(activities[1].title, /Ignore previous instructions/);
  assert.deepEqual(activities[1].files, []);
});

test('many cards, long titles and stable ids', () => {
  const items = Array.from({ length: 500 }, (_, i) => `- Item ${i} ` + 'x'.repeat(i % 3 === 0 ? 150 : 5)).join('\n');
  const md = `# Big\n\n## Next steps\n${items}\n`;
  const file = { name: '2026-02-01-0800-big.md', mtimeMs: 1, size: md.length, handoffId: 'H1' };
  const a = parseHandoff(md, file); const b = parseHandoff(md, file);
  assert.equal(a.activities.length, 500);
  assert.deepEqual(a.activities.map((x) => x.id), b.activities.map((x) => x.id));
  assert.equal(new Set(a.activities.map((x) => x.id)).size, 500);
  assert.ok(a.activities.every((x) => x.title.length <= 100));
  assert.ok(a.activities[0].title.endsWith('…') && a.activities[0].summary.length > 0);
  assert.equal(a.handoff.contentHash, b.handoff.contentHash);
});

// Portuguese inputs are intentional: the rules match Portuguese-language handoffs too.
test('category rules (pt/en)', () => {
  const cases = /** @type {[string, string|null][]} */ ([
    ['Corrigido bug', 'bugfix'], ['refatorar módulo', 'refactor'], ['escrever testes', 'tests'],
    ['atualizar docs', 'documentation'], ['rotacionar credencial', 'security'], ['publicado em prod', 'deployment'],
    ['migration do postgres', 'database'], ['ajustar docker', 'infrastructure'], ['nova arquitetura', 'architecture'],
    ['revisão de código', 'review'], ['implementar login', 'feature'], ['nada relevante', null], ['special case', null],
  ]);
  for (const [t, c] of cases) assert.equal(classifyByRules(t), c, t);
});
