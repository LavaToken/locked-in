/*
 * Storage layer.
 *
 * Synced (chrome.storage.sync, follows your Chrome profile across Mac/Windows):
 *   blocklist  string[]   domains
 *   allowlist  string[]   "host/path" prefixes
 *   settings   { alwaysOn: bool, hardLock: bool }
 *
 * Per-device (chrome.storage.local):
 *   session    { startedAt, endsAt, minutes } | null
 *   stats      { days: { 'YYYY-MM-DD': { blocked, focusMin } } }
 *   mirror:<key>  { value, dirty }   local copy of each synced key
 *   syncError  { key, message, at } | null
 *
 * Sync quota handling
 * -------------------
 * storage.sync allows ~8 KB per item, ~100 KB total, and a limited number of
 * writes per minute/hour. We:
 *   1. Split long lists across several items ("blocklist" -> {chunks:n},
 *      "blocklist.0", "blocklist.1", ...) so one huge list never hits the
 *      per-item cap.
 *   2. Always write a local mirror first. If the sync write fails (quota, rate
 *      limit, sync disabled, Safari quirks) the mirror is marked dirty, the
 *      extension keeps working from it, and the popup shows a warning. The
 *      background retries dirty keys later.
 *   3. Never write defaults to sync on install. Missing keys simply read as the
 *      defaults. Otherwise a fresh install on your second machine could
 *      overwrite the list syncing down from your first.
 */
(function (root) {
  'use strict';

  const SYNC_KEYS = ['blocklist', 'allowlist', 'settings'];
  const DEFAULT_SETTINGS = { alwaysOn: false, hardLock: false };
  // Safety margins below Chrome's documented quotas.
  const MAX_ITEM_BYTES = 7000; // QUOTA_BYTES_PER_ITEM is 8192 (key + JSON value)
  const MAX_CHUNKS = 12;
  // Hard caps on list length so we stay well inside the 100 KB total quota.
  const MAX_BLOCKLIST = 400;
  const MAX_ALLOWLIST = 200;

  function defaults(key) {
    if (key === 'blocklist') return root.FBDomains.DEFAULT_BLOCKLIST.slice();
    if (key === 'allowlist') return [];
    if (key === 'settings') return { ...DEFAULT_SETTINGS };
    return undefined;
  }

  const bytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;

  /** Split an array into chunks whose JSON fits within MAX_ITEM_BYTES. */
  function chunkArray(arr) {
    const chunks = [];
    let cur = [];
    for (const item of arr) {
      cur.push(item);
      if (bytes(cur) > MAX_ITEM_BYTES) {
        cur.pop();
        if (cur.length) chunks.push(cur);
        cur = [item];
      }
    }
    if (cur.length || !chunks.length) chunks.push(cur);
    return chunks;
  }

  /** Read one logical key from sync, reassembling chunks. undefined if absent. */
  async function readSyncRaw(key) {
    const head = (await root.ext.storage.sync.get(key))[key];
    if (head && typeof head === 'object' && !Array.isArray(head) && typeof head.chunks === 'number') {
      const keys = Array.from({ length: head.chunks }, (_, i) => key + '.' + i);
      const parts = await root.ext.storage.sync.get(keys);
      return keys.flatMap((k) => parts[k] || []);
    }
    return head;
  }

  async function writeSyncRaw(key, value) {
    // Peek at the current head so we only issue a remove() (which costs a
    // write operation) when there are old chunks to clean up.
    const prevHead = (await root.ext.storage.sync.get(key))[key];
    const prevChunks = prevHead && typeof prevHead === 'object' && !Array.isArray(prevHead) ? prevHead.chunks || 0 : 0;
    const items = {};
    let used = 0;
    if (Array.isArray(value) && bytes(value) > MAX_ITEM_BYTES) {
      const chunks = chunkArray(value);
      if (chunks.length > MAX_CHUNKS) throw new Error('List is too large to sync.');
      items[key] = { chunks: chunks.length };
      chunks.forEach((c, i) => (items[key + '.' + i] = c));
      used = chunks.length;
    } else {
      items[key] = value;
    }
    // One set() call = one write operation against the per-minute rate limit.
    await root.ext.storage.sync.set(items);
    // Remove chunk keys left over from a previously longer list.
    if (prevChunks > used) {
      const stale = [];
      for (let i = used; i < prevChunks; i++) stale.push(key + '.' + i);
      await root.ext.storage.sync.remove(stale);
    }
  }

  /**
   * Read a synced key. Order of preference:
   *   dirty local mirror (an edit that hasn't reached sync yet)
   *   -> sync -> clean local mirror -> default
   */
  async function read(key) {
    const mirrorKey = 'mirror:' + key;
    const mirror = (await root.ext.storage.local.get(mirrorKey))[mirrorKey];
    if (mirror && mirror.dirty) return mirror.value;
    try {
      const v = await readSyncRaw(key);
      if (v !== undefined) {
        if (key === 'settings') return { ...DEFAULT_SETTINGS, ...v };
        return v;
      }
    } catch (_) {
      /* sync unavailable: fall through to the mirror */
    }
    if (mirror) return mirror.value;
    return defaults(key);
  }

  /**
   * Write a synced key. Always succeeds locally; returns
   * { synced: true } or { synced: false, warning }.
   */
  async function write(key, value) {
    const mirrorKey = 'mirror:' + key;
    await root.ext.storage.local.set({ [mirrorKey]: { value, dirty: true } });
    try {
      await writeSyncRaw(key, value);
      await root.ext.storage.local.set({ [mirrorKey]: { value, dirty: false }, syncError: null });
      return { synced: true };
    } catch (err) {
      const message = String((err && err.message) || err);
      await root.ext.storage.local.set({ syncError: { key, message, at: Date.now() } });
      return { synced: false, warning: friendlySyncError(message) };
    }
  }

  /** Retry pushing any dirty mirrors to sync (called by the background). */
  async function retryDirty() {
    for (const key of SYNC_KEYS) {
      const mirrorKey = 'mirror:' + key;
      const m = (await root.ext.storage.local.get(mirrorKey))[mirrorKey];
      if (m && m.dirty) await write(key, m.value);
    }
  }

  function friendlySyncError(message) {
    // Check the rate limit first: its message also contains the word "quota".
    if (/MAX_WRITE_OPERATIONS/i.test(message)) return 'Saved on this device. Sync is rate-limited; it will retry in a few minutes.';
    if (/QUOTA_BYTES|quota|too large/i.test(message)) return 'Saved on this device, but your list is too big to sync. It will stay local until it shrinks.';
    return 'Saved on this device, but sync failed (' + message + '). It will retry later.';
  }

  async function getAll() {
    const [blocklist, allowlist, settings] = await Promise.all(SYNC_KEYS.map(read));
    const local = await root.ext.storage.local.get(['session', 'stats', 'syncError']);
    return {
      blocklist,
      allowlist,
      settings,
      session: local.session || null,
      stats: local.stats || { days: {} },
      syncError: local.syncError || null,
    };
  }

  const api = {
    SYNC_KEYS,
    DEFAULT_SETTINGS,
    MAX_BLOCKLIST,
    MAX_ALLOWLIST,
    read,
    write,
    retryDirty,
    getAll,
    chunkArray,
  };
  root.FBStorage = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
