/*
 * Cross-browser namespace shim.
 *
 * Safari exposes `browser` (promise-based) and also aliases `chrome`.
 * Chrome/Edge expose `chrome`, whose MV3 APIs return promises when no callback
 * is passed. We always call APIs without callbacks and `await` them, so either
 * object works. Prefer `browser` when it exists (Safari), else `chrome`.
 */
(function (root) {
  root.ext = root.browser && root.browser.runtime ? root.browser : root.chrome;
})(typeof globalThis !== 'undefined' ? globalThis : self);
