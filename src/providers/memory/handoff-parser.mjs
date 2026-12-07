// @ts-check
import { createHash } from 'node:crypto';
import { classifyByRules, foldText } from './category-rules.mjs';

/** @typedef {import('../../types.d.ts').Handoff} Handoff */
/** @typedef {import('../../types.d.ts').Activity} Activity */
/** @typedef {import('../../types.d.ts').Category} Category */

const sha1 = (/** @type {string} */ s) => createHash('sha1').update(s).digest('hex');

// Canonical section names, keyed by accent-folded lowercase synonyms (pt + en).
// The Portuguese synonyms are functional data: they match Portuguese-language handoffs.
/** @type {Record<string, string>} */
const SECTION_ALIASES = {
  goal: 'Goal', objetivo: 'Goal', objetivos: 'Goal',
  status: 'Status', estado: 'Status', situacao: 'Status',
  decisions: 'Decisions', decisoes: 'Decisions', decisao: 'Decisions',
  'dead ends': 'Dead ends', 'becos sem saida': 'Dead ends',
  files: 'Files', arquivos: 'Files',
  verification: 'Verification', verificacao: 'Verification',
  'next steps': 'Next steps', 'proximos passos': 'Next steps',
  'open questions': 'Open questions', 'perguntas em aberto': 'Open questions',
};

const CARD_SECTIONS = new Set(['Decisions', 'Status', 'Next steps', 'Dead ends', 'Open questions', 'Files']);
/** @type {Record<string, Category>} */
const EXPLICIT_CATEGORY = { Decisions: 'decision', 'Next steps': 'pending', 'Open questions': 'pending', 'Dead ends': 'other' };

const TITLE_MAX = 100;

/** @param {string} raw */
function canonicalSection(raw) {
  const key = foldText(raw).replace(/[:\s]+$/, '').trim();
  return SECTION_ALIASES[key] ?? raw.trim();
}

/**
 * Splits the stem of a handoff file name. HHMM is only accepted when it is a valid time.
 * @param {string} name
 */
export function parseHandoffName(name) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:-(\d{2})(\d{2})(?=-|$))?(?:-(.*))?\.md$/i.exec(name);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(y, mo - 1, d);
  if (probe.getFullYear() !== y || probe.getMonth() !== mo - 1 || probe.getDate() !== d) return null;
  let hh = m[4] === undefined ? null : Number(m[4]);
  let mi = m[5] === undefined ? null : Number(m[5]);
  let slug = m[6] ?? '';
  if (hh !== null && mi !== null && (hh > 23 || mi > 59)) {
    // Not a time: those digits belong to the slug.
    slug = `${m[4]}${m[5]}${m[6] ? '-' + m[6] : ''}`;
    hh = mi = null;
  }
  const p2 = (/** @type {number} */ n) => String(n).padStart(2, '0');
  const precisionMinute = hh !== null && mi !== null;
  const raw = precisionMinute ? `${m[1]}-${m[2]}-${m[3]}-${p2(/** @type {number} */ (hh))}${p2(/** @type {number} */ (mi))}` : `${m[1]}-${m[2]}-${m[3]}`;
  // Local time on purpose: the file name carries no zone. Date() applies the system zone.
  const date = precisionMinute ? new Date(y, mo - 1, d, /** @type {number} */ (hh), /** @type {number} */ (mi)) : new Date(y, mo - 1, d, 12, 0);
  return { tsLocalRaw: raw, ts: date.toISOString(), tsPrecision: /** @type {'minute'|'day'} */ (precisionMinute ? 'minute' : 'day'), slug };
}

/**
 * Walks lines, tracking code fences, and returns headings with their line index.
 * @param {string[]} lines
 */
function scanStructure(lines) {
  /** @type {{ level: number, text: string, line: number }[]} */
  const headings = [];
  /** @type {boolean[]} */
  const inFence = new Array(lines.length).fill(false);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      inFence[i] = true;
      if (f && f[1][0] === fence.ch && f[1].length >= fence.len && /^ {0,3}[`~]+\s*$/.test(lines[i])) fence = null;
      continue;
    }
    if (f) { fence = { ch: f[1][0], len: f[1].length }; inFence[i] = true; continue; }
    const h = /^(#{1,2})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(lines[i]);
    if (h) headings.push({ level: h[1].length, text: h[2].trim(), line: i });
  }
  return { headings, inFence };
}

/**
 * Level-1 list items (no indentation) of a section body; fenced lines never start an item.
 * @param {string[]} lines
 * @param {boolean[]} inFence
 * @returns {string[]}
 */
function extractItems(lines, inFence) {
  /** @type {string[][]} */
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const m = !inFence[i] && /^ {0,1}(?:[-*+]|\d{1,3}[.)])[ \t]+(.*)$/.exec(lines[i]);
    if (m) items.push([m[1]]);
    else if (items.length) items[items.length - 1].push(lines[i]);
  }
  return items.map((it) => it.join('\n').trim()).filter((t) => t.length > 0);
}

/** @param {string} text */
function extractFiles(text) {
  /** @type {string[]} */
  const out = [];
  for (const m of text.matchAll(/`([^`\n]{1,260})`/g)) {
    let c = m[1].trim().replace(/:\d+(?::\d+)?$/, '');
    if (!c || /\s/.test(c) || /[<>|"]/.test(c) || c.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(c)) continue;
    // An extension needs a letter so versions like 0.1.0 are not taken for files.
    if (!(c.includes('/') || /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]{0,7}$/.test(c))) continue;
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** @param {string} text @returns {{ title: string, summary: string }} */
function splitTitle(text) {
  const nl = text.indexOf('\n');
  const firstLine = (nl === -1 ? text : text.slice(0, nl)).trim();
  const restLines = nl === -1 ? '' : text.slice(nl + 1).trim();
  const se = /[.!?](?=\s)/.exec(firstLine);
  let title = se ? firstLine.slice(0, se.index + 1) : firstLine;
  let rest = se ? firstLine.slice(se.index + 1).trim() : '';
  if (title.length > TITLE_MAX) {
    rest = (title.slice(TITLE_MAX - 1) + (rest ? ' ' + rest : '')).trim();
    title = title.slice(0, TITLE_MAX - 1).trimEnd() + '…';
  }
  return { title, summary: [rest, restLines].filter(Boolean).join('\n') };
}

/**
 * @param {string} section canonical section name
 * @param {string} text
 * @returns {Activity['status']}
 */
function detectStatus(section, text) {
  const t = foldText(text);
  if (/bloque|blocked/.test(t)) return 'blocked';
  const box = /^\[( |x)\]/i.exec(text);
  if (box) return box[1] === ' ' ? 'pending' : 'done';
  if (section === 'Next steps') return 'pending';
  if (section === 'Status') {
    // Portuguese alternatives below match Portuguese-language handoffs.
    if (/nao feito|nao iniciad|pendente|\bpending\b|not done|not started|\btodo\b/.test(t)) return 'pending';
    if (/\bfeito\b|\bdone\b|conclu[ií]d|\bconcluid|completed|\bfinished\b/.test(t)) return 'done';
    if (/em andamento|in progress|wip/.test(t)) return 'in_progress';
  }
  return undefined;
}

/**
 * @param {string} section
 * @param {string} text
 * @returns {{ category: Category, confidence: 'explicit' | 'rule' | 'none' }}
 */
function classify(section, text) {
  if (/bloque|blocked/i.test(foldText(text))) return { category: 'blocker', confidence: 'explicit' };
  const ex = EXPLICIT_CATEGORY[section];
  if (ex) return { category: ex, confidence: 'explicit' };
  const byRule = classifyByRules(text);
  return byRule ? { category: byRule, confidence: 'rule' } : { category: 'other', confidence: 'none' };
}

/**
 * Deterministic, side-effect-free parse. The input is untrusted text: nothing is evaluated or sanitised.
 * @param {string} markdown
 * @param {{ name: string, mtimeMs: number, size: number, handoffId?: string }} file
 * @returns {{ handoff: Omit<Handoff, 'projectRoot'|'relPath'|'absPath'>, activities: Omit<Activity, 'handoffId'>[] }}
 */
export function parseHandoff(markdown, file) {
  const md = typeof markdown === 'string' ? markdown : '';
  const parsedName = parseHandoffName(file.name);
  const handoffId = file.handoffId ?? sha1('file|' + file.name);
  const mtimeIso = new Date(Number.isFinite(file.mtimeMs) ? file.mtimeMs : 0).toISOString();
  // Off-pattern names fall back to mtime; the 'mtime:' prefix in tsLocalRaw is the warning.
  const stamp = parsedName ?? { tsLocalRaw: 'mtime:' + mtimeIso, ts: mtimeIso, tsPrecision: /** @type {'minute'} */ ('minute'), slug: '' };

  const binary = md.includes('\u0000');
  const empty = md.trim().length === 0;
  const lines = binary || empty ? [] : md.replace(/\r\n?/g, '\n').split('\n');
  const { headings, inFence } = scanStructure(lines);

  /** @type {Record<string, string>} */
  const sections = {};
  /** @type {Omit<Activity, 'handoffId'>[]} */
  const activities = [];
  const titleHeading = headings.find((h) => h.level === 1);
  const title = titleHeading ? titleHeading.text : (parsedName?.slug || file.name.replace(/\.md$/i, ''));

  let knownSections = 0;
  const secHeads = headings.filter((h) => h !== titleHeading);
  for (let s = 0; s < secHeads.length; s++) {
    const h = secHeads[s];
    const end = s + 1 < secHeads.length ? secHeads[s + 1].line : lines.length;
    const name = canonicalSection(h.text);
    const bodyLines = lines.slice(h.line + 1, end);
    const body = bodyLines.join('\n').trim();
    sections[name] = sections[name] === undefined ? body : sections[name] + '\n\n' + body;
    if (Object.values(SECTION_ALIASES).includes(name)) knownSections++;
    if (!CARD_SECTIONS.has(name)) continue;
    const items = extractItems(bodyLines, inFence.slice(h.line + 1, end));
    items.forEach((text, idx) => {
      const { title: t, summary } = splitTitle(text.replace(/^\[[ xX]\]\s*/, ''));
      const { category, confidence } = classify(name, text);
      activities.push({
        id: sha1(`${handoffId}|${name}|${idx}`),
        title: t, summary, category, categoryConfidence: confidence,
        status: detectStatus(name, text),
        files: extractFiles(text), ts: stamp.ts, sectionRef: name,
      });
    });
  }

  /** @type {Handoff['parseStatus']} */
  let parseStatus = 'ok';
  if (binary || empty) parseStatus = 'invalid';
  else if (!parsedName || !titleHeading || knownSections === 0) parseStatus = 'partial';

  return {
    handoff: {
      id: handoffId, tsLocalRaw: stamp.tsLocalRaw, ts: stamp.ts, tsPrecision: stamp.tsPrecision,
      mtimeMs: file.mtimeMs, size: file.size, contentHash: sha1(md),
      title, sections, parseStatus,
    },
    activities,
  };
}
