// @ts-check
import { realpath, stat, readFile } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_UI_DIR = fileURLToPath(new URL('../../ui', import.meta.url));

const TYPES = /** @type {Record<string, string>} */ ({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
});
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Resolve a request pathname to a file inside uiDir. Returns null for anything suspicious.
 * @param {string} uiDir
 * @param {string} pathname raw (still percent-encoded) URL pathname
 * @returns {Promise<{file: string, ext: string} | null>}
 */
export async function resolveStatic(uiDir, pathname) {
  let p;
  try { p = decodeURIComponent(pathname); } catch { return null; }
  if (p === '/') p = '/index.html';
  if (p.includes('\0') || p.includes('\\') || !p.startsWith('/')) return null;
  const segments = p.slice(1).split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.') || /[:*?"<>|]/.test(s))) return null;
  const dot = p.lastIndexOf('.');
  const ext = dot > p.lastIndexOf('/') ? p.slice(dot).toLowerCase() : '';
  if (!(ext in TYPES)) return null;
  try {
    const root = await realpath(uiDir);
    const real = await realpath(join(root, ...segments));
    const rel = relative(root, real);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null; // symlink / junction escape
    const st = await stat(real);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return { file: real, ext };
  } catch { return null; }
}

/**
 * @param {{ method?: string }} req
 * @param {string} pathname
 * @param {string} uiDir
 * @returns {Promise<{status: number, type: string, body: Buffer | string, headers: Record<string, string|number>}>}
 */
export async function serveStatic(req, pathname, uiDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return { status: 405, type: 'text/plain; charset=utf-8', body: 'method not allowed', headers: { Allow: 'GET, HEAD' } };
  }
  const r = await resolveStatic(uiDir, pathname);
  if (!r) return { status: 404, type: 'text/plain; charset=utf-8', body: 'not found', headers: {} };
  let data;
  try { data = await readFile(r.file); } catch { return { status: 404, type: 'text/plain; charset=utf-8', body: 'not found', headers: {} }; }
  return { status: 200, type: TYPES[r.ext], body: req.method === 'HEAD' ? '' : data, headers: { 'Cache-Control': 'no-cache', 'Content-Length': data.length } };
}
