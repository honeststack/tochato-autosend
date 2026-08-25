const test = require('node:test');
const assert = require('node:assert');
const storage = require('../lib/storage.js');

test('defaults ship with auto-send off (FR-3)', () => {
  assert.equal(storage.DEFAULTS.enabled, false);
  assert.equal(storage.DEFAULTS.messages.length, 1);
  assert.equal(storage.DEFAULTS.messages[0].text, '');
});

test('the default trigger covers clicking the box AND a new chat starting', () => {
  // 'conversation' alone is silent on sites whose URL never changes, and it
  // breaks the behaviour users expect first: click the box, get the message.
  assert.equal(storage.DEFAULTS.trigger.mode, 'both');
});

test('migrate v2 -> v3 promotes the old conversation-only default to both', () => {
  const v2 = { schemaVersion: 2, trigger: { mode: 'conversation', armOnFocusOnlyWhenEmpty: true } };
  assert.equal(storage.migrate(v2).settings.trigger.mode, 'both');

  // An explicit focus choice was deliberate and must survive.
  const explicit = { schemaVersion: 2, trigger: { mode: 'focus', armOnFocusOnlyWhenEmpty: true } };
  assert.equal(storage.migrate(explicit).settings.trigger.mode, 'focus');
});

test('migrate v1 chains all the way forward and keeps the old focus behaviour', () => {
  const v1 = { schemaVersion: 1, enabled: true, messages: [{ id: 'm1', text: 'hi' }] };
  const { settings, migrated } = storage.migrate(v1);
  assert.equal(migrated, true);
  assert.equal(settings.schemaVersion, storage.SCHEMA_VERSION, 'migrations must chain, not stop at v2');
  assert.equal(settings.trigger.mode, 'focus', 'a v1 user must not silently get a new trigger');
  assert.equal(settings.messages[0].text, 'hi');
  assert.equal(settings.limits.dailyMaxSends, 50, 'keys added after v1 get defaults');
});

test('migrate of a fresh install returns defaults', () => {
  const { settings, migrated } = storage.migrate(undefined);
  assert.equal(migrated, false);
  assert.deepEqual(settings.trigger, storage.DEFAULTS.trigger);
});

test('normalize clamps every documented range (section 13)', () => {
  const s = storage.normalize({
    timing: { preSendDelayMs: 99999, globalCooldownMs: 10, detectDebounceMs: -5 },
    limits: { dailyMaxSends: 9999, maxConsecutiveAutoSends: 0 },
    send: { method: 'telepathy', autoDisableAfterErrors: 100 },
    indicator: { position: 'middle' },
    messageStrategy: 'chaotic'
  });
  assert.equal(s.timing.preSendDelayMs, 10000);
  assert.equal(s.timing.globalCooldownMs, 3000, 'cooldown floor is a safeguard, not a preference');
  assert.equal(s.timing.detectDebounceMs, 0);
  assert.equal(s.limits.dailyMaxSends, 200);
  assert.equal(s.limits.maxConsecutiveAutoSends, 1);
  assert.equal(s.send.method, 'auto');
  assert.equal(s.send.autoDisableAfterErrors, 10);
  assert.equal(s.indicator.position, 'bottom-right');
  assert.equal(s.messageStrategy, 'fixed');
});

test('normalize repairs a broken message list rather than throwing', () => {
  const s = storage.normalize({ messages: [null, { id: 'a' }, { text: 'no id' }], activeMessageId: 'gone' });
  assert.equal(s.messages.length, 1);
  assert.equal(s.messages[0].id, 'a');
  assert.equal(s.messages[0].text, '');
  assert.equal(s.activeMessageId, 'a', 'a dangling active id falls back to the first message');
});

test('normalize never leaves targetOrigins empty', () => {
  assert.deepEqual(storage.normalize({ targetOrigins: [] }).targetOrigins, storage.DEFAULTS.targetOrigins);
  assert.deepEqual(storage.normalize({ targetOrigins: ['', '  '] }).targetOrigins, storage.DEFAULTS.targetOrigins);
});

test('mergeDefaults ignores values of the wrong type', () => {
  const merged = storage.mergeDefaults(storage.DEFAULTS, { enabled: 'yes', enableOnStartup: true });
  assert.equal(merged.enabled, false, 'a string cannot enable sending');
  assert.equal(merged.enableOnStartup, true);
});

test('pickMessage: fixed uses the active message, skipping blanks', () => {
  const s = storage.normalize({
    messages: [{ id: 'a', text: '' }, { id: 'b', text: 'hello' }],
    activeMessageId: 'a',
    messageStrategy: 'fixed'
  });
  assert.equal(storage.pickMessage(s, 0).id, 'b', 'a blank active message falls through to a usable one');
});

test('pickMessage: sequential rotates and returns null when nothing is usable', () => {
  const s = storage.normalize({
    messages: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }],
    messageStrategy: 'sequential'
  });
  assert.equal(storage.pickMessage(s, 0).id, 'a');
  assert.equal(storage.pickMessage(s, 1).id, 'b');
  assert.equal(storage.pickMessage(s, 2).id, 'a');
  assert.equal(storage.pickMessage(storage.normalize({}), 0), null);
});

test('appendLog keeps only the newest 20 entries, newest first (FR-21)', () => {
  const v = storage.clone(storage.VOLATILE_DEFAULTS);
  for (let i = 0; i < 25; i++) storage.appendLog(v, { ts: i, state: 'sent', detail: String(i) });
  assert.equal(v.log.length, storage.LOG_MAX);
  assert.equal(v.log[0].detail, '24');
  assert.equal(v.log[19].detail, '5');
});

test('the sync mirror never carries message bodies', () => {
  assert.ok(!storage.SYNC_KEYS.includes('messages'), 'message text can exceed the sync item quota');
});
