/**
 * storage.js — schema, defaults, migrations, typed get/set.
 *
 * Storage areas (design section 10, amended by review item 12):
 *   local   — source of truth for everything, including message bodies.
 *             Message text can exceed storage.sync's ~8KB/item limit once
 *             emoji/CJK are involved, so it never lives in sync.
 *   sync    — best-effort mirror of the SMALL settings only, for cross-device
 *             convenience. Quota failures are swallowed; local always wins.
 *   session — volatile runtime state owned by the service worker (cooldown,
 *             daily counters, log).
 */
(function (root, factory) {
  const api = factory(root.TAS && root.TAS.env);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { storage: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function (env) {
  const SCHEMA_VERSION = 3;

  const DEFAULTS = {
    schemaVersion: SCHEMA_VERSION,
    enabled: false, // FR-3: opt-in
    enableOnStartup: false,

    messages: [{ id: 'm1', text: '' }], // FR-1 / FR-19
    activeMessageId: 'm1',
    messageStrategy: 'fixed', // fixed | sequential | random

    // Review item 1 argued for conversation-change over focus, and that is
    // still the safer half. But 'conversation' ALONE silently does nothing on a
    // site whose URL never changes between chats, and it breaks the thing users
    // expect most: click the box, get the message. Default to both, and let
    // FR-7 (empty box only) plus FR-12 (once per conversation) do the guarding.
    trigger: {
      mode: 'both', // conversation | focus | both
      armOnFocusOnlyWhenEmpty: true
    },

    timing: {
      preSendDelayMs: 1200, // FR-11
      globalCooldownMs: 8000, // FR-13
      detectDebounceMs: 250, // FR-8
      verifyTimeoutMs: 1500 // section 9.7
    },

    send: {
      method: 'auto', // FR-17: auto | button | enter
      overwriteOnManual: false, // FR-16
      autoDisableAfterErrors: 3, // FR-24
      allowMainWorldFallback: true // review item 7
    },

    // Review item 8: cooldown bounds rate, not volume. These bound volume.
    limits: {
      dailyMaxSends: 50,
      maxConsecutiveAutoSends: 10
    },

    guards: {
      // Review "on scope": turns an unsolicited opener into a quick reply.
      requireInboundMessage: false
    },

    selectors: {
      input: '',
      sendButton: '',
      inboundMessage: '',
      conversationKey: '',
      conversationKeyStrategy: 'url' // url | header | system | node | custom
    },

    targetOrigins: ['https://tochato.com/*', 'https://*.tochato.com/*'],
    indicator: { show: true, position: 'bottom-right' }
  };

  // Keys small enough to mirror into storage.sync.
  const SYNC_KEYS = [
    'schemaVersion', 'enabled', 'enableOnStartup', 'activeMessageId',
    'messageStrategy', 'trigger', 'timing', 'send', 'limits', 'guards',
    'selectors', 'targetOrigins', 'indicator'
  ];

  const VOLATILE_DEFAULTS = {
    log: [], // FR-21, last 20
    globalCooldownUntil: 0,
    consecutiveErrors: 0,
    consecutiveAutoSends: 0,
    dailyDate: '',
    dailyCount: 0
  };

  const LOG_MAX = 20;

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  const clone = (v) => JSON.parse(JSON.stringify(v));

  /** Deep-merge stored values over defaults, ignoring type mismatches. */
  function mergeDefaults(defaults, stored) {
    if (!isPlainObject(stored)) return clone(defaults);
    const out = clone(defaults);
    for (const key of Object.keys(defaults)) {
      const d = defaults[key];
      const s = stored[key];
      if (s === undefined) continue;
      if (isPlainObject(d)) out[key] = mergeDefaults(d, s);
      else if (Array.isArray(d)) out[key] = Array.isArray(s) ? clone(s) : clone(d);
      else if (typeof d === typeof s) out[key] = s;
    }
    return out;
  }

  /**
   * Migrations (design section 10.3). v1 -> v2 adds trigger/limits/guards.
   * The merge handles new keys; the only real work is preserving v1's
   * focus-triggered behaviour for people who already installed v1, instead of
   * silently changing what their install does under them.
   */
  function migrate(raw) {
    if (!isPlainObject(raw)) {
      return { settings: clone(DEFAULTS), migrated: false };
    }
    const s = clone(raw);
    if (typeof s.schemaVersion !== 'number' || s.schemaVersion < 2) {
      s.trigger = { mode: 'focus', armOnFocusOnlyWhenEmpty: true };
      s.schemaVersion = 2;
    }
    if (s.schemaVersion < 3) {
      // v2's 'conversation' default surprised people: clicking the chat box did
      // nothing at all. Promote that default to 'both'. An explicit 'focus'
      // choice is left alone, because it was deliberate.
      if (!s.trigger || s.trigger.mode === 'conversation') {
        s.trigger = Object.assign({}, s.trigger, { mode: 'both' });
      }
      s.schemaVersion = 3;
    }
    return {
      settings: mergeDefaults(DEFAULTS, s),
      migrated: raw.schemaVersion !== SCHEMA_VERSION
    };
  }

  /** Coerce every numeric/enum setting into its documented range (section 13). */
  function normalize(input) {
    const s = mergeDefaults(DEFAULTS, input);
    const c = (n, lo, hi, dflt) => {
      const v = Number(n);
      return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : dflt;
    };
    const oneOf = (v, list, dflt) => (list.indexOf(v) >= 0 ? v : dflt);

    s.timing.preSendDelayMs = c(s.timing.preSendDelayMs, 0, 10000, 1200);
    s.timing.globalCooldownMs = c(s.timing.globalCooldownMs, 3000, 120000, 8000);
    s.timing.detectDebounceMs = c(s.timing.detectDebounceMs, 0, 2000, 250);
    s.timing.verifyTimeoutMs = c(s.timing.verifyTimeoutMs, 250, 10000, 1500);
    s.send.autoDisableAfterErrors = c(s.send.autoDisableAfterErrors, 1, 10, 3);
    s.limits.dailyMaxSends = c(s.limits.dailyMaxSends, 1, 200, 50);
    s.limits.maxConsecutiveAutoSends = c(s.limits.maxConsecutiveAutoSends, 1, 100, 10);

    s.send.method = oneOf(s.send.method, ['auto', 'button', 'enter'], 'auto');
    s.messageStrategy = oneOf(s.messageStrategy, ['fixed', 'sequential', 'random'], 'fixed');
    s.trigger.mode = oneOf(s.trigger.mode, ['conversation', 'focus', 'both'], 'both');
    s.selectors.conversationKeyStrategy = oneOf(
      s.selectors.conversationKeyStrategy,
      ['url', 'header', 'system', 'node', 'custom'],
      'url'
    );
    s.indicator.position = oneOf(
      s.indicator.position,
      ['bottom-right', 'bottom-left', 'top-right', 'top-left'],
      'bottom-right'
    );

    s.messages = (Array.isArray(s.messages) ? s.messages : [])
      .filter((m) => isPlainObject(m) && typeof m.id === 'string' && m.id)
      .map((m) => ({ id: m.id, text: typeof m.text === 'string' ? m.text : '' }));
    if (s.messages.length === 0) s.messages = [{ id: 'm1', text: '' }];
    if (!s.messages.some((m) => m.id === s.activeMessageId)) {
      s.activeMessageId = s.messages[0].id;
    }

    s.targetOrigins = (Array.isArray(s.targetOrigins) ? s.targetOrigins : [])
      .filter((o) => typeof o === 'string' && o.trim().length > 0);
    if (s.targetOrigins.length === 0) s.targetOrigins = clone(DEFAULTS.targetOrigins);

    return s;
  }

  // ---------------------------------------------------------------- runtime IO

  async function getSettings() {
    if (!env || !env.isAlive()) return clone(DEFAULTS);
    const localRaw = await env.ext.storage.local.get('settings');
    let raw = localRaw && localRaw.settings;
    const hadLocal = !!raw;
    if (!raw) {
      // First run on this device: hydrate from the sync mirror if present.
      try {
        const syncRaw = await env.ext.storage.sync.get('settings');
        if (syncRaw && syncRaw.settings) raw = syncRaw.settings;
      } catch (_) { /* sync unavailable */ }
    }
    const migrated = migrate(raw);
    const normalized = normalize(migrated.settings);
    if (!hadLocal || migrated.migrated) {
      await env.ext.storage.local.set({ settings: normalized });
    }
    return normalized;
  }

  async function setSettings(next) {
    const normalized = normalize(next);
    await env.ext.storage.local.set({ settings: normalized });
    // Best-effort sync mirror; never let a quota error lose the user's message.
    try {
      const small = {};
      for (const k of SYNC_KEYS) small[k] = normalized[k];
      await env.ext.storage.sync.set({ settings: small });
    } catch (_) { /* over quota / sync disabled — local is authoritative */ }
    return normalized;
  }

  async function patchSettings(patch) {
    const current = await getSettings();
    return setSettings(mergeDefaults(current, patch));
  }

  // Volatile state lives in storage.session so it survives service-worker
  // termination but never touches disk.
  function sessionArea() {
    return (env.ext.storage && env.ext.storage.session) || env.ext.storage.local;
  }

  async function getVolatile() {
    if (!env || !env.isAlive()) return clone(VOLATILE_DEFAULTS);
    const got = await sessionArea().get('volatile');
    return Object.assign(clone(VOLATILE_DEFAULTS), (got && got.volatile) || {});
  }

  async function setVolatile(next) {
    await sessionArea().set({ volatile: next });
    return next;
  }

  function appendLog(volatile, entry) {
    const log = Array.isArray(volatile.log) ? volatile.log.slice() : [];
    log.unshift({
      ts: entry.ts,
      state: String(entry.state || ''),
      detail: String(entry.detail || '')
    });
    volatile.log = log.slice(0, LOG_MAX);
    return volatile;
  }

  /** Pick the body text to send (FR-19). Pure; `index` drives sequential. */
  function pickMessage(settings, sequentialIndex) {
    const msgs = settings.messages.filter((m) => m.text.trim().length > 0);
    if (msgs.length === 0) return null;
    switch (settings.messageStrategy) {
      case 'sequential':
        return msgs[Math.abs(sequentialIndex | 0) % msgs.length];
      case 'random':
        return msgs[Math.floor(Math.random() * msgs.length)];
      case 'fixed':
      default: {
        const active = msgs.find((m) => m.id === settings.activeMessageId);
        return active || msgs[0];
      }
    }
  }

  return {
    SCHEMA_VERSION, DEFAULTS, VOLATILE_DEFAULTS, SYNC_KEYS, LOG_MAX,
    isPlainObject, clone, mergeDefaults, migrate, normalize,
    getSettings, setSettings, patchSettings,
    getVolatile, setVolatile, appendLog, pickMessage
  };
});
