// @ts-check
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CacheStore, newState } from '../cache/store.mjs';
import { FileLock } from '../cache/lock.mjs';
import { ClaudeJsonlProvider } from '../providers/session/claude-jsonl-provider.mjs';
import { AutoHandoffProvider } from '../providers/memory/auto-handoff-adapter.mjs';
import { loadPricing } from '../pricing/pricing-provider.mjs';
import { runRefresh } from './refresh.mjs';
import { buildDataset } from './dataset.mjs';

/**
 * @typedef {import('../types.d.ts').Dataset} Dataset
 * @typedef {import('../types.d.ts').EngineStatus} EngineStatus
 * @typedef {import('../types.d.ts').SessionProvider} SessionProvider
 * @typedef {import('../types.d.ts').MemoryProvider} MemoryProvider
 * @typedef {import('./refresh.mjs').Progress} Progress
 * @typedef {import('./refresh.mjs').RefreshStats} RefreshStats
 * @typedef {import('../cache/store.mjs').CacheState} CacheState
 * @typedef {{ status: 'ok'|'partial'|'failed'|'skipped', reason?: string, error?: string, stats?: RefreshStats }} RefreshResult
 */

const DEFAULT_PRICING_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/pricing');

/**
 * Error text that is safe to show in the UI: no paths, no quoted (possibly content-bearing) fragments.
 * @param {any} err @param {string[]} dirs
 */
export function sanitizeError(err, dirs = []) {
  if (err instanceof SyntaxError) return 'invalid JSON data';
  let msg = String(err?.message ?? err ?? 'unknown error');
  for (const d of [...dirs, os.homedir()].filter(Boolean).sort((a, b) => b.length - a.length)) {
    msg = msg.split(d).join('<dir>').split(d.replace(/\\/g, '/')).join('<dir>');
  }
  msg = msg
    .replace(/(["'`]).*?\1/g, '$1…$1')
    .replace(/[A-Za-z]:[\\/][^\s,;:)]*/g, '<path>')
    .replace(/(^|[\s(])\/[^\s,;:)]+/g, '$1<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  const code = typeof err?.code === 'string' ? err.code : '';
  return code && !msg.includes(code) ? `${code}: ${msg}` : msg;
}

export class Engine {
  /**
   * @param {{
   *   configDir: string, dataDir: string, ttlSeconds?: number, keepMissing?: boolean, now?: () => number,
   *   pricingDir?: string, pricingOverridePath?: string, memoryDirs?: string[],
   *   onProgress?: (p: Progress) => void,
   *   sessionProvider?: SessionProvider, memoryProvider?: MemoryProvider,
   *   fsImpl?: import('../cache/atomic.mjs').FsImpl, lockTtlMs?: number, lockWaitMs?: number, scanConcurrency?: number,
   * }} opts
   */
  constructor(opts) {
    // Same default as Claude Code itself: CLAUDE_CONFIG_DIR, else ~/.claude.
    this.configDir = opts.configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    this.dataDir = opts.dataDir;
    this.ttlSeconds = opts.ttlSeconds ?? 60;
    this.keepMissing = opts.keepMissing ?? true;
    this.now = opts.now ?? Date.now;
    this.pricingDir = opts.pricingDir ?? DEFAULT_PRICING_DIR;
    this.pricingOverridePath = opts.pricingOverridePath ?? path.join(opts.dataDir, 'pricing.override.json');
    this.memoryDirs = opts.memoryDirs ?? ['docs/handoffs'];
    /** @type {((p: Progress) => void) | undefined} */
    this.onProgress = opts.onProgress;
    this.lockWaitMs = opts.lockWaitMs ?? 120_000;
    this.scanConcurrency = opts.scanConcurrency ?? 4;
    this.session = opts.sessionProvider ?? new ClaudeJsonlProvider({ configDir: this.configDir });
    this.memory = opts.memoryProvider ?? new AutoHandoffProvider({ dirs: this.memoryDirs });
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.store = new CacheStore({ dir: this.cacheDir, ...(opts.fsImpl ? { fsImpl: opts.fsImpl } : {}) });
    this.lock = new FileLock({ file: path.join(this.cacheDir, 'lock'), ttlMs: opts.lockTtlMs ?? Math.max(this.ttlSeconds * 1000, 5000), now: this.now });

    /** Stats of the last committed refresh by THIS instance (for diagnostics and tests). @type {RefreshStats | null} */
    this.lastRun = null;
    /** @type {CacheState} */ this._state = newState(new Date(this.now()).toISOString());
    this._loaded = false;
    /** @type {string | null} */ this._loadedStamp = null;
    this._eventsDropped = false; // raw events were consumed by a dataset build; reload before using them
    this._invalid = false; // on-disk cache exists but could not be used
    this._gen = 0;
    /** @type {Promise<void> | null} */ this._loading = null;
    /** @type {Promise<RefreshResult> | null} */ this._running = null;
    /** @type {Promise<void> | null} */ this._ensuring = null;
    /** @type {{ state: 'idle'|'running'|'failed', startedAt?: string, finishedAt?: string, filesDone?: number, filesTotal?: number, error?: string }} */
    this._r = { state: 'idle' };
    /** @type {string | null | undefined} */ this._peekStamp = undefined;
    /** @type {any} */ this._peek = null;
    /** @type {{ key: string, ds: Dataset } | null} */ this._ds = null;
    /** @type {{ key: string, p: Promise<Dataset> } | null} */ this._dsBuilding = null;
    /** @type {Set<string>} */ this._knownRoots = new Set();
  }

  /** Loads the store into memory when it changed on disk (never writes). */
  async _load(force = false) {
    if (this._loading) { await this._loading; if (!force) return; }
    const stamp = this.store.stamp();
    if (!force && this._loaded && stamp === this._loadedStamp) return;
    this._loading = (async () => {
      const { state, reason } = await this.store.load();
      this._invalid = !state && reason !== 'missing';
      this._state = state ?? newState(new Date(this.now()).toISOString());
      this._loadedStamp = stamp;
      this._eventsDropped = false;
      this._loaded = true;
      this._gen++;
    })();
    try { await this._loading; } finally { this._loading = null; }
  }

  /** Manifest summary, re-read (sync, small) only when the file changed. */
  _manifest() {
    const stamp = this.store.stamp();
    if (stamp !== this._peekStamp) { this._peek = this.store.peekManifest(); this._peekStamp = stamp; }
    return this._peek;
  }

  /** @returns {EngineStatus} */
  status() {
    const m = this._manifest();
    const updatedAt = m?.updatedAt || undefined;
    const own = this._r.state === 'running';
    const foreign = !own && this.lock.isLockedSync();
    /** @type {EngineStatus['cache']} */
    let cache;
    if (own || foreign) cache = 'refreshing';
    else if (!updatedAt || this._invalid) cache = 'empty';
    else cache = this.now() - Date.parse(updatedAt) > this.ttlSeconds * 1000 ? 'stale' : 'fresh';
    const c = m?.counts ?? {};
    /** @type {EngineStatus['refresh']} */
    let refresh;
    if (own || this._r.state === 'failed') refresh = { ...this._r };
    else if (foreign) refresh = { state: 'running' };
    else {
      const lr = m?.lastRefresh ?? {};
      const mine = this._r.finishedAt !== undefined && this._r.finishedAt === lr.finishedAt;
      refresh = { state: 'idle', ...(lr.startedAt ? { startedAt: lr.startedAt } : {}), ...(lr.finishedAt ? { finishedAt: lr.finishedAt } : {}), ...(mine ? { filesDone: this._r.filesDone, filesTotal: this._r.filesTotal } : {}) };
    }
    return {
      cache, ...(updatedAt ? { updatedAt } : {}), ttlSeconds: this.ttlSeconds, refresh,
      records: { events: c.events ?? 0, sessions: c.sessions ?? 0, handoffs: c.handoffs ?? 0, activities: c.activities ?? 0, projects: c.projects ?? 0 },
      errors: m?.lastRefresh?.errors ?? 0,
    };
  }

  /**
   * In-memory dataset, rebuilt when the store changed or the pricing table changed.
   * @returns {Promise<Dataset>}
   */
  async getDataset() {
    await this._load();
    const pricing = await loadPricing({ dataDir: this.pricingDir, overridePath: this.pricingOverridePath });
    let key = `${this._gen}|${pricing.version}`;
    if (this._ds?.key === key) return this._ds.ds;
    if (this._dsBuilding?.key === key) return this._dsBuilding.p;
    if (this._eventsDropped) { await this._load(true); key = `${this._gen}|${pricing.version}`; } // pricing changed after the raw events were released
    if (this._dsBuilding?.key === key) return this._dsBuilding.p;
    const state = this._state;
    const p = Promise.resolve().then(() => {
      // Raw events are released while pricing unless a refresh is using this state (it clones the events).
      const consume = !this._running && state === this._state;
      const ds = buildDataset(state, pricing, this.now(), { consume });
      if (consume) this._eventsDropped = true;
      this._ds = { key, ds };
      return ds;
    }).finally(() => { if (this._dsBuilding?.key === key) this._dsBuilding = null; });
    this._dsBuilding = { key, p };
    return p;
  }

  /**
   * Non-blocking freshness check: if the cache is empty/expired, starts a background refresh unless one is
   * already running (here or in another process). The returned promise never rejects.
   * @returns {Promise<void>}
   */
  ensureFresh() {
    if (this._running) return this._running.then(() => {});
    if (this._ensuring) return this._ensuring;
    this._ensuring = (async () => {
      try {
        await this._load();
        const s = this.status();
        if (s.cache === 'fresh' || s.cache === 'refreshing') return;
        await this._start(false, false);
      } catch { /* status carries failures */ }
    })().finally(() => { this._ensuring = null; });
    return this._ensuring;
  }

  /** Incremental refresh. Coalesces with a refresh already running in this instance. Never throws. @returns {Promise<RefreshResult>} */
  refresh() { return this._start(false, true); }

  /** Drops the cache and reprocesses everything (same lock). Never throws. @returns {Promise<RefreshResult>} */
  async rebuild() {
    while (this._running) await this._running.catch(() => {});
    return this._start(true, true);
  }

  /** @param {boolean} rebuild @param {boolean} wait @returns {Promise<RefreshResult>} */
  _start(rebuild, wait) {
    if (this._running) return this._running;
    const p = this._run(rebuild, wait).finally(() => { if (this._running === p) this._running = null; });
    this._running = p;
    return p;
  }

  /** @param {boolean} rebuild @param {boolean} wait @returns {Promise<RefreshResult>} */
  async _run(rebuild, wait) {
    const requestedMs = this.now();
    const startedAt = new Date(requestedMs).toISOString();
    this._r = { state: 'running', startedAt, filesDone: 0, filesTotal: 0 };
    let acquired = false;
    try {
      let waited = false;
      acquired = await this.lock.tryAcquire();
      if (!acquired) {
        if (!wait) { this._r = { state: 'idle' }; return { status: 'skipped', reason: 'locked' }; }
        waited = true;
        acquired = await this.lock.acquire({ timeoutMs: this.lockWaitMs });
        if (!acquired) throw Object.assign(new Error('timed out waiting for the refresh lock'), { code: 'ELOCK' });
      }
      await this._load(true); // under the lock: fresh view of what a peer may have written
      if (waited && !rebuild && this._state.updatedAt && Date.parse(this._state.updatedAt) >= requestedMs) {
        this._r = { state: 'idle' };
        return { status: 'skipped', reason: 'refreshed-by-peer' };
      }
      const pricing = await loadPricing({ dataDir: this.pricingDir, overridePath: this.pricingOverridePath });
      if (this._eventsDropped) await this._load(true); // a dataset build released the raw events meanwhile
      const base = rebuild ? newState(new Date(this.now()).toISOString()) : this._state;
      const res = await runRefresh({
        state: base, session: this.session, memory: /** @type {any} */ (this.memory), memoryDirs: this.memoryDirs,
        keepMissing: this.keepMissing, now: this.now, pricingVersion: pricing.version, ttlSeconds: this.ttlSeconds,
        concurrency: this.scanConcurrency,
        onProgress: (p) => {
          this._r = { ...this._r, filesDone: p.filesDone, filesTotal: p.filesTotal };
          this.onProgress?.(p);
        },
      });
      await this.store.save(res.state, rebuild ? undefined : res.dirty); // partitions first, manifest last
      this._state = res.state;
      this._loadedStamp = this.store.stamp();
      this._peekStamp = undefined;
      this._invalid = false;
      this._gen++;
      this.lastRun = res.stats;
      this._r = { state: 'idle', startedAt, finishedAt: res.state.updatedAt, filesDone: res.filesDone, filesTotal: res.filesTotal };
      return { status: res.status, stats: res.stats };
    } catch (err) {
      // The previous valid cache (disk and memory) is untouched.
      const error = sanitizeError(err, [this.configDir, this.dataDir]);
      this._r = { ...this._r, state: 'failed', finishedAt: new Date(this.now()).toISOString(), error };
      return { status: 'failed', error };
    } finally {
      if (acquired) await this.lock.release().catch(() => {});
    }
  }

  /**
   * Markdown body of a handoff, read from disk on demand. The id must exist in the current dataset;
   * the path comes from the dataset, never from the caller, and the provider re-checks realpath containment.
   * @param {string} handoffId @returns {Promise<string>}
   */
  async readHandoffBody(handoffId) {
    if (typeof handoffId !== 'string' || !handoffId) throw new Error('invalid handoff id');
    const ds = await this.getDataset();
    const h = ds.handoffs.find((x) => x.id === handoffId);
    if (!h) throw new Error('unknown handoff');
    if (!this._knownRoots.has(h.projectRoot)) {
      await this.memory.discover([h.projectRoot]); // registers the root with the provider's containment check
      this._knownRoots.add(h.projectRoot);
    }
    return this.memory.readBody(h);
  }
}
