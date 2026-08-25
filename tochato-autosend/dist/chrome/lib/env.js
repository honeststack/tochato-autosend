/**
 * env.js — cross-browser extension API shim + small shared helpers.
 *
 * We deliberately do NOT depend on webextension-polyfill: the design targets
 * Chromium >= 111 and Firefox >= 121, and both expose promise-returning
 * storage/runtime/tabs APIs natively. A ~20 line shim keeps the bundle
 * dependency-free (and keeps AMO source review trivial).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { env: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const g = typeof globalThis !== 'undefined' ? globalThis : self;
  const ext =
    g.browser && g.browser.runtime && g.browser.runtime.id ? g.browser : g.chrome;

  /**
   * True while this script can still talk to the extension. After an extension
   * reload/update, content scripts in already-open tabs are orphaned and every
   * chrome.* call throws "Extension context invalidated" (review item 9).
   */
  function isAlive() {
    try {
      return !!(ext && ext.runtime && ext.runtime.id);
    } catch (_) {
      return false;
    }
  }

  /** Swallow orphaned-context errors; rethrow everything else. */
  function isContextInvalidated(err) {
    return !!err && /Extension context invalidated|Receiving end does not exist|message port closed/i.test(
      String(err && err.message ? err.message : err)
    );
  }

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  /** Serialize async work so read-modify-write sequences cannot interleave. */
  function createLock() {
    let tail = Promise.resolve();
    return function withLock(fn) {
      const run = tail.then(fn, fn);
      tail = run.then(() => {}, () => {});
      return run;
    };
  }

  function todayKey(now) {
    const d = new Date(now);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  return { ext, isAlive, isContextInvalidated, clamp, createLock, todayKey, sleep };
});
