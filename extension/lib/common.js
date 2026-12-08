/*
 * Small pure helpers shared by the popup, blocked page and service worker:
 * date keys, weekly totals, quit phrases and motivational lines.
 */
(function (root) {
  'use strict';

  /** Local-time day key, e.g. "2026-12-07". */
  function dayKey(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /** Day keys for the current week, Monday through today (local time). */
  function weekDayKeys(nowMs) {
    const now = new Date(nowMs);
    const sinceMonday = (now.getDay() + 6) % 7; // Sun=0 -> 6, Mon=1 -> 0
    const keys = [];
    for (let i = sinceMonday; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      keys.push(dayKey(d.getTime()));
    }
    return keys;
  }

  /** Total focus minutes Monday..today, plus the in-progress session if any. */
  function weekFocusMinutes(stats, session, nowMs) {
    const days = (stats && stats.days) || {};
    let total = weekDayKeys(nowMs).reduce((sum, k) => sum + ((days[k] && days[k].focusMin) || 0), 0);
    if (session) {
      const from = Math.max(session.startedAt, startOfWeek(nowMs));
      total += Math.max(0, Math.floor((Math.min(nowMs, session.endsAt) - from) / 60000));
    }
    return total;
  }

  function startOfWeek(nowMs) {
    const now = new Date(nowMs);
    const sinceMonday = (now.getDay() + 6) % 7;
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - sinceMonday).getTime();
  }

  /** "1:05:09" / "24:59" */
  function formatRemaining(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h ? h + ':' + p(m) + ':' + p(sec) : m + ':' + p(sec);
  }

  // Phrases you must type (no pasting) to end a session early or loosen your
  // rules mid-session. Each is roughly 40-50 characters: long enough to make
  // you pause, short enough that you can still do it if it really matters.
  const QUIT_PHRASES = [
    'I am choosing distraction over my own goals.',
    'This can wait until my focus session is over.',
    'Future me will be annoyed that I quit early.',
    'I said I would focus, and now I am giving up.',
    'The tab I want to open is not an emergency.',
  ];

  function randomPhrase() {
    return QUIT_PHRASES[Math.floor(Math.random() * QUIT_PHRASES.length)];
  }

  const MOTIVATION = [
    'The work you do now is the work you won’t have to cram later.',
    'Close the tab. Your future self says thanks.',
    'Deep work compounds. Scrolling doesn’t.',
    'This site will still be here when the timer ends.',
    'One more focused block. You’ve got this.',
    'Boredom is the doorway to focus. Walk through it.',
    'Small, focused sessions add up to big results.',
  ];

  function randomMotivation() {
    return MOTIVATION[Math.floor(Math.random() * MOTIVATION.length)];
  }

  const api = { dayKey, weekDayKeys, weekFocusMinutes, startOfWeek, formatRemaining, QUIT_PHRASES, randomPhrase, randomMotivation };
  root.FBCommon = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
