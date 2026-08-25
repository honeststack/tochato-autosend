/**
 * popup.js — the primary surface (design section 7.1).
 *
 * The popup never drives the DOM of the page directly: it writes settings and
 * sends messages, and the content script reacts (section 8.3). It also has no
 * bearing on a flow already running — closing it mid-countdown changes nothing
 * (E16).
 */
(function () {
  const { env, msg, storage, selectors, i18n } = globalThis.TAS;
  const $ = (id) => document.getElementById(id);

  const el = {
    statusDot: $('statusDot'),
    statusText: $('statusText'),
    errorBanner: $('errorBanner'),
    errorText: $('errorText'),
    recheckBtn: $('recheckBtn'),
    dismissErrorBtn: $('dismissErrorBtn'),
    offTargetBanner: $('offTargetBanner'),
    offTargetText: $('offTargetText'),
    offTargetAction: $('offTargetAction'),
    enabledToggle: $('enabledToggle'),
    enabledLabel: $('enabledLabel'),
    bodyText: $('bodyText'),
    charCount: $('charCount'),
    savedFlag: $('savedFlag'),
    messagesDisclosure: $('messagesDisclosure'),
    strategy: $('strategy'),
    triggerMode: $('triggerMode'),
    messageList: $('messageList'),
    addMessageBtn: $('addMessageBtn'),
    manualSendBtn: $('manualSendBtn'),
    lastAction: $('lastAction'),
    usage: $('usage'),
    log: $('log'),
    clearLogBtn: $('clearLogBtn'),
    optionsLink: $('optionsLink'),
    version: $('version')
  };

  let settings = null;
  let volatile = null;
  let tabInfo = { onTarget: false };
  let saveTimer = null;
  let diagnosis = { ready: false };

  /**
   * Why is nothing happening on this tab? There are three separate gates and
   * failing any of them looks identical from the outside, so name the one that
   * actually failed and offer the fix for it.
   *
   *   1. the manifest must allow the origin (needs a rebuild to change)
   *   2. the user's Target sites list must allow it (one click to change)
   *   3. the content script must actually be running in the tab — it is not,
   *      in any tab that was already open when the extension was loaded
   */
  async function diagnose() {
    const url = tabInfo.url || '';
    if (!url || /^(chrome|edge|about|moz-extension|chrome-extension):/.test(url)) {
      return { ready: false, kind: 'browser-page', text: 'Browser pages cannot run extensions. Open a chat tab.' };
    }

    let manifestMatches = [];
    try {
      const cs = env.ext.runtime.getManifest().content_scripts || [];
      manifestMatches = cs.flatMap((entry) => entry.matches || []);
    } catch (_) {}

    if (!selectors.originMatches(manifestMatches, url)) {
      return {
        ready: false,
        kind: 'not-permitted',
        text:
          `The extension is not permitted on ${originOf(url)}. Its manifest only covers: ` +
          manifestMatches.join(', ') +
          '. Add the origin to manifest.json and rebuild.'
      };
    }

    if (!tabInfo.onTarget) {
      return {
        ready: false,
        kind: 'not-in-target-sites',
        text:
          `${originOf(url)} is allowed by the extension, but it is not in your Target sites list, ` +
          'so the extension stands down there.',
        action: 'Add this site'
      };
    }

    // Allowed and configured — but is the content script actually alive?
    const status = await msg.toTab(tabInfo.id, msg.TYPES.GET_STATUS, {});
    if (!status) {
      return {
        ready: false,
        kind: 'not-injected',
        text:
          'The extension is not running in this tab yet. Tabs opened before the extension was ' +
          'loaded or reloaded need a refresh.',
        action: 'Reload the tab'
      };
    }
    if (!status.hasChatInput) {
      return {
        ready: true,
        kind: 'no-input',
        text: 'Running here, but no chat box found yet. Open a conversation, then check Settings → Test on active tab.'
      };
    }
    return { ready: true, kind: 'ok' };
  }

  function originOf(url) {
    try {
      return new URL(url).origin;
    } catch (_) {
      return url;
    }
  }

  async function applyDiagnosisAction() {
    if (diagnosis.kind === 'not-in-target-sites') {
      const origin = originOf(tabInfo.url);
      settings.targetOrigins = settings.targetOrigins.concat([origin + '/*']);
      settings = await storage.setSettings(settings);
      await msg.toBackground(msg.TYPES.STATE_CHANGED, {});
      // The content script already stood down on this page load, so it needs a
      // reload before it will act.
      try {
        await env.ext.tabs.reload(tabInfo.id);
      } catch (_) {}
    } else if (diagnosis.kind === 'not-injected') {
      try {
        await env.ext.tabs.reload(tabInfo.id);
      } catch (_) {}
    }
    setTimeout(refresh, 800);
  }

  function activeMessage() {
    return (
      settings.messages.find((m) => m.id === settings.activeMessageId) || settings.messages[0]
    );
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function render() {
    const errored = volatile.consecutiveErrors >= settings.send.autoDisableAfterErrors;

    el.enabledToggle.setAttribute('aria-checked', String(settings.enabled));
    el.enabledLabel.textContent = settings.enabled ? 'On' : 'Off';
    el.statusText.textContent = settings.enabled
      ? tabInfo.onTarget ? 'On • ready' : 'On • not on Tochato'
      : 'Off';
    el.statusDot.dataset.tone = errored ? 'err' : settings.enabled ? 'on' : '';

    el.errorBanner.hidden = !errored;
    if (errored) {
      el.errorText.textContent = `Auto-send stopped after ${volatile.consecutiveErrors} failed attempts.`;
    }
    const healthy = diagnosis.kind === 'ok';
    el.offTargetBanner.hidden = healthy;
    if (!healthy) {
      el.offTargetText.textContent = diagnosis.text || '';
      el.offTargetAction.hidden = !diagnosis.action;
      el.offTargetAction.textContent = diagnosis.action || '';
    }

    const msgText = activeMessage().text;
    if (el.bodyText.value !== msgText) el.bodyText.value = msgText;
    el.charCount.textContent = String(msgText.length);

    el.strategy.value = settings.messageStrategy;
    el.triggerMode.value = settings.trigger.mode;
    renderMessageList();

    const hasBody = settings.messages.some((m) => m.text.trim());
    el.manualSendBtn.disabled = !diagnosis.ready || !hasBody;
    el.manualSendBtn.title = !diagnosis.ready
      ? diagnosis.text || 'Open a Tochato chat tab first'
      : !hasBody
        ? 'Add a message first'
        : 'Insert and send on this tab';

    const last = volatile.log[0];
    el.lastAction.textContent = last
      ? `${fmtTime(last.ts)} · ${last.state}${last.detail ? ' · ' + last.detail : ''}`
      : hasBody
        ? 'No activity yet.'
        : 'Add a message to enable auto-send.';

    el.usage.textContent = `${volatile.dailyCount}/${settings.limits.dailyMaxSends} today`;

    el.log.textContent = '';
    if (volatile.log.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = 'Empty.';
      el.log.appendChild(empty);
    }
    for (const entry of volatile.log) {
      const row = document.createElement('div');
      row.className = 'log-row';
      const time = document.createElement('time');
      time.textContent = fmtTime(entry.ts);
      const state = document.createElement('span');
      state.className = 'state';
      state.textContent = entry.state;
      const detail = document.createElement('span');
      detail.className = 'detail';
      detail.textContent = entry.detail;
      row.append(time, state, detail);
      el.log.appendChild(row);
    }
  }

  function renderMessageList() {
    el.messageList.textContent = '';
    settings.messages.forEach((message, index) => {
      const row = document.createElement('div');
      row.className = 'msg-row';

      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'activeMessage';
      radio.checked = message.id === settings.activeMessageId;
      radio.title = 'Use this message';
      radio.setAttribute('aria-label', `Use message ${index + 1}`);
      radio.addEventListener('change', () => {
        settings.activeMessageId = message.id;
        save();
      });

      const area = document.createElement('textarea');
      area.className = 'grow';
      area.rows = 2;
      area.value = message.text;
      area.setAttribute('aria-label', `Message ${index + 1}`);
      area.addEventListener('input', () => {
        message.text = area.value;
        if (message.id === settings.activeMessageId) {
          el.bodyText.value = area.value;
          el.charCount.textContent = String(area.value.length);
        }
        save();
      });

      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.title = 'Delete this message';
      remove.setAttribute('aria-label', `Delete message ${index + 1}`);
      remove.disabled = settings.messages.length <= 1;
      remove.addEventListener('click', () => {
        settings.messages = settings.messages.filter((m) => m.id !== message.id);
        if (settings.activeMessageId === message.id) {
          settings.activeMessageId = settings.messages[0].id;
        }
        save().then(render);
      });

      row.append(radio, area, remove);
      el.messageList.appendChild(row);
    });
  }

  // FR-2: debounced auto-save, no save button.
  async function save() {
    if (saveTimer) clearTimeout(saveTimer);
    return new Promise((resolve) => {
      saveTimer = setTimeout(async () => {
        settings = await storage.setSettings(settings);
        el.savedFlag.dataset.on = '1';
        setTimeout(() => (el.savedFlag.dataset.on = '0'), 1200);
        resolve(settings);
      }, 300);
    });
  }

  async function refresh() {
    const snapshot = await msg.toBackground(msg.TYPES.GET_SNAPSHOT, {});
    if (!snapshot || !snapshot.ok) return;
    settings = snapshot.settings;
    volatile = snapshot.volatile;
    tabInfo = snapshot.tab;
    diagnosis = await diagnose();
    render();
  }

  function wire() {
    el.enabledToggle.addEventListener('click', async () => {
      const result = await msg.toBackground(msg.TYPES.TOGGLE_ENABLED, {});
      if (result) settings.enabled = result.enabled;
      await refresh();
    });

    el.bodyText.addEventListener('input', () => {
      activeMessage().text = el.bodyText.value;
      el.charCount.textContent = String(el.bodyText.value.length);
      save();
      // Keep the expanded list in sync without a full re-render (which would
      // steal focus from the textarea being typed into).
      const rows = el.messageList.querySelectorAll('textarea');
      const index = settings.messages.findIndex((m) => m.id === settings.activeMessageId);
      if (rows[index]) rows[index].value = el.bodyText.value;
    });

    el.triggerMode.addEventListener('change', () => {
      settings.trigger.mode = el.triggerMode.value;
      save();
    });

    el.strategy.addEventListener('change', () => {
      settings.messageStrategy = el.strategy.value;
      save();
    });

    el.addMessageBtn.addEventListener('click', async () => {
      settings.messages.push({ id: 'm' + Date.now().toString(36), text: '' });
      await save();
      render();
    });

    el.manualSendBtn.addEventListener('click', async () => {
      if (!tabInfo.id) return;
      el.manualSendBtn.disabled = true;
      await msg.toTab(tabInfo.id, msg.TYPES.MANUAL_SEND, {});
      setTimeout(refresh, 600);
    });

    el.offTargetAction.addEventListener('click', applyDiagnosisAction);

    el.clearLogBtn.addEventListener('click', async () => {
      await msg.toBackground(msg.TYPES.CLEAR_LOG, {});
      await refresh();
    });

    el.recheckBtn.addEventListener('click', () => {
      env.ext.runtime.openOptionsPage();
    });

    el.dismissErrorBtn.addEventListener('click', async () => {
      await msg.toBackground(msg.TYPES.RESET_ERRORS, {});
      await refresh();
    });

    el.optionsLink.addEventListener('click', (e) => {
      e.preventDefault();
      env.ext.runtime.openOptionsPage();
    });

    env.ext.runtime.onMessage.addListener((message) => {
      if (msg.isEnvelope(message) && message.type === msg.TYPES.STATE_CHANGED) refresh();
      return false;
    });
  }

  (async function init() {
    i18n.apply(document);
    el.version.textContent = 'v' + env.ext.runtime.getManifest().version;
    wire();
    await refresh();
    // Keep the log/status fresh while the popup is open.
    setInterval(refresh, 1500);
  })();
})();
