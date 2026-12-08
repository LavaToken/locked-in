/*
 * A small reference implementation of declarativeNetRequest urlFilter matching,
 * written from Chrome's documented syntax, used to check our generated rules
 * without a browser:
 *
 *   ||  (at start)  domain anchor: start of the host or of any subdomain label
 *   |   (at start)  start of URL;  | (at end) end of URL
 *   *               any characters
 *   ^               separator: any char except letters, digits, _ - . %  — or end of URL
 *   otherwise       substring match, case-insensitive (DNR default since Chrome 118)
 *
 * Plus "highest priority wins; at equal priority allow beats redirect".
 */
'use strict';

function urlFilterToRegExp(filter) {
  let prefix = '';
  let body = filter;
  if (body.startsWith('||')) {
    // scheme://[optional userinfo@][any.subdomain.labels.]
    prefix = '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^/?#@]*@)?(?:[^/?#]*\\.)?';
    body = body.slice(2);
  } else if (body.startsWith('|')) {
    prefix = '^';
    body = body.slice(1);
  }
  let suffix = '';
  if (body.endsWith('|')) {
    suffix = '$';
    body = body.slice(0, -1);
  }
  const re = body
    .split('')
    .map((ch) => {
      if (ch === '*') return '.*';
      if (ch === '^') return '(?:[^a-zA-Z0-9_.%-]|$)';
      return ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    })
    .join('');
  return new RegExp(prefix + re + suffix, 'i');
}

/** Returns the winning rule for a top-level navigation to `url`, or null. */
function evaluate(rules, url) {
  // DNR matches against the canonicalized URL; URL() approximates that.
  const href = new URL(url).href;
  const matching = rules.filter(
    (r) => r.condition.resourceTypes.includes('main_frame') && urlFilterToRegExp(r.condition.urlFilter).test(href)
  );
  if (!matching.length) return null;
  const rank = { allow: 3, allowAllRequests: 3, block: 2, upgradeScheme: 1, redirect: 1 };
  matching.sort((a, b) => b.priority - a.priority || rank[b.action.type] - rank[a.action.type]);
  return matching[0];
}

module.exports = { urlFilterToRegExp, evaluate };
