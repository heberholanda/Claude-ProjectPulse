// @ts-check
// Read-only measurement over the real Claude Code data. Prints ONLY aggregates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeJsonlProvider } from '../src/providers/session/claude-jsonl-provider.mjs';
import { dedupGlobal } from '../src/providers/session/dedup.mjs';

const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const provider = new ClaudeJsonlProvider({ configDir });
const t0 = process.hrtime.bigint();
const files = await provider.listFiles();
/** @type {import('../src/types.d.ts').UsageEvent[][]} */
const lists = [];
let assistantLines = 0, handoffWrites = 0, compactions = 0, errors = 0, synthetic = 0, bytes = 0, missing = 0;
const errorReasons = /** @type {Record<string, number>} */ ({});
for (const f of files) {
  const r = await provider.scan(f);
  if (r.status === 'missing') { missing++; continue; }
  lists.push(r.events);
  assistantLines += r.stats.assistantLines; synthetic += r.stats.synthetic; compactions += r.stats.compactions;
  handoffWrites += r.handoffWrites.length; errors += r.errors.length; bytes += r.cursor.size;
  for (const e of r.errors) errorReasons[e.reason] = (errorReasons[e.reason] || 0) + 1;
}
const events = dedupGlobal(lists);
const zero = () => ({ events: 0, input: 0, output: 0, thinking: 0, cacheRead: 0, cw5m: 0, cw1h: 0 });
const total = zero();
/** @type {Record<string, ReturnType<typeof zero>>} */
const byModel = {};
let withAlso = 0;
for (const e of events) {
  if (e.alsoSeenIn?.length) withAlso++;
  const m = (byModel[e.model] ??= zero());
  for (const t of [total, m]) {
    t.events++; t.input += e.input; t.output += e.output; t.thinking += e.thinking;
    t.cacheRead += e.cacheRead; t.cw5m += e.cacheWrite5m; t.cw1h += e.cacheWrite1h;
  }
}
const secs = Number(process.hrtime.bigint() - t0) / 1e9;
const gb = bytes / 1024 ** 3;
const fmt = (/** @type {number} */ n) => n.toLocaleString('en-US');
console.log(`files: ${fmt(files.length)} (sessions ${files.filter((f) => f.kind === 'session').length}, subagents ${files.filter((f) => f.kind === 'subagent').length}, missing ${missing})`);
console.log(`bytes scanned: ${gb.toFixed(2)} GB`);
console.log(`assistant lines: ${fmt(assistantLines)} (synthetic skipped: ${fmt(synthetic)})`);
console.log(`unique ids after global dedup: ${fmt(events.length)}`);
console.log(`ids with alsoSeenIn: ${fmt(withAlso)}`);
console.log('tokens total:', JSON.stringify(total));
console.log('tokens by model:');
for (const [m, v] of Object.entries(byModel).sort((a, b) => b[1].events - a[1].events)) console.log(`  ${m}: ${JSON.stringify(v)}`);
console.log(`handoff writes: ${handoffWrites}`);
console.log(`compactions (system/compact_boundary): ${compactions}`);
console.log(`errors: ${errors} ${JSON.stringify(errorReasons)}`);
console.log(`time: ${secs.toFixed(1)} s, ${(secs / gb).toFixed(1)} s/GB`);
