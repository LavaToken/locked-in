'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeChrome, loadScripts } = require('./helpers/fake-browser.js');

// Objects created inside the vm sandbox have that realm's prototypes; compare as plain JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));

function boot() {
  const chrome = makeChrome();
  const ctx = loadScripts(chrome, ['lib/api.js', 'lib/domains.js', 'lib/storage.js', 'lib/common.js']);
  return { chrome, S: ctx.FBStorage, ctx };
}

test('missing keys read as defaults', async () => {
  const { S, ctx } = boot();
  assert.deepEqual(plain(await S.read('blocklist')), [...ctx.FBDomains.DEFAULT_BLOCKLIST]);
  assert.deepEqual(plain(await S.read('allowlist')), []);
  assert.deepEqual(plain(await S.read('settings')), { alwaysOn: false, hardLock: false });
});

test('a list bigger than one sync item is chunked and reassembled', async () => {
  const { S, chrome } = boot();
  const big = Array.from({ length: 400 }, (_, i) => 'some-fairly-long-domain-name-' + i + '.example.com');
  assert.ok(JSON.stringify(big).length > 8192);
  const res = await S.write('blocklist', big);
  assert.equal(res.synced, true);
  assert.ok(chrome.storage.sync._data.blocklist.chunks > 1);
  // Clear the local mirror to prove we read it back from sync.
  delete chrome.storage.local._data['mirror:blocklist'];
  assert.deepEqual(plain(await S.read('blocklist')), big);

  // Shrinking back removes leftover chunk keys.
  await S.write('blocklist', ['youtube.com']);
  assert.deepEqual(chrome.storage.sync._data.blocklist, ['youtube.com']);
  assert.ok(!Object.keys(chrome.storage.sync._data).some((k) => k.startsWith('blocklist.')));
});

test('sync failure keeps the edit locally, flags it, and retries later', async () => {
  const { S, chrome } = boot();
  chrome.storage.sync._failNext = 'MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded';
  const res = await S.write('blocklist', ['youtube.com', 'netflix.com']);
  assert.equal(res.synced, false);
  assert.match(res.warning, /rate-limited/);
  assert.deepEqual(plain(await S.read('blocklist')), ['youtube.com', 'netflix.com']); // dirty mirror wins
  assert.ok(chrome.storage.local._data.syncError);

  await S.retryDirty();
  assert.deepEqual(chrome.storage.sync._data.blocklist, ['youtube.com', 'netflix.com']);
  assert.equal(chrome.storage.local._data['mirror:blocklist'].dirty, false);
  assert.equal(chrome.storage.local._data.syncError, null);
});

test('chunks always fit under the per-item quota', () => {
  const { S } = boot();
  const items = Array.from({ length: 1000 }, (_, i) => 'x'.repeat(i % 200) + i + '.com');
  for (const c of S.chunkArray(items)) assert.ok(JSON.stringify(c).length <= 7000);
});
