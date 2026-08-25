/**
 * messaging.js — typed message envelopes (design §8.4, plus the additions from
 * review items 2 and 3: CLAIM_SEND_SLOT / RELEASE_SEND_SLOT / STATUS_UPDATE /
 * INJECT_MAIN_WORLD).
 */
(function (root, factory) {
  const api = factory(root.TAS && root.TAS.env);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { msg: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function (env) {
  const TYPES = {
    // background -> content / popup / options
    STATE_CHANGED: 'STATE_CHANGED',
    STATUS_UPDATE: 'STATUS_UPDATE', // frame -> bg -> top frame (indicator relay)
    // popup/options -> content
    MANUAL_SEND: 'MANUAL_SEND',
    TEST_SELECTORS: 'TEST_SELECTORS',
    GET_STATUS: 'GET_STATUS',
    CANCEL_ARMED: 'CANCEL_ARMED',
    // content -> background
    LOG_EVENT: 'LOG_EVENT',
    CLAIM_SEND_SLOT: 'CLAIM_SEND_SLOT',
    RELEASE_SEND_SLOT: 'RELEASE_SEND_SLOT',
    INJECT_MAIN_WORLD: 'INJECT_MAIN_WORLD',
    REPORT_ERROR: 'REPORT_ERROR',
    // popup/command -> background
    TOGGLE_ENABLED: 'TOGGLE_ENABLED',
    GET_SNAPSHOT: 'GET_SNAPSHOT',
    CLEAR_LOG: 'CLEAR_LOG',
    RESET_ERRORS: 'RESET_ERRORS'
  };

  function envelope(type, payload) {
    return { __tas: 1, type, payload: payload || {} };
  }

  /** Send to the background. Resolves to null when the context is gone. */
  async function toBackground(type, payload) {
    if (!env || !env.isAlive()) return null;
    try {
      return await env.ext.runtime.sendMessage(envelope(type, payload));
    } catch (err) {
      if (env.isContextInvalidated(err)) return null;
      throw err;
    }
  }

  /** Send to one tab (optionally one frame). Null-safe per design §8.4. */
  async function toTab(tabId, type, payload, frameId) {
    if (!env || !env.isAlive()) return null;
    try {
      const opts = typeof frameId === 'number' ? { frameId } : undefined;
      return await env.ext.tabs.sendMessage(tabId, envelope(type, payload), opts);
    } catch (err) {
      if (env.isContextInvalidated(err)) return null; // tab has no content script
      throw err;
    }
  }

  /** Broadcast to every extension page (popup/options). Never throws. */
  async function broadcast(type, payload) {
    if (!env || !env.isAlive()) return;
    try {
      await env.ext.runtime.sendMessage(envelope(type, payload));
    } catch (_) {
      /* no listener open — expected */
    }
  }

  function isEnvelope(m) {
    return !!m && m.__tas === 1 && typeof m.type === 'string';
  }

  return { TYPES, envelope, toBackground, toTab, broadcast, isEnvelope };
});
