/*
 * Popup UI. Reads state straight from storage and re-renders whenever storage
 * changes. List/setting edits are written via FBStorage (sync + local mirror);
 * the service worker notices the change and rebuilds the DNR rules.
 * Starting/ending sessions goes through the service worker, which owns alarms.
 */
(function () {
  'use strict';
  const ext = globalThis.ext;
  const D = globalThis.FBDomains;
  const S = globalThis.FBStorage;
  const C = globalThis.FBCommon;

  const $ = (id) => document.getElementById(id);
  let state = null;

  /* ---------------- helpers ---------------- */

  function send(msg) {
    return ext.runtime.sendMessage(msg).then((res) => {
      if (!res || !res.ok) throw new Error((res && res.error) || 'No response from background.');
      return res.result;
    });
  }

  function sessionActive() {
    return !!(state.session && state.session.endsAt > Date.now());
  }
  function blockingActive() {
    return state.settings.alwaysOn || sessionActive();
  }

  let bannerTimer = null;
  function banner(text, kind) {
    const el = $('banner');
    clearTimeout(bannerTimer);
    if (!text) {
      el.hidden = true;
      return;
    }
    el.textContent = text;
    el.className = 'banner' + (kind === 'error' ? ' error' : '');
    el.hidden = false;
    if (kind !== 'sticky') bannerTimer = setTimeout(() => (el.hidden = true), 5000);
  }

  async function saveList(key, list) {
    const res = await S.write(key, list);
    if (!res.synced) banner(res.warning, 'sticky');
  }

  /**
   * Gate any action that makes blocking weaker ("loosening") while blocking is
   * active:
   *   - hard lock + running session: refuse outright
   *   - otherwise: require typing a phrase (no paste)
   * When nothing is being blocked right now, loosening is free.
   */
  function guardLoosen(why, action) {
    if (!blockingActive()) return action();
    if (sessionActive() && state.settings.hardLock) {
      banner('Hard lock is on. You can loosen your rules after this session ends.', 'error');
      return;
    }
    challenge(why, action);
  }

  /* ---------------- tabs ---------------- */

  document.querySelectorAll('nav [data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('nav [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
      document.querySelectorAll('.panel').forEach((p) => (p.hidden = p.id !== 'tab-' + btn.dataset.tab));
    });
  });

  /* ---------------- focus tab ---------------- */

  async function start(minutes) {
    try {
      await send({ type: 'startSession', minutes });
      await refresh();
    } catch (e) {
      banner(e.message, 'error');
    }
  }

  document.querySelectorAll('.dur').forEach((b) => b.addEventListener('click', () => start(Number(b.dataset.min))));
  $('custom-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = Number($('custom-min').value);
    if (!Number.isInteger(n) || n < 1 || n > 600) return banner('Enter a whole number of minutes, 1–600.', 'error');
    start(n);
  });

  $('end-early').addEventListener('click', () => {
    challenge('Ending early means your sites unblock right away.', async () => {
      try {
        await send({ type: 'endSession' });
        await refresh();
      } catch (e) {
        banner(e.message, 'error');
      }
    });
  });

  function renderTimer() {
    if (!state) return;
    const active = sessionActive();
    $('idle-view').hidden = active;
    $('active-view').hidden = !active;
    if (active) {
      $('countdown').textContent = C.formatRemaining(state.session.endsAt - Date.now());
      $('ends-at').textContent =
        'Ends at ' + new Date(state.session.endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }
  }

  /* ---------------- sites tab ---------------- */

  $('block-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('block-input');
    const domain = D.normalizeDomain(input.value);
    if (!domain) return banner('That doesn’t look like a domain. Try something like netflix.com.', 'error');
    const parent = D.coveredBy(domain, state.blocklist);
    if (parent) return banner(parent === domain ? domain + ' is already blocked.' : domain + ' is already covered by ' + parent + '.');
    if (state.blocklist.length >= S.MAX_BLOCKLIST) return banner('Blocklist is full (' + S.MAX_BLOCKLIST + ' sites).', 'error');
    // Adding a parent domain makes its listed subdomains redundant; drop them.
    const next = state.blocklist.filter((d) => !D.hostMatches(d, domain)).concat(domain);
    input.value = '';
    await saveList('blocklist', next); // tightening: never gated
  });

  $('allow-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('allow-input');
    const prefix = D.normalizeAllowPrefix(input.value);
    if (!prefix) return banner('That doesn’t look like a URL. Try linkedin.com/jobs.', 'error');
    if (state.allowlist.includes(prefix)) return banner('Already allowed.');
    if (state.allowlist.length >= S.MAX_ALLOWLIST) return banner('Allowlist is full (' + S.MAX_ALLOWLIST + ' entries).', 'error');
    guardLoosen('Adding an exception opens up part of a blocked site.', async () => {
      input.value = '';
      await saveList('allowlist', state.allowlist.concat(prefix));
    });
  });

  function renderList(el, items, onRemove) {
    el.replaceChildren(
      ...items.map((item) => {
        const li = document.createElement('li');
        const span = document.createElement('span');
        span.textContent = item;
        span.title = item;
        const btn = document.createElement('button');
        btn.textContent = '×';
        btn.title = 'Remove ' + item;
        btn.setAttribute('aria-label', 'Remove ' + item);
        btn.addEventListener('click', () => onRemove(item));
        li.append(span, btn);
        return li;
      })
    );
  }

  function renderSites() {
    renderList($('block-list'), state.blocklist, (domain) =>
      guardLoosen('Removing ' + domain + ' unblocks it right away.', () =>
        saveList('blocklist', state.blocklist.filter((d) => d !== domain))
      )
    );
    // Removing an exception makes blocking stricter, so it's never gated.
    renderList($('allow-list'), state.allowlist, (p) => saveList('allowlist', state.allowlist.filter((x) => x !== p)));
  }

  /* ---------------- stats tab ---------------- */

  function renderStats() {
    const now = Date.now();
    const days = state.stats.days || {};
    const today = days[C.dayKey(now)];
    $('stat-blocked-today').textContent = String((today && today.blocked) || 0);
    const mins = Math.floor(C.weekFocusMinutes(state.stats, sessionActive() ? state.session : null, now));
    $('stat-week-focus').textContent = mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm';

    const last7 = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const k = C.dayKey(d.getTime());
      last7.push({ label: i === 0 ? 'Today' : d.toLocaleDateString([], { weekday: 'short' }), n: (days[k] && days[k].blocked) || 0 });
    }
    const max = Math.max(1, ...last7.map((x) => x.n));
    $('bars').replaceChildren(
      ...last7.map(({ label, n }) => {
        const bar = document.createElement('div');
        bar.className = 'bar';
        bar.title = label + ': ' + n + ' blocked';
        const num = document.createElement('span');
        num.className = 'n';
        num.textContent = n;
        const fill = document.createElement('div');
        fill.className = 'fill';
        fill.style.height = Math.round((n / max) * 70) + '%';
        const lab = document.createElement('span');
        lab.textContent = label;
        bar.append(num, fill, lab);
        return bar;
      })
    );
  }

  /* ---------------- settings tab ---------------- */

  async function saveSettings(patch) {
    const res = await S.write('settings', { ...state.settings, ...patch });
    if (!res.synced) banner(res.warning, 'sticky');
  }

  $('set-always-on').addEventListener('change', (e) => {
    const want = e.target.checked;
    e.target.checked = state.settings.alwaysOn; // render() sets the final state
    if (want) return saveSettings({ alwaysOn: true });
    // Turning always-on off is loosening, unless a session would keep blocking anyway.
    if (sessionActive()) return saveSettings({ alwaysOn: false });
    guardLoosen('Turning off always-on unblocks your sites right away.', () => saveSettings({ alwaysOn: false }));
  });

  $('set-hard-lock').addEventListener('change', (e) => {
    const want = e.target.checked;
    e.target.checked = state.settings.hardLock;
    if (want) return saveSettings({ hardLock: true });
    if (sessionActive()) return banner('Hard lock can’t be turned off during a session.', 'error');
    saveSettings({ hardLock: false });
  });

  function renderSettings() {
    $('set-always-on').checked = !!state.settings.alwaysOn;
    $('set-hard-lock').checked = !!state.settings.hardLock;
    const err = state.syncError;
    $('sync-status').textContent = err
      ? 'Sync problem: ' + err.message + '. Your changes are saved on this device and will retry.'
      : 'Lists and settings sync through your browser account. Sessions and stats stay on this device.';
  }

  /* ---------------- friction challenge ---------------- */

  let challengeAction = null;

  function challenge(why, action) {
    const phrase = C.randomPhrase();
    challengeAction = action;
    $('challenge-why').textContent = why;
    $('challenge').dataset.phrase = phrase;
    $('challenge-input').value = '';
    lastLen = 0;
    $('challenge-confirm').disabled = true;
    renderPhrase(phrase, '');
    $('challenge').hidden = false;
    $('challenge-input').focus();
  }

  function closeChallenge() {
    $('challenge').hidden = true;
    challengeAction = null;
  }

  // Show progress inline: typed-correctly characters turn green, the first
  // mistake turns red.
  function renderPhrase(phrase, typed) {
    let good = 0;
    while (good < typed.length && typed[good] === phrase[good]) good++;
    const el = $('challenge-phrase');
    const ok = document.createElement('span');
    ok.className = 'ok';
    ok.textContent = phrase.slice(0, good);
    const bad = document.createElement('span');
    bad.className = 'bad';
    bad.textContent = typed.length > good ? phrase.slice(good, good + 1) : '';
    const rest = document.createTextNode(phrase.slice(good + bad.textContent.length));
    el.replaceChildren(ok, bad, rest);
    $('challenge-progress').textContent = good + ' / ' + phrase.length + ' characters';
  }

  const input = $('challenge-input');
  // Block every way of inserting text other than typing it.
  ['paste', 'drop', 'contextmenu'].forEach((ev) => input.addEventListener(ev, (e) => e.preventDefault()));
  input.addEventListener('beforeinput', (e) => {
    if (/^insertFrom(Paste|Drop|Yank)|insertReplacementText/.test(e.inputType || '')) e.preventDefault();
  });
  let lastLen = 0;
  input.addEventListener('input', (e) => {
    // Backstop for anything that slips past beforeinput (autofill, other
    // extensions): more than a few characters appearing at once isn't typing.
    if (!e.isComposing && input.value.length - lastLen > 3) input.value = '';
    lastLen = input.value.length;
    const phrase = $('challenge').dataset.phrase;
    renderPhrase(phrase, input.value);
    $('challenge-confirm').disabled = input.value !== phrase;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !$('challenge-confirm').disabled) $('challenge-confirm').click();
    if (e.key === 'Escape') closeChallenge();
  });
  $('challenge-cancel').addEventListener('click', closeChallenge);
  $('challenge-confirm').addEventListener('click', async () => {
    if (input.value !== $('challenge').dataset.phrase) return;
    const action = challengeAction;
    closeChallenge();
    lastLen = 0;
    if (action) await action();
  });

  /* ---------------- render loop ---------------- */

  function render() {
    const active = sessionActive();
    const pill = $('status-pill');
    pill.textContent = active ? 'Focusing' : state.settings.alwaysOn ? 'Always on' : 'Idle';
    pill.classList.toggle('on', blockingActive());
    $('end-early').hidden = active && state.settings.hardLock;
    $('hardlock-note').hidden = !(active && state.settings.hardLock);
    $('always-on-note').hidden = !(state.settings.alwaysOn && !active);
    renderTimer();
    renderSites();
    renderStats();
    renderSettings();
  }

  async function refresh() {
    state = await S.getAll();
    render();
  }

  ext.storage.onChanged.addListener(() => refresh());
  setInterval(() => {
    // A session can expire while the popup is open; refresh so the UI flips
    // back to idle (the background ends it via its alarm).
    if (state && state.session && state.session.endsAt <= Date.now()) refresh();
    else renderTimer();
  }, 1000);

  refresh().then(async () => {
    const { ruleError } = await ext.storage.local.get('ruleError');
    if (ruleError) banner('Couldn’t apply some rules: ' + ruleError, 'sticky');
  });
})();
