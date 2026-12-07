// @ts-check
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withRetry } from './atomic.mjs';

/**
 * @typedef {{ pid: number, token: string, startedAt: number, heartbeat: number }} LockInfo
 */

/** @type {Set<FileLock>} */
const HELD = new Set();
let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => {
    for (const l of HELD) l.releaseSync();
  });
}

/** @param {number} pid */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (/** @type {any} */ err) {
    return err?.code === 'EPERM'; // exists but not ours
  }
}

/**
 * Cross-process advisory lock: a file created with `wx` holding pid + heartbeat.
 * Stale when the owner pid is dead OR the heartbeat is older than 2x TTL. Released on process exit.
 * Note: two engines in the SAME process share a pid, so contention there is decided by the
 * file's existence and heartbeat only (which is what we want).
 */
export class FileLock {
  /**
   * @param {{ file: string, ttlMs?: number, now?: () => number, isPidAlive?: (pid: number) => boolean, heartbeatMs?: number }} opts
   */
  constructor({ file, ttlMs = 60_000, now = Date.now, isPidAlive: alive = isPidAlive, heartbeatMs }) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.now = now;
    this.alive = alive;
    this.heartbeatMs = heartbeatMs ?? Math.max(200, Math.floor(ttlMs / 4));
    /** @type {string | null} */
    this.token = null;
    /** @type {NodeJS.Timeout | null} */
    this.timer = null;
  }

  get held() { return this.token !== null; }

  /** @returns {LockInfo | null} null when absent; `{pid:0,...}` style info when unreadable */
  #readSync() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return null; }
    try {
      const o = JSON.parse(raw);
      if (o && typeof o.pid === 'number' && typeof o.token === 'string') {
        return { pid: o.pid, token: o.token, startedAt: Number(o.startedAt) || 0, heartbeat: Number(o.heartbeat) || 0 };
      }
    } catch { /* partially written: fall through */ }
    // Unreadable content: judge by file mtime so a half-written lock is not stolen immediately.
    try {
      const st = fs.statSync(this.file);
      return { pid: 0, token: '', startedAt: st.mtimeMs, heartbeat: st.mtimeMs };
    } catch { return null; }
  }

  /** @param {LockInfo} info */
  #isStale(info) {
    if (info.pid > 0 && !this.alive(info.pid)) return true;
    return this.now() - info.heartbeat > 2 * this.ttlMs;
  }

  /** True when a live lock (held by anyone) exists. Sync, cheap: safe to call from status(). */
  isLockedSync() {
    const info = this.#readSync();
    return !!info && !this.#isStale(info);
  }

  /** @returns {Promise<boolean>} true when acquired */
  async tryAcquire() {
    if (this.token) return true;
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = randomBytes(8).toString('hex');
      const t = this.now();
      try {
        const fh = await fsp.open(this.file, 'wx');
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: t, heartbeat: t }));
          await fh.sync();
        } finally { await fh.close(); }
        this.token = token;
        HELD.add(this);
        hookExit();
        this.#startHeartbeat();
        return true;
      } catch (/** @type {any} */ err) {
        if (err?.code !== 'EEXIST') {
          if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') return false; // being deleted by another process
          throw err;
        }
      }
      const info = this.#readSync();
      if (!info) continue; // vanished between attempts
      if (!this.#isStale(info)) return false;
      // Takeover: only unlink if it is still the same stale lock we inspected.
      const again = this.#readSync();
      if (again && again.token === info.token && again.heartbeat === info.heartbeat) {
        try { await withRetry(() => fsp.unlink(this.file)); } catch { /* someone else won */ }
      }
    }
    return false;
  }

  /**
   * Polls until acquired or `timeoutMs` passes.
   * @param {{ timeoutMs?: number, pollMs?: number }} [opts] @returns {Promise<boolean>}
   */
  async acquire({ timeoutMs = 120_000, pollMs = 50 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await this.tryAcquire()) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  #startHeartbeat() {
    this.timer = setInterval(() => { this.heartbeat().catch(() => {}); }, this.heartbeatMs);
    this.timer.unref?.();
  }

  /** Refreshes the heartbeat (only while we still own the file). */
  async heartbeat() {
    if (!this.token) return;
    const info = this.#readSync();
    if (!info || info.token !== this.token) { this.#forget(); return; }
    const fh = await fsp.open(this.file, 'r+');
    try {
      const body = JSON.stringify({ pid: process.pid, token: this.token, startedAt: info.startedAt, heartbeat: this.now() });
      await fh.truncate(0);
      await fh.writeFile(body, { encoding: 'utf8' });
    } finally { await fh.close(); }
  }

  #forget() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.token = null;
    HELD.delete(this);
  }

  releaseSync() {
    if (!this.token) return;
    const info = this.#readSync();
    if (info && info.token === this.token) {
      try { fs.unlinkSync(this.file); } catch { /* best effort */ }
    }
    this.#forget();
  }

  async release() {
    if (!this.token) return;
    const info = this.#readSync();
    const mine = !!info && info.token === this.token;
    this.#forget();
    if (mine) {
      try { await withRetry(() => fsp.unlink(this.file)); } catch (/** @type {any} */ err) { if (err?.code !== 'ENOENT') throw err; }
    }
  }
}
