/**
 * selectors.js — selector resolution (design section 9.2), heuristics (9.3),
 * origin match-pattern testing, and the "test on active tab" support (FR-18).
 *
 * Everything here re-resolves lazily at event time; nothing caches an element
 * reference across events (section 9.8 — the app is an SPA and remounts nodes).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { selectors: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const SEND_LABEL_RE = /send|submit|reply|post|→|➤|►|paper.?plane/i;

  /**
   * querySelectorAll that never throws on a user-supplied selector
   * (non-functional requirement, section 15: "sanitize any user-provided
   * selector ... invalid selectors reported, not thrown").
   */
  function safeQueryAll(scope, selector) {
    if (!selector || typeof selector !== 'string' || !selector.trim()) {
      return { ok: true, nodes: [], used: false };
    }
    try {
      return { ok: true, nodes: Array.from(scope.querySelectorAll(selector)), used: true };
    } catch (err) {
      return { ok: false, nodes: [], used: true, error: String(err && err.message) };
    }
  }

  function safeQuery(scope, selector) {
    const r = safeQueryAll(scope, selector);
    return Object.assign({}, r, { node: r.nodes[0] || null });
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return false;
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (view && view.getComputedStyle) {
      const cs = view.getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
    }
    return true;
  }

  /** Is this node a plausible chat input? (section 9.3 heuristic) */
  function looksLikeChatInput(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return isVisible(el);
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['text', 'search', ''].indexOf(type) < 0) return false;
      return isVisible(el);
    }
    const editable =
      el.isContentEditable ||
      el.getAttribute('contenteditable') === 'true' ||
      el.getAttribute('contenteditable') === 'plaintext-only' ||
      el.getAttribute('role') === 'textbox';
    return editable ? isVisible(el) : false;
  }

  function controlKind(el) {
    if (!el) return null;
    if (el.tagName === 'TEXTAREA') return 'textarea';
    if (el.tagName === 'INPUT') return 'input';
    return 'contenteditable';
  }

  /**
   * Resolve the chat input, in the priority order of section 9.2:
   *   1. user-configured selector  2. discovery default  3. heuristic
   * `hint` is the event target / activeElement when we have one.
   */
  function resolveInput(doc, settings, hint) {
    const configured = safeQuery(doc, settings.selectors.input);
    if (configured.used && !configured.ok) {
      return { el: null, via: 'configured', error: configured.error };
    }
    if (configured.node) {
      // Prefer the configured node the user is actually in, if several match.
      if (hint && configured.nodes.indexOf(hint) >= 0) {
        return { el: hint, via: 'configured' };
      }
      const visible = configured.nodes.find(isVisible);
      return { el: visible || configured.node, via: 'configured' };
    }

    if (hint && looksLikeChatInput(hint)) return { el: hint, via: 'hint' };

    const active = doc.activeElement;
    if (active && looksLikeChatInput(active)) return { el: active, via: 'active' };

    // E13: several inputs may exist (group + DM). With no focus signal we take
    // the last visible candidate in document order — chat composers sit at the
    // bottom of the tree far more often than not.
    const candidates = Array.from(
      doc.querySelectorAll('textarea, input, [contenteditable], [role="textbox"]')
    ).filter(looksLikeChatInput);
    if (candidates.length === 0) return { el: null, via: 'none' };
    return { el: candidates[candidates.length - 1], via: 'heuristic', ambiguous: candidates.length > 1 };
  }

  function labelOf(el) {
    return [
      el.getAttribute && el.getAttribute('aria-label'),
      el.getAttribute && el.getAttribute('title'),
      el.getAttribute && el.getAttribute('data-testid'),
      el.textContent
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 200);
  }

  /**
   * Resolve the send control. Searches outward from the input's container so a
   * page-wide "Submit" button elsewhere can't win (section 9.3).
   */
  function resolveSendButton(doc, settings, inputEl) {
    const configured = safeQuery(doc, settings.selectors.sendButton);
    if (configured.used && !configured.ok) {
      return { el: null, via: 'configured', error: configured.error };
    }
    if (configured.node) {
      const visible = configured.nodes.find(isVisible);
      return { el: visible || configured.node, via: 'configured' };
    }
    if (!inputEl) return { el: null, via: 'none' };

    const scopes = [];
    if (inputEl.form) scopes.push(inputEl.form);
    let node = inputEl.parentElement;
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      scopes.push(node);
    }
    scopes.push(doc);

    for (const scope of scopes) {
      const buttons = Array.from(
        scope.querySelectorAll('button, [role="button"], input[type="submit"]')
      ).filter(isVisible);
      const labelled = buttons.find((b) => SEND_LABEL_RE.test(labelOf(b)));
      if (labelled) return { el: labelled, via: 'label' };
      const submit = buttons.find(
        (b) => b.type === 'submit' || b.getAttribute('type') === 'submit'
      );
      if (submit) return { el: submit, via: 'submit' };
    }
    return { el: null, via: 'none' };
  }

  // ------------------------------------------------------- origin matching

  /**
   * Match-pattern test (FR-10). Supports the subset the options page accepts:
   * scheme://host/path with * wildcards, plus *://.
   */
  function originMatches(patterns, url) {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      return false;
    }
    return (patterns || []).some((pattern) => {
      const m = /^(\*|https?):\/\/([^/]+)(\/.*)?$/.exec(String(pattern).trim());
      if (!m) return false;
      const [, scheme, host, path] = m;
      if (scheme !== '*' && scheme + ':' !== u.protocol) return false;
      if (host === '*') return true;
      if (host.startsWith('*.')) {
        const base = host.slice(2).toLowerCase();
        const h = u.hostname.toLowerCase();
        if (h !== base && !h.endsWith('.' + base)) return false;
      } else if (host.toLowerCase() !== u.hostname.toLowerCase()) {
        return false;
      }
      if (!path || path === '/*') return true;
      const rx = new RegExp(
        '^' + path.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
      );
      return rx.test(u.pathname + u.search);
    });
  }

  function validatePattern(pattern) {
    return /^(\*|https?):\/\/(\*|\*\.[^/*]+|[^/*]+)(\/.*)?$/.test(String(pattern).trim());
  }

  return {
    SEND_LABEL_RE, safeQuery, safeQueryAll, isVisible, looksLikeChatInput,
    controlKind, resolveInput, resolveSendButton, labelOf,
    originMatches, validatePattern
  };
});
