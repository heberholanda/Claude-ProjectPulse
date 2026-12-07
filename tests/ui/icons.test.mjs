import test from 'node:test';
import assert from 'node:assert/strict';
import { icon, iconNames } from '../../ui/icons.js';

const NEEDED = ['home', 'users', 'flag', 'file', 'chart', 'dollar', 'calendar', 'clock', 'user', 'search', 'filter', 'refresh', 'moon', 'sun', 'folder', 'code', 'book', 'branch', 'cube', 'layers', 'warning', 'check', 'info', 'download', 'bolt', 'database', 'bug', 'shield', 'rocket', 'flask', 'wrench', 'sitemap', 'lock', 'ban', 'hourglass', 'comment', 'tag'];

test('all required icon names exist', () => {
  for (const n of NEEDED) assert.ok(iconNames.includes(n), `missing icon ${n}`);
});

test('every icon returns well-formed inline SVG with currentColor and no external refs', () => {
  for (const n of iconNames) {
    const s = icon(n, 20);
    assert.match(s, /^<svg [^>]*viewBox="[\d. ]+"[^>]*>/, n);
    assert.match(s, /<path fill="currentColor"[^>]* d="[^"]+"\/><\/\s*svg>$|<\/svg>$/, n);
    assert.ok(s.endsWith('</svg>'), n);
    assert.ok(!/https?:|xlink:href|href=|url\(|<script|<image|on\w+=/i.test(s), `${n} contains an external reference`);
    assert.match(s, /width="20" height="20"/);
    assert.match(s, /aria-hidden="true"/);
  }
});

test('unknown names fall back to a valid icon and size is sanitized', () => {
  assert.ok(icon('does-not-exist').startsWith('<svg'));
  assert.match(icon('home', '"><script>'), /width="18"/);
});
