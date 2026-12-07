import http from 'node:http';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../src/server/server.mjs';

export const tmp = () => mkdtemp(join(tmpdir(), 'pp-srv-'));

export const request = (port, path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
    let b = ''; res.on('data', (c) => (b += c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b, json: () => JSON.parse(b) }));
  });
  r.on('error', reject);
  if (body !== undefined) r.write(body);
  r.end();
});

export const SYN_ID = 'a1b2c3d4e5f60718';

export function makeDataset() {
  return {
    generatedAt: '2026-01-01T00:00:00Z', pricingVersion: 'v-test',
    projects: [{ id: 'p1', name: 'Synthetic Project' }],
    events: [{ model: 'm-known', costUsd: 1 }, { model: 'm-known', costUsd: 2 }, { model: 'm-new', costUsd: null }, { model: 'm-new', costUsd: null }],
    handoffs: [{ id: SYN_ID, projectId: 'p1', title: 'Sample', ts: '2026-01-01T00:00:00Z', relPath: 'docs/handoffs/sample.md', absPath: 'C:\\secret\\abs\\sample.md', parseStatus: 'ok' }],
    activities: [{ id: 'act1', handoffId: SYN_ID, projectId: 'p1', title: 'Act', summary: 's', category: 'feature', categoryConfidence: 'rule', ts: '2026-01-01T00:00:00Z', files: ['a.txt'] }],
    attributions: [{ handoffId: SYN_ID, sessionId: 's1', confidence: 'high', evidence: ['e'], usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, requests: 5, usd: 0.5, unpricedRequests: 0, models: ['m-known'] } }],
  };
}

/** In-memory engine + queries that record calls. */
export function makeFakes(over = {}) {
  const calls = { ensureFresh: 0, refresh: 0, rebuild: 0, queries: [] };
  const ds = makeDataset();
  let state = 'idle';
  const engine = {
    status: () => ({ cache: 'fresh', ttlSeconds: 60, refresh: { state }, records: { events: 4, sessions: 1, handoffs: 1, activities: 1, projects: 1 }, errors: 0 }),
    getDataset: async () => ds,
    ensureFresh: () => { calls.ensureFresh++; },
    refresh: () => { calls.refresh++; state = 'running'; return new Promise(() => {}); }, // never resolves
    rebuild: () => { calls.rebuild++; return new Promise(() => {}); },
    readHandoffBody: async (id) => { if (id !== SYN_ID) throw new Error('C:\\secret\\abs\\path ENOENT'); return '# Title\n\nbody <script>alert(1)</script>\n'; },
    ...over.engine,
  };
  const rec = (name, ret) => (ds_, filters, opts) => { calls.queries.push({ name, filters, opts }); return ret; };
  const queries = {
    parseFilters: (sp) => ({ project: sp.getAll('project'), q: sp.get('q') ?? undefined }),
    queryFilters: (d) => { calls.queries.push({ name: 'filters' }); return { projects: [] }; },
    queryProjects: rec('projects', [{ id: 'p1' }]),
    queryTimeline: rec('timeline', { total: 0, days: [] }),
    queryUsage: rec('usage', { kpis: {} }),
    queryStats: rec('stats', { kpis: {} }),
    ...over.queries,
  };
  return { engine, queries, calls, ds };
}

/** Start a server with fakes and return an authenticated helper. */
export async function boot(over = {}) {
  const dir = await tmp(), ui = await tmp();
  await writeFile(join(ui, 'index.html'), '<!doctype html><title>x</title>');
  await writeFile(join(ui, 'app.js'), 'export {}');
  await mkdir(join(ui, 'views'));
  await writeFile(join(ui, 'views', 'a.js'), 'export {}');
  const fakes = makeFakes(over);
  const s = await startServer({ dataDir: dir, uiDir: ui, engine: fakes.engine, queries: fakes.queries, doctorFn: async () => ({ ok: true }), ...over.server });
  const r = await request(s.port, `/?t=${s.token}`);
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  const c = { Cookie: cookie };
  return {
    ...fakes, s, dir, ui, cookie: c,
    get: (path, headers = {}) => request(s.port, path, { headers: { ...c, ...headers } }),
    post: (path, { headers = {}, body, auth = true } = {}) => request(s.port, path, { method: 'POST', headers: { ...(auth ? c : {}), ...headers }, body }),
    req: (path, opts = {}) => request(s.port, path, opts),
    async done() { await s.close(); await rm(dir, { recursive: true, force: true }); await rm(ui, { recursive: true, force: true }); },
  };
}
