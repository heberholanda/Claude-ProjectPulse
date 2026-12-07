// @ts-check
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { normalizePathInfo, normalizePath, basename, systemKind } from './paths.mjs';

/** @typedef {import('../types.d.ts').Project} Project */

/**
 * @typedef {Object} FsAdapter  Synchronous, minimal and injectable for tests.
 * @property {(p: string) => boolean} isDir
 * @property {(p: string) => boolean} isFile
 * @property {(p: string) => string | null} readText  null when missing/unreadable
 */

/**
 * @typedef {Object} ResolvedProject
 * @property {string} id
 * @property {string} name
 * @property {string} rootPath       display-form root where the cwd's .git (or folder) was found (the worktree root)
 * @property {string} [mainRootPath] main repo root (parent of the common dir)
 * @property {string} [commonDir]
 * @property {'repo'|'folder'|'system'} kind
 * @property {string} [gitRemote]
 * @property {boolean} isWorktree
 * @property {string} [branch]
 * @property {boolean} exists        whether the cwd exists on disk
 */

/** @type {FsAdapter} */
export const realFs = {
  isDir: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
  isFile: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  readText: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } },
};

const sha1 = (/** @type {string} */ s) => createHash('sha1').update(s).digest('hex');
const dirname = (/** @type {string} */ p) => {
  if (p === '/' || /^[A-Za-z]:\/?$/.test(p)) return p;
  const i = p.lastIndexOf('/');
  if (i < 0) return p;
  if (i === 0) return '/';
  if (/^[A-Za-z]:$/.test(p.slice(0, i))) return p.slice(0, i) + '/';
  return p.slice(0, i);
};
const isAbs = (/** @type {string} */ p) => /^([A-Za-z]:[\\/]|[\\/])/.test(p);
const resolveFrom = (/** @type {string} */ base, /** @type {string} */ rel) =>
  normalizePathInfo(isAbs(rel) ? rel : base.replace(/\/+$/, '') + '/' + rel.replace(/\\/g, '/')).displayPath;

/** Strips credentials from a URL: https://user:token@host/x -> https://host/x */
export function sanitizeRemote(/** @type {string} */ url) {
  return url.trim().replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]*@/, '$1');
}

/** @param {string | null} cfg */
export function parseOriginUrl(cfg) {
  if (!cfg) return undefined;
  let inOrigin = false;
  for (const raw of cfg.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) { inOrigin = /^\[remote\s+"origin"\s*\]$/.test(line); continue; }
    if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/.exec(line);
      if (m) return sanitizeRemote(m[1]);
    }
  }
  return undefined;
}

/** @param {string | null} head */
export function parseHead(head) {
  if (!head) return undefined;
  const h = head.trim();
  const m = /^ref:\s*refs\/heads\/(.+)$/.exec(h);
  if (m) return m[1];
  if (/^ref:/.test(h)) return h.replace(/^ref:\s*/, '');
  return /^[0-9a-f]{7,}$/i.test(h) ? h.slice(0, 7) : undefined;
}

export class ProjectResolver {
  /** @param {{ fsAdapter?: FsAdapter, home?: string }} [opts] */
  constructor(opts = {}) {
    this.fs = opts.fsAdapter ?? realFs;
    this.home = opts.home;
    /** @type {Map<string, ResolvedProject>} */
    this.cache = new Map();
  }

  /** @param {string} cwd @returns {ResolvedProject} */
  resolve(cwd) {
    const info = normalizePathInfo(cwd);
    const hit = this.cache.get(info.path);
    if (hit) return hit;
    let r;
    try { r = this.#resolve(info); } catch { r = this.#folder(info); }
    this.cache.set(info.path, r);
    return r;
  }

  /** @param {{path: string, displayPath: string}} info @returns {ResolvedProject} */
  #resolve(info) {
    const sys = systemKind(info.displayPath, { home: this.home });
    if (sys) {
      return { id: sha1('system:' + sys), name: `System (${sys})`, rootPath: info.path, kind: 'system', isWorktree: false, exists: this.fs.isDir(info.displayPath) };
    }
    const exists = this.fs.isDir(info.displayPath);
    const found = this.#findRepo(info.displayPath);
    if (!found) return { ...this.#folder(info), exists };
    return { ...found, exists };
  }

  /** @param {{path: string, displayPath: string}} info @returns {ResolvedProject} */
  #folder(info) {
    return { id: sha1(info.path), name: basename(info.displayPath) || info.displayPath, rootPath: info.path, kind: 'folder', isWorktree: false, exists: this.fs.isDir(info.displayPath) };
  }

  /** Climbs from `start` looking for `.git`. @param {string} start @returns {Omit<ResolvedProject,'exists'> | null} */
  #findRepo(start) {
    let dir = start;
    for (let guard = 0; guard < 64; guard++) {
      if (systemKind(dir, { home: this.home })) return null; // never adopt a repo at/above HOME or system roots
      const dotGit = dir.replace(/\/+$/, '') + '/.git';
      if (this.fs.isDir(dotGit)) return this.#build(dir, dotGit, false);
      if (this.fs.isFile(dotGit)) {
        const m = /^gitdir:\s*(.+)$/m.exec(this.fs.readText(dotGit) ?? '');
        if (m) {
          const gitdir = resolveFrom(dir, m[1].trim());
          const cd = this.fs.readText(gitdir + '/commondir');
          if (cd && cd.trim()) return this.#build(dir, resolveFrom(gitdir, cd.trim()), true, gitdir);
          if (/\/modules\//.test(gitdir)) {
            // submodule: attribute to the parent repo when there is one
            const parent = this.#findRepo(dirname(dir));
            if (parent) return parent;
            return this.#build(dir, gitdir, false, gitdir);
          }
          return this.#build(dir, gitdir, false, gitdir);
        }
      }
      const up = dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
    return null;
  }

  /**
   * @param {string} root worktree/toplevel dir  @param {string} commonDir  @param {boolean} isWorktree  @param {string} [gitdir]
   * @returns {Omit<ResolvedProject,'exists'>}
   */
  #build(root, commonDir, isWorktree, gitdir) {
    const cdInfo = normalizePathInfo(commonDir);
    const mainRoot = basename(cdInfo.displayPath) === '.git' ? dirname(cdInfo.displayPath) : cdInfo.displayPath;
    const head = this.fs.readText((gitdir ?? cdInfo.displayPath) + '/HEAD');
    /** @type {Omit<ResolvedProject,'exists'>} */
    const out = {
      id: sha1(cdInfo.path),
      name: basename(mainRoot),
      rootPath: normalizePath(root),
      mainRootPath: normalizePath(mainRoot),
      commonDir: cdInfo.path,
      kind: 'repo',
      isWorktree,
    };
    const remote = parseOriginUrl(this.fs.readText(cdInfo.displayPath + '/config'));
    if (remote) out.gitRemote = remote;
    const branch = parseHead(head);
    if (branch) out.branch = branch;
    return out;
  }
}

/**
 * Aggregates resolved projects (one per id). Optional per-item `ts` / `firstTs` / `lastTs` feed activity bounds.
 * @param {Array<ResolvedProject & { ts?: string, firstTs?: string, lastTs?: string, branches?: string[] }>} resolved
 * @returns {Project[]}
 */
export function mergeProjects(resolved) {
  /** @type {Map<string, Project>} */
  const map = new Map();
  for (const r of resolved) {
    let p = map.get(r.id);
    if (!p) {
      p = { id: r.id, name: r.name, rootPaths: [], branches: [], kind: r.kind };
      map.set(r.id, p);
    }
    if (r.rootPath && !p.rootPaths.includes(r.rootPath)) p.rootPaths.push(r.rootPath);
    for (const b of [r.branch, ...(r.branches ?? [])]) if (b && !p.branches.includes(b)) p.branches.push(b);
    if (r.gitRemote && !p.gitRemote) p.gitRemote = r.gitRemote;
    for (const t of [r.ts, r.firstTs]) if (t && (!p.firstActivityTs || t < p.firstActivityTs)) p.firstActivityTs = t;
    for (const t of [r.ts, r.lastTs]) if (t && (!p.lastActivityTs || t > p.lastActivityTs)) p.lastActivityTs = t;
  }
  return [...map.values()];
}
