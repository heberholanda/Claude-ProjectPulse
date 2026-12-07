import test from 'node:test';
import assert from 'node:assert/strict';
import { correlate } from '../../src/correlation/correlator.mjs';

const ev = (id, sessionId, ts, out = 1000) => ({ id, sessionId, agentId: 'main', cwd: '/p', ts, model: 'm', input: 0, output: out, thinking: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, toolCalls: 0, source: { provider: 't', file: 'f' } });
const handoff = (id, relPath, ts, precision = 'minute') => ({ id, projectRoot: '/p', relPath, absPath: '/p/' + relPath, tsLocalRaw: '', ts, tsPrecision: precision, mtimeMs: 0, size: 0, contentHash: '', title: '', sections: {}, parseStatus: 'ok' });
const costOf = e => ({ usd: e.output / 1000, kind: 'api_equivalent', state: 'ok', pricingVersion: 't' }); // 1 USD per 1000 output tokens
const sess = [{ sessionId: 'S1', firstTs: '2026-01-01T10:00:00Z', lastTs: '2026-01-01T12:00:00Z', projectId: 'P' }];
const base = { projectIdOfRoot: () => 'P', costOf, sessions: sess };

test('cost is incremental between handoffs of the same session and the sum reconciles', () => {
  const events = [ev('a', 'S1', '2026-01-01T10:05:00Z'), ev('b', 'S1', '2026-01-01T10:50:00Z'), ev('c', 'S1', '2026-01-01T11:10:00Z'), ev('d', 'S1', '2026-01-01T11:50:00Z')];
  const handoffs = [handoff('h1', 'docs/handoffs/1.md', '2026-01-01T10:55:00Z'), handoff('h2', 'docs/handoffs/2.md', '2026-01-01T11:20:00Z')];
  const evidence = [
    { sessionId: 'S1', agentId: 'main', ts: '2026-01-01T10:55:20Z', filePath: '/p/docs/handoffs/1.md', source: { provider: 't', file: 'f' } },
    { sessionId: 'S1', agentId: 'main', ts: '2026-01-01T11:20:10Z', filePath: '/p/docs/handoffs/2.md', source: { provider: 't', file: 'f' } },
  ];
  const r = correlate({ ...base, handoffs, evidence, events });
  const [h1, h2] = ['h1', 'h2'].map(id => r.attributions.find(a => a.handoffId === id));
  assert.equal(h1.confidence, 'high');
  assert.equal(h1.usage.requests, 2); // a, b
  assert.equal(h2.usage.requests, 1); // only c: does not repeat the first one's cost
  assert.equal(r.unassigned.requests, 1); // d: after the last handoff
  assert.ok(r.reconcile().ok);
});

test('no evidence: one session covers => medium; two => low; none => unattributed', () => {
  const events = [ev('a', 'S1', '2026-01-01T10:30:00Z')];
  const h = handoff('h', 'docs/handoffs/x.md', '2026-01-01T10:40:00Z');
  assert.equal(correlate({ ...base, handoffs: [h], evidence: [], events }).attributions[0].confidence, 'medium');
  const two = [...sess, { sessionId: 'S2', firstTs: '2026-01-01T10:00:00Z', lastTs: '2026-01-01T11:00:00Z', projectId: 'P' }];
  assert.equal(correlate({ ...base, sessions: two, handoffs: [h], evidence: [], events }).attributions[0].confidence, 'low');
  const late = handoff('h', 'docs/handoffs/x.md', '2026-02-01T10:40:00Z');
  const none = correlate({ ...base, handoffs: [late], evidence: [], events });
  assert.equal(none.attributions[0].confidence, 'unattributed');
  assert.equal(none.attributions[0].usage, undefined);
  assert.ok(none.reconcile().ok); // the usage stays unassigned, it does not vanish
});

test('a session without a handoff becomes unassigned usage and Windows paths match', () => {
  const events = [ev('a', 'S9', '2026-01-01T10:00:00Z'), ev('b', 'S1', '2026-01-01T10:10:00Z')];
  const evidence = [{ sessionId: 'S1', agentId: 'main', ts: '2026-01-01T10:20:00Z', filePath: 'C:\\P\\Docs\\Handoffs\\x.md', source: { provider: 't', file: 'f' } }];
  const r = correlate({ ...base, handoffs: [handoff('h', 'docs/handoffs/x.md', '2026-01-01T10:20:00Z')], evidence, events });
  assert.equal(r.attributions[0].confidence, 'high');
  assert.equal(r.unassigned.requests, 1);
  assert.ok(r.reconcile().ok);
});
