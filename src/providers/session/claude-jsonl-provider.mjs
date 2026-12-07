// @ts-check
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * @typedef {import('../../types.d.ts').SessionProvider} SessionProvider
 * @typedef {import('../../types.d.ts').ScanResult} ScanResult
 * @typedef {import('../../types.d.ts').FileCursor} FileCursor
 * @typedef {import('../../types.d.ts').UsageEvent} UsageEvent
 * @typedef {import('../../types.d.ts').SessionMeta} SessionMeta
 * @typedef {import('../../types.d.ts').HandoffWriteEvidence} HandoffWriteEvidence
 * @typedef {{ path: string, kind: 'session' | 'subagent', sessionId: string, agentId: string, subagentType?: string }} ListedFile
 * @typedef {{ assistantLines: number, uniqueIds: number, duplicateLines: number, synthetic: number, noUsage: number, compactions: number, bytesRead: number }} ScanStats
 * @typedef {ScanResult & { stats: ScanStats }} ScanResultWithStats
 */

const HEAD_BYTES = 4096;
const CHUNK = 1 << 20;

const B = (/** @type {string} */ s) => Buffer.from(s);
// Cheap byte-level pre-filters (no JSON.parse / toString before these match).
const SKIP_PREFIXES = ['{"type":"api-request', '{"type":"attachment"', '{"type":"file-history-'].map(B);
const NEEDLES = ['"type":"assistant"', '"type":"cost-state"', '"type":"ai-title"', 'compact_boundary'].map(B);

const num = (/** @type {unknown} */ x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const str = (/** @type {unknown} */ x) => (typeof x === 'string' && x ? x : undefined);

/** @param {string} p */
function normPath(p) {
  return p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
}

/** @param {string} p @param {number} n */
async function headHashOf(p, n) {
  const fh = await fsp.open(p, 'r');
  try {
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, n));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return crypto.createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex');
  } finally {
    await fh.close();
  }
}

/** @param {string} p */
async function readJsonSafe(p) {
  try {
    return JSON.parse(await fsp.readFile(p, 'utf8'));
  } catch {
    return undefined;
  }
}

/** @param {string} dir */
async function readdirSafe(dir) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** @implements {SessionProvider} */
export class ClaudeJsonlProvider {
  /** @param {{ configDir: string }} opts */
  constructor({ configDir }) {
    this.configDir = configDir;
    this.id = 'claude-jsonl';
    /** @type {'claude-code'} */
    this.agentKind = 'claude-code';
  }

  /** @returns {Promise<ListedFile[]>} */
  async listFiles() {
    const root = path.join(this.configDir, 'projects');
    /** @type {ListedFile[]} */
    const out = [];
    for (const proj of await readdirSafe(root)) {
      if (!proj.isDirectory()) continue;
      const pdir = path.join(root, proj.name);
      for (const e of await readdirSafe(pdir)) {
        if (e.isFile() && e.name.endsWith('.jsonl')) {
          out.push({ path: path.join(pdir, e.name), kind: 'session', sessionId: e.name.slice(0, -6), agentId: 'main' });
        } else if (e.isDirectory()) {
          const sdir = path.join(pdir, e.name, 'subagents');
          for (const s of await readdirSafe(sdir)) {
            const m = /^agent-(.+)\.jsonl$/.exec(s.name);
            if (!s.isFile() || !m) continue;
            const meta = await readJsonSafe(path.join(sdir, `agent-${m[1]}.meta.json`));
            const subagentType = meta && typeof meta === 'object' ? str(meta.agentType) : undefined;
            out.push({ path: path.join(sdir, s.name), kind: 'subagent', sessionId: e.name, agentId: m[1], ...(subagentType ? { subagentType } : {}) });
          }
        }
      }
    }
    return out;
  }

  /**
   * @param {{ path: string, kind: 'session' | 'subagent', sessionId: string, agentId: string }} file
   * @param {FileCursor} [prev]
   * @returns {Promise<ScanResultWithStats>}
   */
  async scan(file, prev) {
    /** @type {ScanStats} */
    const stats = { assistantLines: 0, uniqueIds: 0, duplicateLines: 0, synthetic: 0, noUsage: 0, compactions: 0, bytesRead: 0 };
    /** @type {ScanResultWithStats['errors']} */
    const errors = [];
    const empty = (/** @type {ScanResult['status']} */ status, /** @type {FileCursor} */ cursor) => ({ cursor, status, events: [], meta: [], handoffWrites: [], errors, stats });

    let st;
    try {
      st = await fsp.stat(file.path);
    } catch {
      return empty('missing', prev ?? { path: file.path, size: 0, mtimeMs: 0, offset: 0, headHash: '' });
    }
    const size = st.size;
    let start = 0;
    /** @type {ScanResult['status']} */
    let status = 'ok';
    if (prev) {
      let same = size >= prev.offset;
      if (same) {
        // Compare the same prefix length that was hashed before (file may have been < 4 KB then).
        const n = Math.min(HEAD_BYTES, prev.size);
        same = (await headHashOf(file.path, n)) === prev.headHash;
      }
      if (!same) status = 'truncated';
      else if (size === prev.offset) {
        return empty('unchanged', { ...prev, size, mtimeMs: st.mtimeMs });
      } else start = prev.offset;
    }

    const headHash = await headHashOf(file.path, size);
    /** @type {Map<string, { ev: UsageEvent, tools: Set<string> }>} */
    const byId = new Map();
    /** @type {Map<string, HandoffWriteEvidence>} */
    const writes = new Map();
    /** @type {Map<string, SessionMeta>} */
    const metas = new Map();
    const metaFor = (/** @type {string} */ sid) => {
      let m = metas.get(sid);
      if (!m) metas.set(sid, (m = { sessionId: sid, compactions: 0 }));
      return m;
    };

    /** @param {Buffer} line @param {number} offset */
    const handleLine = (line, offset) => {
      if (line.length === 0 || (line.length === 1 && line[0] === 13)) return;
      if (line[0] !== 0x7b) { // not '{'
        errors.push({ file: file.path, offset, reason: 'invalid_json' });
        return;
      }
      for (const p of SKIP_PREFIXES) if (line.subarray(0, p.length).equals(p)) return;
      if (!NEEDLES.some((n) => line.includes(n))) return;
      /** @type {any} */
      let o;
      try {
        o = JSON.parse(line.toString('utf8'));
      } catch {
        errors.push({ file: file.path, offset, reason: 'invalid_json' });
        return;
      }
      if (!o || typeof o !== 'object') return;
      const sid = str(o.sessionId) ?? file.sessionId;
      const ts = str(o.timestamp);
      const meta = metaFor(sid);
      if (ts) {
        if (!meta.firstTs || ts < meta.firstTs) meta.firstTs = ts;
        if (!meta.lastTs || ts > meta.lastTs) meta.lastTs = ts;
      }
      if (o.type === 'ai-title') {
        const t = str(o.aiTitle);
        if (t) meta.title = t;
      } else if (o.type === 'cost-state') {
        /** @type {Record<string, any>} */
        const mu = {};
        for (const [k, v] of Object.entries(o.modelUsage && typeof o.modelUsage === 'object' ? o.modelUsage : {})) {
          const u = /** @type {any} */ (v) ?? {};
          mu[k] = {
            costUSD: num(u.costUSD), inputTokens: num(u.inputTokens), outputTokens: num(u.outputTokens),
            cacheReadInputTokens: num(u.cacheReadInputTokens),
            cacheCreationEphemeral5mInputTokens: num(u.cacheCreationEphemeral5mInputTokens),
            cacheCreationEphemeral1hInputTokens: num(u.cacheCreationEphemeral1hInputTokens),
          };
        }
        meta.costState = { totalCostUSD: num(o.totalCostUSD), modelUsage: mu };
      } else if (o.type === 'system' && o.subtype === 'compact_boundary') {
        meta.compactions++;
        stats.compactions++;
      } else if (o.type === 'assistant') {
        stats.assistantLines++;
        const cwd = str(o.cwd), branch = str(o.gitBranch), ver = str(o.version), ep = str(o.entrypoint);
        if (cwd) meta.cwd = cwd;
        if (branch) meta.gitBranch = branch;
        if (ver) meta.claudeVersion = ver;
        if (ep) meta.entrypoint = ep;
        const msg = o.message;
        if (!msg || typeof msg !== 'object') { stats.noUsage++; return; }
        // tool_use blocks (counted per tool id; handoff-write evidence)
        const toolIds = [];
        if (Array.isArray(msg.content)) {
          let i = 0;
          for (const b of msg.content) {
            i++;
            if (!b || b.type !== 'tool_use') continue;
            const tid = str(b.id) ?? `${offset}#${i}`;
            toolIds.push(tid);
            const fp = b.input && typeof b.input === 'object' ? b.input.file_path : undefined;
            if ((b.name === 'Write' || b.name === 'Edit') && typeof fp === 'string') {
              const np = normPath(fp);
              if (np.toLowerCase().includes('handoffs') && np.toLowerCase().endsWith('.md') && !writes.has(tid)) {
                writes.set(tid, { sessionId: sid, agentId: file.agentId, ts: ts ?? '', filePath: np, source: { provider: 'claude-jsonl', file: file.path, offset } });
              }
            }
          }
        }
        const id = str(msg.id);
        if (id && byId.has(id)) {
          stats.duplicateLines++;
          const t = /** @type {{ tools: Set<string> }} */ (byId.get(id)).tools;
          for (const x of toolIds) t.add(x);
          return;
        }
        const model = str(msg.model);
        const u = msg.usage;
        if (model === '<synthetic>') { stats.synthetic++; return; }
        if (!id || !model || !u || typeof u !== 'object') { stats.noUsage++; return; }
        const cc = u.cache_creation;
        const hasDetail = cc && typeof cc === 'object' && (typeof cc.ephemeral_5m_input_tokens === 'number' || typeof cc.ephemeral_1h_input_tokens === 'number');
        const cw5m = hasDetail ? num(cc.ephemeral_5m_input_tokens) : num(u.cache_creation_input_tokens);
        const cw1h = hasDetail ? num(cc.ephemeral_1h_input_tokens) : 0;
        /** @type {UsageEvent} */
        const ev = {
          id, sessionId: sid, agentId: file.agentId, cwd: cwd ?? '',
          ...(branch ? { gitBranch: branch } : {}),
          ts: ts ?? '', model,
          input: num(u.input_tokens), output: num(u.output_tokens),
          thinking: num(u.output_tokens_details?.thinking_tokens),
          cacheRead: num(u.cache_read_input_tokens), cacheWrite5m: cw5m, cacheWrite1h: cw1h,
          webSearch: num(u.server_tool_use?.web_search_requests), toolCalls: 0,
          ...(ver ? { claudeVersion: ver } : {}),
          source: { provider: 'claude-jsonl', file: file.path, offset },
        };
        const tools = new Set(toolIds);
        byId.set(id, { ev, tools });
        stats.uniqueIds++;
      }
    };

    // Streaming read of [start, size): split on '\n' by bytes, track absolute offsets.
    let consumed = start;
    /** @type {Buffer[]} */
    let pending = [];
    let pos = start; // absolute offset of the next chunk's first byte
    let lineStart = start;
    if (size > start) {
      const rs = fs.createReadStream(file.path, { start, end: size - 1, highWaterMark: CHUNK });
      for await (const chunk of rs) {
        const buf = /** @type {Buffer} */ (chunk);
        stats.bytesRead += buf.length;
        let from = 0;
        let nl;
        while ((nl = buf.indexOf(10, from)) !== -1) {
          const piece = buf.subarray(from, nl);
          const line = pending.length ? Buffer.concat([...pending, piece]) : piece;
          pending = [];
          handleLine(line, lineStart);
          lineStart = pos + nl + 1;
          consumed = lineStart;
          from = nl + 1;
        }
        if (from < buf.length) pending.push(buf.subarray(from));
        pos += buf.length;
      }
    }

    const events = [...byId.values()].map(({ ev, tools }) => ({ ...ev, toolCalls: tools.size }));
    return {
      cursor: { path: file.path, size, mtimeMs: st.mtimeMs, offset: consumed, headHash },
      status,
      events,
      meta: [...metas.values()],
      handoffWrites: [...writes.values()],
      errors,
      stats,
    };
  }
}
