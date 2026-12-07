// @ts-check
import { renderMarkdown } from './markdown.mjs';

/** @typedef {{ status: number, body: unknown, headers?: Record<string, string> }} ApiResult */

const MAX_BODY = 64 * 1024;
const ID_RE = /^[a-f0-9]{8,64}$/;
const DATA_ROUTES = new Set(['/api/filters', '/api/projects', '/api/timeline', '/api/usage', '/api/stats']);
const ALL_ROUTES = new Set(['/api/health', '/api/status', '/api/refresh', '/api/rebuild', ...DATA_ROUTES]);
const POST_ROUTES = new Set(['/api/refresh', '/api/rebuild']);

const err = (/** @type {number} */ status, /** @type {string} */ message, headers) => ({ status, body: { error: message }, headers });

let defaultQueries;
async function loadDefaultQueries() {
  defaultQueries ??= (async () => {
    const [agg, fil] = await Promise.all([import('../stats/aggregator.mjs'), import('../stats/filters.mjs')]);
    return { ...agg, parseFilters: fil.parseFilters };
  })().catch((e) => { defaultQueries = undefined; throw e; });
  return defaultQueries;
}

/** Clamp an integer query parameter. */
function intParam(/** @type {URLSearchParams} */ sp, /** @type {string} */ name, /** @type {number} */ def, /** @type {number} */ min, /** @type {number} */ max) {
  const n = Number.parseInt(sp.get(name) ?? '', 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

/**
 * @param {{
 *   engine?: any,
 *   queries?: any,
 *   getDoctor?: () => Promise<unknown>,
 *   version?: string,
 *   health?: () => Record<string, unknown>,
 * }} opts
 */
export function createApi({ engine, queries, getDoctor = async () => null, version = '0', health = () => ({}) }) {
  const resolveQueries = async () => queries ?? loadDefaultQueries();
  /** @type {WeakMap<object, unknown>} */
  const pricingCache = new WeakMap();

  /** @param {any} ds */
  function pricingOf(ds) {
    let p = pricingCache.get(ds);
    if (p) return p;
    const unpricedByModel = /** @type {Record<string, number>} */ ({});
    let total = 0, unpriced = 0;
    for (const e of ds?.events ?? []) {
      total++;
      if (e.costUsd === null || e.costUsd === undefined) { unpriced++; unpricedByModel[e.model] = (unpricedByModel[e.model] ?? 0) + 1; }
    }
    p = { version: ds?.pricingVersion ?? null, coverage: total ? (total - unpriced) / total : 1, unpricedByModel };
    pricingCache.set(ds, p);
    return p;
  }

  /** @param {any} ds @param {string} projectId */
  const projectName = (ds, projectId) => ds.projects?.find((/** @type {any} */ p) => p.id === projectId)?.name ?? null;

  /** Build a timeline-style card from an activity row. */
  function card(/** @type {any} */ ds, /** @type {any} */ a, /** @type {any} */ attr) {
    const u = attr?.usage;
    return {
      id: a.id, handoffId: a.handoffId, title: a.title, summary: a.summary, category: a.category,
      categoryConfidence: a.categoryConfidence, status: a.status, ts: a.ts, projectId: a.projectId,
      projectName: projectName(ds, a.projectId), sessionId: attr?.sessionId, model: u?.models?.[0],
      files: a.files ?? [],
      attribution: { confidence: attr?.confidence ?? 'unattributed', evidence: attr?.evidence ?? [] },
      tokens: u ? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, requests: u.requests } : undefined,
      costUsd: u ? (u.unpricedRequests > 0 && !u.usd ? null : u.usd) : null,
      costBasis: attr && attr.confidence !== 'unattributed' ? 'incremental' : 'unattributed',
    };
  }

  /** @param {any} ds @param {string} id */
  async function handoff(ds, id) {
    const h = ds.handoffs?.find((/** @type {any} */ x) => x.id === id);
    if (!h) return err(404, 'not found');
    let raw;
    try { raw = await engine.readHandoffBody(id); } catch { return err(404, 'handoff content unavailable'); }
    if (typeof raw !== 'string') return err(404, 'handoff content unavailable');
    const attr = ds.attributions?.find((/** @type {any} */ x) => x.handoffId === id) ?? null;
    const activities = (ds.activities ?? []).filter((/** @type {any} */ a) => a.handoffId === id).map((/** @type {any} */ a) => card(ds, a, attr));
    return {
      status: 200,
      body: {
        id: h.id, title: h.title, ts: h.ts, projectId: h.projectId, projectName: projectName(ds, h.projectId),
        relPath: h.relPath, parseStatus: h.parseStatus, html: renderMarkdown(raw), raw: raw.slice(0, 2_000_000),
        activities, attribution: attr,
      },
    };
  }

  /** Read and discard a small request body. @returns {Promise<{ok: boolean, size: number}>} */
  function drain(/** @type {import('node:http').IncomingMessage} */ req) {
    return new Promise((resolve) => {
      let size = 0, over = false;
      req.on('data', (c) => { size += c.length; if (size > MAX_BODY) over = true; });
      req.on('end', () => resolve({ ok: !over, size }));
      req.on('error', () => resolve({ ok: false, size }));
    });
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} url
   * @returns {Promise<ApiResult>}
   */
  async function handle(req, url) {
    const path = url.pathname;
    const method = req.method ?? 'GET';
    try {
      const hm = /^\/api\/handoff\/([^/]*)$/.exec(path);
      if (!ALL_ROUTES.has(path) && !hm) return err(404, 'not found');
      const isPost = POST_ROUTES.has(path);
      const allowed = isPost ? 'POST' : 'GET';
      if (method !== allowed && !(allowed === 'GET' && method === 'HEAD')) return err(405, 'method not allowed', { Allow: allowed });

      if (path === '/api/health') return { status: 200, body: { ok: true, version, pid: process.pid, ...health(), doctor: await getDoctor() } };
      if (!engine) return err(503, 'engine unavailable');

      if (isPost) {
        if (req.headers['x-projectpulse'] !== '1') { req.resume(); return err(403, 'missing required header'); }
        const ct = String(req.headers['content-type'] ?? '');
        const { ok, size } = await drain(req);
        if (!ok) return err(413, 'request body too large');
        if (size > 0 && !/^application\/json\s*(;|$)/i.test(ct)) return err(415, 'content type must be application/json');
        if (size === 0 && ct && !/^application\/json\s*(;|$)/i.test(ct)) return err(415, 'content type must be application/json');
        const running = engine.status()?.refresh?.state === 'running';
        if (path === '/api/rebuild' || !running) {
          // Fire and forget: the request must never wait for the work.
          const job = path === '/api/refresh' ? () => engine.refresh() : () => engine.rebuild();
          Promise.resolve().then(job).catch(() => { /* surfaced through engine.status().refresh.error */ });
        }
        return { status: 202, body: engine.status() };
      }

      if (path === '/api/status') {
        const status = engine.status();
        let pricing = null;
        if (status?.cache !== 'empty') {
          /** @type {any} */ let t;
          const ds = await Promise.race([
            Promise.resolve().then(() => engine.getDataset()).catch(() => null),
            new Promise((r) => { t = setTimeout(() => r(null), 300); t.unref?.(); }),
          ]);
          clearTimeout(t);
          if (ds) pricing = pricingOf(ds);
        }
        const doctor = await Promise.race([getDoctor().catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500).unref?.())]);
        // Never expose absolute install paths (they contain the user name).
        const safeDoctor = doctor ? { ...doctor, autoHandoff: doctor.autoHandoff && (({ installPath, ...rest }) => rest)(doctor.autoHandoff) } : doctor;
        return { status: 200, body: { ...status, pricing, doctor: safeDoctor } };
      }

      engine.ensureFresh();
      const q = await resolveQueries().catch(() => null);
      if (!q) return err(503, 'query layer unavailable');
      const ds = await engine.getDataset();
      const cacheHeader = { 'X-ProjectPulse-Cache': String(engine.status()?.cache ?? 'unknown') };
      const respond = (/** @type {unknown} */ body) => ({ status: 200, body: body ?? null, headers: cacheHeader });

      if (hm) {
        if (!ID_RE.test(hm[1])) return err(400, 'invalid id');
        const r = await handoff(ds, hm[1]);
        return { ...r, headers: { ...cacheHeader, ...r.headers } };
      }
      const filters = q.parseFilters(url.searchParams);
      switch (path) {
        case '/api/filters': return respond(await q.queryFilters(ds));
        case '/api/projects': return respond(await q.queryProjects(ds, filters, {}));
        case '/api/timeline': return respond(await q.queryTimeline(ds, filters, { limit: intParam(url.searchParams, 'limit', 200, 1, 1000), cursor: url.searchParams.get('cursor')?.slice(0, 200) || undefined }));
        case '/api/usage': return respond(await q.queryUsage(ds, filters, {}));
        case '/api/stats': return respond(await q.queryStats(ds, filters, {}));
        default: return err(404, 'not found');
      }
    } catch {
      return err(500, 'internal error');
    }
  }
  return { handle };
}
