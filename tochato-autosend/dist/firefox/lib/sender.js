/**
 * sender.js — triggering the site's send action (design section 9.5) and
 * best-effort verification (section 9.7).
 */
(function (root, factory) {
  const api = factory(root.TAS && root.TAS.inserter, root.TAS && root.TAS.selectors);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { sender: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function (inserter, selectors) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * A full pointer+mouse sequence, not a bare .click(). Many frameworks bind
   * pointerdown/mousedown rather than click, and some intercept click() itself
   * (section 9.5: "prefer a real click if .click() is intercepted").
   */
  function clickLikeAUser(el) {
    const view = el.ownerDocument.defaultView;
    const rect = el.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      view,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2),
      button: 0
    };
    const pointer = Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, base);
    try {
      if (typeof view.PointerEvent === 'function') {
        el.dispatchEvent(new view.PointerEvent('pointerdown', pointer));
      }
      el.dispatchEvent(new view.MouseEvent('mousedown', base));
      if (typeof view.PointerEvent === 'function') {
        el.dispatchEvent(new view.PointerEvent('pointerup', pointer));
      }
      el.dispatchEvent(new view.MouseEvent('mouseup', base));
      el.dispatchEvent(new view.MouseEvent('click', base));
    } catch (_) {
      /* fall through to the native path below */
    }
    // Native click too: harmless if the synthetic sequence already worked
    // (the guards make a double-send impossible), decisive if it did not.
    try {
      el.click();
    } catch (_) {}
    return true;
  }

  /**
   * Enter-to-send. `keypress` is included for older handlers but React 17+
   * does not listen for it, so it is belt-and-braces, not coverage.
   * shiftKey is never set: on sites where Shift+Enter means newline, setting it
   * would insert a line break instead of sending (section 9.5).
   */
  function pressEnter(el) {
    const view = el.ownerDocument.defaultView;
    const init = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      charCode: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
      view
    };
    try {
      el.focus({ preventScroll: true });
    } catch (_) {}
    const down = new view.KeyboardEvent('keydown', init);
    el.dispatchEvent(down);
    el.dispatchEvent(new view.KeyboardEvent('keypress', init));
    el.dispatchEvent(new view.KeyboardEvent('keyup', init));
    return true;
  }

  /**
   * Did the message actually go out? (section 9.7)
   * Signals, in order of confidence:
   *   - the input cleared (composer reset is the near-universal success tell)
   *   - the text appears somewhere in the document outside the input
   *   - the send button became disabled / busy
   * Anything else is "unconfirmed", which is not a hard failure.
   */
  async function verifySent(ctx, text, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const wanted = String(text).trim();
    while (Date.now() < deadline) {
      const el = ctx.getInput();
      if (!el) return { ok: true, via: 'input-gone' };
      if (inserter.readValue(el).trim().length === 0) return { ok: true, via: 'input-cleared' };
      const btn = ctx.getSendButton && ctx.getSendButton();
      if (btn && (btn.disabled || btn.getAttribute('aria-busy') === 'true')) {
        return { ok: true, via: 'button-busy' };
      }
      if (wanted && ctx.textAppearedOutsideInput && ctx.textAppearedOutsideInput(wanted)) {
        return { ok: true, via: 'echoed' };
      }
      await sleep(100);
    }
    const el = ctx.getInput();
    const stillThere = el ? inserter.readValue(el).trim() === wanted : false;
    // Only a still-populated input is a strong failure signal (section 9.7);
    // that is the case that feeds FR-24's consecutive-error counter.
    return { ok: false, via: stillThere ? 'text-remains' : 'unconfirmed', hard: stillThere };
  }

  /**
   * Fire the send using the configured method (FR-17).
   * Returns { ok, method, verified } — `ok` means we fired something.
   */
  async function send(ctx, settings, text) {
    const input = ctx.getInput();
    if (!input) return { ok: false, method: null, error: 'no-input' };

    const method = settings.send.method;
    const button = method === 'enter' ? null : ctx.getSendButton();
    const attempts = [];

    if ((method === 'button' || method === 'auto') && button) {
      clickLikeAUser(button);
      attempts.push('button');
      const verified = await verifySent(ctx, text, settings.timing.verifyTimeoutMs);
      if (verified.ok) return { ok: true, method: 'button', verified, attempts };
      // E5/E6: auto falls through to Enter; explicit "button only" does not.
      if (method === 'button') return { ok: true, method: 'button', verified, attempts };
    } else if (method === 'button' && !button) {
      return { ok: false, method: 'button', error: 'no-send-button', attempts };
    }

    const stillHasText = inserter.readValue(ctx.getInput() || input).trim().length > 0;
    if (!stillHasText && attempts.length > 0) {
      return { ok: true, method: attempts[attempts.length - 1], verified: { ok: true, via: 'input-cleared' }, attempts };
    }

    pressEnter(ctx.getInput() || input);
    attempts.push('enter');
    const verified = await verifySent(ctx, text, settings.timing.verifyTimeoutMs);
    return { ok: true, method: 'enter', verified, attempts };
  }

  return { clickLikeAUser, pressEnter, verifySent, send };
});
