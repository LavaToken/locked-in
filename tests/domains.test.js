'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../extension/lib/domains.js');
const { evaluate, urlFilterToRegExp } = require('./helpers/url-filter.js');

test('normalizeDomain accepts the ways people type domains', () => {
  const cases = {
    'youtube.com': 'youtube.com',
    'YouTube.COM': 'youtube.com',
    'www.reddit.com': 'reddit.com',
    'https://www.instagram.com/explore/': 'instagram.com',
    'http://m.facebook.com': 'm.facebook.com',
    '  x.com  ': 'x.com',
    'news.ycombinator.com/item?id=1': 'news.ycombinator.com',
    'bücher.de': 'xn--bcher-kva.de', // punycode keeps urlFilter ASCII
    'example.com.': 'example.com',
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(D.normalizeDomain(input), want, input);
});

test('normalizeDomain rejects junk', () => {
  for (const bad of ['', '   ', 'youtube', 'ftp://example.com', 'javascript:alert(1)', 'exa mple.com', '-bad-.com', null]) {
    assert.equal(D.normalizeDomain(bad), null, String(bad));
  }
});

test('normalizeAllowPrefix keeps path + query, drops scheme/www/fragment', () => {
  assert.equal(D.normalizeAllowPrefix('https://www.youtube.com/watch?v=dQw4w9WgXcQ#t=10'), 'youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(D.normalizeAllowPrefix('linkedin.com/jobs'), 'linkedin.com/jobs');
  assert.equal(D.normalizeAllowPrefix('docs.google.com/'), 'docs.google.com');
  assert.equal(D.normalizeAllowPrefix('docs.google.com'), 'docs.google.com');
  assert.equal(D.normalizeAllowPrefix('youtube.com/a|b'), 'youtube.com/a%7Cb');
  assert.equal(D.normalizeAllowPrefix('not a url'), null);
});

test('coveredBy detects parent domains', () => {
  assert.equal(D.coveredBy('m.youtube.com', ['youtube.com']), 'youtube.com');
  assert.equal(D.coveredBy('youtube.com', ['youtube.com']), 'youtube.com');
  assert.equal(D.coveredBy('notyoutube.com', ['youtube.com']), null);
});

test('buildRules: unique ids, allow outranks redirect, main_frame only', () => {
  const rules = D.buildRules(['youtube.com', 'reddit.com'], ['youtube.com/watch?v=abc']);
  assert.equal(rules.length, 3);
  assert.deepEqual(rules.map((r) => r.id), [1, 2, 3]);
  const allow = rules.filter((r) => r.action.type === 'allow');
  const redirect = rules.filter((r) => r.action.type === 'redirect');
  assert.equal(allow.length, 1);
  assert.equal(redirect.length, 2);
  assert.ok(allow.every((a) => redirect.every((r) => a.priority > r.priority)));
  for (const r of rules) assert.deepEqual(r.condition.resourceTypes, ['main_frame']);
  assert.equal(redirect[0].action.redirect.extensionPath, '/blocked.html?site=youtube.com');
  assert.equal(redirect[0].condition.urlFilter, '||youtube.com^');
  assert.equal(allow[0].condition.urlFilter, '||youtube.com/watch?v=abc');
  assert.deepEqual(D.buildRules([], []), []);
});

test('reference urlFilter matcher sanity checks', () => {
  assert.ok(urlFilterToRegExp('||youtube.com^').test('https://www.youtube.com/'));
  assert.ok(!urlFilterToRegExp('||youtube.com^').test('https://notyoutube.com/'));
  assert.ok(!urlFilterToRegExp('||youtube.com^').test('https://youtube.community/'));
  assert.ok(!urlFilterToRegExp('||youtube.com^').test('https://youtube.com.evil.net/'));
});

/*
 * The main check: a corpus of URLs evaluated two independent ways must agree
 * with the expected outcome:
 *   1. our generated DNR rules, run through the reference urlFilter matcher
 *   2. matchBlocked(), the JS mirror the service worker uses for open tabs/SPAs
 */
test('rules and matchBlocked agree on a URL corpus', () => {
  const blocklist = D.DEFAULT_BLOCKLIST.concat(['bücher.de'].map(D.normalizeDomain));
  const allowlist = [
    'youtube.com/watch?v=LECTURE123',
    'linkedin.com/jobs',
    'reddit.com/r/learnprogramming',
  ].map(D.normalizeAllowPrefix);
  const rules = D.buildRules(blocklist, allowlist);

  const B = 'blocked';
  const A = 'allowed';
  const corpus = [
    ['https://youtube.com/', B],
    ['https://www.youtube.com/', B],
    ['https://m.youtube.com/feed/subscriptions', B],
    ['https://music.youtube.com/', B],
    ['http://youtube.com/', B],
    ['https://youtube.com:443/', B],
    ['https://www.youtube.com/watch?v=LECTURE123', A],
    ['https://www.youtube.com/watch?v=LECTURE123&t=42s', A],
    ['https://m.youtube.com/watch?v=LECTURE123', A],
    ['https://www.youtube.com/watch?v=OTHER', B],
    ['https://www.youtube.com/shorts/xyz', B],
    ['https://www.linkedin.com/jobs/view/123', A],
    ['https://linkedin.com/jobs', A],
    ['https://www.linkedin.com/feed/', B],
    ['https://www.reddit.com/r/learnprogramming/comments/abc', A],
    ['https://old.reddit.com/r/learnprogramming/', A],
    ['https://www.reddit.com/r/funny/', B],
    ['https://x.com/home', B],
    ['https://twitter.com/someone', B],
    ['https://www.tiktok.com/@a', B],
    ['https://www.instagram.com/', B],
    ['https://www.facebook.com/', B],
    ['https://xn--bcher-kva.de/', B],
    // Must NOT be blocked
    ['https://notyoutube.com/', A],
    ['https://youtube.community/', A],
    ['https://youtube.com.evil.net/', A],
    ['https://box.com/', A], // ends with "x.com" textually, but isn't x.com
    ['https://dropbox.com/', A],
    ['https://ucdavis.edu/', A],
    ['https://canvas.ucdavis.edu/courses/1', A],
    ['https://example.com/?ref=youtube.com', A], // domain only in the query string
    ['https://github.com/youtube.com', A],
  ];

  for (const [url, want] of corpus) {
    const rule = evaluate(rules, url);
    const viaRules = rule && rule.action.type === 'redirect' ? B : A;
    const viaJs = D.matchBlocked(url, blocklist, allowlist) ? B : A;
    assert.equal(viaRules, want, 'DNR rules: ' + url);
    assert.equal(viaJs, want, 'matchBlocked: ' + url);
  }
});

test('whole-host allow entries do not leak to lookalike hosts', () => {
  const blocklist = ['google.com'];
  const allowlist = ['docs.google.com'];
  const rules = D.buildRules(blocklist, allowlist);
  for (const [url, want] of [
    ['https://docs.google.com/document/d/1', 'allowed'],
    ['https://www.google.com/search?q=x', 'blocked'],
    ['https://docs.google.com.evil.net/', 'allowed'], // not blocked at all (not google.com)
  ]) {
    const r = evaluate(rules, url);
    assert.equal(r && r.action.type === 'redirect' ? 'blocked' : 'allowed', want, url);
    assert.equal(D.matchBlocked(url, blocklist, allowlist) ? 'blocked' : 'allowed', want, url);
  }
});

test('matchBlocked ignores non-web URLs', () => {
  for (const u of ['chrome://extensions', 'about:blank', 'chrome-extension://id/blocked.html?site=youtube.com', 'not a url']) {
    assert.equal(D.matchBlocked(u, ['youtube.com'], []), null);
  }
});

test('manifest pins a stable extension ID so storage.sync works across Mac and Windows', () => {
  const crypto = require('node:crypto');
  const manifest = require('../extension/manifest.json');
  assert.ok(manifest.key, 'manifest.key is required: unpacked IDs otherwise depend on the folder path');
  const id = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)
    .replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
  assert.equal(id, 'fkmffnhpdnogleimajiejkihdabpojlb');
});
