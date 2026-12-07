// @ts-check
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { monthOf, MAX_STORED_ERRORS } from '../cache/store.mjs';
import { ProjectResolver } from '../resolvers/project-resolver.mjs';
import { deriveModel, mergeMetaInto } from './model.mjs';

/**
 * @typedef {import('../types.d.ts').SessionProvider} SessionProvider
 * @typedef {import('../types.d.ts').MemoryProvider} MemoryProvider
 * @typedef {import('../types.d.ts').ScanResult} ScanResult
 * @typedef {import('../types.d.ts').SessionMeta} SessionMeta
 * @typedef {import('../cache/store.mjs').CacheState} CacheState
 * @typedef {import('../cache/store.mjs').FileEntry} FileEntry
 * @typedef {{ filesDone: number, filesTotal: number, phase: 'list'|'scan'|'handoffs'|'commit' }} Progress
 * @typedef {{ filesTotal: number, filesScanned: number, filesUnchanged: number, filesTruncated: number, filesMissing: number, filesFailed: number,
 *   bytesRead: number, newEvents: number, handoffRootsScanned: number, handoffRootsReused: number }} RefreshStats
 */

export const fileKey = (/** @type {string} */ p) => createHash('sha1').update(p).digest('hex').slice(0, 16);
const sha1 = (/** @type {string} */ s) => createHash('sha1').update(s).digest('hex');

/** Copy-on-write draft: containers are copied, entries are always replaced (never mutated). @param {CacheState} s @returns {CacheState} */
function cloneForDraft(s) {
  return {
    ...s,
    files: { ...s.files }, events: new Map(s.events), fileMeta: { ...s.fileMeta },
    evidence: s.evidence.slice(), handoffRoots: { ...s.handoffRoots }, errors: s.errors.slice(),
    counts: { ...s.counts }, lastRefresh: { ...s.lastRefresh },
  };
}

/** Drops everything derived from the given source files. @param {CacheState} d @param {Set<string>} paths @param {Set<string>} dirty */
function dropFileData(d, paths, dirty) {
  for (const [id, ev] of d.events) {
    if (paths.has(ev.source.file)) {
      d.events.delete(id);
      dirty.add(`usage/${monthOf(ev.ts)}`);
    } else if (ev.alsoSeenIn?.some((f) => paths.has(f))) {
      const rest = ev.alsoSeenIn.filter((f) => !paths.has(f));
      const { alsoSeenIn: _drop, ...base } = ev;
      d.events.set(id, rest.length ? { ...base, alsoSeenIn: rest } : base);
      dirty.add(`usage/${monthOf(ev.ts)}`);
    }
  }
  const ev0 = d.evidence.length;
  d.evidence = d.evidence.filter((w) => !paths.has(w.source.file));
  if (d.evidence.length !== ev0) dirty.add('sessions');
  for (const p of paths) {
    const k = fileKey(p);
    if (d.fileMeta[k]) { delete d.fileMeta[k]; dirty.add('sessions'); }
  }
  const er0 = d.errors.length;
  d.errors = d.errors.filter((e) => !paths.has(e.source));
  if (d.errors.length !== er0) {
    d.errorTotal = Math.max(d.errors.length, d.errorTotal - (er0 - d.errors.length));
    dirty.add('errors');
  }
}

/** @param {CacheState} d @param {{ source: string, offset?: number, reason: string }[]} list @param {Set<string>} dirty */
function addErrors(d, list, dirty) {
  if (!list.length) return;
  d.errorTotal += list.length;
  for (const e of list) if (d.errors.length < MAX_STORED_ERRORS) d.errors.push(e);
  dirty.add('errors');
}

/** @param {CacheState} d @param {string} file @param {ScanResult} r @param {Set<string>} dirty @param {RefreshStats} stats */
function applyScan(d, file, r, dirty, stats) {
  for (const ev of r.events) {
    const ex = d.events.get(ev.id);
    if (!ex) {
      d.events.set(ev.id, ev);
      dirty.add(`usage/${monthOf(ev.ts)}`);
      stats.newEvents++;
    } else if (ev.source.file !== ex.source.file && !(ex.alsoSeenIn ?? []).includes(ev.source.file)) {
      d.events.set(ev.id, { ...ex, alsoSeenIn: [...(ex.alsoSeenIn ?? []), ev.source.file] });
      dirty.add(`usage/${monthOf(ex.ts)}`);
    }
  }
  if (r.meta.length) {
    const k = fileKey(file);
    const fm = { ...(d.fileMeta[k] ?? {}) };
    for (const m of r.meta) {
      const cur = fm[m.sessionId] ? { ...fm[m.sessionId] } : /** @type {SessionMeta} */ ({ sessionId: m.sessionId, compactions: 0 });
      fm[m.sessionId] = mergeMetaInto(cur, m);
    }
    d.fileMeta[k] = fm;
    dirty.add('sessions');
  }
  if (r.handoffWrites.length) {
    const keyOf = (/** @type {any} */ w) => `${w.filePath}|${w.sessionId}|${w.source.file}|${w.source.offset ?? ''}`;
    const have = new Set(d.evidence.map(keyOf));
    for (const w of r.handoffWrites) if (!have.has(keyOf(w))) { d.evidence.push(w); have.add(keyOf(w)); }
    dirty.add('sessions');
  }
  addErrors(d, r.errors.map((e) => ({ source: e.file, offset: e.offset, reason: e.reason })), dirty);
}

/**
 * Cheap fingerprint of a root's handoff directories (names + mtime + size), without reading content.
 * @param {string} root @param {string[]} dirs @returns {Promise<{ fp: string, present: boolean }>}
 */
async function fingerprintRoot(root, dirs) {
  /** @type {string[]} */ const rows = [];
  let present = false;
  for (const dir of dirs) {
    const dp = path.join(root, dir);
    let entries;
    try { entries = await fsp.readdir(dp, { withFileTypes: true }); } catch { continue; }
    present = true;
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!/\.md$/i.test(e.name)) continue;
      try {
        const st = await fsp.stat(path.join(dp, e.name));
        if (st.isFile()) rows.push(`${dir}/${e.name}|${st.mtimeMs}|${st.size}`);
      } catch { /* vanished */ }
    }
  }
  return { fp: sha1(rows.join('\n')), present };
}

/**
 * One incremental refresh over a COPY of `state`; the caller commits or discards the result.
 * @param {{
 *   state: CacheState, session: SessionProvider, memory: MemoryProvider & { scan?: (roots: string[]) => Promise<{ handoffs: any[], activities: any[] }> },
 *   memoryDirs: string[], keepMissing: boolean, now: () => number, pricingVersion: string, ttlSeconds: number,
 *   onProgress?: (p: Progress) => void, concurrency?: number, resolverFactory?: () => ProjectResolver,
 * }} ctx
 * @returns {Promise<{ state: CacheState, dirty: Set<string>, stats: RefreshStats, status: 'ok'|'partial', filesDone: number, filesTotal: number }>}
 */
export async function runRefresh(ctx) {
  const { session, memory, memoryDirs, keepMissing, now } = ctx;
  const emit = (/** @type {Progress} */ p) => { try { ctx.onProgress?.(p); } catch { /* hooks must not break a refresh */ } };
  const startedAt = new Date(now()).toISOString();
  const d = cloneForDraft(ctx.state);
  /** @type {Set<string>} */ const dirty = new Set();
  /** @type {RefreshStats} */
  const stats = { filesTotal: 0, filesScanned: 0, filesUnchanged: 0, filesTruncated: 0, filesMissing: 0, filesFailed: 0, bytesRead: 0, newEvents: 0, handoffRootsScanned: 0, handoffRootsReused: 0 };

  emit({ filesDone: 0, filesTotal: 0, phase: 'list' });
  const listed = (await session.listFiles()).slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  stats.filesTotal = listed.length;
  const listedKeys = new Set(listed.map((f) => fileKey(f.path)));

  // Files that vanished: keep their history (flagged) or drop everything derived from them.
  /** @type {Set<string>} */ const gone = new Set();
  for (const [k, e] of Object.entries(d.files)) {
    if (listedKeys.has(k)) continue;
    if (keepMissing) { if (e.status !== 'missing') d.files[k] = { ...e, status: 'missing' }; stats.filesMissing++; }
    else { gone.add(e.path); delete d.files[k]; }
  }
  if (gone.size) dropFileData(d, gone, dirty);

  let done = 0;
  let partial = false;
  const conc = Math.max(1, ctx.concurrency ?? 4);
  for (let i = 0; i < listed.length; i += conc) {
    const batch = listed.slice(i, i + conc);
    const results = await Promise.all(batch.map(async (f) => {
      const prevEntry = d.files[fileKey(f.path)];
      const prev = prevEntry ? { path: f.path, size: prevEntry.size, mtimeMs: prevEntry.mtimeMs, offset: prevEntry.offset, headHash: prevEntry.headHash } : undefined;
      try { return { f, r: /** @type {any} */ (await session.scan(f, prev)) }; } catch { return { f, r: null }; }
    }));
    for (const { f, r } of results) {
      const k = fileKey(f.path);
      const prevEntry = d.files[k];
      if (!r) {
        stats.filesFailed++;
        partial = true;
        d.errors = d.errors.filter((e) => !(e.source === f.path && e.reason === 'scan_failed'));
        addErrors(d, [{ source: f.path, reason: 'scan_failed' }], dirty);
      } else if (r.status === 'missing') {
        stats.filesMissing++;
        if (prevEntry) d.files[k] = { ...prevEntry, status: 'missing' };
      } else {
        stats.bytesRead += r.stats?.bytesRead ?? 0;
        if (r.status === 'truncated') { dropFileData(d, new Set([f.path]), dirty); stats.filesTruncated++; }
        if (r.status === 'unchanged') stats.filesUnchanged++; else stats.filesScanned++;
        applyScan(d, f.path, r, dirty, stats);
        /** @type {FileEntry} */
        const entry = {
          path: f.path, kind: f.kind, sessionId: f.sessionId, agentId: f.agentId,
          ...(f.subagentType ? { subagentType: f.subagentType } : {}),
          size: r.cursor.size, mtimeMs: r.cursor.mtimeMs, offset: r.cursor.offset, headHash: r.cursor.headHash, status: 'ok',
        };
        d.files[k] = entry;
      }
      done++;
      emit({ filesDone: done, filesTotal: listed.length, phase: 'scan' });
    }
  }

  // ---- handoffs: roots of every non-system project (+ stored roots, to keep history) ----
  emit({ filesDone: done, filesTotal: listed.length, phase: 'handoffs' });
  const resolver = ctx.resolverFactory ? ctx.resolverFactory() : new ProjectResolver();
  const model = deriveModel(d, resolver);
  const roots = new Set(model.projects.filter((p) => p.kind !== 'system').flatMap((p) => p.rootPaths));
  for (const r of Object.keys(d.handoffRoots)) roots.add(r);
  for (const root of [...roots].sort()) {
    const stored = d.handoffRoots[root];
    if (resolver.resolve(root).kind === 'system') { // never scan (or keep) handoffs under system roots
      if (stored) { delete d.handoffRoots[root]; dirty.add('handoffs'); }
      continue;
    }
    const { fp, present } = await fingerprintRoot(root, memoryDirs);
    if (!present) {
      if (stored && !keepMissing) { delete d.handoffRoots[root]; dirty.add('handoffs'); }
      continue;
    }
    if (stored && stored.fingerprint === fp) { stats.handoffRootsReused++; continue; }
    const res = memory.scan ? await memory.scan([root]) : { handoffs: await memory.discover([root]), activities: [] };
    d.handoffRoots[root] = { fingerprint: fp, handoffs: res.handoffs, activities: res.activities };
    stats.handoffRootsScanned++;
    dirty.add('handoffs');
  }

  emit({ filesDone: done, filesTotal: listed.length, phase: 'commit' });
  const final = deriveModel(d, resolver);
  d.updatedAt = new Date(now()).toISOString();
  d.pricingVersion = ctx.pricingVersion;
  d.ttlSeconds = ctx.ttlSeconds;
  const handoffs = Object.values(d.handoffRoots).reduce((n, r) => n + r.handoffs.length, 0);
  const activities = Object.values(d.handoffRoots).reduce((n, r) => n + r.activities.length, 0);
  d.counts = { events: d.events.size, sessions: final.sessions.length, handoffs, activities, projects: final.projects.length };
  d.lastRefresh = { startedAt, finishedAt: d.updatedAt, status: partial ? 'partial' : 'ok', records: d.events.size, errors: d.errorTotal };
  return { state: d, dirty, stats, status: partial ? 'partial' : 'ok', filesDone: done, filesTotal: listed.length };
}
