/**
 * background.js — the coordinator (design section 8).
 *
 * Runs as an MV3 service worker on Chromium and as an event page on Firefox
 * (which does not accept `background.service_worker` — review item 5). It must
 * therefore be stateless across restarts: everything that matters lives in
 * storage.session, and the only in-memory state is a promise-chain lock.
 *
 * Its one irreplaceable job is CLAIM_SEND_SLOT: the single point where a send
 * is authorised, so no two frames or tabs can send inside the cooldown
 * (review item 3).
 */

// Chromium service worker: pull in the shared modules. Firefox's event page
// lists them in manifest.background.scripts instead and has no importScripts.
if (typeof importScripts === 'function') {
  importScripts(
    'lib/env.js',
    'lib/messaging.js',
    'lib/storage.js',
    'lib/selectors.js',
    'lib/stateMachine.js'
  );
}

(function () {
  const { env, msg, storage, selectors, stateMachine } = globalThis.TAS;
  const withLock = env.createLock();

  const FLOW_TIMEOUT_MS = 30000; // a wedged frame must not block sending forever
  let activeFlow = null; // { token, tabId, frameId, ts, previousCooldown }
  let tokenSeq = 0;

  // ------------------------------------------------------------------ badge

  async function paintBadge(settings, volatile) {
    try {
      const errored =
        volatile && volatile.consecutiveErrors >= settings.send.autoDisableAfterErrors;
      await env.ext.action.setBadgeText({ text: errored ? '!' : settings.enabled ? 'ON' : '' });
      await env.ext.action.setBadgeBackgroundColor({
        color: errored ? '#ef4444' : '#10b981'
      });
    } catch (_) { /* action API unavailable during startup */ }
  }

  async function refreshBadge() {
    const [settings, volatile] = await Promise.all([storage.getSettings(), storage.getVolatile()]);
    await paintBadge(settings, volatile);
  }

  // ------------------------------------------------------------- broadcast

  async function announceStateChange() {
    const settings = await storage.getSettings();
    await msg.broadcast(msg.TYPES.STATE_CHANGED, {
      enabled: settings.enabled,
      schemaVersion: settings.schemaVersion
    });
    try {
      const tabs = await env.ext.tabs.query({ url: settings.targetOrigins });
      await Promise.all(
        tabs.map((tab) => msg.toTab(tab.id, msg.TYPES.STATE_CHANGED, { enabled: settings.enabled }))
      );
    } catch (_) { /* no host permission for some tab — expected */ }
    await refreshBadge();
  }

  // ------------------------------------------------------- daily bookkeeping

  function rollDaily(volatile, now) {
    const today = env.todayKey(now);
    if (volatile.dailyDate !== today) {
      volatile.dailyDate = today;
      volatile.dailyCount = 0;
      volatile.consecutiveAutoSends = 0;
    }
    return volatile;
  }

  // --------------------------------------------------------- claim / release

  async function claimSendSlot(payload, sender) {
    return withLock(async () => {
      const now = Date.now();
      const settings = await storage.getSettings();
      let volatile = rollDaily(await storage.getVolatile(), now);

      if (activeFlow && now - activeFlow.ts < FLOW_TIMEOUT_MS) {
        return { granted: false, reason: 'flow-in-progress' };
      }

      // The rate/volume half of the guards (the DOM half already passed in the
      // content script). Same pure function, so the reasons stay consistent.
      const verdict = stateMachine.checkGuards({
        settings,
        manual: !!payload.manual,
        hasBody: true,
        inputPresent: true,
        inputEmpty: true,
        conversationKey: payload.conversationKey || 'x',
        conversationDone: false,
        hasInbound: true,
        inboundReason: 'checked',
        now,
        cooldownUntil: volatile.globalCooldownUntil,
        dailyCount: volatile.dailyCount,
        consecutiveAutoSends: volatile.consecutiveAutoSends
      });
      if (!verdict.pass) {
        return { granted: false, reason: verdict.reason, retryInMs: verdict.retryInMs || 0 };
      }

      const token = 't' + now + '-' + ++tokenSeq;
      activeFlow = {
        token,
        tabId: sender.tab ? sender.tab.id : null,
        frameId: typeof sender.frameId === 'number' ? sender.frameId : 0,
        ts: now,
        previousCooldown: volatile.globalCooldownUntil,
        manual: !!payload.manual
      };

      // Optimistic cooldown: held from the moment the slot is claimed so a
      // second frame cannot claim during the pre-send delay. Rolled back if the
      // send is cancelled.
      volatile.globalCooldownUntil = now + settings.timing.globalCooldownMs;
      await storage.setVolatile(volatile);

      return { granted: true, token, dailyCount: volatile.dailyCount };
    });
  }

  async function releaseSendSlot(payload) {
    return withLock(async () => {
      if (!activeFlow || activeFlow.token !== payload.token) {
        return { ok: false, reason: 'stale-token' };
      }
      const flow = activeFlow;
      activeFlow = null;

      const now = Date.now();
      const settings = await storage.getSettings();
      let volatile = rollDaily(await storage.getVolatile(), now);

      if (payload.ok) {
        volatile.dailyCount += 1;
        volatile.consecutiveErrors = 0;
        if (!payload.manual) volatile.consecutiveAutoSends += 1;
        else volatile.consecutiveAutoSends = 0; // a manual send is a human in the loop
        volatile.globalCooldownUntil = now + settings.timing.globalCooldownMs;
      } else if (payload.cancelled) {
        // A cancelled send consumed nothing — give the cooldown back so the
        // user is not punished for changing their mind.
        volatile.globalCooldownUntil = flow.previousCooldown;
      } else if (payload.hardFailure) {
        volatile.consecutiveErrors += 1;
      }

      let autoDisabled = false;
      if (volatile.consecutiveErrors >= settings.send.autoDisableAfterErrors) {
        // FR-24: stop a silent malfunction loop.
        await storage.patchSettings({ enabled: false });
        autoDisabled = true;
        storage.appendLog(volatile, {
          ts: now,
          state: 'auto-disabled',
          detail: `${volatile.consecutiveErrors} consecutive failures`
        });
      }

      await storage.setVolatile(volatile);
      if (autoDisabled) await announceStateChange();
      else await refreshBadge();

      return { ok: true, autoDisabled, consecutiveErrors: volatile.consecutiveErrors };
    });
  }

  // --------------------------------------------------------------- handlers

  async function appendLogEntry(payload) {
    return withLock(async () => {
      const volatile = await storage.getVolatile();
      storage.appendLog(volatile, payload);
      await storage.setVolatile(volatile);
      return { ok: true };
    });
  }

  async function toggleEnabled(payload) {
    const settings = await storage.getSettings();
    const next = typeof payload.value === 'boolean' ? payload.value : !settings.enabled;
    await storage.patchSettings({ enabled: next });
    if (next) {
      // Turning it on is an explicit human action: clear the error latch and
      // the consecutive-auto-send run so the user gets a clean slate.
      await withLock(async () => {
        const volatile = await storage.getVolatile();
        volatile.consecutiveErrors = 0;
        volatile.consecutiveAutoSends = 0;
        await storage.setVolatile(volatile);
      });
    }
    await announceStateChange();
    return { ok: true, enabled: next };
  }

  async function injectMainWorld(sender) {
    if (!sender.tab) return { ok: false, error: 'no-tab' };
    try {
      await env.ext.scripting.executeScript({
        target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] },
        world: 'MAIN',
        files: ['lib/selectors.js', 'lib/inserter.js', 'lib/mainworld.js']
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err && err.message) };
    }
  }

  async function testSelectors(payload) {
    const [tab] = await env.ext.tabs.query({ active: true, currentWindow: true });
    if (!tab) return { ok: false, error: 'no-active-tab' };
    try {
      const results = await env.ext.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: (args) => {
          if (typeof globalThis.__tasTestSelectors !== 'function') return null;
          return globalThis.__tasTestSelectors(args);
        },
        args: [payload]
      });
      const frames = results.map((r) => r.result).filter(Boolean);
      return { ok: true, frames, frameCount: results.length };
    } catch (err) {
      return { ok: false, error: String(err && err.message) };
    }
  }

  async function getSnapshot() {
    const [settings, volatile] = await Promise.all([storage.getSettings(), storage.getVolatile()]);
    let tabInfo = { onTarget: false, url: '', title: '' };
    try {
      const [tab] = await env.ext.tabs.query({ active: true, currentWindow: true });
      if (tab) {
        tabInfo = {
          onTarget: selectors.originMatches(settings.targetOrigins, tab.url || ''),
          url: tab.url || '',
          title: tab.title || '',
          id: tab.id
        };
      }
    } catch (_) {}
    return { ok: true, settings, volatile: rollDaily(volatile, Date.now()), tab: tabInfo };
  }

  async function relayStatusUp(payload, sender) {
    if (!sender.tab) return { ok: false };
    // Child frame -> top frame (frameId 0) of the same tab.
    await msg.toTab(sender.tab.id, msg.TYPES.STATUS_UPDATE, payload, 0);
    return { ok: true };
  }

  async function relayCancelDown(sender) {
    if (!activeFlow || activeFlow.tabId == null) return { ok: false, reason: 'no-active-flow' };
    await msg.toTab(activeFlow.tabId, msg.TYPES.CANCEL_ARMED, {}, activeFlow.frameId);
    return { ok: true };
  }

  const ROUTES = {
    // Re-broadcast after an options save. Deliberately NOT TOGGLE_ENABLED:
    // that path clears the FR-24 error latch, which saving settings must not do.
    [msg.TYPES.STATE_CHANGED]: () => announceStateChange().then(() => ({ ok: true })),
    [msg.TYPES.CLAIM_SEND_SLOT]: (p, s) => claimSendSlot(p, s),
    [msg.TYPES.RELEASE_SEND_SLOT]: (p) => releaseSendSlot(p),
    [msg.TYPES.LOG_EVENT]: (p) => appendLogEntry(p),
    [msg.TYPES.TOGGLE_ENABLED]: (p) => toggleEnabled(p),
    [msg.TYPES.INJECT_MAIN_WORLD]: (p, s) => injectMainWorld(s),
    [msg.TYPES.TEST_SELECTORS]: (p) => testSelectors(p),
    [msg.TYPES.GET_SNAPSHOT]: () => getSnapshot(),
    [msg.TYPES.STATUS_UPDATE]: (p, s) => relayStatusUp(p, s),
    [msg.TYPES.CANCEL_ARMED]: (p, s) => relayCancelDown(s),
    [msg.TYPES.CLEAR_LOG]: () =>
      withLock(async () => {
        const volatile = await storage.getVolatile();
        volatile.log = [];
        await storage.setVolatile(volatile);
        return { ok: true };
      }),
    [msg.TYPES.RESET_ERRORS]: () =>
      withLock(async () => {
        const volatile = await storage.getVolatile();
        volatile.consecutiveErrors = 0;
        await storage.setVolatile(volatile);
        await refreshBadge();
        return { ok: true };
      })
  };

  env.ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!msg.isEnvelope(message)) return false;
    const route = ROUTES[message.type];
    if (!route) return false;
    Promise.resolve(route(message.payload || {}, sender))
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message) }));
    return true; // async response
  });

  // ---------------------------------------------------------------- startup

  env.ext.runtime.onInstalled.addListener(async (details) => {
    // Content scripts must be able to read session state (review item 6):
    // the default access level excludes them and the reads silently return {}.
    try {
      if (env.ext.storage.session && env.ext.storage.session.setAccessLevel) {
        await env.ext.storage.session.setAccessLevel({
          accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS'
        });
      }
    } catch (_) {}

    await storage.getSettings(); // runs migrations (section 10.3)
    await refreshBadge();

    if (details.reason === 'install') {
      // FR-23: nothing can send until the user opts in, so onboarding is
      // guidance, not a warning.
      try {
        await env.ext.tabs.create({ url: env.ext.runtime.getURL('options.html#welcome') });
      } catch (_) {}
    }
  });

  env.ext.runtime.onStartup.addListener(async () => {
    try {
      if (env.ext.storage.session && env.ext.storage.session.setAccessLevel) {
        await env.ext.storage.session.setAccessLevel({
          accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS'
        });
      }
    } catch (_) {}
    const settings = await storage.getSettings();
    if (settings.enabled && !settings.enableOnStartup) {
      await storage.patchSettings({ enabled: false });
    }
    await refreshBadge();
  });

  if (env.ext.commands && env.ext.commands.onCommand) {
    env.ext.commands.onCommand.addListener(async (command) => {
      if (command === 'toggle-enabled') await toggleEnabled({});
    });
  }

  // A tab that navigates away or closes mid-flow must not hold the lock.
  env.ext.tabs.onRemoved.addListener((tabId) => {
    if (activeFlow && activeFlow.tabId === tabId) activeFlow = null;
  });

  refreshBadge();
})();
