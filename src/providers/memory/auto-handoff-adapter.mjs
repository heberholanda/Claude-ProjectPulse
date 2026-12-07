// @ts-check
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseHandoff } from './handoff-parser.mjs';

/** @typedef {import('../../types.d.ts').Handoff} Handoff */
/** @typedef {import('../../types.d.ts').Activity} Activity */
/** @typedef {import('../../types.d.ts').MemoryProvider} MemoryProvider */

const MAX_BYTES = 5 * 1024 * 1024;
const sha1 = (/** @type {string} */ s) => createHash('sha1').update(s).digest('hex');

/** @param {string} p */
function normalizeRoot(p) {
  let n = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') n = n.toLowerCase();
  return n;
}

/** True when `child` is strictly inside `root` (both already realpath'd). */
function isInside(/** @type {string} */ root, /** @type {string} */ child) {
  const rel = path.relative(root, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** @implements {MemoryProvider} */
export class AutoHandoffProvider {
  /** @param {{ dirs?: string[] }} [opts] */
  constructor(opts = {}) {
    this.id = 'auto-handoff';
    this.dirs = opts.dirs && opts.dirs.length ? opts.dirs : ['docs/handoffs'];
    /** @type {Map<string, string>} resolved project root -> its realpath */
    this._knownRoots = new Map();
  }

  /** @param {string[]} projectRoots @returns {Promise<Handoff[]>} */
  async discover(projectRoots) {
    return (await this.scan(projectRoots)).handoffs;
  }

  /**
   * Like discover, but also returns the cards (the file is read once).
   * @param {string[]} projectRoots
   * @returns {Promise<{ handoffs: Handoff[], activities: Activity[] }>}
   */
  async scan(projectRoots) {
    /** @type {Handoff[]} */ const handoffs = [];
    /** @type {Activity[]} */ const activities = [];
    const seen = new Set();
    for (const rootIn of projectRoots) {
      const root = path.resolve(rootIn);
      let realRoot;
      try { realRoot = await fs.realpath(root); } catch { continue; }
      this._knownRoots.set(root, realRoot);
      for (const dir of this.dirs) {
        const dirPath = path.join(root, dir);
        let realDir;
        try { realDir = await fs.realpath(dirPath); } catch { continue; }
        if (realDir !== realRoot && !isInside(realRoot, realDir)) continue;
        let entries;
        try { entries = await fs.readdir(dirPath, { withFileTypes: true }); } catch { continue; }
        entries.sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const ent of entries) {
          if (!/\.md$/i.test(ent.name)) continue;
          const absPath = path.join(dirPath, ent.name);
          let real, st;
          try { real = await fs.realpath(absPath); st = await fs.stat(real); } catch { continue; }
          if (!st.isFile() || !isInside(realRoot, real)) continue;
          const relPath = path.relative(root, absPath).replace(/\\/g, '/');
          const id = sha1(`${normalizeRoot(root)}|${relPath}`);
          if (seen.has(id)) continue;
          seen.add(id);
          let body = '';
          if (st.size <= MAX_BYTES) {
            try { body = await fs.readFile(real, 'utf8'); } catch { continue; }
          }
          // Oversized files are parsed as empty (status 'invalid') instead of being loaded.
          const { handoff, activities: acts } = parseHandoff(body, { name: ent.name, mtimeMs: st.mtimeMs, size: st.size, handoffId: id });
          handoffs.push({ ...handoff, projectRoot: root, relPath, absPath });
          for (const a of acts) activities.push({ ...a, handoffId: id });
        }
      }
    }
    return { handoffs, activities };
  }

  /** @param {Handoff} handoff @returns {Promise<string>} */
  async readBody(handoff) {
    const root = path.resolve(handoff.projectRoot);
    const realRoot = this._knownRoots.get(root);
    if (!realRoot) throw new Error('unknown project root');
    let real;
    try { real = await fs.realpath(handoff.absPath); } catch { throw new Error('handoff not readable'); }
    if (!isInside(realRoot, real) || !/\.md$/i.test(real)) throw new Error('path outside known roots');
    const st = await fs.stat(real);
    if (!st.isFile() || st.size > MAX_BYTES) throw new Error('handoff not readable');
    return fs.readFile(real, 'utf8');
  }

  /**
   * @param {string} markdown
   * @param {{ name: string, mtimeMs: number, size: number, handoffId?: string }} file
   */
  parse(markdown, file) {
    return parseHandoff(markdown, file);
  }
}
