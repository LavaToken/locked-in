'use strict';
/*
 * Runs the real background.js against the fake chrome API to check session
 * lifecycle, rule application, alarms, stats and quota fallback.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeChrome, loadScripts, settle } = require('./helpers/fake-browser.js');

function boot({ now = new Date(2026, 11, 7, 14, 0, 0).getTime(), seed } = {}) {
  const chrome = makeChrome();
  const clock = { now };
  if (seed) seed(chrome);
  const ctx = loadScripts(chrome, ['background.js'], { clock });
  const send = (msg) => chrome.runtime.sendMessage(msg);
  const rules = () => [...chrome._dynamicRules.values()];
  return { chrome, clock, ctx, send, rules };
}

test('idle by default: no rules, no alarms', async () => {
  const { rules, chrome } = boot();
  await settle();
  assert.equal(rules().length, 0);
  assert.equal(chrome._alarms.size, 0);
  assert.equal(chrome._badge.text, '');
});

test('defaults are NOT written to sync on install', async () => {
  const { chrome } = boot();
  chrome.runtime.onInstalled._fire({ reason: 'install' });
  await settle();
  assert.deepEqual(Object.keys(chrome.storage.sync._data), []);
});

test('starting a session installs the default blocklist rules and alarms', async () => {
  const { send, rules, chrome, clock } = boot();
  await settle();
  const res = await send({ type: 'startSession', minutes: 25 });
  assert.equal(res.ok, true);
  await settle();
  assert.equal(rules().length, 8);
  assert.ok(rules().every((r) => r.action.type === 'redirect'));
  assert.equal(chrome._alarms.get('focus-end').scheduledTime, clock.now + 25 * 60000);
  assert.equal(chrome._badge.text, '25m');
});

test('rejects bad durations and double starts', async () => {
  const { send } = boot();
  for (const m of [0, -5, 601, 'abc']) assert.equal((await send({ type: 'startSession', minutes: m })).ok, false, String(m));
  assert.equal((await send({ type: 'startSession', minutes: 30 })).ok, true);
  assert.equal((await send({ type: 'startSession', minutes: 30 })).ok, false);
});

test('session end alarm removes rules and records focus minutes', async () => {
  const { send, rules, chrome, clock, ctx } = boot();
  await send({ type: 'startSession', minutes: 50 });
  await settle();
  clock.now += 50 * 60000;
  chrome.alarms.onAlarm._fire({ name: 'focus-end' });
  await settle();
  assert.equal(rules().length, 0);
  assert.equal(chrome.storage.local._data.session, null);
  const day = chrome.storage.local._data.stats.days[ctx.FBCommon.dayKey(clock.now)];
  assert.equal(day.focusMin, 50);
  assert.equal(chrome._alarms.size, 0);
});

test('early end works in friction mode, refused in hard lock mode', async () => {
  {
    const { send, rules, clock } = boot();
    await send({ type: 'startSession', minutes: 90 });
    clock.now += 10 * 60000;
    const res = await send({ type: 'endSession' });
    assert.equal(res.ok, true);
    assert.equal(res.result.focusedMin, 10);
    await settle();
    assert.equal(rules().length, 0);
  }
  {
    const { send, rules } = boot({
      seed: (c) => (c.storage.sync._data.settings = { alwaysOn: false, hardLock: true }),
    });
    await send({ type: 'startSession', minutes: 90 });
    const res = await send({ type: 'endSession' });
    assert.equal(res.ok, false);
    assert.match(res.error, /Hard lock/);
    await settle();
    assert.equal(rules().length, 8);
  }
});

test('session that expired while the browser was closed is finished on startup', async () => {
  const start = new Date(2026, 11, 7, 9, 0).getTime();
  const { rules, chrome, ctx } = boot({
    now: start + 3 * 3600000, // browser reopened 3h later
    seed: (c) => {
      c.storage.local._data.session = { startedAt: start, endsAt: start + 25 * 60000, minutes: 25 };
      // Stale rules from before the browser was closed:
      c._dynamicRules.set(1, { id: 1, priority: 1, action: { type: 'redirect' }, condition: { urlFilter: '||youtube.com^', resourceTypes: ['main_frame'] } });
    },
  });
  await settle();
  assert.equal(rules().length, 0);
  assert.equal(chrome.storage.local._data.stats.days[ctx.FBCommon.dayKey(start)].focusMin, 25);
});

test('running session gets its alarms back after a restart (Chrome may drop them)', async () => {
  const now = new Date(2026, 11, 7, 9, 0).getTime();
  const { chrome, rules } = boot({
    now,
    seed: (c) => (c.storage.local._data.session = { startedAt: now - 5 * 60000, endsAt: now + 20 * 60000, minutes: 25 }),
  });
  await settle();
  assert.ok(chrome._alarms.get('focus-end'));
  assert.equal(rules().length, 8);
});

test('focus time across midnight is split between days', async () => {
  const { send, chrome, clock, ctx } = boot({ now: new Date(2026, 11, 7, 23, 30).getTime() });
  await send({ type: 'startSession', minutes: 60 });
  clock.now += 60 * 60000;
  chrome.alarms.onAlarm._fire({ name: 'focus-end' });
  await settle();
  const days = chrome.storage.local._data.stats.days;
  assert.equal(days['2026-12-07'].focusMin, 30);
  assert.equal(days['2026-12-08'].focusMin, 30);
  assert.ok(ctx); // keep linter happy
});

test('always-on blocks without a session; editing lists rebuilds rules', async () => {
  const { chrome, rules, ctx } = boot({
    seed: (c) => (c.storage.sync._data.settings = { alwaysOn: true, hardLock: false }),
  });
  await settle();
  assert.equal(rules().length, 8);
  assert.equal(chrome._badge.text, 'ON');

  await ctx.FBStorage.write('blocklist', ['youtube.com']);
  await ctx.FBStorage.write('allowlist', ['youtube.com/watch?v=abc']);
  await settle();
  assert.equal(rules().length, 2);
  assert.ok(rules().some((r) => r.action.type === 'allow' && r.condition.urlFilter === '||youtube.com/watch?v=abc'));
});

test('a change synced from another machine updates rules', async () => {
  const { chrome, rules } = boot({ seed: (c) => (c.storage.sync._data.settings = { alwaysOn: true, hardLock: false }) });
  await settle();
  // Simulate Chrome sync delivering a new list written on the other computer.
  await chrome.storage.sync.set({ blocklist: ['netflix.com', 'twitch.tv'] });
  await settle();
  assert.deepEqual(
    rules().map((r) => r.condition.urlFilter).sort(),
    ['||netflix.com^', '||twitch.tv^']
  );
});

test('open tabs on blocked sites are redirected when a session starts; allowlisted ones are not', async () => {
  const { chrome, send, ctx } = boot();
  await ctx.FBStorage.write('allowlist', ['youtube.com/watch?v=lecture']);
  const feed = chrome.tabs._open('https://www.youtube.com/feed');
  const lecture = chrome.tabs._open('https://www.youtube.com/watch?v=lecture');
  const docs = chrome.tabs._open('https://canvas.ucdavis.edu/');
  await send({ type: 'startSession', minutes: 25 });
  await settle();
  assert.match(chrome._tabs.get(feed).url, /blocked\.html\?site=youtube\.com$/);
  assert.equal(chrome._tabs.get(lecture).url, 'https://www.youtube.com/watch?v=lecture');
  assert.equal(chrome._tabs.get(docs).url, 'https://canvas.ucdavis.edu/');

  // SPA navigation away from the lecture (pushState) is caught by tabs.onUpdated.
  chrome._tabs.get(lecture).url = 'https://www.youtube.com/watch?v=rabbit-hole';
  chrome.tabs.onUpdated._fire(lecture, { url: 'https://www.youtube.com/watch?v=rabbit-hole' });
  await settle();
  assert.match(chrome._tabs.get(lecture).url, /blocked\.html/);
});

test('blocked hits are counted per day', async () => {
  const { send, chrome, clock, ctx } = boot();
  await send({ type: 'blockedHit' });
  await Promise.all([send({ type: 'blockedHit' }), send({ type: 'blockedHit' })]); // concurrent
  assert.equal(chrome.storage.local._data.stats.days[ctx.FBCommon.dayKey(clock.now)].blocked, 3);
});

test('rule replacement never collides on IDs across many updates', async () => {
  const { ctx, rules } = boot({ seed: (c) => (c.storage.sync._data.settings = { alwaysOn: true, hardLock: false }) });
  const writes = [];
  for (let i = 0; i < 10; i++) writes.push(ctx.FBStorage.write('blocklist', Array.from({ length: i + 1 }, (_, j) => 'site' + j + '.com')));
  await Promise.all(writes);
  await settle(400);
  const ids = rules().map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(rules().length, 10);
});
