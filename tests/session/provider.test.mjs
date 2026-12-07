// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeJsonlProvider } from '../../src/providers/session/claude-jsonl-provider.mjs';
import { assistant, writeLines, append, fileRef, tmpDir } from './helpers.mjs';

/** @param {string} dir */
const mk = (dir) => new ClaudeJsonlProvider({ configDir: dir });

test('dedup intra-file: same message.id keeps first, accumulates tool_use by id', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [
    assistant({ id: 'm1', content: [{ type: 'text', text: 'a' }] }),
    assistant({ id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] }),
    assistant({ id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }, { type: 'tool_use', id: 't2', name: 'Read', input: {} }] }),
    assistant({ id: 'm2' }),
  ]);
  const r = await mk(d).scan(fileRef(f));
  assert.equal(r.status, 'ok');
  assert.equal(r.events.length, 2);
  const e = r.events.find((x) => x.id === 'm1');
  assert.equal(e?.toolCalls, 2);
  assert.equal(e?.input, 10); assert.equal(e?.output, 20); assert.equal(e?.thinking, 5);
  assert.equal(e?.cacheRead, 30); assert.equal(e?.cacheWrite5m, 15); assert.equal(e?.cacheWrite1h, 25); assert.equal(e?.webSearch, 2);
  assert.equal(e?.claudeVersion, '9.9.9'); assert.equal(e?.gitBranch, 'main'); assert.equal(e?.agentId, 'main');
  assert.equal(r.stats.assistantLines, 4); assert.equal(r.stats.duplicateLines, 2);
});

test('partial last line is not consumed; completing it reads only the new line', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  const l1 = assistant({ id: 'm1' }), l2 = assistant({ id: 'm2' });
  fs.writeFileSync(f, l1 + '\n' + l2.slice(0, 40));
  const p = mk(d);
  const r1 = await p.scan(fileRef(f));
  assert.deepEqual(r1.events.map((e) => e.id), ['m1']);
  assert.equal(r1.cursor.offset, Buffer.byteLength(l1) + 1);
  assert.equal(r1.errors.length, 0);
  const r0 = await p.scan(fileRef(f), r1.cursor);
  assert.equal(r0.events.length, 0); assert.equal(r0.cursor.offset, r1.cursor.offset);
  append(f, l2.slice(40) + '\n');
  const r2 = await p.scan(fileRef(f), r1.cursor);
  assert.equal(r2.status, 'ok');
  assert.deepEqual(r2.events.map((e) => e.id), ['m2']);
  const r3 = await p.scan(fileRef(f), r2.cursor);
  assert.equal(r3.status, 'unchanged');
});

test('small file that grows past 4 KB is not mistaken for a replaced file', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [assistant({ id: 'm1' })]);
  const p = mk(d);
  const r1 = await p.scan(fileRef(f));
  append(f, Array.from({ length: 60 }, (_, i) => assistant({ id: 'x' + i })).join('\n') + '\n');
  const r2 = await p.scan(fileRef(f), r1.cursor);
  assert.equal(r2.status, 'ok'); assert.equal(r2.events.length, 60);
});

test('truncation (size < offset) reprocesses from zero', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [assistant({ id: 'm1' }), assistant({ id: 'm2' }), assistant({ id: 'm3' })]);
  const p = mk(d);
  const r1 = await p.scan(fileRef(f));
  writeLines(f, [assistant({ id: 'm1' })]);
  const r2 = await p.scan(fileRef(f), r1.cursor);
  assert.equal(r2.status, 'truncated');
  assert.deepEqual(r2.events.map((e) => e.id), ['m1']);
});

test('replaced file (different headHash, larger) is truncated and fully reread', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [assistant({ id: 'a1' })]);
  const p = mk(d);
  const r1 = await p.scan(fileRef(f));
  writeLines(f, [assistant({ id: 'b1' }), assistant({ id: 'b2' }), assistant({ id: 'b3' })]);
  const r2 = await p.scan(fileRef(f), r1.cursor);
  assert.equal(r2.status, 'truncated');
  assert.deepEqual(r2.events.map((e) => e.id), ['b1', 'b2', 'b3']);
});

test('removed file -> missing', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [assistant({ id: 'm1' })]);
  const p = mk(d);
  const r1 = await p.scan(fileRef(f));
  fs.unlinkSync(f);
  const r2 = await p.scan(fileRef(f), r1.cursor);
  assert.equal(r2.status, 'missing'); assert.equal(r2.events.length, 0);
  assert.equal(r2.cursor.offset, r1.cursor.offset);
  assert.equal((await p.scan(fileRef(f))).status, 'missing');
});

test('corrupt line goes to errors (file+offset+reason only) and scan continues', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  const l1 = assistant({ id: 'm1' }), bad = '{"type":"assistant","message":{"id":"SECRET-PROMPT';
  writeLines(f, [l1, bad, 'garbage not json', assistant({ id: 'm2' })]);
  const r = await mk(d).scan(fileRef(f));
  assert.deepEqual(r.events.map((e) => e.id), ['m1', 'm2']);
  assert.equal(r.errors.length, 2);
  assert.equal(r.errors[0].offset, Buffer.byteLength(l1) + 1);
  assert.deepEqual(Object.keys(r.errors[0]).sort(), ['file', 'offset', 'reason']);
  assert.ok(!JSON.stringify(r.errors).includes('SECRET'));
});

test('synthetic events are not usage events but are counted', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [assistant({ id: 's1', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } }), assistant({ id: 'm1' })]);
  const r = await mk(d).scan(fileRef(f));
  assert.deepEqual(r.events.map((e) => e.id), ['m1']);
  assert.equal(r.stats.synthetic, 1);
});

test('Write/Edit to handoffs/*.md is detected; other paths ignored; only file_path kept', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [
    assistant({ id: 'm1', content: [
      { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'C:\\proj\\docs\\handoffs\\2026-01-01-0000-x.md', content: 'PRIVATE BODY' } },
      { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/proj/docs/handoffs/y.md', old_string: 'a', new_string: 'b' } },
      { type: 'tool_use', id: 't3', name: 'Write', input: { file_path: '/proj/docs/other.md', content: 'x' } },
      { type: 'tool_use', id: 't4', name: 'Write', input: { file_path: '/proj/docs/handoffs/z.txt', content: 'x' } },
      { type: 'tool_use', id: 't5', name: 'Read', input: { file_path: '/proj/docs/handoffs/r.md' } },
    ] }),
    assistant({ id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'C:\\proj\\docs\\handoffs\\2026-01-01-0000-x.md', content: 'x' } }] }),
  ]);
  const r = await mk(d).scan(fileRef(f));
  assert.deepEqual(r.handoffWrites.map((w) => w.filePath), ['C:/proj/docs/handoffs/2026-01-01-0000-x.md', '/proj/docs/handoffs/y.md']);
  assert.equal(r.handoffWrites[0].sessionId, 'sess-1');
  assert.ok(!JSON.stringify(r).includes('PRIVATE BODY'));
  assert.equal(r.events[0].toolCalls, 5);
});

test('listFiles: sessions, subagents with .meta.json, bad/missing meta tolerated', async () => {
  const d = tmpDir();
  const proj = path.join(d, 'projects', 'enc-proj');
  writeLines(path.join(proj, 'sessA.jsonl'), [assistant({ id: 'm1' })]);
  const sub = path.join(proj, 'sessA', 'subagents');
  writeLines(path.join(sub, 'agent-aaa.jsonl'), [assistant({ id: 'm2' })]);
  fs.writeFileSync(path.join(sub, 'agent-aaa.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'x' }));
  writeLines(path.join(sub, 'agent-bbb.jsonl'), [assistant({ id: 'm3' })]);
  fs.writeFileSync(path.join(sub, 'agent-bbb.meta.json'), '{not json');
  writeLines(path.join(sub, 'agent-ccc.jsonl'), [assistant({ id: 'm4' })]);
  fs.writeFileSync(path.join(proj, 'notes.txt'), 'x');
  const files = (await mk(d).listFiles()).sort((a, b) => a.path.localeCompare(b.path));
  assert.equal(files.length, 4);
  const main = files.find((x) => x.kind === 'session');
  assert.deepEqual([main?.sessionId, main?.agentId], ['sessA', 'main']);
  const byAgent = Object.fromEntries(files.filter((x) => x.kind === 'subagent').map((x) => [x.agentId, x]));
  assert.equal(byAgent.aaa.subagentType, 'Explore'); assert.equal(byAgent.aaa.sessionId, 'sessA');
  assert.equal(byAgent.bbb.subagentType, undefined); assert.equal(byAgent.ccc.subagentType, undefined);
});

test('configDir without projects (or nonexistent) -> empty list', async () => {
  assert.deepEqual(await mk(tmpDir()).listFiles(), []);
  assert.deepEqual(await mk(path.join(tmpDir(), 'nope')).listFiles(), []);
});

test('meta: cost-state, ai-title, compactions, first/last ts; compaction = system/compact_boundary only', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [
    assistant({ id: 'm1', ts: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ type: 'ai-title', sessionId: 'sess-1', aiTitle: 'Synthetic title' }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: 'sess-1', timestamp: '2026-01-01T00:05:00.000Z', compactMetadata: { trigger: 'auto' } }),
    JSON.stringify({ type: 'user', isCompactSummary: true, sessionId: 'sess-1', timestamp: '2026-01-01T00:05:01.000Z', message: { content: 'summary' } }),
    JSON.stringify({ type: 'system', subtype: 'informational', sessionId: 'sess-1' }),
    JSON.stringify({ type: 'cost-state', sessionId: 'sess-1', totalCostUSD: 1.5, hasUnknownModelCost: false, modelUsage: { 'claude-test-1': { inputTokens: 1, outputTokens: 2, thinkingTokens: 3, cacheReadInputTokens: 4, cacheCreationInputTokens: 5, cacheCreationEphemeral5mInputTokens: 6, cacheCreationEphemeral1hInputTokens: 7, webSearchRequests: 0, costUSD: 1.5 } } }),
    assistant({ id: 'm2', ts: '2026-01-01T01:00:00.000Z' }),
  ]);
  const r = await mk(d).scan(fileRef(f));
  assert.equal(r.meta.length, 1);
  const m = r.meta[0];
  assert.equal(m.title, 'Synthetic title'); assert.equal(m.compactions, 1);
  assert.equal(m.firstTs, '2026-01-01T00:00:00.000Z'); assert.equal(m.lastTs, '2026-01-01T01:00:00.000Z');
  assert.equal(m.claudeVersion, '9.9.9'); assert.equal(m.cwd, '/work/demo'); assert.equal(m.gitBranch, 'main');
  assert.equal(m.costState?.totalCostUSD, 1.5);
  assert.deepEqual(m.costState?.modelUsage['claude-test-1'], { costUSD: 1.5, inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 4, cacheCreationEphemeral5mInputTokens: 6, cacheCreationEphemeral1hInputTokens: 7 });
});

test('unknown new fields and record types are ignored without errors', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  const u = { ...JSON.parse(assistant()).message.usage, brand_new_counter: 7, iterations: [{ a: 1 }] };
  writeLines(f, [
    assistant({ id: 'm1', usage: u, extra: { perTurnEffort: 'high', futureField: { x: 1 } } }),
    JSON.stringify({ type: 'brand-new-type', foo: 'bar' }),
    JSON.stringify({ type: 'api-request', blob: '"type":"assistant"' }),
    JSON.stringify({ type: 'attachment', x: '"type":"assistant"' }),
  ]);
  const r = await mk(d).scan(fileRef(f));
  assert.equal(r.errors.length, 0); assert.equal(r.events.length, 1);
});

test('usage without detailed cache_creation: total counts as 5m', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  writeLines(f, [assistant({ id: 'm1', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 99 } })]);
  const e = (await mk(d).scan(fileRef(f))).events[0];
  assert.equal(e.cacheWrite5m, 99); assert.equal(e.cacheWrite1h, 0); assert.equal(e.thinking, 0); assert.equal(e.webSearch, 0);
});

test('lines spanning multiple read chunks are parsed correctly', async () => {
  const d = tmpDir(); const f = path.join(d, 's.jsonl');
  const big = assistant({ id: 'big', content: [{ type: 'text', text: 'x'.repeat(3 * 1024 * 1024) }] });
  writeLines(f, [big, assistant({ id: 'm2' })]);
  const r = await mk(d).scan(fileRef(f));
  assert.deepEqual(r.events.map((e) => e.id), ['big', 'm2']);
  assert.equal(r.errors.length, 0);
});
