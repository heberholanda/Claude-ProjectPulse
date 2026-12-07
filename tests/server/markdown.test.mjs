import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../../src/server/markdown.mjs';

const r = renderMarkdown;

/** Asserts the output cannot execute script when injected into a page. */
function assertInert(html, label = '') {
  const w = `${label}: ${html.slice(0, 300)}`;
  // Only these tags may appear.
  const allowedTags = new Set(['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input']);
  for (const m of html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)/g)) assert.ok(allowedTags.has(m[1].toLowerCase()), `tag <${m[1]}> in ${w}`);
  assert.ok(!/<script/i.test(html), w);
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(html), `handler ${w}`);
  assert.ok(!/<[^>]*\s(style|srcdoc|src|formaction|xlink:href)\s*=/i.test(html), `attr ${w}`);
  for (const m of html.matchAll(/href="([^"]*)"/g)) assert.match(m[1], /^(https?:\/\/|mailto:|#)/i, `href ${m[1]}`);
  assert.ok(!/(javascript|data|vbscript):/i.test(html.replace(/https?:\/\/\S*/g, '')) || !/href="(javascript|data|vbscript)/i.test(html), w);
  // Raw `<` followed by a letter must only come from our own tags: check no unescaped quote inside tags
  for (const m of html.matchAll(/<a [^>]*>/g)) assert.match(m[0], /^<a href="[^"<>]*" rel="noopener noreferrer nofollow"( target="_blank")?>$/, w);
}

const PAYLOADS = [
  '<script>alert(1)</script>', '<SCRIPT SRC=//evil/x.js></SCRIPT>', '<img src=x onerror=alert(1)>', '<img src="x" onerror="alert(1)">',
  '<svg onload=alert(1)>', '<svg><script>alert(1)</script></svg>', '<iframe src="javascript:alert(1)"></iframe>', '<body onload=alert(1)>',
  '[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](  javascript:alert(1))', '[x](java\tscript:alert(1))', '[x](java&#x0A;script:alert(1))',
  '[x](&#106;avascript:alert(1))', '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)', '[x](vbscript:msgbox(1))', '[x](//evil.com/x)', '[x](/relative)',
  '![x](javascript:alert(1))', '![x](https://evil.com/track.png)', '![<script>](x)', '<a href="javascript:alert(1)">x</a>', '<a href=javascript:alert(1)>x</a>',
  '&lt;script&gt;alert(1)&lt;/script&gt;', '&#60;script&#62;alert(1)&#60;/script&#62;', '&#x3C;script&#x3E;', '<scr<script>ipt>alert(1)</scr</script>ipt>',
  '<div style="x:expression(alert(1))">', '<math><mtext><style><img src=x onerror=alert(1)>', '<!-- --><script>alert(1)</script>', '<![CDATA[<script>alert(1)</script>]]>',
  '<img src=x onerror=alert(1)', '<script', '<scr', '<a href="', '**<script>alert(1)</script>**', '*<img src=x onerror=alert(1)>*', '`<script>`', '```\n<script>alert(1)</script>\n```',
  '| a | b |\n|---|---|\n| <script>alert(1)</script> | [x](javascript:alert(1)) |', '- [ ] <script>alert(1)</script>', '> <script>alert(1)</script>', '# <script>alert(1)</script>',
  '[a](https://x.com" onclick="alert(1))', '[a](https://x.com/"onmouseover="alert(1)")', '[a](https://x.com/ "title" onclick=alert(1))', '[<img src=x onerror=alert(1)>](https://x.com)',
  '[x](mailto:a@b.c"onclick="alert(1))', '\u0000<script>alert(1)</script>', '<\u0000script>alert(1)</script>', 'java\u0000script:alert(1)', '[x](java\u0001script:alert(1))',
  '***<script>***', '__<script>__', '~~<script>~~', '_ _ _ <script>', '[[x](javascript:alert(1))](https://x.com)', '[x]( <javascript:alert(1)> )', '<https://x.com><script>',
];

test('markdown: XSS payload corpus renders inert, alone and embedded in structure', () => {
  for (const p of PAYLOADS) {
    for (const wrap of [(s) => s, (s) => `# h\n\n${s}\n\nend`, (s) => `- item\n  - ${s.replace(/\n/g, '\n    ')}`, (s) => `> ${s.replace(/\n/g, '\n> ')}`, (s) => `**${s}**`]) {
      assertInert(r(wrap(p)), JSON.stringify(p));
    }
  }
});

test('markdown: raw HTML is escaped, not passed through', () => {
  assert.equal(r('<b>x</b>'), '<p>&lt;b&gt;x&lt;/b&gt;</p>');
  assert.match(r('a & b "q" \'s\''), /a &amp; b &quot;q&quot; &#39;s&#39;/);
  assert.ok(r('&lt;script&gt;').includes('&amp;lt;script&amp;gt;'), 'entities are double-escaped, never decoded');
});

test('markdown: supported syntax', () => {
  assert.equal(r('# T\n## S\n###### six'), '<h1>T</h1>\n<h2>S</h2>\n<h6>six</h6>');
  assert.equal(r('a **b** *c* _d_ ~~e~~ `f<g`'), '<p>a <strong>b</strong> <em>c</em> <em>d</em> <del>e</del> <code>f&lt;g</code></p>');
  assert.equal(r('snake_case_name'), '<p>snake_case_name</p>');
  assert.equal(r('l1\nl2'), '<p>l1<br>l2</p>');
  assert.equal(r('---\n***\n___'), '<hr>\n<hr>\n<hr>');
  assert.equal(r('> q1\n> q2'), '<blockquote><p>q1<br>q2</p></blockquote>');
  assert.equal(r('```js\nconst a = "<x>";\n```'), '<pre><code class="language-js">const a = &quot;&lt;x&gt;&quot;;</code></pre>');
  assert.equal(r('```\nunclosed <b>'), '<pre><code>unclosed &lt;b&gt;</code></pre>');
  assert.equal(r('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(r('3. a\n4. b'), '<ol start="3"><li>a</li><li>b</li></ol>');
  assert.equal(r('- a\n  - b\n    - c\n- d'), '<ul><li>a\n<ul><li>b\n<ul><li>c</li></ul></li></ul></li><li>d</li></ul>');
  assert.equal(r('- [ ] todo\n- [x] done'), '<ul><li><input type="checkbox" disabled> todo</li><li><input type="checkbox" disabled checked> done</li></ul>');
  assert.equal(r('![alt text](https://x.com/i.png)'), '<p>alt text</p>');
  assert.equal(r('![a](http://x/y)'), '<p>a</p>');
  assert.equal(r('| a | b |\n|:--|--:|\n| 1 | 2 |'), '<table><thead><tr><th align="left">a</th><th align="right">b</th></tr></thead><tbody><tr><td align="left">1</td><td align="right">2</td></tr></tbody></table>');
  assert.equal(r(''), '');
  assert.equal(r(undefined), '');
  assert.equal(r(42), '');
});

test('markdown: links', () => {
  const a = 'rel="noopener noreferrer nofollow"';
  assert.equal(r('[x](https://example.com/a?b=1&c=2)'), `<p><a href="https://example.com/a?b=1&amp;c=2" ${a} target="_blank">x</a></p>`);
  assert.equal(r('[m](mailto:a@b.co)'), `<p><a href="mailto:a@b.co" ${a} target="_blank">m</a></p>`);
  assert.equal(r('[top](#section)'), `<p><a href="#section" ${a}>top</a></p>`);
  assert.equal(r('[**b**](http://x.com)'), `<p><a href="http://x.com" ${a} target="_blank"><strong>b</strong></a></p>`);
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://x', 'file:///etc/passwd', '/rel', '//x.com', 'vbscript:x'])
    assert.match(r(`[x](${bad})`), /^<p>x\)?<\/p>$/, bad);
});

test('markdown: malformed and adversarial structure stays safe and bounded', () => {
  for (const s of ['|a|b|\n|-|', '|a|b|\n|---|---|---|\n|1|', '| a |\n|---|\n|' + '|'.repeat(5000), '|\n|\n|', '||||\n|-|-|-|-|\n||||', '| a | b |\n| - | - |\n| `x | y` | z |',
    '**', '****', '*', '_', '`', '``', '[', '[]()', '[x](', '[x]((', '![', '![](', '~~~', '- ', '-\n-\n-', '1.', '> ', '>>>>>>>>>>> deep', '#', '######## x', '*a **b* c**', '**a *b** c*']) {
    assertInert(r(s), JSON.stringify(s));
  }
});

test('markdown: nesting depth is capped', () => {
  const deepQuote = '> '.repeat(500) + '<script>x</script>';
  const out = r(deepQuote);
  assert.ok((out.match(/<blockquote>/g) ?? []).length <= 8);
  assertInert(out);
  const deepList = Array.from({ length: 300 }, (_, i) => `${'  '.repeat(i)}- <b>n${i}</b>`).join('\n');
  const l = r(deepList);
  assert.ok((l.match(/<ul>/g) ?? []).length <= 8);
  assertInert(l);
});

test('markdown: huge and pathological inputs finish fast and are truncated', () => {
  const t0 = Date.now();
  const huge = 'x <script>alert(1)</script> *a* `b`\n'.repeat(80_000); // ~3 MB
  const out = r(huge);
  assert.ok(out.endsWith('<p><em>[content truncated]</em></p>'));
  assertInert(out);
  for (const s of ['`a '.repeat(100_000), '*a '.repeat(100_000), '[a'.repeat(100_000), '_a'.repeat(100_000), '**a '.repeat(100_000), '- '.repeat(100_000), '> '.repeat(100_000), '|a'.repeat(100_000) + '\n' + '|-'.repeat(100_000), '\n'.repeat(500_000), '[x](' + 'a'.repeat(900_000) + ')', '`'.repeat(900_000)]) {
    assertInert(r(s));
  }
  assert.ok(Date.now() - t0 < 15_000, `took ${Date.now() - t0} ms`);
});

test('markdown: control characters are stripped', () => {
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(r('a\u0000b\u0001c\u0002d')));
});
