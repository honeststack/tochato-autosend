/**
 * content.js — detection, insertion, sending, indicator, per-frame flow.
 *
 * Frame model (review item 2): this script runs in every frame (`all_frames`),
 * because the chat UI may live in an iframe. To avoid N racing copies:
 *   - only the TOP frame renders the indicator; other frames relay status
 *     through the background;
 *   - a send is serialised by the background's CLAIM_SEND_SLOT, so even if two
 *     frames both believe they own a chat input, exactly one can send.
 */
(function () {
  const TAS = globalThis.TAS || {};
  const { env, msg, storage, selectors, inserter, sender, conversation, stateMachine, indicator } = TAS;
  const S = stateMachine.S;

  const isTop = (() => {
    try {
      return window.top === window;
    } catch (_) {
      return false;
    }
  })();

  let settings = storage.clone(storage.DEFAULTS);
  let ui = null;
  let tracker = null;
  let machine = null;
  let findInputTimer = null;
  let cancelArmed = null; // set while ARMED
  let sequentialIndex = 0;
  let torndown = false;

  // -------------------------------------------------------------- lifecycle

  function teardown(reason) {
    if (torndown) return;
    torndown = true;
    try { if (tracker) tracker.stop(); } catch (_) {}
    try { if (ui) ui.destroy(); } catch (_) {}
    if (findInputTimer) clearInterval(findInputTimer);
    ui = null;
    tracker = null;
    // eslint-disable-next-line no-console
    if (reason) console.info('[Tochato Auto-Message] stopped:', reason);
  }

  /** Every extension call funnels through here so an orphaned context is fatal-free. */
  async function callBackground(type, payload) {
    if (torndown) return null;
    if (!env.isAlive()) {
      teardown('extension reloaded — refresh this page to re-enable');
      return null;
    }
    try {
      return await msg.toBackground(type, payload);
    } catch (err) {
      if (env.isContextInvalidated(err)) {
        teardown('extension context invalidated');
        return null;
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- status

  function statusView(state, detail, extra) {
    return Object.assign(
      {
        // A manual send is permitted while auto-send is off, so a running flow
        // must show its real state rather than a flat "Off".
        state:
          settings.enabled || (machine && machine.isBusy())
            ? stateMachine.INDICATOR_TEXT[state] || state
            : 'Off',
        rawState: state,
        detail: detail || '',
        cancellable: false
      },
      extra || {}
    );
  }

  let lastView = statusView(S.IDLE, '');

  function setStatus(state, detail, extra) {
    lastView = statusView(state, detail, extra);
    if (isTop && ui) {
      ui.render(lastView);
    } else if (!isTop) {
      // Relay up: the top frame owns the only badge.
      callBackground(msg.TYPES.STATUS_UPDATE, lastView);
    }
  }

  function log(state, detail) {
    callBackground(msg.TYPES.LOG_EVENT, { ts: Date.now(), state, detail: detail || '' });
  }

  // ------------------------------------------------------- element resolution

  function currentInput(hint) {
    const r = selectors.resolveInput(document, settings, hint);
    return r.el;
  }

  function currentSendButton(inputEl) {
    const r = selectors.resolveSendButton(document, settings, inputEl || currentInput());
    return r.el;
  }

  function frameHasChatInput() {
    return !!currentInput(null);
  }

  function textAppearedOutsideInput(text) {
    const input = currentInput();
    const needle = text.trim().slice(0, 80);
    if (!needle) return false;
    const body = document.body;
    if (!body) return false;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (input && input.contains(node)) continue;
      if (node.nodeValue && node.nodeValue.indexOf(needle) >= 0) return true;
    }
    return false;
  }

  // ------------------------------------------------------------- the flow

  function armedCountdown(ms) {
    return new Promise((resolve) => {
      if (ms <= 0) {
        // FR-14 documents the trade-off: delay 0 means no cancel window.
        resolve(null);
        return;
      }
      const started = Date.now();
      let announced = false;
      let settled = false;

      const finish = (reason) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        document.removeEventListener('keydown', onEsc, true);
        cancelArmed = null;
        resolve(reason);
      };

      const onEsc = (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        finish('escape');
      };
      document.addEventListener('keydown', onEsc, true);
      cancelArmed = finish;

      const paint = () => {
        const remaining = Math.max(0, ms - (Date.now() - started));
        setStatus(S.ARMED, '', {
          countdown: Math.ceil(remaining / 1000),
          cancellable: true,
          announceArm: !announced
        });
        announced = true;
        if (remaining <= 0) finish(null);
      };
      const timer = setInterval(paint, 200);
      paint();
    });
  }

  /** Ask the MAIN world to insert, when the isolated world was rejected. */
  async function mainWorldInsert(el, text) {
    if (!settings.send.allowMainWorldFallback) return { ok: false, error: 'disabled' };
    el.setAttribute('data-tas-target', '1');
    try {
      const injected = await callBackground(msg.TYPES.INJECT_MAIN_WORLD, {});
      if (!injected || !injected.ok) return { ok: false, error: (injected && injected.error) || 'inject-failed' };
      return await new Promise((resolve) => {
        const id = 'mw' + Date.now() + Math.random().toString(36).slice(2, 8);
        const timeout = setTimeout(() => {
          document.removeEventListener('__tas_mw_res', onRes);
          resolve({ ok: false, error: 'main-world-timeout' });
        }, 1500);
        const onRes = (e) => {
          const d = (e && e.detail) || {};
          if (d.id !== id) return;
          clearTimeout(timeout);
          document.removeEventListener('__tas_mw_res', onRes);
          resolve(d);
        };
        document.addEventListener('__tas_mw_res', onRes);
        document.dispatchEvent(new CustomEvent('__tas_mw_req', { detail: { id, text } }));
      });
    } finally {
      el.removeAttribute('data-tas-target');
    }
  }

  /**
   * One run of the send flow. `trigger` is 'conversation' | 'focus' | 'manual'.
   * Everything that can reject the send does so before any DOM is touched.
   */
  async function runFlow(trigger, hintEl) {
    if (torndown) return;
    const manual = trigger === 'manual';

    // Re-entrancy: while a flow is live, later triggers are dropped (section 11).
    if (machine.isBusy()) return;
    if (!machine.to(S.DETECTED, trigger)) return;

    const input = currentInput(hintEl);
    const message = storage.pickMessage(settings, sequentialIndex);
    const conversationKey = tracker ? tracker.current() : '';
    const inbound = conversation.hasInboundMessage(document, settings);

    const localGuards = stateMachine.checkGuards({
      settings,
      manual,
      hasBody: !!message,
      inputPresent: !!input,
      inputEmpty: input ? inserter.isEmpty(input) : false,
      conversationKey,
      conversationDone: tracker ? tracker.done.has(conversationKey) : false,
      hasInbound: inbound.ok,
      inboundReason: inbound.reason,
      // Rate/volume limits are the background's call — it owns the counters.
      now: 0,
      cooldownUntil: 0,
      dailyCount: 0,
      consecutiveAutoSends: 0
    });

    if (!localGuards.pass) {
      machine.to(localGuards.state, localGuards.reason);
      setStatus(localGuards.state, localGuards.reason);
      if (localGuards.reason !== 'disabled') log(localGuards.state, localGuards.reason);
      machine.reset();
      setTimeout(() => setStatus(S.IDLE, ''), 2500);
      return;
    }

    machine.to(S.GUARD_CHECK, 'local-ok');

    // Single serialisation point across every frame and tab (review item 3).
    const claim = await callBackground(msg.TYPES.CLAIM_SEND_SLOT, {
      manual,
      conversationKey,
      trigger
    });
    if (!claim || !claim.granted) {
      const reason = (claim && claim.reason) || 'claim-refused';
      const state = reason === 'cooldown' ? S.COOLDOWN : S.SKIPPED;
      machine.to(state, reason);
      setStatus(state, reason);
      log(state, reason);
      machine.reset();
      setTimeout(() => setStatus(S.IDLE, ''), 2500);
      return;
    }

    const token = claim.token;
    let released = false;
    const release = async (payload) => {
      if (released) return;
      released = true;
      await callBackground(msg.TYPES.RELEASE_SEND_SLOT, Object.assign({ token }, payload));
    };

    try {
      machine.to(S.INSERTING, message.id);
      setStatus(S.INSERTING, '');

      const liveInput = currentInput(hintEl) || input;
      let result = inserter.insert(liveInput, message.text);
      if (!result.ok) {
        const fallback = await mainWorldInsert(liveInput, message.text);
        if (fallback && fallback.ok) {
          result = { ok: true, strategy: 'main-world:' + (fallback.strategy || '?') };
        }
      }
      if (!result.ok) {
        machine.to(S.ERROR, 'insert-failed');
        setStatus(S.ERROR, 'could not type into the chat box');
        log('error', 'insert-failed: ' + (result.error || ''));
        await release({ ok: false, hardFailure: true });
        machine.reset();
        return;
      }

      machine.to(S.ARMED, result.strategy);
      const cancelled = await armedCountdown(settings.timing.preSendDelayMs);
      if (cancelled) {
        machine.to(S.CANCELLED, cancelled);
        setStatus(S.CANCELLED, 'text left in the box');
        log('cancelled', cancelled);
        await release({ ok: false, cancelled: true });
        machine.reset();
        setTimeout(() => setStatus(S.IDLE, ''), 2500);
        return;
      }

      machine.to(S.SENDING, settings.send.method);
      setStatus(S.SENDING, '');

      const ctx = {
        getInput: () => currentInput(hintEl),
        getSendButton: () => currentSendButton(),
        textAppearedOutsideInput
      };
      const sendResult = await sender.send(ctx, settings, message.text);
      const verified = sendResult.verified || { ok: false, via: 'not-run' };

      if (!sendResult.ok) {
        machine.to(S.ERROR, sendResult.error || 'send-failed');
        setStatus(S.ERROR, sendResult.error || 'send failed');
        log('error', 'send-failed: ' + (sendResult.error || ''));
        await release({ ok: false, hardFailure: true });
        machine.reset();
        return;
      }

      // section 9.7: only a still-populated input is a hard failure. Anything
      // else counts as sent-but-unconfirmed and must not trip FR-24.
      const hard = verified.hard === true;
      if (hard) {
        machine.to(S.ERROR, 'unconfirmed');
        setStatus(S.ERROR, 'message still in the box — check send method');
        log('error', 'send-unconfirmed (text remains) via ' + sendResult.method);
        await release({ ok: false, hardFailure: true });
        machine.reset();
        return;
      }

      machine.to(S.SENT, verified.via);
      if (tracker) tracker.done.add(conversationKey);
      sequentialIndex++;
      setStatus(S.SENT, verified.ok ? '' : 'unconfirmed');
      log('sent', `${sendResult.method} · ${verified.via}`);
      await release({ ok: true, confirmed: verified.ok, manual });
      machine.reset();
      setTimeout(() => setStatus(S.IDLE, ''), 3000);
    } catch (err) {
      if (env.isContextInvalidated(err)) {
        teardown('extension context invalidated mid-flow');
        return;
      }
      machine.to(S.ERROR, String(err && err.message));
      setStatus(S.ERROR, 'unexpected error');
      log('error', String(err && err.message));
      await release({ ok: false, hardFailure: true });
      machine.reset();
    }
  }

  // ------------------------------------------------------------- triggers

  let debounceTimer = null;
  function debouncedTrigger(trigger, hintEl) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runFlow(trigger, hintEl);
    }, settings.timing.detectDebounceMs);
  }

  /**
   * FR-4, amended by review item 1. Focus is only a trigger when the user has
   * explicitly chosen 'focus' or 'both' — otherwise clicking the box to type
   * your own reply would fire the canned opener at the worst possible moment.
   */
  function onFocusIn(event) {
    if (!settings.enabled) return;
    const mode = settings.trigger.mode;
    if (mode !== 'focus' && mode !== 'both') return;
    const target = event.target;
    if (!selectors.looksLikeChatInput(target)) return;
    if (settings.trigger.armOnFocusOnlyWhenEmpty && !inserter.isEmpty(target)) return;
    debouncedTrigger('focus', target);
  }

  function onConversationChange(info) {
    if (!settings.enabled) return;
    const mode = settings.trigger.mode;
    if (mode !== 'conversation' && mode !== 'both') return;
    // Give the app a beat to mount the composer for the new conversation.
    setTimeout(() => {
      if (!frameHasChatInput()) return;
      debouncedTrigger('conversation', null);
    }, 300);
  }

  // ---------------------------------------------------------------- wiring

  function ensureTracker() {
    if (tracker) return;
    tracker = conversation.createTracker({
      doc: document,
      win: window,
      settings,
      getInput: () => currentInput(null),
      onChange: onConversationChange
    });
    tracker.start();
    // start() seeds the current key without firing onChange, so a chat that is
    // already open when the script loads would never arm. Treat the first
    // resolved key as an arrival — FR-12 still caps it at one send.
    onConversationChange({ key: tracker.current(), previous: '', reason: 'initial' });
  }

  function startInputWatch() {
    if (frameHasChatInput()) {
      ensureTracker();
      return;
    }
    if (findInputTimer) return;
    // Cheap, slow poll only until this frame proves it hosts a composer; ad and
    // utility iframes therefore cost ~nothing (section 15).
    findInputTimer = setInterval(() => {
      if (torndown) return clearInterval(findInputTimer);
      if (!frameHasChatInput()) return;
      clearInterval(findInputTimer);
      findInputTimer = null;
      ensureTracker();
    }, 3000);
  }

  function applySettings(next) {
    const wasEnabled = settings.enabled;
    settings = next;
    if (tracker) tracker.updateSettings(settings);
    if (isTop && ui) {
      ui.setVisible(settings.indicator.show);
      const input = currentInput(null);
      const button = currentSendButton(input);
      ui.setPosition(settings.indicator.position, [
        input && input.getBoundingClientRect(),
        button && button.getBoundingClientRect()
      ]);
    }
    if (wasEnabled !== settings.enabled) {
      // FR-9: disabling takes effect immediately, including cancelling an
      // armed send that has not fired yet.
      if (!settings.enabled && cancelArmed) cancelArmed('disabled');
      setStatus(S.IDLE, '');
    }
  }

  function handleMessage(message, sender_, sendResponse) {
    if (!msg.isEnvelope(message)) return false;
    switch (message.type) {
      case msg.TYPES.STATE_CHANGED:
        storage.getSettings().then((s) => applySettings(s));
        sendResponse({ ok: true });
        return true;
      case msg.TYPES.STATUS_UPDATE:
        // Only the top frame receives these (relayed from a child frame).
        if (isTop && ui) ui.render(message.payload);
        sendResponse({ ok: true });
        return true;
      case msg.TYPES.MANUAL_SEND:
        if (!frameHasChatInput()) {
          sendResponse({ ok: false, reason: 'no-chat-input-in-frame' });
          return true;
        }
        runFlow('manual', null);
        sendResponse({ ok: true });
        return true;
      case msg.TYPES.CANCEL_ARMED:
        if (cancelArmed) {
          cancelArmed('popup');
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, reason: 'not-armed' });
        }
        return true;
      case msg.TYPES.GET_STATUS:
        sendResponse({
          ok: true,
          isTop,
          hasChatInput: frameHasChatInput(),
          state: machine.state,
          view: lastView,
          conversationKey: tracker ? tracker.current() : ''
        });
        return true;
      default:
        return false;
    }
  }

  /** Called by the background via executeScript for FR-18's selector test. */
  globalThis.__tasTestSelectors = function (payload) {
    const out = { frameUrl: location.href, isTop };
    const probe = (name, selector) => {
      const r = selectors.safeQueryAll(document, selector);
      out[name] = {
        selector: selector || '',
        ok: r.ok,
        error: r.error || null,
        count: r.nodes.length,
        visible: r.nodes.filter(selectors.isVisible).length
      };
      r.nodes.slice(0, 8).forEach((node) => {
        const prev = node.style.outline;
        node.style.outline = '3px solid ' + (name === 'input' ? '#3b82f6' : '#f59e0b');
        node.style.outlineOffset = '2px';
        setTimeout(() => {
          node.style.outline = prev;
        }, 2500);
      });
    };
    probe('input', payload.inputSel);
    probe('sendButton', payload.sendSel);
    if (payload.inboundSel) probe('inboundMessage', payload.inboundSel);

    // Also report what the heuristics would pick with no configuration.
    const heur = selectors.resolveInput(document, {
      selectors: { input: '' }
    }, null);
    out.heuristicInput = heur.el
      ? { tag: heur.el.tagName.toLowerCase(), via: heur.via, ambiguous: !!heur.ambiguous }
      : null;
    return out;
  };

  async function init() {
    if (!env.isAlive()) return;

    settings = await storage.getSettings();

    // FR-10 belt-and-braces: the manifest already scopes injection, but a user
    // may have narrowed targetOrigins below the manifest's match patterns.
    if (!selectors.originMatches(settings.targetOrigins, location.href)) {
      // The manifest let us in but the user's Target sites list did not. That
      // combination is silent death, so say so loudly enough to be findable.
      console.warn(
        '[Tochato Auto-Message] injected here but standing down: ' +
          location.origin +
          ' is not in Target sites (' +
          settings.targetOrigins.join(', ') +
          '). Add it in the extension options, or use "Add this site" in the popup.'
      );
      return;
    }

    machine = stateMachine.createMachine({});

    if (isTop) {
      ui = indicator.create(document, {
        onCancel: (reason) => {
          if (cancelArmed) {
            cancelArmed(reason);
          } else {
            // The armed flow lives in a child frame — relay down through bg.
            callBackground(msg.TYPES.CANCEL_ARMED, {});
          }
        }
      });
      ui.setVisible(settings.indicator.show);
      ui.setPosition(settings.indicator.position, []);
    }

    env.ext.runtime.onMessage.addListener(handleMessage);
    document.addEventListener('focusin', onFocusIn, true);

    env.ext.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.settings) return;
      storage.getSettings().then(applySettings);
    });

    startInputWatch();
    setStatus(S.IDLE, '');
  }

  init().catch((err) => {
    if (env.isContextInvalidated(err)) teardown('orphaned during init');
    else console.warn('[Tochato Auto-Message] init failed:', err);
  });
})();
