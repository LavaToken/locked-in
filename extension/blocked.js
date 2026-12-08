/*
 * The page blocked navigations are redirected to. Shows which site was
 * blocked, a live countdown, and a motivational line, and logs one blocked
 * attempt for stats (but not on a plain reload of this page).
 */
(function () {
  'use strict';
  const ext = globalThis.ext;
  const C = globalThis.FBCommon;

  const params = new URLSearchParams(location.search);
  const site = params.get('site') || 'This site';
  document.getElementById('site').textContent = site;
  document.title = site + ' is blocked';
  document.getElementById('quote').textContent = C.randomMotivation();

  // Count the attempt. The service worker is the only writer of stats, so
  // concurrent blocked tabs can't clobber each other's counts.
  const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
  if (!nav || nav.type !== 'reload') {
    try {
      ext.runtime.sendMessage({ type: 'blockedHit' }).catch(() => {});
    } catch (_) {
      /* extension context unavailable */
    }
  }

  let session = null;
  let alwaysOn = false;

  async function load() {
    const local = await ext.storage.local.get('session');
    session = local.session || null;
    alwaysOn = !!(await globalThis.FBStorage.read('settings')).alwaysOn;
    tick();
  }

  function tick() {
    const remaining = document.getElementById('remaining');
    const label = document.getElementById('remaining-label');
    const now = Date.now();
    if (session && session.endsAt > now) {
      remaining.textContent = C.formatRemaining(session.endsAt - now);
      label.textContent = 'left in your focus session';
    } else if (alwaysOn) {
      remaining.textContent = '∞';
      label.textContent = 'Always-on blocking is enabled';
    } else {
      // Session just ended: blocking is off, so offer the way back.
      remaining.textContent = '0:00';
      label.textContent = 'Session complete. Nice work.';
    }
    const back = document.getElementById('go-back');
    const blocking = (session && session.endsAt > now) || alwaysOn;
    back.hidden = blocking || !params.get('site');
    if (!back.hidden) back.href = 'https://' + params.get('site') + '/';
  }

  ext.storage.onChanged.addListener(load);
  setInterval(tick, 1000);
  load();
})();
