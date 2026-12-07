// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupGlobal } from '../../src/providers/session/dedup.mjs';

/** @param {string} id @param {string} file @param {string} [agentId] */
const ev = (id, file, agentId = 'main') => ({
  id, sessionId: 's', agentId, cwd: '/x', ts: 't', model: 'm', input: 1, output: 1, thinking: 0, cacheRead: 0,
  cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, toolCalls: 0, source: { provider: 'claude-jsonl', file, offset: 0 },
});

test('dedupGlobal: first occurrence wins, others go to alsoSeenIn', () => {
  const out = dedupGlobal([[ev('a', 'S.jsonl'), ev('b', 'S.jsonl')], [ev('a', 'sub1.jsonl', 'x'), ev('c', 'sub1.jsonl', 'x')], [ev('a', 'sub2.jsonl', 'y')]]);
  assert.deepEqual(out.map((e) => e.id), ['a', 'b', 'c']);
  const a = out[0];
  assert.equal(a.agentId, 'main'); assert.deepEqual(a.alsoSeenIn, ['sub1.jsonl', 'sub2.jsonl']);
  assert.equal(out[1].alsoSeenIn, undefined);
});

test('dedupGlobal: same-file repeats are not listed and inputs are not mutated', () => {
  const input = [[ev('a', 'S.jsonl')], [ev('a', 'S.jsonl')]];
  const out = dedupGlobal(input);
  assert.equal(out.length, 1); assert.equal(out[0].alsoSeenIn, undefined);
  assert.equal(input[0][0].alsoSeenIn, undefined);
  assert.deepEqual(dedupGlobal([]), []);
});
