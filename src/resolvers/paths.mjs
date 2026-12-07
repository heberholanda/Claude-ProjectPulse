// @ts-check
import os from 'node:os';
import nodePath from 'node:path';

const WIN_DRIVE = /^[a-zA-Z]:/;

/**
 * Normalizes a path: absolute, '/' separators, no `\?\` prefix, no trailing slash,
 * lower-cased on win32 (case-insensitive FS). Windows-style paths ("C:\x", UNC) are
 * handled textually so the result does not depend on the host platform.
 * @param {string} p
 * @param {{ caseInsensitive?: boolean }} [opts]
 * @returns {{ path: string, displayPath: string }} path = comparison/id form; displayPath = same shape, original case
 */
export function normalizePathInfo(p, opts = {}) {
  let s = String(p ?? '').trim();
  s = s.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').replace(/^\/\/\?\//, '');
  const winStyle = WIN_DRIVE.test(s) || s.startsWith('\\\\');
  let display;
  if (winStyle) {
    s = s.replace(/\\/g, '/');
    const unc = s.startsWith('//');
    let drive = '';
    if (WIN_DRIVE.test(s)) { drive = s.slice(0, 2); s = s.slice(2); }
    let norm = nodePath.posix.normalize(unc ? s.replace(/^\/+/, '/') : (s || '/'));
    if (!norm.startsWith('/')) norm = '/' + norm; // "C:foo" -> "C:/foo"
    norm = norm.replace(/\/+$/, '');
    display = unc ? '/' + norm : drive + norm;
    if (drive && norm === '') display = drive + '/';
    if (drive) display = drive[0].toUpperCase() + display.slice(1);
  } else if (s.startsWith('/')) {
    display = nodePath.posix.normalize(s.replace(/\\/g, '/'));
    if (display.length > 1) display = display.replace(/\/+$/, '');
  } else {
    display = nodePath.resolve(s).replace(/\\/g, '/').replace(WIN_DRIVE, (m) => m.toUpperCase());
    if (display.length > 3) display = display.replace(/\/+$/, '');
  }
  if (/^[A-Za-z]:$/.test(display)) display += '/';
  const ci = opts.caseInsensitive ?? process.platform === 'win32';
  return { path: ci ? display.toLowerCase() : display, displayPath: display };
}

/** @param {string} p @param {{ caseInsensitive?: boolean }} [opts] */
export function normalizePath(p, opts) { return normalizePathInfo(p, opts).path; }

/** @param {string} p */
export function basename(p) {
  const n = normalizePathInfo(p, { caseInsensitive: false }).displayPath.replace(/\/+$/, '');
  return n.slice(n.lastIndexOf('/') + 1) || n;
}

/**
 * Classifies "non-project" locations. Returns a stable label or null.
 * @param {string} p
 * @param {{ home?: string }} [opts]
 * @returns {string | null} label: 'root' | 'windows' | 'home' | 'users' | 'temp' | 'claude-scratch' | 'posix-system'
 */
export function systemKind(p, opts = {}) {
  const n = normalizePath(p, { caseInsensitive: true });
  const home = normalizePath(opts.home ?? os.homedir(), { caseInsensitive: true });
  if (n === '/' || /^[a-z]:\/?$/.test(n)) return 'root';
  if (/^[a-z]:\/(windows|program files|program files \(x86\)|programdata)(\/|$)/.test(n)) return 'windows';
  if (/\/appdata\/roaming\/claude\/(local-agent-mode-sessions\/)?scratch-workspaces(\/|$)/.test(n)
    || /\/appdata\/roaming\/claude\/scratch/.test(n)) return 'claude-scratch';
  if (/\/appdata\/local\/temp(\/|$)/.test(n) || /^\/(tmp|var\/tmp|var\/folders|private\/tmp|private\/var\/folders)(\/|$)/.test(n)) return 'temp';
  if (n === home) return 'home';
  if (/^[a-z]:\/users\/?[^/]*$/.test(n) || /^\/(users|home)(\/[^/]+)?$/.test(n)) return 'users';
  if (/^\/(usr|etc|bin|sbin|lib|proc|sys|dev)(\/|$)/.test(n)) return 'posix-system';
  return null;
}

/** @param {string} p @param {{ home?: string }} [opts] */
export function isSystemPath(p, opts) { return systemKind(p, opts) !== null; }
