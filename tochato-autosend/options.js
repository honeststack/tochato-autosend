/**
 * options.js — advanced settings (design section 7.2), selector testing
 * (FR-18) and import/export (FR-22).
 */
(function () {
  const { env, msg, storage, selectors, i18n } = globalThis.TAS;
  const $ = (id) => document.getElementById(id);

  let settings = null;

  const FIELDS = [
    ['enableOnStartup', 'checkbox', (s) => s.enableOnStartup, (s, v) => (s.enableOnStartup = v)],
    ['indicatorShow', 'checkbox', (s) => s.indicator.show, (s, v) => (s.indicator.show = v)],
    ['indicatorPosition', 'value', (s) => s.indicator.position, (s, v) => (s.indicator.position = v)],
    ['triggerMode', 'value', (s) => s.trigger.mode, (s, v) => (s.trigger.mode = v)],
    ['armOnFocusOnlyWhenEmpty', 'checkbox', (s) => s.trigger.armOnFocusOnlyWhenEmpty, (s, v) => (s.trigger.armOnFocusOnlyWhenEmpty = v)],
    ['requireInboundMessage', 'checkbox', (s) => s.guards.requireInboundMessage, (s, v) => (s.guards.requireInboundMessage = v)],
    ['preSendDelayMs', 'number', (s) => s.timing.preSendDelayMs, (s, v) => (s.timing.preSendDelayMs = v)],
    ['globalCooldownMs', 'number', (s) => s.timing.globalCooldownMs, (s, v) => (s.timing.globalCooldownMs = v)],
    ['detectDebounceMs', 'number', (s) => s.timing.detectDebounceMs, (s, v) => (s.timing.detectDebounceMs = v)],
    ['verifyTimeoutMs', 'number', (s) => s.timing.verifyTimeoutMs, (s, v) => (s.timing.verifyTimeoutMs = v)],
    ['dailyMaxSends', 'number', (s) => s.limits.dailyMaxSends, (s, v) => (s.limits.dailyMaxSends = v)],
    ['maxConsecutiveAutoSends', 'number', (s) => s.limits.maxConsecutiveAutoSends, (s, v) => (s.limits.maxConsecutiveAutoSends = v)],
    ['sendMethod', 'value', (s) => s.send.method, (s, v) => (s.send.method = v)],
    ['overwriteOnManual', 'checkbox', (s) => s.send.overwriteOnManual, (s, v) => (s.send.overwriteOnManual = v)],
    ['allowMainWorldFallback', 'checkbox', (s) => s.send.allowMainWorldFallback, (s, v) => (s.send.allowMainWorldFallback = v)],
    ['autoDisableAfterErrors', 'number', (s) => s.send.autoDisableAfterErrors, (s, v) => (s.send.autoDisableAfterErrors = v)],
    ['selInput', 'value', (s) => s.selectors.input, (s, v) => (s.selectors.input = v)],
    ['selSendButton', 'value', (s) => s.selectors.sendButton, (s, v) => (s.selectors.sendButton = v)],
    ['selInbound', 'value', (s) => s.selectors.inboundMessage, (s, v) => (s.selectors.inboundMessage = v)],
    ['conversationKeyStrategy', 'value', (s) => s.selectors.conversationKeyStrategy, (s, v) => (s.selectors.conversationKeyStrategy = v)],
    ['selConversationKey', 'value', (s) => s.selectors.conversationKey, (s, v) => (s.selectors.conversationKey = v)]
  ];

  function readForm() {
    const next = storage.clone(settings);
    for (const [id, kind, , set] of FIELDS) {
      const node = $(id);
      if (!node) continue;
      if (kind === 'checkbox') set(next, node.checked);
      else if (kind === 'number') set(next, Number(node.value));
      else set(next, node.value);
    }
    next.targetOrigins = Array.from(document.querySelectorAll('.originRow input'))
      .map((i) => i.value.trim())
      .filter(Boolean);
    return next;
  }

  function writeForm() {
    for (const [id, kind, get] of FIELDS) {
      const node = $(id);
      if (!node) continue;
      const value = get(settings);
      if (kind === 'checkbox') node.checked = !!value;
      else node.value = value;
    }
    renderOrigins();
  }

  function renderOrigins() {
    const list = $('originList');
    list.textContent = '';
    settings.targetOrigins.forEach((origin, index) => {
      const row = document.createElement('div');
      row.className = 'originRow';
      const input = document.createElement('input');
      input.type = 'text';
      input.value = origin;
      input.className = 'grow';
      input.setAttribute('aria-label', `Match pattern ${index + 1}`);
      const validate = () => {
        const ok = !input.value.trim() || selectors.validatePattern(input.value.trim());
        input.style.borderColor = ok ? '' : 'var(--err)';
        input.setAttribute('aria-invalid', String(!ok));
      };
      input.addEventListener('input', validate);
      validate();
      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Remove pattern ${index + 1}`);
      remove.addEventListener('click', () => {
        row.remove();
      });
      row.append(input, remove);
      list.appendChild(row);
    });
  }

  function status(message, tone) {
    const node = $('saveStatus');
    node.textContent = message;
    node.style.color = tone === 'err' ? 'var(--err)' : tone === 'ok' ? 'var(--ok)' : '';
    if (message) setTimeout(() => (node.textContent = ''), 3000);
  }

  async function save() {
    const next = readForm();
    const bad = next.targetOrigins.filter((p) => !selectors.validatePattern(p));
    if (bad.length) {
      status('Invalid match pattern: ' + bad[0], 'err');
      return;
    }
    settings = await storage.setSettings(next);
    writeForm();
    await msg.toBackground(msg.TYPES.STATE_CHANGED, {});
    status('Saved', 'ok');
  }

  // ------------------------------------------------------------ FR-18 test

  async function runSelectorTest() {
    const result = await msg.toBackground(msg.TYPES.TEST_SELECTORS, {
      inputSel: $('selInput').value.trim(),
      sendSel: $('selSendButton').value.trim(),
      inboundSel: $('selInbound').value.trim()
    });
    const box = $('testResult');
    box.hidden = false;
    box.textContent = '';

    if (!result || !result.ok) {
      box.textContent = 'Could not run the test: ' + ((result && result.error) || 'unknown error') +
        '\nOpen a Tochato chat tab and make sure the page has finished loading.';
      return;
    }
    if (result.frames.length === 0) {
      box.textContent =
        'No frame on this tab is running the content script.\n' +
        'Either this is not a target site, or the chat is in a cross-origin iframe that is not covered by the extension permissions.';
      return;
    }

    const lines = [];
    lines.push(`${result.frames.length} of ${result.frameCount} frame(s) responded.`);
    result.frames.forEach((frame, i) => {
      lines.push('');
      lines.push(`Frame ${i + 1}${frame.isTop ? ' (top)' : ''}: ${frame.frameUrl}`);
      for (const key of ['input', 'sendButton', 'inboundMessage']) {
        const probe = frame[key];
        if (!probe) continue;
        if (!probe.selector) {
          lines.push(`  ${key}: (blank — using heuristics)`);
        } else if (!probe.ok) {
          lines.push(`  ${key}: INVALID SELECTOR — ${probe.error}`);
        } else {
          lines.push(`  ${key}: ${probe.count} match(es), ${probe.visible} visible`);
        }
      }
      lines.push(
        '  heuristic pick: ' +
          (frame.heuristicInput
            ? `<${frame.heuristicInput.tag}> via ${frame.heuristicInput.via}` +
              (frame.heuristicInput.ambiguous ? ' (several candidates — consider setting a selector)' : '')
            : 'nothing found')
      );
    });
    box.textContent = lines.join('\n');
  }

  // ------------------------------------------------------- FR-22 import/export

  function exportSettings() {
    const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'tochato-autosend-settings.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function importSettings(file) {
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (err) {
      status('That file is not valid JSON.', 'err');
      return;
    }
    if (!storage.isPlainObject(parsed)) {
      status('That file does not contain settings.', 'err');
      return;
    }
    const preview = storage.normalize(storage.migrate(parsed).settings);
    const messageCount = preview.messages.filter((m) => m.text.trim()).length;
    const ok = window.confirm(
      `Replace your current settings?\n\n` +
        `Messages: ${messageCount}\n` +
        `Trigger: ${preview.trigger.mode}\n` +
        `Daily cap: ${preview.limits.dailyMaxSends}\n\n` +
        `This overwrites everything, including your current message text.`
    );
    if (!ok) return;
    // Never let an imported file silently switch sending back on.
    preview.enabled = false;
    settings = await storage.setSettings(preview);
    writeForm();
    status('Imported. Auto-send was left off — turn it on when you are ready.', 'ok');
  }

  async function resetSettings() {
    if (!window.confirm('Reset every setting, including your message text?')) return;
    settings = await storage.setSettings(storage.clone(storage.DEFAULTS));
    writeForm();
    status('Reset to defaults.', 'ok');
  }

  // ------------------------------------------------------------------ init

  (async function init() {
    i18n.apply(document);
    $('version').textContent = 'v' + env.ext.runtime.getManifest().version;
    if (location.hash === '#welcome') $('welcome').hidden = false;

    settings = await storage.getSettings();
    writeForm();

    $('saveBtn').addEventListener('click', save);
    $('testBtn').addEventListener('click', runSelectorTest);
    $('addOriginBtn').addEventListener('click', () => {
      settings.targetOrigins = readForm().targetOrigins.concat(['https://']);
      renderOrigins();
    });
    $('exportBtn').addEventListener('click', exportSettings);
    $('importBtn').addEventListener('click', () => $('importFile').click());
    $('importFile').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importSettings(file);
      e.target.value = '';
    });
    $('resetBtn').addEventListener('click', resetSettings);
    $('shortcutsLink').addEventListener('click', (e) => {
      e.preventDefault();
      const url = navigator.userAgent.includes('Firefox')
        ? 'about:addons'
        : 'chrome://extensions/shortcuts';
      env.ext.tabs.create({ url }).catch(() => {
        status('Open ' + url + ' manually to change the shortcut.', 'err');
      });
    });

    // Ctrl/Cmd+S saves, because this page is long enough to scroll past the button.
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        save();
      }
    });
  })();
})();
