/*
 * Service worker: the single place that decides what is blocked.
 *
 * Everything here is written to survive the worker being killed at any time
 * (MV3 workers sleep after ~30s idle). No state lives only in memory:
 *   - the session lives in storage.local,
 *   - the end-of-session timer is a chrome.alarms alarm,
 *   - the blocking itself is declarativeNetRequest dynamic rules, which the
 *     browser enforces even while this worker is asleep.
 * Whenever the worker starts (or anything relevant changes) we "reconcile":
 * recompute the desired rule set from storage and make the browser match it.
 */

// Classic scripts (not ES modules) for the widest Safari compatibility.
importScripts('lib/api.js', 'lib/domains.js', 'lib/storage.js', 'lib/common.js');

const { buildRules, matchBlocked, BLOCKED_PAGE } = self.FBDomains;
const { dayKey } = self.FBCommon;
const ext = self.ext;

const ALARM_END = 'focus-end';
const ALARM_TICK = 'focus-tick';
const MAX_SESSION_MIN = 600;
const STATS_KEEP_DAYS = 120;

/* ------------------------------------------------------------------------ */
/* Serialization                                                             */
/* ------------------------------------------------------------------------ */

// updateDynamicRules calls must not interleave: two concurrent "remove all,
// add N" updates can collide on rule IDs and reject. Likewise stats updates are
// read-modify-write. Everything that mutates goes through this queue.
let chain = Promise.resolve();
function serialized(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch((err) => console.error('[focus-blocker]', err));
  return run;
}

/* ------------------------------------------------------------------------ */
/* Rule management                                                           */
/* ------------------------------------------------------------------------ */

function isSessionActive(session, now = Date.now()) {
  return !!session && session.endsAt > now;
}

function isBlockingActive(state, now = Date.now()) {
  return state.settings.alwaysOn || isSessionActive(state.session, now);
}

/**
 * Make the browser's dynamic rules match what storage says they should be.
 *
 * We replace the whole rule set atomically in a single updateDynamicRules call
 * (remove every existing ID + add the fresh list). Rule sets are small (one
 * rule per domain/prefix), so a full replace is simpler and safer than
 * diffing, and there is never a moment where old rules are gone but new ones
 * aren't in place yet.
 */
async function applyRules() {
  const state = await self.FBStorage.getAll();
  const active = isBlockingActive(state);
  const addRules = active ? buildRules(state.blocklist, state.allowlist) : [];

  // Collect IDs to remove. getDynamicRules is the source of truth; we also
  // remember how many rules we added last time as a fallback in case a browser
  // lacks getDynamicRules.
  const { ruleCount = 0 } = await ext.storage.local.get('ruleCount');
  let existingIds = [];
  try {
    existingIds = (await ext.declarativeNetRequest.getDynamicRules()).map((r) => r.id);
  } catch (_) {
    existingIds = Array.from({ length: ruleCount }, (_, i) => i + 1);
  }

  try {
    await ext.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existingIds, addRules });
    await ext.storage.local.set({ ruleCount: addRules.length, ruleError: null });
  } catch (err) {
    // Most likely an entry produced an invalid urlFilter. Fall back to the
    // block rules alone (ignoring allowlist) rather than blocking nothing.
    console.error('[focus-blocker] updateDynamicRules failed', err, addRules);
    await ext.storage.local.set({ ruleError: String((err && err.message) || err) });
    if (active) {
      const fallback = buildRules(state.blocklist, []);
      try {
        await ext.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existingIds, addRules: fallback });
        await ext.storage.local.set({ ruleCount: fallback.length });
      } catch (err2) {
        console.error('[focus-blocker] fallback rules failed too', err2);
      }
    }
  }

  if (active) await redirectOpenTabs(state);
  await updateBadge(state);
  return { active, ruleCount: addRules.length };
}

function blockedPageUrl(domain) {
  return ext.runtime.getURL(BLOCKED_PAGE.slice(1) + '?site=' + encodeURIComponent(domain));
}

/**
 * DNR only acts on new requests, so tabs that were already sitting on a blocked
 * site when a session starts would stay usable. Send them to the blocked page.
 */
async function redirectOpenTabs(state) {
  let tabs = [];
  try {
    tabs = await ext.tabs.query({});
  } catch (_) {
    return;
  }
  for (const tab of tabs) {
    if (!tab.url) continue;
    const domain = matchBlocked(tab.url, state.blocklist, state.allowlist);
    if (domain) ext.tabs.update(tab.id, { url: blockedPageUrl(domain) }).catch(() => {});
  }
}

/**
 * Single-page apps (YouTube, LinkedIn, X...) navigate with history.pushState,
 * which never makes a main_frame request, so DNR can't see it. This catches,
 * e.g., clicking from an allowlisted lecture video to a non-allowlisted one.
 */
ext.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url || !/^https?:/.test(changeInfo.url)) return;
  self.FBStorage.getAll().then((state) => {
    if (!isBlockingActive(state)) return;
    const domain = matchBlocked(changeInfo.url, state.blocklist, state.allowlist);
    if (domain) ext.tabs.update(tabId, { url: blockedPageUrl(domain) }).catch(() => {});
  });
});

/* ------------------------------------------------------------------------ */
/* Badge                                                                     */
/* ------------------------------------------------------------------------ */

async function updateBadge(state) {
  const action = ext.action;
  if (!action || !action.setBadgeText) return;
  let text = '';
  if (isSessionActive(state.session)) {
    text = Math.max(1, Math.ceil((state.session.endsAt - Date.now()) / 60000)) + 'm';
  } else if (state.settings.alwaysOn) {
    text = 'ON';
  }
  try {
    await action.setBadgeText({ text });
    if (action.setBadgeBackgroundColor) await action.setBadgeBackgroundColor({ color: '#4f46e5' });
  } catch (_) {
    /* badge is cosmetic */
  }
}

/* ------------------------------------------------------------------------ */
/* Sessions                                                                  */
/* ------------------------------------------------------------------------ */

async function startSession(minutes) {
  minutes = Math.round(Number(minutes));
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_SESSION_MIN) {
    throw new Error('Duration must be between 1 and ' + MAX_SESSION_MIN + ' minutes.');
  }
  const { session } = await ext.storage.local.get('session');
  if (isSessionActive(session)) throw new Error('A session is already running.');

  const now = Date.now();
  const next = { startedAt: now, endsAt: now + minutes * 60000, minutes };
  await ext.storage.local.set({ session: next });
  // `when` is an absolute time, so it fires correctly even if the worker (or
  // the whole computer) was asleep in between.
  await ext.alarms.create(ALARM_END, { when: next.endsAt });
  await ext.alarms.create(ALARM_TICK, { periodInMinutes: 1 });
  await applyRules();
  return next;
}

/**
 * End the current session and credit its focus minutes to stats.
 * `early` sessions are refused in hard-lock mode. Minutes are split across
 * calendar days, so a session that runs past midnight counts on both days.
 */
async function endSession({ early }) {
  const { session } = await ext.storage.local.get('session');
  if (!session) return null;
  const now = Date.now();
  if (early && isSessionActive(session, now)) {
    const settings = await self.FBStorage.read('settings');
    if (settings.hardLock) throw new Error('Hard lock is on: this session can’t be ended early.');
  }

  const end = Math.min(now, session.endsAt);
  await addFocusTime(session.startedAt, end);
  await ext.storage.local.set({ session: null });
  await ext.alarms.clear(ALARM_END);
  await ext.alarms.clear(ALARM_TICK);
  await applyRules();
  return { focusedMin: Math.floor((end - session.startedAt) / 60000) };
}

async function addFocusTime(fromMs, toMs) {
  const { stats = { days: {} } } = await ext.storage.local.get('stats');
  let t = fromMs;
  while (t < toMs) {
    const d = new Date(t);
    const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const segEnd = Math.min(midnight, toMs);
    const key = dayKey(t);
    const day = stats.days[key] || { blocked: 0, focusMin: 0 };
    day.focusMin = Math.round((day.focusMin + (segEnd - t) / 60000) * 100) / 100;
    stats.days[key] = day;
    t = segEnd;
  }
  await ext.storage.local.set({ stats: pruneStats(stats) });
}

async function recordBlockedHit() {
  const { stats = { days: {} } } = await ext.storage.local.get('stats');
  const key = dayKey(Date.now());
  const day = stats.days[key] || { blocked: 0, focusMin: 0 };
  day.blocked += 1;
  stats.days[key] = day;
  await ext.storage.local.set({ stats: pruneStats(stats) });
}

function pruneStats(stats) {
  const cutoff = dayKey(Date.now() - STATS_KEEP_DAYS * 86400000);
  for (const k of Object.keys(stats.days)) if (k < cutoff) delete stats.days[k];
  return stats;
}

/**
 * Bring everything in line with storage. Runs on install, browser startup,
 * every alarm, and at the top level whenever the worker wakes up.
 *  - A session whose end time passed while the browser was closed is finished.
 *  - A running session gets its alarms back (Chrome may drop alarms on restart).
 */
async function reconcile() {
  const { session } = await ext.storage.local.get('session');
  if (session && !isSessionActive(session)) {
    await endSession({ early: false });
    return;
  }
  if (session) {
    if (!(await ext.alarms.get(ALARM_END))) await ext.alarms.create(ALARM_END, { when: session.endsAt });
    if (!(await ext.alarms.get(ALARM_TICK))) await ext.alarms.create(ALARM_TICK, { periodInMinutes: 1 });
  }
  await self.FBStorage.retryDirty().catch(() => {});
  await applyRules();
}

/* ------------------------------------------------------------------------ */
/* Event wiring                                                              */
/* ------------------------------------------------------------------------ */

ext.runtime.onInstalled.addListener(() => serialized(reconcile));
ext.runtime.onStartup.addListener(() => serialized(reconcile));

ext.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_END || alarm.name === ALARM_TICK) serialized(reconcile);
});

// Re-apply rules when the lists/settings change, whether from this device's
// popup or from another machine via Chrome sync. Debounced because one edit
// can touch several keys (chunks + mirror).
let pending = null;
ext.storage.onChanged.addListener((changes, area) => {
  const relevant =
    area === 'sync' || Object.keys(changes).some((k) => k.startsWith('mirror:') || k === 'session');
  if (!relevant) return;
  clearTimeout(pending);
  pending = setTimeout(() => serialized(applyRules), 150);
});

// Messages from the popup and blocked page. We use sendResponse + `return true`
// (not a returned Promise) because that form works in every Chrome version and
// in Safari.
ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handlers = {
    startSession: () => startSession(msg.minutes),
    endSession: () => endSession({ early: true }),
    blockedHit: () => recordBlockedHit(),
    reapply: () => applyRules(),
  };
  const handler = handlers[msg && msg.type];
  if (!handler) return false;
  serialized(handler).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: String((err && err.message) || err) })
  );
  return true;
});

// The worker may have been woken by any event; make sure state is consistent.
serialized(reconcile);
