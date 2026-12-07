import test from 'node:test';
import assert from 'node:assert/strict';
import { usd, int, compact, pct, date, dateTime, duration, fmt } from '../../ui/fmt.js';

test('usd: null and non-finite render as em dash, never $0', () => {
  assert.equal(usd(null), '\u2014');
  assert.equal(usd(undefined), '\u2014');
  assert.equal(usd(NaN), '\u2014');
  assert.notEqual(usd(0), '\u2014');
  assert.equal(usd(0), '$0.00');
});

test('usd: small values keep sub-cent precision, large values two decimals', () => {
  assert.equal(usd(0.0123), '$0.0123');
  assert.equal(usd(12.5), '$12.50');
  assert.equal(usd(1234.567), '$1,234.57');
});

test('int and compact', () => {
  assert.equal(int(1234567), '1,234,567');
  assert.equal(int(null), '\u2014');
  assert.equal(compact(999), '999');
  assert.equal(compact(1234), '1.2k');
  assert.equal(compact(3400000), '3.4M');
  assert.equal(compact(null), '\u2014');
});

test('pct treats input as a ratio', () => {
  assert.equal(pct(0.5), '50%');
  assert.equal(pct(0.1234), '12.3%');
  assert.equal(pct(undefined), '\u2014');
});

test('date and dateTime', () => {
  assert.equal(date(null), '\u2014');
  assert.equal(date('garbage'), '\u2014');
  assert.match(date('2026-12-06T12:00:00'), /Dec 6, 2026/);
  assert.match(dateTime('2026-12-06T14:21:00'), /Dec 6, 2026/);
  assert.match(dateTime('2026-12-06T14:21:00'), /:21/);
});

test('duration', () => {
  assert.equal(duration(500), '500 ms');
  assert.equal(duration(45000), '45s');
  assert.equal(duration(192000), '3m 12s');
  assert.equal(duration(7500000), '2h 05m');
  assert.equal(duration(-1), '\u2014');
});

test('fmt object exposes the ctx contract', () => {
  for (const k of ['usd', 'int', 'compact', 'pct', 'date', 'dateTime', 'duration']) assert.equal(typeof fmt[k], 'function');
});
