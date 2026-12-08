'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../extension/lib/common.js');

test('weekDayKeys runs Monday..today', () => {
  // Wed 9 Dec 2026
  assert.deepEqual(C.weekDayKeys(new Date(2026, 11, 9, 12).getTime()), ['2026-12-07', '2026-12-08', '2026-12-09']);
  // Sunday 13 Dec 2026 -> full week
  assert.equal(C.weekDayKeys(new Date(2026, 11, 13, 12).getTime()).length, 7);
  // Monday -> just today
  assert.deepEqual(C.weekDayKeys(new Date(2026, 11, 7, 1).getTime()), ['2026-12-07']);
});

test('weekFocusMinutes sums the week and includes the running session', () => {
  const now = new Date(2026, 11, 9, 12).getTime();
  const stats = { days: { '2026-12-06': { focusMin: 999 }, '2026-12-07': { focusMin: 25 }, '2026-12-09': { focusMin: 50 } } };
  assert.equal(C.weekFocusMinutes(stats, null, now), 75);
  const session = { startedAt: now - 10 * 60000, endsAt: now + 15 * 60000 };
  assert.equal(C.weekFocusMinutes(stats, session, now), 85);
});

test('formatRemaining', () => {
  assert.equal(C.formatRemaining(25 * 60000), '25:00');
  assert.equal(C.formatRemaining(61000), '1:01');
  assert.equal(C.formatRemaining(90 * 60000 + 5000), '1:30:05');
  assert.equal(C.formatRemaining(-5), '0:00');
});

test('quit phrases are roughly 40+ characters', () => {
  for (const p of C.QUIT_PHRASES) assert.ok(p.length >= 40 && p.length <= 55, p + ' (' + p.length + ')');
});
