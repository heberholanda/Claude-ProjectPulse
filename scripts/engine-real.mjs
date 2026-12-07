// @ts-check
// Runs the Engine against the REAL Claude Code data (read-only) into a TEMP data dir.
// Prints ONLY aggregates: never message content, never file names or paths.
// Usage: node [--expose-gc] scripts/engine-real.mjs [--keep] [--conc=N] [--phase=all|cold|warm|dataset] [--dir=PATH]
//   --keep       leaves the temp cache on disk and prints its location
//   --conc=N     scanConcurrency (default: engine default)
//   --phase=...  run only one phase in this process, so the peak RSS is attributable to it ('warm' and 'dataset'
//                need a cache made earlier: pass --dir=PATH of a previous --keep run; a given --dir is never deleted)
//   with --expose-gc, the heap/RSS after a forced GC is printed after every phase
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine/engine.mjs';
import { reconcileDataset } from '../src/engine/dataset.mjs';

const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const arg = (/** @type {string} */ k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const keep = process.argv.includes('--keep') || !!arg('dir');
const phase = arg('phase') ?? 'all';
const conc = arg('conc') ? Number(arg('conc')) : undefined;
const engineOpts = conc ? { scanConcurrency: conc } : {};
const dataDir = arg('dir') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pp-engine-real-'));
const gcNow = () => { const g = /** @type {any} */ (globalThis).gc; if (typeof g === 'function') { g(); g(); return true; } return false; };
const memLine = (/** @type {string} */ label) => {
  if (!gcNow()) return;
  const m = process.memoryUsage();
  console.log(`  [mem after ${label}, post-GC] rss=${mb(m.rss)} MB heapUsed=${mb(m.heapUsed)} MB external=${mb(m.external)} MB arrayBuffers=${mb(m.arrayBuffers)} MB`);
};
const fmt = (/** @type {number} */ n) => n.toLocaleString('en-US');
const mb = (/** @type {number} */ b) => (b / 1024 / 1024).toFixed(1);
const secs = (/** @type {number} */ t0) => ((performance.now() - t0) / 1000).toFixed(2);

/** @param {string} dir @returns {number} */
function dirSize(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    n += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return n;
}

/** @param {Engine} e */
async function timedRefresh(e) {
  let last = 0;
  e.onProgress = (p) => {
    if (p.phase === 'scan' && p.filesDone - last >= 250) { last = p.filesDone; process.stderr.write(`  ... ${p.filesDone}/${p.filesTotal} files\r`); }
  };
  const t0 = performance.now();
  const r = await e.refresh();
  return { r, t: secs(t0) };
}

try {
  if (phase === 'all' || phase === 'cold') {
    let e1 = new Engine({ configDir, dataDir, ...engineOpts });
    const run1 = await timedRefresh(e1);
    if (run1.r.status === 'failed') throw new Error(`refresh failed: ${run1.r.error}`);
    const s1 = /** @type {NonNullable<typeof e1.lastRun>} */ (e1.lastRun);
    console.log(`run 1 (cold, empty cache): ${run1.t} s [${run1.r.status}] files=${fmt(s1.filesTotal)} scanned=${fmt(s1.filesScanned)} read=${mb(s1.bytesRead)} MB`);
    // @ts-ignore release before measuring
    e1 = null;
    memLine('cold refresh');
    console.log(`  [peak RSS so far] ${mb(process.resourceUsage().maxRSS * 1024)} MB`);
  }

  if (phase === 'all' || phase === 'warm') {
    let e2 = new Engine({ configDir, dataDir, ...engineOpts });
    const run2 = await timedRefresh(e2);
    const s2 = /** @type {NonNullable<typeof e2.lastRun>} */ (e2.lastRun);
    console.log(`run 2 (warm, same cache): ${run2.t} s [${run2.r.status}] unchanged=${fmt(s2.filesUnchanged)} scanned=${fmt(s2.filesScanned)} read=${mb(s2.bytesRead)} MB newEvents=${fmt(s2.newEvents)} handoffRootsReused=${s2.handoffRootsReused}/${s2.handoffRootsReused + s2.handoffRootsScanned}`);
    // @ts-ignore release before measuring
    e2 = null;
    memLine('warm refresh');
    console.log(`  [peak RSS so far] ${mb(process.resourceUsage().maxRSS * 1024)} MB`);
  }
  if (phase === 'cold' || phase === 'warm') { console.log(`peak RSS: ${mb(process.resourceUsage().maxRSS * 1024)} MB`); if (keep) console.log(`kept: ${dataDir}`); process.exit(0); }

  const e3 = new Engine({ configDir, dataDir, ...engineOpts });
  const t3 = performance.now();
  const ds = await e3.getDataset();
  console.log(`dataset from cache (new process view, no scan): ${secs(t3)} s`);
  memLine('dataset build (dataset alive)');

  console.log(`events: ${fmt(ds.events.length)}  sessions: ${fmt(ds.sessions.length)}  agents: ${fmt(ds.agents.length)}  projects: ${fmt(ds.projects.length)} (system-kind: ${ds.projects.filter((p) => p.kind === 'system').length})`);
  console.log(`handoffs: ${fmt(ds.handoffs.length)}  activities: ${fmt(ds.activities.length)}  collection errors: ${fmt(ds.errors.length)}`);

  /** @type {Record<string, number>} */ const conf = {};
  for (const a of ds.attributions) conf[a.confidence] = (conf[a.confidence] ?? 0) + 1;
  console.log(`attributions per confidence: ${JSON.stringify(conf)}  unassigned requests: ${fmt(ds.unassigned.requests)}`);

  /** @type {Record<string, { priced: number, unpriced: number }>} */ const cov = {};
  for (const ev of ds.events) {
    const c = (cov[ev.model] ??= { priced: 0, unpriced: 0 });
    if (ev.costUsd === null) c.unpriced++; else c.priced++;
  }
  console.log(`pricing ${ds.pricingVersion}; coverage (priced/unpriced requests per model):`);
  let priced = 0, unpriced = 0;
  for (const [m, c] of Object.entries(cov).sort((a, b) => b[1].priced + b[1].unpriced - a[1].priced - a[1].unpriced)) {
    console.log(`  ${m}: ${fmt(c.priced)} / ${fmt(c.unpriced)}`);
    priced += c.priced; unpriced += c.unpriced;
  }
  console.log(`  total: ${fmt(priced)} priced, ${fmt(unpriced)} unpriced (${((priced / Math.max(1, priced + unpriced)) * 100).toFixed(2)}% coverage)`);

  const rec = reconcileDataset(ds);
  console.log(`reconcile (attributed + unassigned == total): ok=${rec.ok} requests ${fmt(rec.attributedRequests)} + ${fmt(rec.unassignedRequests)} = ${fmt(rec.totalRequests)}; deltaUsd=${rec.deltaUsd.toExponential(2)}`);

  const cacheBytes = dirSize(path.join(dataDir, 'cache'));
  console.log(`cache on disk: ${mb(cacheBytes)} MB in ${fs.readdirSync(path.join(dataDir, 'cache'), { recursive: true }).length} entries`);
  console.log(`peak RSS: ${mb(process.resourceUsage().maxRSS * 1024)} MB`);
  if (keep) console.log(`kept: ${dataDir}`);
} finally {
  if (!keep) fs.rmSync(dataDir, { recursive: true, force: true });
}
