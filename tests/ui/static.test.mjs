import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'ui');
function walk(d) {
  return readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const files = walk(UI).filter((p) => !p.endsWith('prototype.html'));
const rel = (p) => relative(UI, p).replace(/\\/g, '/');
const text = (p) => readFileSync(p, 'utf8');
const code = files.filter((p) => /\.(js|mjs)$/.test(p));

// The chart/usage/stats modules are covered by their own tests (they use trusted builder functions).
const mine = code.filter((p) => !/(^|\/)(charts|usage|stats)\.js$/.test(rel(p)));

test('ui files exist', () => {
  for (const n of ['index.html', 'styles.css', 'app.js', 'icons.js', 'fmt.js', 'views/projects.js']) assert.ok(files.some((p) => rel(p) === n), n);
});

test('no external URLs (only XML namespaces and the Font Awesome / CC attribution comment)', () => {
  for (const p of files) {
    const lines = text(p).split(/\r?\n/).filter((l) => !/Font Awesome Free/.test(l));
    const bad = lines.join('\n').replace(/https?:\/\/www\.w3\.org\/[\w/.-]*/g, '').match(/(?:https?:)?\/\/[\w.-]+\.[a-z]{2,}[^\s"'`)]*/gi);
    // allow protocol-less matches only when they are clearly not URLs (e.g. comments with //)
    const urls = (bad || []).filter((u) => /^https?:/i.test(u));
    assert.deepEqual(urls, [], `${rel(p)} references external URLs`);
  }
});

test('index.html: no inline scripts, no inline handlers, loads app.js as a module', () => {
  const html = text(join(UI, 'index.html'));
  assert.match(html, /<script type="module" src="app\.js"><\/script>/);
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'inline <script>');
  assert.ok(!/\son\w+\s*=/i.test(html), 'inline event handler');
  assert.ok(!/<style/i.test(html), 'inline <style>');
});

test('no inline event handlers or javascript: URLs in generated markup', () => {
  for (const p of code) {
    const t = text(p);
    assert.ok(!/<[a-z][^>]*\son(click|change|input|load|error|focus|submit)\s*=/i.test(t), `${rel(p)} has an inline handler`);
    assert.ok(!/javascript:/i.test(t), `${rel(p)} has a javascript: URL`);
  }
});

test('no eval, new Function, document.write or string timers', () => {
  for (const p of code) {
    const t = text(p).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\beval\s*\(/.test(t), `${rel(p)} uses eval`);
    assert.ok(!/new\s+Function\s*\(/.test(t), `${rel(p)} uses new Function`);
    assert.ok(!/document\.write\s*\(/.test(t), `${rel(p)} uses document.write`);
    assert.ok(!/set(Timeout|Interval)\s*\(\s*['"`]/.test(t), `${rel(p)} uses a string timer`);
  }
});

// ---- static detection of unescaped interpolation in HTML-building template literals
// Parses template literals (with nesting) and checks each ${expr} inside HTML-looking templates.
function templates(src) {
  const out = [];
  function readTemplate(i) { // src[i] === '`'; returns [endIndex, parts]
    const parts = [];
    let j = i + 1; let lit = '';
    while (j < src.length && src[j] !== '`') {
      if (src[j] === '\\') { lit += src.slice(j, j + 2); j += 2; continue; }
      if (src[j] === '$' && src[j + 1] === '{') {
        let depth = 1; let k = j + 2; let expr = '';
        const nested = [];
        while (k < src.length && depth > 0) {
          const ch = src[k];
          if (ch === '`') { const [e, p] = readTemplate(k); nested.push(...p.flat); expr += '`T`'; k = e + 1; continue; }
          if (ch === "'" || ch === '"') { const q = ch; let s = ch; k++; while (k < src.length && src[k] !== q) { if (src[k] === '\\') { s += src[k++]; } s += src[k++]; } expr += s + q; k++; continue; }
          if (ch === '{') depth++;
          if (ch === '}') { depth--; if (depth === 0) break; }
          expr += ch; k++;
        }
        parts.push({ lit, expr: expr.trim() });
        lit = ''; j = k + 1; continue;
      }
      lit += src[j]; j++;
    }
    parts.push({ lit, expr: null });
    const rec = { parts, flat: [] };
    out.push(rec);
    return [j, Object.assign(parts, { flat: [] })];
  }
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2 || src.length; continue; }
    if (c === "'" || c === '"') { const q = c; i++; while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; } i++; continue; }
    if (c === '`') { const [e] = readTemplate(i); i = e + 1; continue; }
    i++;
  }
  return out;
}

const SAFE_CALL = /^(\w+Html|esc|icon|pill|catIcon|stateBox|fmt\.\w+|JSON\.stringify|Math\.\w+|String|Number)\(/;
const SAFE_NAME = /(Html|HTML|Cls|Class|Attr)$|^html$/;
function safeExpr(e) {
  const x = e.replace(/\s+/g, ' ').trim();
  if (!x) return true;
  if (SAFE_CALL.test(x)) return true;
  if (/^[\w.$]+$/.test(x) && SAFE_NAME.test(x)) return true;
  if (/^[0-9.]+$/.test(x)) return true;
  if (/^[\w.]+\.map\(\w*Html\)\.join\(['"]{2}\)$/.test(x)) return true;
  if (/^`T`$/.test(x)) return true;
  // list building: expr.map(... => `T`).join('')  (the nested template is validated on its own)
  if (/\.map\(.*`T`.*\)\.join\(['"]{2}\)$/.test(x) || /\.map\([^)]*=>\s*(esc|icon)\(.*\)\.join\(/.test(x)) return true;
  // ternary / logical with only literals, nested templates and safe calls in the branches
  if (/[?&|]/.test(x)) {
    const branches = x.split(/\?|:|&&|\|\|/).map((s) => s.trim()).slice(1);
    if (branches.length && branches.every((b) => /^(['"].*['"]|`T`|\d+|\(?(esc|icon|pill)\(.*|\w*Html|''|"")\)?$/.test(b))) return true;
  }
  return false;
}

test('HTML template literals interpolate only escaped or known-safe expressions', () => {
  const problems = [];
  for (const p of mine) {
    const src = text(p);
    for (const t of templates(src)) {
      const all = t.parts.map((q) => q.lit).join('');
      if (!/<[a-zA-Z/]/.test(all)) continue;
      for (const part of t.parts) {
        if (part.expr !== null && !safeExpr(part.expr)) problems.push(`${rel(p)}: \${${part.expr.slice(0, 80)}}`);
      }
    }
  }
  assert.deepEqual(problems, [], 'unescaped interpolation in HTML template:\n' + problems.join('\n'));
});

test('innerHTML / insertAdjacentHTML are never fed a bare variable or string concatenation', () => {
  const problems = [];
  for (const p of mine) {
    const src = text(p);
    const re = /(\.innerHTML\s*\+?=|\.outerHTML\s*=|insertAdjacentHTML\([^,]+,)\s*([^;\n]*)/g;
    let m;
    while ((m = re.exec(src))) {
      const rhs = m[2].trim();
      const ok = /^(`|'|")/.test(rhs) || /^[\w.$]*(Html|HTML)\b/.test(rhs) || /^html\s*;?$/.test(rhs) || /^(esc|icon|stateBox)\(/.test(rhs) || /^(Object\.entries\([^)]*\)|[\w.]+)\.map\(/.test(rhs);
      if (!ok) problems.push(`${rel(p)}: ${m[0].slice(0, 90)}`);
      if (/^['"].*['"]\s*\+\s*(?!esc\(|icon\()[A-Za-z_]/.test(rhs)) problems.push(`${rel(p)}: string concatenation into HTML: ${rhs.slice(0, 80)}`);
    }
    for (const lit of src.match(/'[^'\n]*<[a-z][^'\n]*'\s*\+\s*[A-Za-z_]\w*(?!\w*\()/g) || []) {
      if (!/\+\s*(esc|icon)\(/.test(lit)) problems.push(`${rel(p)}: concatenation: ${lit.slice(0, 80)}`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('the only raw server HTML insertion is serverSanitizedHtml in views/projects.js', () => {
  for (const p of code) {
    if (rel(p) === 'views/projects.js') continue;
    assert.ok(!/serverSanitizedHtml/.test(text(p)), rel(p));
  }
  const proj = text(join(UI, 'views', 'projects.js'));
  assert.equal((proj.match(/serverSanitizedHtml/g) || []).length, 3);
  assert.ok(proj.includes('h.html'));
});
