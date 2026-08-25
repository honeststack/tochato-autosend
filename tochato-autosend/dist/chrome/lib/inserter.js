/**
 * inserter.js — framework-safe text insertion (design section 9.4, corrected
 * per review item 4).
 *
 * Ordering matters and the original spec had it backwards for contenteditable:
 * a synthetic `beforeinput` is isTrusted:false, so the browser performs NO
 * default action and no text is inserted. The strategies that actually work,
 * best first:
 *
 *   1. execCommand('insertText')  — deprecated, but the only thing that drives
 *      Lexical / Slate / ProseMirror / Quill through their own input pipeline.
 *   2. synthetic paste ClipboardEvent with a DataTransfer — second-best for
 *      rich editors that handle paste explicitly.
 *   3. direct DOM mutation (Range/Selection or value setter) + input event —
 *      correct for plain inputs, corrupts the internal model of rich editors.
 *
 * Every strategy is verified by reading the value back (section 9.4), and the
 * caller may escalate to a MAIN-world injection if all of them fail.
 */
(function (root, factory) {
  const api = factory(root.TAS && root.TAS.selectors);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { inserter: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function (selectors) {
  /** Read the current text of any supported control. */
  function readValue(el) {
    if (!el) return '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return el.value || '';
    return el.textContent || '';
  }

  function isEmpty(el) {
    return readValue(el).trim().length === 0;
  }

  function focusAndSelectAll(el) {
    try {
      el.focus({ preventScroll: true });
    } catch (_) {
      el.focus();
    }
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      try {
        el.setSelectionRange(0, (el.value || '').length);
      } catch (_) { /* number/email inputs refuse — harmless */ }
      return;
    }
    const range = doc.createRange();
    range.selectNodeContents(el);
    const sel = view.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /**
   * Native value setter + input/change events.
   *
   * Note on the well-known "bypass React's value tracker" framing: that trick
   * is written for MAIN-world page scripts. A content script runs in an
   * isolated world where React's own-property override on the node is not
   * visible anyway, so `el.value = x` already reaches the native setter. We go
   * through the prototype descriptor regardless, because it is also correct in
   * the MAIN world — the same file is injected there as a fallback.
   */
  function setNativeValue(el, value) {
    const view = el.ownerDocument.defaultView;
    const proto =
      el.tagName === 'TEXTAREA'
        ? view.HTMLTextAreaElement.prototype
        : view.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new view.Event('input', { bubbles: true }));
    el.dispatchEvent(new view.Event('change', { bubbles: true }));
  }

  // ------------------------------------------------------------- strategies

  function tryExecCommand(el, text) {
    const doc = el.ownerDocument;
    focusAndSelectAll(el);
    let ok = false;
    try {
      // insertText replaces the selection, so the select-all above clears any
      // leftover content atomically — no keystroke simulation, no premature
      // Enter (section 9.4, "insert the whole string atomically").
      ok = doc.execCommand('insertText', false, text);
    } catch (_) {
      ok = false;
    }
    return ok;
  }

  function tryPasteEvent(el, text) {
    const view = el.ownerDocument.defaultView;
    if (typeof view.DataTransfer !== 'function' || typeof view.ClipboardEvent !== 'function') {
      return false;
    }
    focusAndSelectAll(el);
    const dt = new view.DataTransfer();
    dt.setData('text/plain', text);
    const evt = new view.ClipboardEvent('paste', {
      clipboardData: dt,
      bubbles: true,
      cancelable: true
    });
    el.dispatchEvent(evt);
    return true; // effect is verified by the caller
  }

  function tryDirectMutation(el, text) {
    const view = el.ownerDocument.defaultView;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      setNativeValue(el, text);
      return true;
    }
    focusAndSelectAll(el);
    const sel = view.getSelection();
    if (sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      // Preserve line breaks without innerHTML (section 15: never innerHTML).
      const frag = el.ownerDocument.createDocumentFragment();
      const lines = String(text).split('\n');
      lines.forEach((line, i) => {
        if (i > 0) frag.appendChild(el.ownerDocument.createElement('br'));
        frag.appendChild(el.ownerDocument.createTextNode(line));
      });
      range.insertNode(frag);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      el.textContent = text;
    }
    el.dispatchEvent(new view.InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    return true;
  }

  /** Did the control end up holding what we asked for? (section 9.4 read-back) */
  function verifyInserted(el, text) {
    const got = readValue(el).replace(/\r\n/g, '\n').trim();
    const want = String(text).replace(/\r\n/g, '\n').trim();
    if (got === want) return true;
    // Rich editors normalise whitespace and may drop a trailing newline.
    return got.replace(/\s+/g, ' ') === want.replace(/\s+/g, ' ');
  }

  /**
   * Insert `text` into `el`, trying strategies in order until read-back
   * confirms. Returns { ok, strategy, value, tried[] }.
   */
  function insert(el, text) {
    if (!el) return { ok: false, strategy: null, tried: [], error: 'no-input' };
    const kind = selectors ? selectors.controlKind(el) : (el.tagName === 'TEXTAREA' ? 'textarea' : el.tagName === 'INPUT' ? 'input' : 'contenteditable');

    // Plain form controls: the value setter is exact and cheap, so lead with it.
    // Rich editors: execCommand first, because value setting does not exist and
    // DOM mutation desynchronises their model.
    const order =
      kind === 'contenteditable'
        ? [['execCommand', tryExecCommand], ['paste', tryPasteEvent], ['mutate', tryDirectMutation]]
        : [['mutate', tryDirectMutation], ['execCommand', tryExecCommand], ['paste', tryPasteEvent]];

    const tried = [];
    for (const [name, fn] of order) {
      let ran = false;
      try {
        ran = fn(el, text);
      } catch (err) {
        tried.push({ strategy: name, ok: false, error: String(err && err.message) });
        continue;
      }
      const ok = ran && verifyInserted(el, text);
      tried.push({ strategy: name, ok });
      if (ok) return { ok: true, strategy: name, value: readValue(el), tried };
    }
    return { ok: false, strategy: null, value: readValue(el), tried, error: 'insert-rejected' };
  }

  /** Clear a control (used when a send is cancelled after a manual overwrite). */
  function clear(el) {
    return insert(el, '');
  }

  return {
    readValue, isEmpty, focusAndSelectAll, setNativeValue,
    tryExecCommand, tryPasteEvent, tryDirectMutation,
    verifyInserted, insert, clear
  };
});
