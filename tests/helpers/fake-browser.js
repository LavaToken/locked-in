/*
 * In-memory fake of the subset of the chrome.* API the extension uses, plus a
 * loader that runs extension scripts inside a Node `vm` context with it.
 *
 * The fake enforces the limits that matter for correctness:
 *   - storage.sync QUOTA_BYTES_PER_ITEM (8192) and QUOTA_BYTES (102400)
 *   - updateDynamicRules: rejects duplicate IDs (incl. not-removed existing ones)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT_DIR = path.join(__dirname, '..', '..', 'extension');

function makeEvent() {
  const listeners = [];
  return {
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => listeners.splice(listeners.indexOf(fn), 1),
    _fire: (...args) => listeners.map((fn) => fn(...args)),
    _listeners: listeners,
  };
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function makeArea(name, onChanged, quotas) {
  const data = {};
  const area = {
    _data: data,
    _failNext: null,
    async get(keys) {
      if (keys == null) return clone(data);
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out = {};
      for (const k of list) if (k in data) out[k] = clone(data[k]);
      return out;
    },
    async set(items) {
      if (area._failNext) {
        const e = area._failNext;
        area._failNext = null;
        throw new Error(e);
      }
      if (quotas) {
        for (const [k, v] of Object.entries(items)) {
          if (k.length + JSON.stringify(v).length > quotas.perItem) throw new Error('QUOTA_BYTES_PER_ITEM quota exceeded');
        }
        const merged = { ...data, ...items };
        const total = Object.entries(merged).reduce((s, [k, v]) => s + k.length + JSON.stringify(v).length, 0);
        if (total > quotas.total) throw new Error('QUOTA_BYTES quota exceeded');
      }
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(data[k]), newValue: clone(v) };
        data[k] = clone(v);
      }
      onChanged._fire(changes, name);
    },
    async remove(keys) {
      const list = typeof keys === 'string' ? [keys] : keys;
      const changes = {};
      for (const k of list) {
        if (k in data) {
          changes[k] = { oldValue: data[k] };
          delete data[k];
        }
      }
      if (Object.keys(changes).length) onChanged._fire(changes, name);
    },
  };
  return area;
}

function makeChrome() {
  const onChanged = makeEvent();
  const dynamicRules = new Map();
  const alarms = new Map();
  const tabs = new Map();
  let nextTabId = 1;
  const badge = { text: '' };

  const chrome = {
    _dynamicRules: dynamicRules,
    _alarms: alarms,
    _tabs: tabs,
    _badge: badge,
    runtime: {
      id: 'test-extension-id',
      getURL: (p) => 'chrome-extension://test-extension-id/' + p.replace(/^\//, ''),
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      onMessage: makeEvent(),
      // Delivers to the background's onMessage listener and resolves with sendResponse's value.
      sendMessage: (msg) =>
        new Promise((resolve) => {
          let handled = false;
          for (const fn of chrome.runtime.onMessage._listeners) {
            const keepOpen = fn(msg, {}, (res) => resolve(res));
            if (keepOpen === true) handled = true;
          }
          if (!handled) resolve(undefined);
        }),
    },
    storage: {
      onChanged,
      local: makeArea('local', onChanged, null),
      sync: Object.assign(makeArea('sync', onChanged, { perItem: 8192, total: 102400 }), {
        QUOTA_BYTES_PER_ITEM: 8192,
      }),
    },
    declarativeNetRequest: {
      async getDynamicRules() {
        return clone([...dynamicRules.values()]);
      },
      async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
        const next = new Map(dynamicRules);
        for (const id of removeRuleIds) next.delete(id);
        for (const r of addRules) {
          if (!Number.isInteger(r.id) || r.id < 1) throw new Error('Rule id must be a positive integer');
          if (next.has(r.id)) throw new Error('Rule with id ' + r.id + ' does not have a unique ID.');
          if (!r.condition.urlFilter || /[^\x00-\x7f]/.test(r.condition.urlFilter)) throw new Error('urlFilter must be non-empty ASCII');
          if (r.condition.urlFilter.slice(r.condition.urlFilter.startsWith('||') ? 2 : 1).includes('||')) throw new Error('bad urlFilter');
          next.set(r.id, clone(r));
        }
        dynamicRules.clear();
        for (const [k, v] of next) dynamicRules.set(k, v);
      },
    },
    alarms: {
      onAlarm: makeEvent(),
      async create(name, info) {
        alarms.set(name, { name, scheduledTime: info.when || Date.now() + (info.periodInMinutes || 0) * 60000, periodInMinutes: info.periodInMinutes });
      },
      async get(name) {
        return alarms.get(name);
      },
      async clear(name) {
        return alarms.delete(name);
      },
    },
    tabs: {
      onUpdated: makeEvent(),
      async query() {
        return [...tabs.values()].map(clone);
      },
      async update(id, props) {
        const t = tabs.get(id);
        if (t) Object.assign(t, props);
        return clone(t);
      },
      _open(url) {
        const id = nextTabId++;
        tabs.set(id, { id, url });
        return id;
      },
    },
    action: {
      async setBadgeText({ text }) {
        badge.text = text;
      },
      async setBadgeBackgroundColor() {},
    },
  };
  return chrome;
}

/** Run extension scripts (paths relative to extension/) in a fresh context. */
function loadScripts(chrome, files, { clock } = {}) {
  const context = {
    chrome,
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    TextEncoder,
    Promise,
  };
  if (clock) {
    // Make Date.now() controllable from tests.
    const RealDate = Date;
    class FakeDate extends RealDate {
      constructor(...a) {
        super(...(a.length ? a : [clock.now]));
      }
      static now() {
        return clock.now;
      }
    }
    context.Date = FakeDate;
  }
  context.self = context;
  context.globalThis = context;
  vm.createContext(context);
  context.importScripts = (...paths) => {
    for (const p of paths) vm.runInContext(fs.readFileSync(path.join(EXT_DIR, p), 'utf8'), context, { filename: p });
  };
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(EXT_DIR, f), 'utf8'), context, { filename: f });
  return context;
}

/** Wait for queued promise work / debounced timers in the background to settle. */
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));

module.exports = { makeChrome, loadScripts, settle, EXT_DIR };
