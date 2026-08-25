/**
 * stateMachine.js — the send flow (design section 11) as a pure, testable unit.
 *
 * The machine is re-entrant-safe: while it is not IDLE, new detection events
 * are refused, which is what stops overlapping flows.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { stateMachine: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const S = {
    IDLE: 'IDLE',
    DETECTED: 'DETECTED',
    GUARD_CHECK: 'GUARD_CHECK',
    INSERTING: 'INSERTING',
    ARMED: 'ARMED',
    SENDING: 'SENDING',
    SENT: 'SENT',
    SKIPPED: 'SKIPPED',
    CANCELLED: 'CANCELLED',
    COOLDOWN: 'COOLDOWN',
    ERROR: 'ERROR'
  };

  const TERMINAL = [S.SENT, S.SKIPPED, S.CANCELLED, S.COOLDOWN, S.ERROR];

  const TRANSITIONS = {
    [S.IDLE]: [S.DETECTED],
    [S.DETECTED]: [S.GUARD_CHECK, S.SKIPPED, S.COOLDOWN],
    [S.GUARD_CHECK]: [S.INSERTING, S.SKIPPED, S.COOLDOWN],
    [S.INSERTING]: [S.ARMED, S.ERROR, S.CANCELLED],
    [S.ARMED]: [S.SENDING, S.CANCELLED],
    [S.SENDING]: [S.SENT, S.ERROR, S.CANCELLED],
    [S.SENT]: [S.IDLE],
    [S.SKIPPED]: [S.IDLE],
    [S.CANCELLED]: [S.IDLE],
    [S.COOLDOWN]: [S.IDLE],
    [S.ERROR]: [S.IDLE]
  };

  /** Human-facing status text for the on-page indicator (FR-15). */
  const INDICATOR_TEXT = {
    [S.IDLE]: 'Idle',
    [S.DETECTED]: 'Idle',
    [S.GUARD_CHECK]: 'Idle',
    [S.INSERTING]: 'Inserting…',
    [S.ARMED]: 'Armed',
    [S.SENDING]: 'Sending…',
    [S.SENT]: 'Sent',
    [S.SKIPPED]: 'Skipped',
    [S.CANCELLED]: 'Cancelled',
    [S.COOLDOWN]: 'Cooldown',
    [S.ERROR]: 'Error'
  };

  /**
   * All FR-7 / FR-9 / FR-12 / FR-13 / FR-24 guards plus the volume limits from
   * review item 8, in one pure function. Order matters: cheapest and most
   * user-visible reasons first, so the status text explains the real cause.
   *
   * Returns { pass, reason, state } where `state` is the terminal state to
   * enter when pass === false.
   */
  function checkGuards(ctx) {
    const s = ctx.settings;

    if (!s.enabled && !ctx.manual) {
      return { pass: false, reason: 'disabled', state: S.SKIPPED };
    }
    if (!ctx.hasBody) {
      return { pass: false, reason: 'no-message-body', state: S.SKIPPED };
    }
    if (!ctx.inputPresent) {
      return { pass: false, reason: 'no-chat-input', state: S.SKIPPED };
    }

    // FR-7: never clobber what the user is typing. A manual send may override,
    // but only when the user explicitly opted in.
    const mayOverwrite = ctx.manual && s.send.overwriteOnManual;
    if (!ctx.inputEmpty && !mayOverwrite) {
      return { pass: false, reason: 'input-not-empty', state: S.SKIPPED };
    }

    // FR-12: one auto-send per conversation. Manual sends bypass this by
    // design — the user asked for it explicitly.
    if (!ctx.manual) {
      if (!ctx.conversationKey) {
        return { pass: false, reason: 'no-conversation-key', state: S.SKIPPED };
      }
      if (ctx.conversationDone) {
        return { pass: false, reason: 'already-sent-here', state: S.SKIPPED };
      }
    }

    // Optional: only reply once the other person has actually said something.
    if (s.guards.requireInboundMessage && !ctx.manual) {
      if (ctx.inboundReason === 'unconfigured') {
        return { pass: false, reason: 'inbound-guard-unconfigured', state: S.SKIPPED };
      }
      if (ctx.inboundReason === 'invalid-selector') {
        return { pass: false, reason: 'inbound-selector-invalid', state: S.SKIPPED };
      }
      if (!ctx.hasInbound) {
        return { pass: false, reason: 'waiting-for-reply', state: S.SKIPPED };
      }
    }

    // Volume limits (review item 8) — these bound how much gets sent per day,
    // which the cooldown alone does not.
    if (ctx.dailyCount >= s.limits.dailyMaxSends) {
      return { pass: false, reason: 'daily-limit-reached', state: S.SKIPPED };
    }
    if (!ctx.manual && ctx.consecutiveAutoSends >= s.limits.maxConsecutiveAutoSends) {
      return { pass: false, reason: 'auto-run-limit-reached', state: S.SKIPPED };
    }

    // FR-13 last: a cooldown is temporary, so it should not mask a permanent
    // reason like "no message body".
    if (ctx.now < ctx.cooldownUntil) {
      return {
        pass: false,
        reason: 'cooldown',
        state: S.COOLDOWN,
        retryInMs: ctx.cooldownUntil - ctx.now
      };
    }

    return { pass: true, reason: 'ok', state: S.GUARD_CHECK };
  }

  function canTransition(from, to) {
    return (TRANSITIONS[from] || []).indexOf(to) >= 0;
  }

  /**
   * A tiny guarded state holder. Illegal transitions are rejected rather than
   * thrown so a race can never wedge the content script.
   */
  function createMachine(options) {
    options = options || {};
    let state = S.IDLE;
    let detail = '';
    const onChange = options.onChange || function () {};

    function to(next, nextDetail) {
      if (next === state) return true;
      if (!canTransition(state, next)) return false;
      const previous = state;
      state = next;
      detail = nextDetail || '';
      onChange({ state, previous, detail });
      return true;
    }

    return {
      S,
      get state() {
        return state;
      },
      get detail() {
        return detail;
      },
      isBusy: () => state !== S.IDLE,
      isTerminal: () => TERMINAL.indexOf(state) >= 0,
      to,
      /** Force back to IDLE from any terminal state (or from a wedged one). */
      reset(reason) {
        const previous = state;
        state = S.IDLE;
        detail = reason || '';
        if (previous !== S.IDLE) onChange({ state, previous, detail });
      }
    };
  }

  return { S, TERMINAL, TRANSITIONS, INDICATOR_TEXT, checkGuards, canTransition, createMachine };
});
