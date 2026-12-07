// @ts-check
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileAtomic, removeFile } from './atomic.mjs';

/**
 * @typedef {import('../types.d.ts').UsageEvent} UsageEvent
 * @typedef {import('../types.d.ts').SessionMeta} SessionMeta
 * @typedef {import('../types.d.ts').HandoffWriteEvidence} HandoffWriteEvidence
 * @typedef {import('../types.d.ts').Handoff} Handoff
 * @typedef {import('../types.d.ts').Activity} Activity
 * @typedef {import('./atomic.mjs').FsImpl} FsImpl
 *
 * @typedef {{ path: string, kind: 'session'|'subagent', sessionId: string, agentId: string, subagentType?: string,
 *   size: number, mtimeMs: number, offset: number, headHash: string, status: 'ok'|'missing'|'truncated'|'corrupt' }} FileEntry
 * @typedef {{ source: string, offset?: number, reason: string }} StoredError
 * @typedef {{ fingerprint: string, handoffs: Handoff[], activities: Activity[] }} HandoffRoot
 * @typedef {{ startedAt?: string, finishedAt?: string, status?: 'ok'|'partial'|'failed', records?: number, errors?: number }} LastRefresh
 * @typedef {{
 *   createdAt: string, updatedAt: string, pricingVersion: string, ttlSeconds: number, lastRefresh: LastRefresh,
 *   counts: { events: number, sessions: number, handoffs: number, activities: number, projects: number },
 *   files: Record<string, FileEntry>,
 *   events: Map<string, UsageEvent>,
 *   fileMeta: Record<string, Record<string, SessionMeta>>,
 *   evidence: HandoffWriteEvidence[],
 *   handoffRoots: Record<string, HandoffRoot>,
 *   errors: StoredError[], errorTotal: number,
 * }} CacheState
 */

export const SCHEMA_VERSION = 1;
export const MAX_STORED_ERRORS = 1000;

/** @param {string} iso @returns {CacheState} */
export function newState(iso) {
  return {
    createdAt: iso, updatedAt: '', pricingVersion: '', ttlSeconds: 60, lastRefresh: {},
    counts: { events: 0, sessions: 0, handoffs: 0, activities: 0, projects: 0 },
    files: {}, events: new Map(), fileMeta: {}, evidence: [], handoffRoots: {}, errors: [], errorTotal: 0,
  };
}

const sha1 = (/** @type {string} */ s) => createHash('sha1').update(s).digest('hex');
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** @returns {(s: any) => any} returns the first-seen instance of an equal string */
export function makeInterner() {
  /** @type {Map<string, string>} */
  const pool = new Map();
  return (s) => {
    if (typeof s !== 'string') return s;
    const hit = pool.get(s);
    if (hit !== undefined) return hit;
    pool.set(s, s);
    return s;
  };
}

/** Interns the repeated string fields of an event in place. @param {any} ev @param {(s: any) => any} I */
export function internEvent(ev, I) {
  ev.sessionId = I(ev.sessionId); ev.agentId = I(ev.agentId); ev.cwd = I(ev.cwd); ev.model = I(ev.model);
  if (ev.gitBranch !== undefined) ev.gitBranch = I(ev.gitBranch);
  if (ev.claudeVersion !== undefined) ev.claudeVersion = I(ev.claudeVersion);
  if (ev.source) { ev.source.provider = I(ev.source.provider); ev.source.file = I(ev.source.file); }
  if (Array.isArray(ev.alsoSeenIn)) ev.alsoSeenIn = ev.alsoSeenIn.map(I);
}

/** @param {string} ts */
export function monthOf(ts) {
  return /^\d{4}-\d{2}/.test(ts) ? ts.slice(0, 7) : 'unknown';
}

/**
 * Partitioned JSON cache (docs/research/SCHEMAS.md). The manifest is written LAST; every partition
 * is covered by a hash in the manifest, so a partition that does not match the manifest (crash between
 * the partition write and the manifest write, or a corrupt file) makes the cache read as EMPTY
 * (and therefore rebuilt) instead of silently mixing generations. Never throws on load.
 */
export class CacheStore {
  /** @param {{ dir: string, schemaVersion?: number, fsImpl?: FsImpl, loadRetries?: number }} opts */
  constructor({ dir, schemaVersion = SCHEMA_VERSION, fsImpl, loadRetries = 3 }) {
    this.dir = dir;
    this.schemaVersion = schemaVersion;
    this.fs = fsImpl ?? fsp;
    this.loadRetries = loadRetries;
    /** @type {Record<string, string>} partition name -> hash of what is on disk */
    this.written = {};
  }

  get manifestPath() { return path.join(this.dir, 'manifest.json'); }
  /** @param {string} name */
  partPath(name) { return path.join(this.dir, `${name}.json`); }

  /** Cheap change detector (sync stat of the manifest). null when absent. */
  stamp() {
    try {
      const st = fs.statSync(this.manifestPath);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch { return null; }
  }

  /** Sync read of the manifest only (small). null when absent / corrupt / old schema. @returns {any} */
  peekManifest() {
    try {
      const m = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
      return m && m.schemaVersion === this.schemaVersion && m.files && typeof m.files === 'object' ? m : null;
    } catch { return null; }
  }

  /**
   * @returns {Promise<{ state: CacheState | null, reason?: 'missing'|'corrupt'|'schema'|'partition' }>}
   */
  async load() {
    for (let attempt = 0; ; attempt++) {
      const r = await this.#loadOnce();
      // A writer may be mid-commit: partitions newer than the manifest. Give it a moment.
      if (r.state || r.reason === 'missing' || r.reason === 'schema' || attempt >= this.loadRetries) {
        if (!r.state) this.written = {};
        return r;
      }
      await sleep(40 * (attempt + 1));
    }
  }

  async #loadOnce() {
    let raw;
    try { raw = await this.fs.readFile(this.manifestPath, 'utf8'); } catch { return { state: null, reason: /** @type {const} */ ('missing') }; }
    /** @type {any} */ let m;
    try { m = JSON.parse(raw); } catch { return { state: null, reason: /** @type {const} */ ('corrupt') }; }
    if (!m || typeof m !== 'object') return { state: null, reason: /** @type {const} */ ('corrupt') };
    if (m.schemaVersion !== this.schemaVersion) return { state: null, reason: /** @type {const} */ ('schema') };
    if (!m.files || typeof m.files !== 'object' || !m.partitions || !Array.isArray(m.partitions.usage) || !m.partitionHashes) {
      return { state: null, reason: /** @type {const} */ ('corrupt') };
    }
    // Partitions are read, verified and folded into the state ONE AT A TIME, so only a single partition's
    // text and parsed tree is alive at once (not all of them plus the final state). Repeated strings
    // (session / agent ids, cwd, model, file paths) are interned so 125k events share a few thousand strings.
    const state = newState(String(m.createdAt ?? ''));
    state.updatedAt = String(m.updatedAt ?? '');
    state.pricingVersion = String(m.pricingVersion ?? '');
    state.ttlSeconds = Number(m.ttlSeconds) || 60;
    state.lastRefresh = m.lastRefresh && typeof m.lastRefresh === 'object' ? m.lastRefresh : {};
    state.counts = { ...state.counts, ...(m.counts ?? {}) };
    state.files = m.files;
    const interner = makeInterner();
    /** @param {string} name @returns {Promise<{ part: any } | { fail: 'partition'|'schema' }>} */
    const readPart = async (name) => {
      let txt;
      try { txt = await this.fs.readFile(this.partPath(name), 'utf8'); } catch { return { fail: /** @type {const} */ ('partition') }; }
      if (sha1(txt) !== m.partitionHashes[name]) return { fail: /** @type {const} */ ('partition') };
      /** @type {any} */ let part;
      try { part = JSON.parse(txt); } catch { return { fail: /** @type {const} */ ('partition') }; }
      if (!part || part.schemaVersion !== this.schemaVersion) return { fail: /** @type {const} */ ('schema') };
      return { part };
    };
    for (const x of m.partitions.usage) {
      const r = await readPart(`usage/${x}`);
      if ('fail' in r) return { state: null, reason: r.fail };
      for (const ev of r.part.events ?? []) { internEvent(ev, interner); state.events.set(ev.id, ev); }
    }
    for (const name of ['sessions', 'handoffs', 'errors']) {
      const r = await readPart(name);
      if ('fail' in r) return { state: null, reason: r.fail };
      const part = r.part;
      if (name === 'sessions') { state.fileMeta = part.fileMeta ?? {}; state.evidence = part.evidence ?? []; }
      else if (name === 'handoffs') state.handoffRoots = part.roots ?? {};
      else { state.errors = part.items ?? []; state.errorTotal = Number(part.total) || state.errors.length; }
    }
    this.written = { ...m.partitionHashes };
    return { state };
  }

  /**
   * Persists `state`. Only partitions in `dirty` are re-serialized (all when omitted); a partition whose
   * serialized hash equals what is already on disk is not rewritten. Manifest goes last.
   * @param {CacheState} state @param {Set<string>} [dirty] names like 'usage/2026-12', 'sessions', 'handoffs', 'errors'
   */
  async save(state, dirty) {
    /** @type {Map<string, UsageEvent[]>} */
    const byMonth = new Map();
    for (const ev of state.events.values()) {
      const k = monthOf(ev.ts);
      let a = byMonth.get(k);
      if (!a) byMonth.set(k, (a = []));
      a.push(ev);
    }
    const months = [...byMonth.keys()].sort();
    const all = !dirty;
    const want = (/** @type {string} */ n) => all || /** @type {Set<string>} */ (dirty).has(n) || this.written[n] === undefined;
    /** @type {Record<string, string>} */
    const hashes = {};
    const v = this.schemaVersion;

    /** @param {string} name @param {() => any} build */
    const put = async (name, build) => {
      if (!want(name)) { hashes[name] = this.written[name]; return; }
      const txt = JSON.stringify(build());
      const h = sha1(txt);
      hashes[name] = h;
      if (this.written[name] === h && fs.existsSync(this.partPath(name))) return;
      await writeFileAtomic(this.partPath(name), txt, { fsImpl: this.fs });
      this.written[name] = h;
    };

    for (const mo of months) {
      await put(`usage/${mo}`, () => ({
        schemaVersion: v, month: mo,
        events: /** @type {UsageEvent[]} */ (byMonth.get(mo)).slice().sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : 1)),
      }));
    }
    await put('sessions', () => ({ schemaVersion: v, fileMeta: state.fileMeta, evidence: state.evidence }));
    await put('handoffs', () => ({ schemaVersion: v, roots: state.handoffRoots }));
    await put('errors', () => ({ schemaVersion: v, total: state.errorTotal, items: state.errors }));

    const manifest = {
      schemaVersion: v, createdAt: state.createdAt, updatedAt: state.updatedAt, pricingVersion: state.pricingVersion,
      ttlSeconds: state.ttlSeconds, lastRefresh: state.lastRefresh, counts: state.counts,
      files: state.files,
      partitions: { usage: months, other: ['sessions', 'handoffs', 'errors'] },
      partitionHashes: hashes,
    };
    await writeFileAtomic(this.manifestPath, JSON.stringify(manifest), { fsImpl: this.fs });
    this.written = hashes;
    await this.#sweep(new Set(months));
  }

  /** Removes usage partitions no longer listed and leftover *.tmp files. Best effort. @param {Set<string>} months */
  async #sweep(months) {
    try {
      for (const f of await this.fs.readdir(path.join(this.dir, 'usage'))) {
        const m = /^(.+)\.json$/.exec(f);
        if ((m && !months.has(m[1])) || f.endsWith('.tmp')) await removeFile(path.join(this.dir, 'usage', f), this.fs);
      }
      for (const f of await this.fs.readdir(this.dir)) if (f.endsWith('.tmp')) await removeFile(path.join(this.dir, f), this.fs);
    } catch { /* best effort */ }
  }

  /** Deletes the cache (manifest first so readers see "empty" immediately). Keeps the lock file. */
  async clear() {
    await removeFile(this.manifestPath, this.fs);
    for (const n of ['sessions', 'handoffs', 'errors']) await removeFile(this.partPath(n), this.fs);
    try {
      for (const f of await this.fs.readdir(path.join(this.dir, 'usage'))) await removeFile(path.join(this.dir, 'usage', f), this.fs);
    } catch { /* no usage dir */ }
    this.written = {};
  }
}
