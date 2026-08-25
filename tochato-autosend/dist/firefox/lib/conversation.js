/**
 * conversation.js — conversation identity (design section 9.6) and the
 * per-conversation de-duplication set behind FR-12.
 *
 * Review item 1 promotes this module from "de-dup helper" to "primary trigger":
 * a conversation-key change is what arms a send, not a focus event.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { conversation: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const SYSTEM_MESSAGE_RE =
    /(you(?:'re| are)? now (?:chatting|talking|connected))|(connected to)|(stranger has connected)|(say hi)|(new (?:match|partner|chat))/i;

  const HEADER_HINTS = [
    '[data-testid*="partner" i]',
    '[data-testid*="room" i]',
    '[class*="partner" i]',
    '[class*="stranger" i]',
    '[class*="roomTitle" i]',
    '[class*="chat-header" i]',
    'header h1',
    'header h2'
  ];

  const DONE_KEYS_MAX = 50;
  const NODE_TOKEN_ATTR = 'data-tas-conv';

  function hash(str) {
    // FNV-1a, 32-bit. Only needs to be stable and short, not cryptographic.
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(36);
  }

  function normalizeUrl(href) {
    let u;
    try {
      u = new URL(href);
    } catch (_) {
      return String(href || '');
    }
    // Strip cache-busting/analytics noise that would otherwise read as a new
    // conversation on every render.
    const params = new URLSearchParams(u.search);
    for (const k of Array.from(params.keys())) {
      if (/^(utm_|_|t|ts|cb|v)$/i.test(k) || /^utm_/i.test(k)) params.delete(k);
    }
    return u.pathname + (params.toString() ? '?' + params.toString() : '') + u.hash;
  }

  function headerText(doc, customSelector) {
    const sels = customSelector ? [customSelector].concat(HEADER_HINTS) : HEADER_HINTS;
    for (const sel of sels) {
      let node = null;
      try {
        node = doc.querySelector(sel);
      } catch (_) {
        continue;
      }
      const text = node && node.textContent ? node.textContent.trim() : '';
      if (text) return text.slice(0, 120);
    }
    return '';
  }

  /**
   * Pure key computation. `ctx` supplies whatever the strategy needs so this is
   * unit-testable without a DOM.
   */
  function computeKey(strategy, ctx) {
    switch (strategy) {
      case 'url':
        return 'u:' + hash(normalizeUrl(ctx.href || ''));
      case 'header': {
        const t = ctx.headerText || '';
        return t ? 'h:' + hash(t) : '';
      }
      case 'system':
        return 's:' + String(ctx.systemCounter || 0);
      case 'node':
        return ctx.nodeToken ? 'n:' + ctx.nodeToken : '';
      case 'custom': {
        const t = ctx.customText || '';
        return t ? 'c:' + hash(t) : '';
      }
      default:
        return '';
    }
  }

  /** FR-12 bookkeeping: which conversations have already had their one send. */
  function createDoneSet() {
    const order = [];
    const set = new Set();
    return {
      has: (k) => set.has(k),
      add(k) {
        if (!k || set.has(k)) return;
        set.add(k);
        order.push(k);
        while (order.length > DONE_KEYS_MAX) set.delete(order.shift());
      },
      clear() {
        set.clear();
        order.length = 0;
      },
      get size() {
        return set.size;
      },
      toArray: () => order.slice()
    };
  }

  /**
   * Live tracker. Observes the document only for conversation-identity changes
   * and never polls for the input (section 9.8).
   */
  function createTracker(options) {
    const doc = options.doc;
    const win = options.win || (doc && doc.defaultView);
    let settings = options.settings;
    const onChange = options.onChange || function () {};

    let systemCounter = 0;
    let nodeSeq = 0;
    let current = '';
    let observer = null;
    let urlPoll = null;
    let lastHref = win ? win.location.href : '';
    const done = createDoneSet();

    function tokenForInput() {
      const el = options.getInput && options.getInput();
      if (!el) return '';
      let token = el.getAttribute(NODE_TOKEN_ATTR);
      if (!token) {
        token = String(++nodeSeq);
        // An attribute, not an expando: attributes are real DOM state and are
        // therefore visible from both the isolated and the main world.
        el.setAttribute(NODE_TOKEN_ATTR, token);
      }
      return token;
    }

    function key() {
      const strategy = settings.selectors.conversationKeyStrategy;
      return computeKey(strategy, {
        href: win ? win.location.href : '',
        headerText: strategy === 'header' ? headerText(doc, settings.selectors.conversationKey) : '',
        customText:
          strategy === 'custom'
            ? headerText(doc, settings.selectors.conversationKey)
            : '',
        systemCounter,
        nodeToken: strategy === 'node' ? tokenForInput() : ''
      });
    }

    function reevaluate(reason) {
      const next = key();
      if (next && next !== current) {
        const previous = current;
        current = next;
        onChange({ key: next, previous, reason });
      }
      return current;
    }

    function handleMutations(records) {
      let sawSystemMessage = false;
      for (const rec of records) {
        for (const node of rec.addedNodes || []) {
          if (!node || node.nodeType !== 1) continue;
          const text = (node.textContent || '').slice(0, 300);
          if (SYSTEM_MESSAGE_RE.test(text)) {
            sawSystemMessage = true;
            break;
          }
        }
        if (sawSystemMessage) break;
      }
      if (sawSystemMessage) systemCounter++;
      if (sawSystemMessage || settings.selectors.conversationKeyStrategy !== 'system') {
        reevaluate(sawSystemMessage ? 'system-message' : 'mutation');
      }
    }

    function start() {
      if (observer || !doc) return;
      observer = new win.MutationObserver(handleMutations);
      observer.observe(doc.documentElement || doc, { childList: true, subtree: true });
      // SPA route changes do not always emit popstate; a 1s href check is far
      // cheaper than observing for the input, and only runs on target sites.
      urlPoll = win.setInterval(() => {
        if (win.location.href !== lastHref) {
          lastHref = win.location.href;
          reevaluate('url-change');
        }
      }, 1000);
      current = key();
    }

    function stop() {
      if (observer) observer.disconnect();
      observer = null;
      if (urlPoll) win.clearInterval(urlPoll);
      urlPoll = null;
    }

    return {
      start,
      stop,
      key,
      reevaluate,
      current: () => current,
      done,
      updateSettings(next) {
        settings = next;
        current = key();
      },
      _debug: () => ({ systemCounter, current })
    };
  }

  /**
   * "Has the other person said anything yet?" — the guard that turns an
   * unsolicited opener into a quick reply. Requires a configured selector; we
   * refuse to guess, because guessing wrong here means sending when the user
   * asked us not to.
   */
  function hasInboundMessage(doc, settings) {
    const sel = settings.selectors.inboundMessage;
    if (!sel || !sel.trim()) return { ok: false, reason: 'unconfigured' };
    try {
      return { ok: doc.querySelectorAll(sel).length > 0, reason: 'checked' };
    } catch (err) {
      return { ok: false, reason: 'invalid-selector' };
    }
  }

  return {
    SYSTEM_MESSAGE_RE, HEADER_HINTS, DONE_KEYS_MAX, NODE_TOKEN_ATTR,
    hash, normalizeUrl, headerText, computeKey, createDoneSet, createTracker,
    hasInboundMessage
  };
});
