// @ts-check
// Synthetic fixture builders. No real data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pp-session-'));
}

/** @param {Record<string, any>} [o] */
export function assistant(o = {}) {
  const { id = 'msg_1', model = 'claude-test-1', ts = '2026-01-01T00:00:00.000Z', sessionId = 'sess-1', content = [{ type: 'text', text: 'synthetic' }], usage, extra = {} } = o;
  return JSON.stringify({
    type: 'assistant', sessionId, timestamp: ts, cwd: '/work/demo', gitBranch: 'main', version: '9.9.9', entrypoint: 'cli', isSidechain: false,
    message: { id, model, content, usage: usage === undefined ? defaultUsage() : usage },
    ...extra,
  });
}

export function defaultUsage() {
  return {
    input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40,
    cache_creation: { ephemeral_5m_input_tokens: 15, ephemeral_1h_input_tokens: 25 },
    output_tokens_details: { thinking_tokens: 5 }, server_tool_use: { web_search_requests: 2 },
  };
}

/** @param {string} file @param {string[]} lines @param {boolean} [trailingNewline] */
export function writeLines(file, lines, trailingNewline = true) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + (trailingNewline ? '\n' : ''));
}

/** @param {string} file @param {string} s */
export function append(file, s) {
  fs.appendFileSync(file, s);
}

/** @param {string} p @param {'session'|'subagent'} [kind] */
export function fileRef(p, kind = 'session') {
  return { path: p, kind, sessionId: 'sess-1', agentId: kind === 'session' ? 'main' : 'abc' };
}
