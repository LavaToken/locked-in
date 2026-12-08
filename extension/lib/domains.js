/*
 * Pure logic: domain/URL-prefix normalization, declarativeNetRequest rule
 * building, and a JS matcher that mirrors those rules.
 *
 * No browser APIs are used here, so this file is loaded by the service worker
 * (importScripts), the popup (<script>), and the Node tests (require).
 */
(function (root) {
  'use strict';

  // Edit this list to change what a fresh install blocks. Users can always edit
  // their own list in the popup; this is only the fallback when nothing is stored.
  const DEFAULT_BLOCKLIST = [
    'youtube.com',
    'instagram.com',
    'x.com',
    'twitter.com',
    'linkedin.com',
    'reddit.com',
    'tiktok.com',
    'facebook.com',
  ];

  // Rule priorities. In DNR the highest-priority matching rule wins, so allow
  // rules (exceptions) must outrank block/redirect rules.
  const PRIORITY_ALLOW = 2;
  const PRIORITY_BLOCK = 1;

  // Path of the page we redirect to. `extensionPath` is resolved by the browser
  // against the extension's own origin, which matters for Safari: its extension
  // origin contains a per-install random UUID, so we can never hard-code it.
  const BLOCKED_PAGE = '/blocked.html';

  /**
   * Parse anything the user might type ("YouTube.com", "https://www.reddit.com/r/x",
   * "m.facebook.com/") into a URL object, or null if it isn't a usable web address.
   */
  function parseLoose(input) {
    if (typeof input !== 'string') return null;
    let s = input.trim();
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
    let url;
    try {
      url = new URL(s);
    } catch (_) {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // URL() lowercases and punycode-encodes the hostname for us, which keeps
    // urlFilter strings ASCII-only (a DNR requirement).
    const host = url.hostname.replace(/\.$/, '');
    if (!isValidHost(host)) return null;
    return url;
  }

  function isValidHost(host) {
    if (!host || host.length > 253) return false;
    if (host === 'localhost') return true;
    // Require at least one dot so "youtube" (no TLD) is rejected as a typo.
    if (!host.includes('.')) return false;
    return host.split('.').every((label) => /^[a-z0-9-]{1,63}$/.test(label) && !label.startsWith('-') && !label.endsWith('-'));
  }

  function stripWww(host) {
    return host.startsWith('www.') ? host.slice(4) : host;
  }

  /**
   * Normalize a blocklist entry to a bare registrable-ish host, e.g.
   * "https://www.YouTube.com/feed" -> "youtube.com". "www." is dropped because
   * blocking "youtube.com" already covers every subdomain.
   */
  function normalizeDomain(input) {
    const url = parseLoose(input);
    if (!url) return null;
    return stripWww(url.hostname.replace(/\.$/, ''));
  }

  /**
   * Normalize an allowlist entry to "host/path?query" (no scheme, no www, no
   * fragment). A bare host ("docs.google.com") means "allow that whole host".
   * The path/query keep their case because URLs are case-sensitive there.
   */
  function normalizeAllowPrefix(input) {
    const url = parseLoose(input);
    if (!url) return null;
    const host = stripWww(url.hostname.replace(/\.$/, ''));
    let rest = url.pathname + url.search;
    if (rest === '/') rest = '';
    // '|' is an anchor character in urlFilter and is never valid mid-pattern.
    rest = rest.replace(/\|/g, '%7C');
    return host + rest;
  }

  /** True if `host` is `domain` or a subdomain of it. */
  function hostMatches(host, domain) {
    return host === domain || host.endsWith('.' + domain);
  }

  /** Is `domain` already covered by a (parent) domain in `list`? */
  function coveredBy(domain, list) {
    return list.find((d) => hostMatches(domain, d)) || null;
  }

  /**
   * Build the full set of dynamic DNR rules for the given lists.
   *
   * Layout:
   *  - One allow rule per allowlist prefix (priority 2), IDs 1..A
   *  - One redirect rule per blocked domain (priority 1), IDs A+1..A+B
   *
   * urlFilter syntax notes (shared by Chrome, Edge and Safari):
   *  - "||example.com" anchors to the start of the host OR any subdomain label,
   *    so "||youtube.com" matches youtube.com, www.youtube.com, m.youtube.com,
   *    but NOT notyoutube.com.
   *  - "^" is a separator: anything that isn't a letter, digit, or one of _-.% ,
   *    or the end of the URL. "||youtube.com^" therefore doesn't match
   *    youtube.com.evil.net or youtube.community.
   *
   * We deliberately use urlFilter rather than `requestDomains` and redirect via
   * `extensionPath` rather than `regexSubstitution`, because those are the most
   * widely supported options across Chrome, Edge and Safari.
   *
   * Only `main_frame` is matched: we block navigations, not embedded YouTube
   * players or Twitter widgets on other sites (that would break lots of pages,
   * e.g. course sites that embed lecture videos).
   */
  function buildRules(blocklist, allowlist) {
    const rules = [];
    let id = 1;

    for (const prefix of allowlist) {
      rules.push({
        id: id++,
        priority: PRIORITY_ALLOW,
        action: { type: 'allow' },
        condition: {
          urlFilter: allowFilter(prefix),
          resourceTypes: ['main_frame'],
        },
      });
    }

    for (const domain of blocklist) {
      rules.push({
        id: id++,
        priority: PRIORITY_BLOCK,
        action: {
          type: 'redirect',
          // The blocked page reads ?site= to show which site was blocked. We
          // can't pass the full original URL without regexSubstitution.
          redirect: { extensionPath: BLOCKED_PAGE + '?site=' + encodeURIComponent(domain) },
        },
        condition: {
          urlFilter: '||' + domain + '^',
          resourceTypes: ['main_frame'],
        },
      });
    }
    return rules;
  }

  /** urlFilter for an allowlist prefix (see buildRules for syntax). */
  function allowFilter(prefix) {
    const slash = prefix.indexOf('/');
    if (slash === -1) {
      // Whole host: terminate with ^ so "docs.google.com" doesn't also allow
      // "docs.google.com.evil.net".
      return '||' + prefix + '^';
    }
    // Host + path prefix: urlFilter is a prefix/substring match by default,
    // so "||youtube.com/watch?v=abc" matches ".../watch?v=abc&t=42s" too.
    return '||' + prefix;
  }

  /**
   * JS mirror of the DNR rules: should this URL be redirected to the blocked page?
   * Returns the matching blocked domain, or null.
   *
   * The service worker uses this for things DNR can't see: tabs that were
   * already open when a session started, and in-page (pushState) navigations on
   * single-page apps like YouTube, which never issue a new main_frame request.
   * The tests check that this agrees with the generated urlFilter rules.
   */
  function matchBlocked(rawUrl, blocklist, allowlist) {
    let url;
    try {
      url = new URL(rawUrl);
    } catch (_) {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname.replace(/\.$/, '');
    const blocked = blocklist.find((d) => hostMatches(host, d));
    if (!blocked) return null;

    const tail = url.pathname + url.search;
    for (const prefix of allowlist) {
      const slash = prefix.indexOf('/');
      const pHost = slash === -1 ? prefix : prefix.slice(0, slash);
      const pPath = slash === -1 ? '' : prefix.slice(slash);
      if (!hostMatches(host, pHost)) continue;
      // Case-insensitive, matching DNR's default (isUrlFilterCaseSensitive: false).
      if (!pPath || tail.toLowerCase().startsWith(pPath.toLowerCase())) return null;
    }
    return blocked;
  }

  const api = {
    DEFAULT_BLOCKLIST,
    BLOCKED_PAGE,
    PRIORITY_ALLOW,
    PRIORITY_BLOCK,
    normalizeDomain,
    normalizeAllowPrefix,
    hostMatches,
    coveredBy,
    buildRules,
    allowFilter,
    matchBlocked,
  };

  root.FBDomains = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
