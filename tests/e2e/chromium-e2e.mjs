#!/usr/bin/env node
/*
 * End-to-end check in a real Chromium, with no npm dependencies (uses Node 22+'s
 * built-in WebSocket to speak the Chrome DevTools Protocol).
 *
 * Branded Google Chrome 137+ ignores --load-extension, so point this at
 * "Chrome for Testing" or Chromium:
 *
 *   macOS:       node tests/e2e/chromium-e2e.mjs "/path/to/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
 *   Windows (PowerShell):
 *                node tests/e2e/chromium-e2e.mjs "C:\path\to\chrome-win64\chrome.exe"
 *
 * (Get Chrome for Testing with:  npx @puppeteer/browsers install chrome@stable)
 * Optional: SCREENSHOT_DIR=some/folder to save popup/blocked-page screenshots.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const chromePath = process.argv[2] || process.env.CHROME_PATH;
if (!chromePath) {
  console.error('Usage: node tests/e2e/chromium-e2e.mjs <path-to-chrome-for-testing-or-chromium>');
  process.exit(2);
}
const extDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-blocker-e2e-'));
const shots = process.env.SCREENSHOT_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(cond, label, extra = '') {
  console.log((cond ? '  ok   ' : '  FAIL ') + label + (extra ? '  (' + extra + ')' : ''));
  if (!cond) failures++;
}

/* ---------- launch ---------- */
const proc = spawn(chromePath, [
  '--headless=new',
  '--remote-debugging-port=0',
  '--user-data-dir=' + profile,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions-except=' + extDir,
  '--load-extension=' + extDir,
  'about:blank',
]);
const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  proc.stderr.on('data', (d) => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) resolve(m[1]);
  });
  proc.on('exit', (c) => reject(new Error('Chrome exited early (' + c + '): ' + buf)));
  setTimeout(() => reject(new Error('Timed out waiting for Chrome')), 20000);
});

/* ---------- tiny CDP client ---------- */
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let nextId = 1;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  }
});
const cdp = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

async function openPage(url) {
  const { targetId } = await cdp('Target.createTarget', { url });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  await cdp('Page.enable', {}, sessionId);
  return { targetId, sessionId };
}
async function evaluate(page, expression) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, page.sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function waitFor(page, expr, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if (await evaluate(page, expr)) return true;
    } catch (_) {}
    await sleep(150);
  }
  throw new Error('Timed out waiting for: ' + expr);
}
async function urlAfterNavigate(page, url) {
  await cdp('Page.navigate', { url }, page.sessionId).catch(() => {});
  await sleep(1200);
  return (await cdp('Target.getTargetInfo', { targetId: page.targetId })).targetInfo.url;
}
async function screenshot(page, name, dark) {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }, page.sessionId);
  await sleep(150);
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, page.sessionId);
  fs.writeFileSync(path.join(shots, name + (dark ? '-dark' : '-light') + '.png'), Buffer.from(data, 'base64'));
}

try {
  /* ---------- find the extension ---------- */
  // The manifest's "key" pins the extension ID (sha256 of the public key ->
  // first 32 hex digits mapped 0-f => a-p), identical on every machine.
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  let extId = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)
    .replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
  let found = false;
  for (let i = 0; i < 40 && !found; i++) {
    const { targetInfos } = await cdp('Target.getTargets');
    found = targetInfos.some((t) => t.type === 'service_worker' && t.url === 'chrome-extension://' + extId + '/background.js');
    if (!found) await sleep(250);
  }
  check(found, 'extension service worker started', extId);
  if (!found) throw new Error('Extension did not load');
  const base = 'chrome-extension://' + extId + '/';

  const popup = await openPage(base + 'popup.html');
  await waitFor(popup, `typeof FBStorage !== 'undefined' && !!chrome.declarativeNetRequest`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 360, height: 520, deviceScaleFactor: 2, mobile: false }, popup.sessionId);
  const rules = () => evaluate(popup, 'chrome.declarativeNetRequest.getDynamicRules().then(r => r.length)');
  const send = (msg) => evaluate(popup, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);

  console.log('\nIdle state');
  check((await rules()) === 0, 'no rules while idle');
  const tab = await openPage('about:blank');
  check(!(await urlAfterNavigate(tab, 'https://www.youtube.com/')).includes('blocked.html'), 'youtube.com reachable while idle');
  await screenshot(popup, 'popup-idle', false);
  await screenshot(popup, 'popup-idle', true);

  console.log('\nSession running');
  await evaluate(popup, `FBStorage.write('allowlist', ['youtube.com/watch?v=LECTURE', 'linkedin.com/jobs'])`);
  const start = await send({ type: 'startSession', minutes: 25 });
  check(start && start.ok, 'startSession ok', JSON.stringify(start));
  await sleep(400);
  check((await rules()) === 10, '8 redirect + 2 allow rules installed', String(await rules()));

  const cases = [
    ['https://www.youtube.com/', true],
    ['https://m.youtube.com/feed', true],
    ['https://youtube.com/watch?v=OTHER', true],
    ['https://www.youtube.com/watch?v=LECTURE&t=5', false],
    ['https://www.linkedin.com/jobs/view/1', false],
    ['https://www.linkedin.com/feed/', true],
    ['https://old.reddit.com/r/all', true],
    ['https://x.com/home', true],
    ['https://notyoutube.com/', false],
    ['https://box.com/', false],
  ];
  for (const [url, shouldBlock] of cases) {
    const final = await urlAfterNavigate(tab, url);
    check(final.startsWith(base + 'blocked.html') === shouldBlock, (shouldBlock ? 'blocked  ' : 'allowed  ') + url, final);
  }

  console.log('\nBlocked page');
  await urlAfterNavigate(tab, 'https://www.instagram.com/');
  const info = await evaluate(tab, `({ site: document.getElementById('site').textContent, time: document.getElementById('remaining').textContent, quote: document.getElementById('quote').textContent })`);
  check(info.site === 'instagram.com', 'shows blocked site', info.site);
  check(/^2[45]:\d\d$/.test(info.time), 'shows time remaining', info.time);
  check(info.quote.length > 10, 'shows motivational line');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false }, tab.sessionId);
  await screenshot(tab, 'blocked', false);
  await screenshot(tab, 'blocked', true);

  const stats = await evaluate(popup, `chrome.storage.local.get('stats').then(s => s.stats)`);
  const today = Object.values(stats.days).pop();
  check(today.blocked >= 6, 'blocked attempts counted', String(today.blocked));

  console.log('\nOpen tab is redirected when a session starts');
  await send({ type: 'endSession' });
  await sleep(300);
  const tab2 = await openPage('about:blank');
  await urlAfterNavigate(tab2, 'https://www.reddit.com/');
  await send({ type: 'startSession', minutes: 5 });
  await sleep(1000);
  const t2 = (await cdp('Target.getTargetInfo', { targetId: tab2.targetId })).targetInfo.url;
  check(t2.startsWith(base + 'blocked.html?site=reddit.com'), 'already-open reddit tab redirected', t2);

  console.log('\nFriction challenge (no paste)');
  await cdp('Page.reload', {}, popup.sessionId);
  await sleep(300);
  await waitFor(popup, `typeof FBStorage !== 'undefined' && !!document.getElementById('status-pill')`);
  await sleep(300);
  await evaluate(popup, `document.getElementById('end-early').click()`);
  const phrase = await evaluate(popup, `document.getElementById('challenge').dataset.phrase`);
  await evaluate(popup, `document.getElementById('challenge-input').focus()`);
  await cdp('Input.insertText', { text: phrase }, popup.sessionId); // pasting/inserting all at once
  check((await evaluate(popup, `document.getElementById('challenge-input').value`)) === '', 'bulk-inserted text is rejected');
  for (const ch of phrase.slice(0, 12)) await cdp('Input.insertText', { text: ch }, popup.sessionId);
  await screenshot(popup, 'popup-challenge', false);
  for (const ch of phrase.slice(12)) await cdp('Input.insertText', { text: ch }, popup.sessionId);
  check(!(await evaluate(popup, `document.getElementById('challenge-confirm').disabled`)), 'typing the phrase enables Confirm');
  await evaluate(popup, `document.getElementById('challenge-confirm').click()`);
  await sleep(600);
  check((await rules()) === 0, 'session ended -> rules removed');
  check(!(await urlAfterNavigate(tab, 'https://www.youtube.com/')).includes('blocked.html'), 'youtube.com reachable after session');

  console.log('\nHard lock');
  await evaluate(popup, `FBStorage.write('settings', { alwaysOn: false, hardLock: true })`);
  await send({ type: 'startSession', minutes: 30 });
  const endRes = await send({ type: 'endSession' });
  check(endRes && !endRes.ok, 'early end refused in hard lock', endRes && endRes.error);
  await cdp('Page.reload', {}, popup.sessionId);
  await sleep(300);
  await waitFor(popup, `typeof FBStorage !== 'undefined' && !!document.getElementById('status-pill')`);
  await sleep(300);
  check(await evaluate(popup, `document.getElementById('end-early').hidden`), 'End button hidden in hard lock');
  await screenshot(popup, 'popup-active', false);
  await screenshot(popup, 'popup-active', true);
} catch (err) {
  failures++;
  console.error('ERROR', err);
} finally {
  ws.close();
  proc.kill();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll e2e checks passed');
process.exit(failures ? 1 : 0);
