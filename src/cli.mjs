#!/usr/bin/env node
import os from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from './server/server.mjs';
import { doctor } from './doctor.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i > 0 ? argv[i + 1] : undefined; };
const dataDir = process.env.PROJECTPULSE_DATA_DIR || process.env.CLAUDE_PLUGIN_DATA || join(os.tmpdir(), 'projectpulse-spike');
const route = opt('--route') ?? 'projects';
const port = opt('--port') === undefined ? 0 : Number(opt('--port'));
if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error('invalid --port'); process.exit(2); }
const withRoute = (u) => `${u}#/${route}`;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readInfo = async () => { try { return JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')); } catch { return null; } };

async function existing() {
  const i = await readInfo();
  if (!i || !alive(i.pid)) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${i.port}/api/health`, { headers: { cookie: `pp_token=${i.token}` }, signal: AbortSignal.timeout(2000) });
    if (r.ok) return `http://127.0.0.1:${i.port}/?t=${i.token}`;
  } catch { /* no response: start a new one */ }
  return null;
}

function openBrowser(url) {
  const [c, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(c, a, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
}

/** Build the real engine lazily; the engine module may not exist yet. */
async function makeEngine() {
  let mod;
  try { mod = await import('./engine/engine.mjs'); }
  catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && /engine[\\/]engine\.mjs/.test(String(e.message))) throw new Error('the ProjectPulse engine is not installed in this build (src/engine/engine.mjs is missing)');
    throw e;
  }
  const options = {
    ttlSeconds: Number(process.env.PROJECTPULSE_TTL_SECONDS) || 60,
    dataDir,
    configDir: process.env.CLAUDE_CONFIG_DIR || undefined,
  };
  if (typeof mod.createEngine === 'function') return mod.createEngine(options);
  if (typeof mod.Engine === 'function') return new mod.Engine(options);
  throw new Error('the engine module does not export createEngine or Engine');
}

async function runOnce(kind) {
  await mkdir(dataDir, { recursive: true });
  const engine = await makeEngine();
  await engine[kind]();
  const st = engine.status();
  // aggregates only: never print paths or content
  console.log(JSON.stringify({ command: kind, cache: st.cache, updatedAt: st.updatedAt, records: st.records, errors: st.errors, refresh: { state: st.refresh?.state } }));
}

async function serve() {
  await mkdir(dataDir, { recursive: true });
  let url = await existing();
  if (!url && flag('--detach')) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve', '--no-open', ...(opt('--route') ? ['--route', route] : [])],
      { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
    child.unref();
    for (let n = 0; n < 100 && !url; n++) { // wait up to 5 s for the child's server.json
      await new Promise((r) => setTimeout(r, 50));
      const i = await readInfo();
      if (i?.pid === child.pid) url = `http://127.0.0.1:${i.port}/?t=${i.token}`;
    }
    if (!url) { console.error('server did not start'); process.exit(1); }
    return finish(url, true);
  }
  if (url) return finish(url, true);
  const engine = await makeEngine();
  const s = await startServer({ dataDir, port, engine, idleMinutes: Number(process.env.PROJECTPULSE_IDLE_MINUTES) || 15 });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => s.close());
  finish(s.url, false);
  await s.closed;
}

function finish(url, exit) {
  const u = withRoute(url);
  console.log(JSON.stringify({ url: u }));
  if (!flag('--no-open')) openBrowser(u);
  if (exit) setTimeout(() => process.exit(0), 100);
}

try {
if (cmd === 'serve') await serve();
else if (cmd === 'refresh' || cmd === 'rebuild') await runOnce(cmd);
else if (cmd === 'doctor') {
  const d = await doctor();
  if (flag('--json')) console.log(JSON.stringify(d, null, 2));
  else console.log(`auto-handoff: ${d.autoHandoff.state} (${d.autoHandoff.note}) | node ${d.node.version} ${d.node.ok ? 'ok' : 'FAIL'} | ${d.platform}`);
} else { console.error('usage: cli.mjs serve [--route usage] [--port N] [--detach] [--no-open] | refresh | rebuild | doctor [--json]'); process.exit(2); }
} catch (e) { console.error(`error: ${e instanceof Error ? e.message : 'unexpected failure'}`); process.exit(1); }
