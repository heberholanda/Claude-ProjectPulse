// @ts-check
/** @typedef {import('../../types.d.ts').Category} Category */

// The Portuguese keywords are functional data: they match Portuguese-language handoffs.
// Editable keyword list. Order matters: the first rule whose pattern matches wins.
// Text is lowercased and stripped of accents before matching, so write patterns without accents.
// `\b` anchors the start of a word; prefixes are intentional (corrig -> corrigido, corrigir).
/** @type {{ category: Category, patterns: string[] }[]} */
export const CATEGORY_RULES = [
  { category: 'bugfix', patterns: ['\\bfix', '\\bbug', '\\bcorrig', '\\bcorrec'] },
  { category: 'refactor', patterns: ['\\brefactor', '\\brefator'] },
  { category: 'tests', patterns: ['\\btest', '\\bteste'] },
  { category: 'documentation', patterns: ['\\bdocs?\\b', '\\bdocument'] },
  { category: 'security', patterns: ['\\bsecurity', '\\bseguranca', '\\btoken', '\\bcredencia', '\\bcredential'] },
  { category: 'deployment', patterns: ['\\bdeploy', '\\brelease', '\\bpublicad', '\\bpublicar'] },
  { category: 'database', patterns: ['\\bdatabase', '\\bbanco\\b', '\\bmigration', '\\bsql', '\\bpostgres', '\\bmongo'] },
  { category: 'infrastructure', patterns: ['\\binfra', '\\bdocker', '\\bci\\b', '\\bworkflow'] },
  { category: 'architecture', patterns: ['\\barchitectur', '\\barquitetur'] },
  { category: 'review', patterns: ['\\breview', '\\brevis'] },
  { category: 'feature', patterns: ['\\bfeature', '\\bimplement', '\\badicion', '\\bfuncionalidade'] },
];

const COMPILED = CATEGORY_RULES.map((r) => ({ category: r.category, res: r.patterns.map((p) => new RegExp(p)) }));

/** @param {string} s */
export function foldText(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/**
 * @param {string} text
 * @returns {Category | null} null when no rule matches
 */
export function classifyByRules(text) {
  const t = foldText(text);
  for (const rule of COMPILED) if (rule.res.some((re) => re.test(t))) return rule.category;
  return null;
}
