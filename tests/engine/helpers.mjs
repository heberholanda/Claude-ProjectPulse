// @ts-check
// Synthetic fixtures for engine tests. No real data.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Engine } from '../../src/engine/engine.mjs';
import { ClaudeJsonlProvider } from '../../src/providers/session/claude-jsonl-provider.mjs';
import { assistant, writeLines, append } from '../session/helpers.mjs';

export { assistant, writeLines, append };
const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Work dir lives under tests/engine (NOT the OS temp dir): temp paths are classified as "system" projects
 * and handoffs are never scanned there. The project gets its own `.git` so the resolver stops at it.
 */
export function makeEnv() {
  const root = path.join(HERE, `.work-${randomBytes(4).toString('hex')}`);
  const configDir = path.join(root, 'claude');
  const dataDir = path.join(root, 'data');
  const projDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(projDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(projDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(configDir, 'projects', 'p1'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    root, configDir, dataDir, projDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    /** @param {string} sid */
    sessionFile: (sid) => path.join(configDir, 'projects', 'p1', `${sid}.jsonl`),
    /** @param {string} sid @param {string} agent */
    subagentFile: (sid, agent) => path.join(configDir, 'projects', 'p1', sid, 'subagents', `agent-${agent}.jsonl`),
  };
}

/** One assistant line in the project dir. @param {ReturnType<typeof makeEnv>} env @param {Record<string, any>} o */
export function line(env, o) {
  return assistant({ model: 'claude-opus-5-5', ...o, extra: { cwd: env.projDir, ...(o.extra ?? {}) } });
}

/** @param {ReturnType<typeof makeEnv>} env @param {Record<string, any>} [opts] */
export function makeEngine(env, opts = {}) {
  return new Engine({ configDir: env.configDir, dataDir: env.dataDir, now: () => Date.parse('2026-06-01T00:00:00.000Z'), ...opts });
}

/** Wraps a real session provider to count calls and optionally slow scans. */
export function spyProvider(/** @type {ClaudeJsonlProvider} */ real, { scanDelayMs = 0, failList = false } = {}) {
  const calls = { listFiles: 0, scan: 0 };
  return {
    id: real.id, agentKind: real.agentKind, calls,
    state: { failList },
    async listFiles() {
      calls.listFiles++;
      if (this.state.failList) throw Object.assign(new Error(`cannot list ${real.configDir}${path.sep}projects "secret content"`), { code: 'EIO' });
      return real.listFiles();
    },
    /** @param {any} f @param {any} p */
    async scan(f, p) {
      calls.scan++;
      if (scanDelayMs) await new Promise((r) => setTimeout(r, scanDelayMs));
      return real.scan(f, p);
    },
  };
}

/** @param {string} dir @param {string} name @param {string} [extra] */
export function writeHandoff(dir, name, extra = '') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `# Handoff: synthetic\n\n## Goal\nTest goal ${extra}\n\n## Status\n- Done: implemented the widget in \`src/widget.mjs\`.\n\n## Next steps\n1. Write the tests.\n`);
}

export const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
