// @ts-check
// Small, dependency-free Markdown -> SAFE HTML renderer for handoff bodies (untrusted input).
// Safety model: every piece of text is HTML-escaped before it is placed in the output; the only tags
// ever emitted are the fixed ones below, and the only attribute values built from input are link
// hrefs that passed a scheme allowlist (already escaped). Raw HTML in the input is never passed through.

export const MAX_INPUT_BYTES = 1_000_000;
export const MAX_DEPTH = 6;
const MAX_INLINE_CHARS = 5_000;
const INLINE_BUDGET = 400_000; // total chars given full inline formatting per document (bounds worst-case regex work)
let inlineLeft = INLINE_BUDGET;
const MAX_TABLE_ROWS = 2000;
const MAX_TABLE_COLS = 50;
const MAX_OUTPUT_CHARS = 4_000_000;

/** @param {string} s */
export const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/**
 * @param {string} escapedUrl URL already HTML-escaped
 * @returns {boolean}
 */
function safeUrl(escapedUrl) {
  // Control characters / whitespace inside a scheme are a classic bypass; reject them outright.
  if (/[\u0000- \u007f-\u009f\\]/.test(escapedUrl)) return false;
  return /^(https?:\/\/[^/?#]|mailto:[^\s]|#[^\s])/i.test(escapedUrl);
}

/**
 * Inline rendering. `text` is RAW (unescaped) text of one block.
 * @param {string} text
 * @returns {string}
 */
function inline(text) {
  inlineLeft -= text.length;
  if (text.length > MAX_INLINE_CHARS || inlineLeft < 0) return esc(text).replace(/\n/g, '<br>');
  /** @type {string[]} */
  const stash = [];
  const hold = (/** @type {string} */ html) => { stash.push(html); return `\u0001${stash.length - 1}\u0002`; };

  // 1. code spans (content escaped verbatim)
  let s = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _t, code) => hold(`<code>${esc(code.trim())}</code>`));
  // 2. escape everything else; from here on `s` contains no raw `<`, `>`, `"`, `'` or `&`
  s = esc(s);
  // 3. images -> alt text only (never a remote fetch)
  s = s.replace(/!\[([^\]]{0,500})\]\(\s*[^\s)]{0,2000}(?:\s+&quot;[^)]*?&quot;)?\s*\)/g, (_m, alt) => hold(alt));
  // 4. links, scheme allowlist
  s = s.replace(/\[([^\]]{1,2000})\]\(\s*([^\s)]{1,2000})(?:\s+&quot;[^)]*?&quot;)?\s*\)/g, (_m, label, url) => {
    const body = emphasis(label);
    if (!safeUrl(url)) return hold(body);
    const extra = url.startsWith('#') ? '' : ' target="_blank"';
    return hold(`<a href="${url}" rel="noopener noreferrer nofollow"${extra}>${body}</a>`);
  });
  s = emphasis(s);
  s = s.replace(/ {2,}\n|\\\n/g, '<br>\n').replace(/\n/g, '<br>');
  // restore stash (placeholders may nest one level: link label inside stash)
  return s.replace(/\u0001(\d+)\u0002/g, (_m, i) => stash[Number(i)] ?? '').replace(/\u0001(\d+)\u0002/g, (_m, i) => stash[Number(i)] ?? '');
}

/** @param {string} s escaped text */
function emphasis(s) {
  return s
    .replace(/\*\*(?=\S)([^<>]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__(?=\S)([^<>]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/~~(?=\S)([^<>]*?\S)~~/g, '<del>$1</del>')
    .replace(/\*(?=[^\s*])([^<>*]*?[^\s*])\*/g, '<em>$1</em>')
    .replace(/(^|[^\w])_(?=[^\s_])([^<>_]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>');
}

const RE_FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/;
const RE_HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_QUOTE = /^ {0,3}>/;
const RE_LIST = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const RE_LIST_EMPTY = /^( *)([-*+]|\d{1,9}[.)])[ \t]*$/;
const RE_TABLE_SEP = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;

/** @param {string} line */
const isBlank = (line) => line.trim() === '';

/** @param {string} line */
function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).slice(0, MAX_TABLE_COLS).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/**
 * @param {string[]} lines
 * @param {number} i
 */
function isTableStart(lines, i) {
  const a = lines[i], b = lines[i + 1];
  if (a === undefined || b === undefined || !a.includes('|') || !b.includes('-')) return false;
  if (!RE_TABLE_SEP.test(b) || !/[|]/.test(a + b)) return false;
  return splitRow(a).length === splitRow(b).length;
}

/**
 * @param {string[]} lines
 * @param {number} i
 */
function startsBlock(lines, i) {
  const l = lines[i];
  return RE_FENCE.test(l) || RE_HEADING.test(l) || RE_HR.test(l) || RE_QUOTE.test(l) || RE_LIST.test(l) || isTableStart(lines, i);
}

/**
 * @param {string[]} lines
 * @param {number} depth
 * @param {boolean} [tight] render top-level paragraphs without <p> (list items)
 * @returns {string}
 */
function blocks(lines, depth, tight = false) {
  if (depth > MAX_DEPTH) return `<p>${esc(lines.join('\n').trim()).replace(/\n/g, '<br>')}</p>`;
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    let m = RE_FENCE.exec(line);
    if (m) {
      const fence = m[1];
      const lang = /^[\w+#.-]{1,30}$/.test(m[2]) ? m[2] : '';
      const body = [];
      i++;
      while (i < lines.length) {
        const t = lines[i].trim();
        if (t.length >= fence.length && t[0] === fence[0] && t === t[0].repeat(t.length)) { i++; break; }
        body.push(lines[i++]);
      }
      out.push(`<pre><code${lang ? ` class="language-${esc(lang)}"` : ''}>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if ((m = RE_HEADING.exec(line))) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (RE_HR.test(line)) { out.push('<hr>'); i++; continue; }

    if (RE_QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) inner.push(lines[i++].replace(/^ {0,3}> ?/, ''));
      out.push(`<blockquote>${blocks(inner, depth + 1)}</blockquote>`);
      continue;
    }

    if (isTableStart(lines, i)) {
      const head = splitRow(lines[i]);
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      i += 2;
      const cell = (/** @type {string} */ tag, /** @type {string} */ txt, /** @type {number} */ k) =>
        `<${tag}${aligns[k] ? ` align="${aligns[k]}"` : ''}>${inline(txt)}</${tag}>`;
      let html = `<table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead><tbody>`;
      let rows = 0;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|') && rows < MAX_TABLE_ROWS) {
        const cells = splitRow(lines[i++]);
        html += `<tr>${head.map((_c, k) => cell('td', cells[k] ?? '', k)).join('')}</tr>`;
        rows++;
      }
      out.push(`${html}</tbody></table>`);
      continue;
    }

    if (RE_LIST.test(line) || RE_LIST_EMPTY.test(line)) {
      const r = list(lines, i, depth);
      out.push(r.html);
      i = r.next;
      continue;
    }

    // paragraph
    const para = [line];
    i++;
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i)) para.push(lines[i++]);
    const txt = para.map((l) => l.replace(/^[ \t]+/, '')).join('\n');
    out.push(tight ? inline(txt) : `<p>${inline(txt)}</p>`);
  }
  return out.join('\n');
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @param {number} depth
 * @returns {{html: string, next: number}}
 */
function list(lines, start, depth) {
  const first = /** @type {RegExpExecArray} */ (RE_LIST.exec(lines[start]) ?? RE_LIST_EMPTY.exec(lines[start]));
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const startNum = ordered ? Number.parseInt(first[2], 10) : 1;
  /** @type {{lines: string[], loose: boolean}[]} */
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = RE_LIST.exec(lines[i]) ?? RE_LIST_EMPTY.exec(lines[i]);
    if (!m) break;
    const indent = m[1].length;
    const isOrdered = /\d/.test(m[2]);
    if (indent < base || indent >= base + 2 || isOrdered !== ordered) break;
    const contentOffset = indent + m[2].length + 1;
    const body = [m[3] ?? ''];
    i++;
    let sawBlank = false;
    while (i < lines.length) {
      const l = lines[i];
      if (isBlank(l)) {
        // continue the item only if the next non-blank line is indented into it
        let j = i;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (j < lines.length && /^ */.exec(lines[j])?.[0].length >= contentOffset) { body.push(''); i++; sawBlank = true; continue; }
        break;
      }
      const ind = /^ */.exec(l)?.[0].length ?? 0;
      if (ind >= contentOffset) { body.push(l.slice(contentOffset)); i++; continue; }
      if (ind > indent && (RE_LIST.test(l.slice(Math.min(ind, indent + 1))))) { body.push(l.slice(Math.min(ind, indent + 1))); i++; continue; }
      // lazy continuation of a paragraph
      if (!sawBlank && !startsBlock(lines, i)) { body.push(l.trim()); i++; continue; }
      break;
    }
    items.push({ lines: body, loose: sawBlank });
    // skip blank lines between items of the same list
    let j = i;
    while (j < lines.length && isBlank(lines[j])) j++;
    if (j > i && j < lines.length) {
      const nm = RE_LIST.exec(lines[j]) ?? RE_LIST_EMPTY.exec(lines[j]);
      if (nm && nm[1].length >= base && nm[1].length < base + 2 && /\d/.test(nm[2]) === ordered) { i = j; continue; }
    }
    if (!(i < lines.length && (RE_LIST.test(lines[i]) || RE_LIST_EMPTY.test(lines[i])))) break;
  }
  const lis = items.map((it) => {
    let body = it.lines;
    let box = '';
    const t = /^\[([ xX])\][ \t]+/.exec(body[0] ?? '');
    if (t) { box = `<input type="checkbox" disabled${t[1] === ' ' ? '' : ' checked'}> `; body = [body[0].slice(t[0].length), ...body.slice(1)]; }
    const inner = depth + 1 > MAX_DEPTH ? `<p>${esc(body.join('\n').trim())}</p>` : blocks(body, depth + 1, !it.loose);
    return `<li>${box}${inner}</li>`;
  });
  const tag = ordered ? 'ol' : 'ul';
  const startAttr = ordered && startNum !== 1 && startNum < 1_000_000_000 ? ` start="${startNum}"` : '';
  return { html: `<${tag}${startAttr}>${lis.join('')}</${tag}>`, next: i };
}

/**
 * Render untrusted Markdown to safe HTML.
 * @param {unknown} input
 * @returns {string}
 */
export function renderMarkdown(input) {
  let text = typeof input === 'string' ? input : '';
  let truncated = false;
  inlineLeft = INLINE_BUDGET;
  if (text.length > MAX_INPUT_BYTES) { text = text.slice(0, MAX_INPUT_BYTES); truncated = true; }
  // strip control characters (incl. NUL and our placeholder markers), normalise newlines and tabs
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n').replace(/^\t+/gm, (t) => '    '.repeat(t.length));
  let html = blocks(text.split('\n'), 0);
  if (html.length > MAX_OUTPUT_CHARS) { html = html.slice(0, MAX_OUTPUT_CHARS); truncated = true; html = html.replace(/<[^>]*$/, ''); }
  if (truncated) html += '<p><em>[content truncated]</em></p>';
  return html;
}
