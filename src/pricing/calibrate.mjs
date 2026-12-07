// @ts-check
// Least-squares price inference from cost-state records (pure JS, normal equations + Gauss).

/** @typedef {import('../types.d.ts').PriceRow} PriceRow */

const COLS = /** @type {const} */ ([
  ['input', 'inputTokens'],
  ['output', 'outputTokens'],
  ['cacheRead', 'cacheReadInputTokens'],
  ['cacheWrite5m', 'cacheCreationEphemeral5mInputTokens'],
  ['cacheWrite1h', 'cacheCreationEphemeral1hInputTokens'],
  ['webSearchPerRequest', 'webSearchRequests'],
]);
const MIN_N = 8, MAX_REL_ERR = 0.005, PIVOT_EPS = 1e-9;

/**
 * Solve A x = b by Gauss elimination with partial pivoting. Returns null if singular.
 * @param {number[][]} A @param {number[]} b
 */
export function gaussSolve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < PIVOT_EPS) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

/**
 * @param {{modelUsage?: Record<string, any>}[]} costStates
 * @returns {{model:string, n:number, prices:Partial<PriceRow>|null, relError:number|null, reliable:boolean, reason?:string}[]}
 */
export function calibrate(costStates) {
  /** @type {Map<string, {x:number[], y:number}[]>} */ const byModel = new Map();
  for (const cs of costStates ?? []) {
    for (const [model, u] of Object.entries(cs?.modelUsage ?? {})) {
      if (!u || !Number.isFinite(u.costUSD)) continue;
      // tokens in millions so coefficients come out as USD per million tokens
      const x = COLS.map(([, f]) => (Number.isFinite(u[f]) ? u[f] / 1e6 : 0));
      if (!byModel.has(model)) byModel.set(model, []);
      /** @type {any} */ (byModel.get(model)).push({ x, y: u.costUSD });
    }
  }
  const out = [];
  for (const [model, rows] of byModel) {
    out.push(fit(model, rows));
  }
  return out.sort((a, b) => (a.model < b.model ? -1 : 1));
}

/** @param {string} model @param {{x:number[], y:number}[]} rows */
function fit(model, rows) {
  const n = rows.length;
  const fail = (/** @type {string} */ reason, relError = null) => ({ model, n, prices: null, relError, reliable: false, reason });
  // Active columns: those with variation (>= 2 distinct values). Constant-zero columns are excluded.
  const active = [];
  for (let j = 0; j < COLS.length; j++) {
    const vals = rows.map((r) => r.x[j]);
    const distinct = new Set(vals).size;
    if (distinct >= 2) active.push(j);
  }
  const core = [0, 1, 2, 3, 4];
  const missing = core.filter((j) => !active.includes(j));
  if (n < MIN_N) return fail(`n<${MIN_N}`);
  if (missing.length) return fail(`no variation in: ${missing.map((j) => COLS[j][0]).join(', ')}`);
  const k = active.length;
  if (n < k) return fail('fewer rows than columns');
  // Scale columns to unit max for conditioning
  const scale = active.map((j) => Math.max(...rows.map((r) => Math.abs(r.x[j]))) || 1);
  const A = Array.from({ length: k }, () => new Array(k).fill(0));
  const b = new Array(k).fill(0);
  for (const r of rows) {
    const z = active.map((j, i) => r.x[j] / scale[i]);
    for (let i = 0; i < k; i++) {
      b[i] += z[i] * r.y;
      for (let l = 0; l < k; l++) A[i][l] += z[i] * z[l];
    }
  }
  // Normalise by diagonal so the pivot threshold is relative (scale-free)
  const d = A.map((r, i) => Math.sqrt(A[i][i]) || 1);
  const An = A.map((r, i) => r.map((v, l) => v / (d[i] * d[l])));
  const bn = b.map((v, i) => v / d[i]);
  const sol = gaussSolve(An, bn);
  if (!sol) return fail('singular/collinear columns');
  const coef = sol.map((v, i) => v / d[i] / scale[i]);
  /** @type {Record<string, number>} */ const prices = {};
  active.forEach((j, i) => { prices[COLS[j][0]] = coef[i]; });
  let abs = 0, tot = 0;
  for (const r of rows) {
    const pred = active.reduce((s, j, i) => s + coef[i] * r.x[j], 0);
    abs += Math.abs(pred - r.y);
    tot += Math.abs(r.y);
  }
  const relError = tot > 0 ? abs / tot : 0;
  if (coef.some((c) => c < -1e-6)) return { model, n, prices: null, relError, reliable: false, reason: 'negative coefficients' };
  if (!(relError < MAX_REL_ERR)) return { model, n, prices: null, relError, reliable: false, reason: `relError>=${MAX_REL_ERR}` };
  return { model, n, prices: /** @type {any} */ (prices), relError, reliable: true };
}
