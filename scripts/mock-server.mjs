// Dev-only mock server: serves ui/ and synthetic (fictional) API responses per docs/API.md.
// Loopback only, no auth. Usage: node scripts/mock-server.mjs [port] [--first-run]
// --first-run starts with an empty cache and a refresh running (about 40 s), to exercise the first-run state.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, normalize, extname, sep } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const UI = join(here, '..', 'ui');
const DAY = 86400000;

// ---------------------------------------------------------------- deterministic synthetic data
let seed = 20261206;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const between = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const PROJECTS = [
  { id: 'p-aurora', name: 'Aurora API', gitRemote: 'git.example.test/acme/aurora-api', branches: ['main', 'feat/billing', 'fix/rate-limit'] },
  { id: 'p-lumen', name: 'Lumen Dashboard', gitRemote: 'git.example.test/acme/lumen', branches: ['main', 'feat/charts'] },
  { id: 'p-harbor', name: 'Harbor Pipeline', gitRemote: 'git.example.test/acme/harbor', branches: ['main', 'infra/runners', 'feat/cache'] },
  { id: 'p-quill', name: 'Quill Docs', gitRemote: 'git.example.test/acme/quill-docs', branches: ['main'] },
  { id: 'p-long', name: 'Extremely Long Project Name Used To Verify Truncation And Wrapping In Cards', gitRemote: 'https://git.example.test/acme-organisation/a-repository-with-a-very-long-name-for-layout-checks.git', branches: ['main', 'feature/very-long-branch-name-for-layout-verification', 'fix/another-quite-long-branch-name', 'release/2026.12', 'chore/deps-1', 'chore/deps-2', 'chore/deps-3', 'chore/deps-4', 'chore/deps-5', 'chore/deps-6', 'chore/deps-7', 'chore/deps-8'] },
];
const AGENTS = [{ id: 'a-planner', label: 'planner-agent' }, { id: 'a-dev', label: 'dev-agent' }, { id: 'a-test', label: 'test-agent' }, { id: 'a-docs', label: 'docs-agent' }, { id: 'a-infra', label: 'infra-agent' }];
const MODELS = ['example-sonnet-4', 'example-haiku-4', 'example-opus-4', 'acme-experimental-1'];
const PRICE = { 'example-sonnet-4': [3, 15, 0.3, 3.75], 'example-haiku-4': [1, 5, 0.1, 1.25], 'example-opus-4': [15, 75, 1.5, 18.75] };
const CATEGORIES = ['feature', 'bugfix', 'refactor', 'architecture', 'infrastructure', 'database', 'tests', 'documentation', 'security', 'decision', 'pending', 'blocker', 'review', 'deployment', 'other'];
const STATUSES = ['done', 'in_progress', 'pending', 'blocked'];
const TITLES = {
  feature: ['Add invoice export endpoint', 'Implement timeline filters', 'Build usage summary cards', 'Add webhook retries'],
  bugfix: ['Fix off-by-one in pagination', 'Handle empty payload in importer', 'Correct timezone in daily totals'],
  refactor: ['Split the report module', 'Extract shared validation helpers'],
  architecture: ['Define the event pipeline layout', 'Choose a queue strategy'],
  infrastructure: ['Tune runner pool size', 'Add cache warm-up job'],
  database: ['Add index for session lookups', 'Migrate the audit table'],
  tests: ['Add regression tests for rate limits', 'Stabilise flaky integration tests'],
  documentation: ['Document the deployment checklist', 'Write the onboarding guide'],
  security: ['Rotate service tokens', 'Tighten input validation'],
  decision: ['Adopt the cursor pagination scheme', 'Defer the plugin API'],
  pending: ['Follow-ups for the billing review', 'Open questions on retention'],
  blocker: ['Waiting for sandbox credentials', 'CI runner outage blocks releases'],
  review: ['Review of the caching change', 'Design review notes'],
  deployment: ['Release 0.4.0 to staging', 'Ship hotfix to production'],
  other: ['Housekeeping and cleanup', 'Weekly sync notes'],
};
const FILES = ['src/api/invoices.ts', 'src/api/webhooks.ts', 'src/ui/timeline.js', 'src/ui/charts.js', 'src/db/schema.sql', 'docs/guide.md', 'ci/pipeline.yml', 'tests/rate-limit.test.ts', 'src/core/report.ts', 'README.md'];

const NOW = Date.now();
const SESSIONS = [];
for (let i = 0; i < 70; i++) {
  const p = pick(PROJECTS);
  const startTs = new Date(NOW - between(0, 119) * DAY - between(0, 80000) * 1000).toISOString();
  SESSIONS.push({ id: `sess-${String(i + 1).padStart(3, '0')}-${Math.floor(rnd() * 1e6).toString(36)}`, title: `${pick(['Sprint', 'Spike', 'Cleanup', 'Feature'])} ${i + 1}`, projectId: p.id, startTs, branch: pick(p.branches) });
}

const HANDOFFS = new Map();
const ACTIVITIES = [];
for (let h = 0; h < 150; h++) {
  const sess = pick(SESSIONS);
  const proj = PROJECTS.find((p) => p.id === sess.projectId);
  const agent = pick(AGENTS);
  const model = rnd() < 0.08 ? 'acme-experimental-1' : pick(MODELS.slice(0, 3));
  const ts = new Date(Date.parse(sess.startTs) + between(0, 3 * 3600) * 1000).toISOString();
  const n = between(1, 3);
  const conf = pick(['high', 'high', 'medium', 'low', 'unattributed']);
  const handoffId = `h-${String(h + 1).padStart(4, '0')}`;
  const acts = [];
  for (let k = 0; k < n; k++) {
    const category = pick(CATEGORIES);
    const title = pick(TITLES[category]);
    const tokens = { input: between(2000, 90000), output: between(500, 20000), cacheRead: between(10000, 900000), cacheWrite: between(1000, 60000), requests: between(2, 60) };
    const pr = PRICE[model];
    let costUsd = pr ? (tokens.input * pr[0] + tokens.output * pr[1] + tokens.cacheRead * pr[2] + tokens.cacheWrite * pr[3]) / 1e6 : null;
    if (conf === 'unattributed' && rnd() < 0.5) costUsd = null;
    const a = {
      id: `${handoffId}-a${k + 1}`, handoffId, title, summary: `${title}. Covered the main path, left notes for follow-up work and recorded the open questions for the next session.`,
      category, categoryConfidence: pick(['explicit', 'rule', 'none']), status: rnd() < 0.9 ? pick(STATUSES) : undefined,
      ts: new Date(Date.parse(ts) + k * 600000).toISOString(), projectId: proj.id, projectName: proj.name, sessionId: sess.id,
      agent: agent.label, model, files: Array.from({ length: between(0, 4) }, () => pick(FILES)).filter((f, i, arr) => arr.indexOf(f) === i),
      attribution: { confidence: conf, evidence: conf === 'unattributed' ? ['No session overlaps the handoff window'] : ['Handoff written by a Write tool call in this session', `Session window ${sess.startTs.slice(0, 16)} overlaps the file timestamp`] },
      tokens, costUsd: costUsd === null ? null : Math.round(costUsd * 10000) / 10000, costBasis: conf === 'unattributed' ? 'unattributed' : 'incremental', branch: sess.branch, repo: proj.gitRemote,
    };
    acts.push(a); ACTIVITIES.push(a);
  }
  HANDOFFS.set(handoffId, { id: handoffId, title: acts[0].title, ts, projectId: proj.id, projectName: proj.name, relPath: `docs/handoffs/${ts.slice(0, 10)}-${handoffId}.md`, parseStatus: pick(['ok', 'ok', 'ok', 'partial']), activities: acts, attribution: acts[0].attribution });
}
ACTIVITIES.sort((a, b) => (a.ts < b.ts ? 1 : -1));

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function handoffBody(h) {
  const raw = `# ${h.title}\n\n_Written ${h.ts}_\n\n` + h.activities.map((a) => `## ${a.title}\n\n${a.summary}\n\n- Category: ${a.category}\n${a.files.map((f) => `- \`${f}\``).join('\n')}\n`).join('\n') + '\n## Next steps\n\n- Review the open questions\n- Run the regression suite\n\n```js\n// <script>alert("raw text must be escaped")</script>\nconsole.log("example");\n```\n';
  const html = `<h1>${escHtml(h.title)}</h1><p><em>Written ${escHtml(h.ts)}</em></p><p><a href="#next-steps">Jump to next steps</a></p>` + h.activities.map((a) => `<h2>${escHtml(a.title)}</h2><p>${escHtml(a.summary)}</p><ul><li>Category: ${escHtml(a.category)}</li>${a.files.map((f) => `<li><code>${escHtml(f)}</code></li>`).join('')}</ul>`).join('') + '<h2 id="next-steps">Next steps</h2><ul><li>Review the open questions</li><li>Run the regression suite</li></ul><pre><code>// &lt;script&gt;alert(&quot;raw text must be escaped&quot;)&lt;/script&gt;\nconsole.log(&quot;example&quot;);</code></pre>';
  return { raw, html };
}

// ---------------------------------------------------------------- filtering
function parseFilters(sp) {
  const f = {};
  for (const k of ['project', 'repo', 'branch', 'agent', 'session', 'model', 'category', 'status']) { const v = sp.getAll(k); if (v.length) f[k] = v; }
  for (const k of ['period', 'from', 'to', 'costMin', 'costMax', 'q']) { const v = sp.get(k); if (v !== null && v !== '') f[k] = v; }
  return f;
}
function range(f) {
  const p = f.period || 'all';
  if (p === 'today') { const d = new Date(); d.setHours(0, 0, 0, 0); return [d.getTime(), Infinity]; }
  if (['7', '14', '30', '90'].includes(p)) return [NOW - Number(p) * DAY, Infinity];
  if (p === 'custom') return [f.from ? Date.parse(f.from + 'T00:00:00') : -Infinity, f.to ? Date.parse(f.to + 'T23:59:59') : Infinity];
  return [-Infinity, Infinity];
}
function applyFilters(f) {
  const [lo, hi] = range(f);
  const agentIds = (f.agent || []).map((id) => AGENTS.find((a) => a.id === id)?.label || id);
  const q = (f.q || '').toLowerCase();
  return ACTIVITIES.filter((a) => {
    const t = Date.parse(a.ts);
    if (t < lo || t > hi) return false;
    if (f.project && !f.project.includes(a.projectId)) return false;
    if (f.repo && !f.repo.includes(a.repo)) return false;
    if (f.branch && !f.branch.includes(a.branch)) return false;
    if (f.agent && !agentIds.includes(a.agent)) return false;
    if (f.session && !f.session.includes(a.sessionId)) return false;
    if (f.model && !f.model.includes(a.model)) return false;
    if (f.category && !f.category.includes(a.category)) return false;
    if (f.status && !f.status.includes(a.status)) return false;
    if (f.costMin !== undefined && (a.costUsd === null || a.costUsd < Number(f.costMin))) return false;
    if (f.costMax !== undefined && (a.costUsd === null || a.costUsd > Number(f.costMax))) return false;
    if (q && !(`${a.title} ${a.summary}`.toLowerCase().includes(q))) return false;
    return true;
  });
}
const card = ({ branch, repo, ...c }) => c;
const sum = (arr, k) => arr.reduce((t, x) => t + (x[k] || 0), 0);
const costSum = (arr) => arr.reduce((t, x) => t + (x.costUsd || 0), 0);
const dayKey = (iso) => iso.slice(0, 10);

function projectsPayload(acts) {
  return PROJECTS.map((p) => {
    const mine = acts.filter((a) => a.projectId === p.id);
    if (!mine.length) return null;
    const ts = mine.map((a) => a.ts).sort();
    const tk = (k) => mine.reduce((t, a) => t + (a.tokens?.[k] || 0), 0);
    return { id: p.id, name: p.name, rootPaths: [`/work/${p.name.toLowerCase().replace(/ /g, '-')}`], gitRemote: p.gitRemote, branches: p.branches, firstTs: ts[0], lastTs: ts[ts.length - 1],
      sessions: new Set(mine.map((a) => a.sessionId)).size, agents: new Set(mine.map((a) => a.agent)).size, handoffs: new Set(mine.map((a) => a.handoffId)).size, activities: mine.length,
      tokens: { input: tk('input'), output: tk('output'), cacheRead: tk('cacheRead'), cacheWrite: tk('cacheWrite'), requests: tk('requests') }, costUsd: costSum(mine),
      unpricedRequests: mine.filter((a) => a.costUsd === null).reduce((t, a) => t + (a.tokens?.requests || 0), 0), recent: mine.slice(0, 3).map(card) };
  }).filter(Boolean);
}

function timelinePayload(acts) {
  const days = new Map();
  for (const a of acts) { const k = dayKey(a.ts); if (!days.has(k)) days.set(k, []); days.get(k).push(card(a)); }
  return { total: acts.length, days: [...days].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([date, items]) => ({ date, items })) };
}

function kpis(acts) {
  const input = sum(acts.map((a) => a.tokens), 'input'), output = sum(acts.map((a) => a.tokens), 'output');
  const cacheRead = sum(acts.map((a) => a.tokens), 'cacheRead'), cacheWrite = sum(acts.map((a) => a.tokens), 'cacheWrite');
  const unpriced = acts.filter((a) => a.costUsd === null).reduce((t, a) => t + (a.tokens?.requests || 0), 0);
  const requests = sum(acts.map((a) => a.tokens), 'requests');
  const sessions = new Set(acts.map((a) => a.sessionId)).size, days = new Set(acts.map((a) => dayKey(a.ts))).size || 1;
  return { costUsd: costSum(acts), unpricedRequests: unpriced, coverage: requests ? 1 - unpriced / requests : 1, totalTokens: input + output + cacheRead + cacheWrite, input, output, cacheRead, cacheWrite, requests,
    activeSessions: sessions, activeAgents: new Set(acts.map((a) => a.agent)).size, avgDailyCostUsd: costSum(acts) / days, avgSessionCostUsd: sessions ? costSum(acts) / sessions : null, cacheHitRatio: cacheRead + input ? cacheRead / (cacheRead + input) : 0 };
}
function group(acts, key) {
  const m = new Map();
  for (const a of acts) { const k = a[key]; if (!m.has(k)) m.set(k, []); m.get(k).push(a); }
  return [...m];
}
function fallbackUsage(acts) {
  const daily = group(acts.map((a) => ({ ...a, d: dayKey(a.ts) })), 'd').sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, items]) => ({ date, costUsd: costSum(items), input: sum(items.map((a) => a.tokens), 'input'), output: sum(items.map((a) => a.tokens), 'output'), cacheRead: sum(items.map((a) => a.tokens), 'cacheRead'), cacheWrite: sum(items.map((a) => a.tokens), 'cacheWrite'), requests: sum(items.map((a) => a.tokens), 'requests') }));
  const by = (key, name) => group(acts, key).map(([k, items]) => ({ [name]: k, costUsd: items.some((a) => a.costUsd !== null) ? costSum(items) : null, tokens: items.reduce((t, a) => t + (a.tokens.input + a.tokens.output), 0), requests: sum(items.map((a) => a.tokens), 'requests'), priced: items.every((a) => a.costUsd !== null) }));
  const half = Math.floor(acts.length / 2);
  return { kpis: kpis(acts), previous: kpis(acts.slice(half)), daily, byModel: by('model', 'model'), byProject: by('projectName', 'project'), byAgent: by('agent', 'agent'),
    topSessions: group(acts, 'sessionId').map(([sessionId, items]) => ({ sessionId, title: SESSIONS.find((s) => s.id === sessionId)?.title, projectName: items[0].projectName, costUsd: costSum(items), tokens: items.reduce((t, a) => t + a.tokens.input + a.tokens.output, 0), requests: sum(items.map((a) => a.tokens), 'requests') })).sort((a, b) => b.costUsd - a.costUsd).slice(0, 10),
    cacheEfficiency: { daily: daily.map((d) => ({ date: d.date, ratio: d.cacheRead / (d.cacheRead + d.input || 1) })), overall: kpis(acts).cacheHitRatio } };
}
function fallbackStats(acts) {
  const hours = Array(24).fill(0), wk = Array(7).fill(0);
  for (const a of acts) { const d = new Date(a.ts); hours[d.getHours()]++; wk[(d.getDay() + 6) % 7]++; }
  const cal = group(acts.map((a) => ({ ...a, d: dayKey(a.ts) })), 'd').map(([date, items]) => ({ date, count: items.length })).sort((a, b) => (a.date < b.date ? -1 : 1));
  const k = kpis(acts);
  return { kpis: { activeProjects: new Set(acts.map((a) => a.projectId)).size, sessions: k.activeSessions, agents: k.activeAgents, subagents: 0, handoffs: new Set(acts.map((a) => a.handoffId)).size, activities: acts.length, avgSessionMinutes: 42, avgCostPerProjectUsd: k.costUsd / (new Set(acts.map((a) => a.projectId)).size || 1), avgCostPerActivityUsd: acts.length ? k.costUsd / acts.length : null },
    categories: group(acts, 'category').map(([category, items]) => ({ category, count: items.length })), byHour: hours, byWeekday: wk, calendar: cal, sessionsPerDay: cal, models: group(acts, 'model').map(([model, items]) => ({ model, requests: sum(items.map((a) => a.tokens), 'requests'), share: items.length / (acts.length || 1) })),
    compare: { projects: [], agents: [], models: [] }, trend: cal.map((c) => ({ date: c.date, requests: c.count, costUsd: 0 })) };
}

let mockData = null;
const mdPath = join(here, 'mock-data.mjs');
if (existsSync(mdPath)) { try { mockData = await import(pathToFileURL(mdPath).href); } catch (e) { console.warn('mock-data.mjs could not be imported, using minimal shapes:', e.message); } }

// ---------------------------------------------------------------- status machine
const status = { cache: 'fresh', updatedAt: new Date().toISOString(), ttlSeconds: 300, refresh: { state: 'idle' }, records: { events: 48210, sessions: SESSIONS.length, handoffs: HANDOFFS.size, activities: ACTIVITIES.length, projects: PROJECTS.length }, errors: 3 };
let timer = null;
const FIRST_RUN = process.argv.includes('--first-run');
let slowFirst = false;
function startRefresh(rebuild) {
  if (status.refresh.state === 'running') return;
  status.cache = 'refreshing';
  status.refresh = { state: 'running', startedAt: new Date().toISOString(), filesDone: 0, filesTotal: rebuild ? 40 : 12 };
  clearInterval(timer);
  timer = setInterval(() => {
    status.refresh.filesDone = Math.min(status.refresh.filesTotal, status.refresh.filesDone + (slowFirst ? 1 : rebuild ? 4 : 3));
    if (status.refresh.filesDone >= status.refresh.filesTotal) {
      clearInterval(timer); slowFirst = false;
      status.cache = 'fresh'; status.updatedAt = new Date().toISOString();
      status.refresh = { state: 'idle', finishedAt: status.updatedAt };
    }
  }, 700);
}
if (FIRST_RUN) { slowFirst = true; status.cache = 'empty'; status.updatedAt = null; startRefresh(true); status.cache = 'empty'; }
const statusPayload = () => ({ ...status, pricing: { version: 'mock-2026-12', coverage: 0.93, unpricedByModel: { 'acme-experimental-1': ACTIVITIES.filter((a) => a.model === 'acme-experimental-1').length } },
  doctor: { errors: ['Skipped 2 malformed lines in session sess-014 (invalid JSON)', 'Handoff h-0031 has no timestamp in its file name', 'Unreadable file permission on a worktree transcript'] } });

// ---------------------------------------------------------------- http
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml' };
const HEADERS = { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
const json = (res, code, body) => { res.writeHead(code, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };

async function api(req, res, url) {
  const f = parseFilters(url.searchParams);
  const p = url.pathname;
  if (req.method === 'POST') {
    if (req.headers['x-projectpulse'] !== '1') return json(res, 403, { error: 'Missing X-ProjectPulse header' });
    if (p === '/api/refresh') { startRefresh(false); return json(res, 200, status); }
    if (p === '/api/rebuild') { startRefresh(true); return json(res, 200, status); }
    return json(res, 404, { error: 'Not found' });
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
  if (p === '/api/status') return json(res, 200, statusPayload());
  if (p === '/api/filters') {
    return json(res, 200, { projects: PROJECTS.map(({ id, name }) => ({ id, name })), repos: PROJECTS.map((x) => x.gitRemote), branches: [...new Set(PROJECTS.flatMap((x) => x.branches))].sort(), agents: AGENTS,
      sessions: SESSIONS.map(({ id, title, projectId, startTs }) => ({ id, title, projectId, startTs })).sort((a, b) => (a.startTs < b.startTs ? 1 : -1)).slice(0, 60), models: MODELS, categories: CATEGORIES, statuses: STATUSES });
  }
  const acts = applyFilters(f);
  if (p === '/api/projects') return json(res, 200, projectsPayload(acts));
  if (p === '/api/timeline') return json(res, 200, timelinePayload(acts));
  if (p.startsWith('/api/handoff/')) {
    const h = HANDOFFS.get(decodeURIComponent(p.slice('/api/handoff/'.length)));
    if (!h) return json(res, 404, { error: 'Handoff not found' });
    return json(res, 200, { ...h, ...handoffBody(h), activities: h.activities.map(card) });
  }
  if (p === '/api/usage') return json(res, 200, mockData?.mockUsage ? await mockData.mockUsage(f, acts) : fallbackUsage(acts));
  if (p === '/api/stats') return json(res, 200, mockData?.mockStats ? await mockData.mockStats(f, acts) : fallbackStats(acts));
  return json(res, 404, { error: 'Not found' });
}

async function serveStatic(res, pathname) {
  const rel = normalize(decodeURIComponent(pathname === '/' ? '/index.html' : pathname)).replace(/^([/\\])+/, '');
  const file = join(UI, rel);
  if (!file.startsWith(UI + sep) || rel.includes('prototype')) { res.writeHead(404, HEADERS); return res.end('Not found'); }
  try {
    if (!(await stat(file)).isFile()) throw new Error('not a file');
    res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(await readFile(file));
  } catch { res.writeHead(404, HEADERS); res.end('Not found'); }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else await serveStatic(res, url.pathname);
  } catch (e) { json(res, 500, { error: String(e.message || e) }); }
});
server.listen(Number(process.argv.slice(2).find((a) => /^\d+$/.test(a))) || 0, '127.0.0.1', () => {
  console.log(`ProjectPulse mock UI: http://127.0.0.1:${server.address().port}/`);
});
