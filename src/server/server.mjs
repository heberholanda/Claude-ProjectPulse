// @ts-check
import http from 'node:http';
import crypto from 'node:crypto';
import { writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { doctor as realDoctor } from '../doctor.mjs';
import { createApi } from './api.mjs';
import { serveStatic, DEFAULT_UI_DIR } from './static.mjs';

export const VERSION = '0.0.1';
export const MAX_URL_LENGTH = 4096;
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const safeEq = (/** @type {unknown} */ a, /** @type {unknown} */ b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * @param {{
 *   dataDir: string, idleMinutes?: number, port?: number,
 *   engine?: any, queries?: any, uiDir?: string, doctorFn?: () => Promise<any>,
 * }} opts
 */
export async function startServer({ dataDir, idleMinutes = 15, port = 0, engine, queries, uiDir = DEFAULT_UI_DIR, doctorFn = realDoctor }) {
  const token = crypto.randomBytes(24).toString('hex');
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  /** @type {any} */ let idleTimer;
  let closed = false;
  /** @type {Promise<any> | undefined} */ let doctorCache;
  /** @type {() => void} */ let resolveClosed = () => {};
  const done = new Promise((r) => { resolveClosed = () => r(undefined); });

  const bump = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => close(), idleMinutes * 60_000); };
  const api = createApi({
    engine, queries, version: VERSION,
    getDoctor: () => (doctorCache ??= Promise.resolve().then(() => doctorFn()).catch(() => ({ error: 'doctor failed' }))),
    health: () => ({ uptimeS: Math.round((Date.now() - t0) / 1000) }),
  });

  const server = http.createServer(async (req, res) => {
    bump();
    const H = {
      'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
    };
    const send = (/** @type {number} */ code, /** @type {string | Buffer} */ body, type = 'text/plain; charset=utf-8', extra = {}) => {
      if (res.headersSent) return;
      res.writeHead(code, { ...H, 'Content-Type': type, ...extra });
      res.end(body);
    };
    try {
      const p = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      if (req.headers.host !== `127.0.0.1:${p}` && req.headers.host !== `localhost:${p}`) return send(421, 'bad host');
      const origin = req.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${p}` && origin !== `http://localhost:${p}`) return send(403, 'bad origin');
      if ((req.url ?? '').length > MAX_URL_LENGTH) return send(414, 'uri too long');
      if (!(req.url ?? '').startsWith('/') || (req.url ?? '').startsWith('//')) return send(400, 'bad request');

      let url;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${p}`); } catch { return send(400, 'bad request'); }
      const qt = url.searchParams.get('t');
      if (qt !== null && safeEq(qt, token)) {
        url.searchParams.delete('t');
        return send(302, '', 'text/plain', { 'Set-Cookie': `pp_token=${token}; HttpOnly; SameSite=Strict; Path=/`, Location: url.pathname + url.search });
      }
      const cookie = /(?:^|;\s*)pp_token=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
      if (!cookie || !safeEq(cookie, token)) { req.resume(); return send(401, 'unauthorized'); }

      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const r = await api.handle(req, url);
        return send(r.status, JSON.stringify(r.body), 'application/json; charset=utf-8', r.headers);
      }
      const s = await serveStatic(req, url.pathname, uiDir);
      return send(s.status, s.body, s.type, s.headers);
    } catch {
      send(500, 'internal error');
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(undefined)); });
  const actualPort = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const file = join(dataDir, 'server.json');
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ port: actualPort, token, pid: process.pid, startedAt }), { mode: 0o600 });
  await rename(tmp, file);
  bump();

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await rm(file, { force: true });
    resolveClosed();
  }
  return { port: actualPort, token, url: `http://127.0.0.1:${actualPort}/?t=${token}`, server, close, closed: done };
}
