import http from 'node:http';
import crypto from 'node:crypto';
import { writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { doctor } from '../doctor.mjs';

export const VERSION = '0.0.1-spike';
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>ProjectPulse</title></head><body>
<h1>hello</h1><nav><a href="#/projects">projects</a> <a href="#/usage">usage</a> <a href="#/stats">stats</a></nav>
<p>hash: <code id="h"></code></p>
<script>const s=()=>{document.getElementById('h').textContent=location.hash};addEventListener('hashchange',s);s()</script>
</body></html>`;

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export async function startServer({ dataDir, idleMinutes = 15, port = 0 }) {
  const token = crypto.randomBytes(24).toString('hex');
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let idleTimer, closed = false, doctorCache;
  let resolveClosed; const done = new Promise((r) => (resolveClosed = r));

  const bump = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => close(), idleMinutes * 60_000); };

  const server = http.createServer(async (req, res) => {
    bump();
    const H = { 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
    const send = (code, body, type = 'text/plain; charset=utf-8', extra = {}) => { res.writeHead(code, { ...H, 'Content-Type': type, ...extra }); res.end(body); };
    const p = server.address().port;
    if (req.headers.host !== `127.0.0.1:${p}` && req.headers.host !== `localhost:${p}`) return send(421, 'bad host');
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${p}` && origin !== `http://localhost:${p}`) return send(403, 'bad origin');

    const url = new URL(req.url, `http://127.0.0.1:${p}`);
    const qt = url.searchParams.get('t');
    if (qt !== null && safeEq(qt, token)) {
      url.searchParams.delete('t');
      return send(302, '', 'text/plain', { 'Set-Cookie': `pp_token=${token}; HttpOnly; SameSite=Strict; Path=/`, Location: url.pathname + url.search });
    }
    const cookie = /(?:^|;\s*)pp_token=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
    if (!cookie || !safeEq(cookie, token)) return send(401, 'unauthorized');
    if (req.method !== 'GET') return send(405, 'method not allowed');

    if (url.pathname === '/') return send(200, PAGE, 'text/html; charset=utf-8');
    if (url.pathname === '/api/health') {
      doctorCache ??= doctor().catch((e) => ({ error: e.message }));
      const body = { ok: true, version: VERSION, pid: process.pid, uptimeS: Math.round((Date.now() - t0) / 1000), doctor: await doctorCache };
      return send(200, JSON.stringify(body), 'application/json');
    }
    send(404, 'not found');
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const actualPort = server.address().port;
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
