const test = require('node:test');
const assert = require('node:assert');
const storage = require('../lib/storage.js');
const sm = require('../lib/stateMachine.js');

function ctx(overrides) {
  return Object.assign(
    {
      settings: storage.normalize({ enabled: true }),
      manual: false,
      hasBody: true,
      inputPresent: true,
      inputEmpty: true,
      conversationKey: 'u:abc',
      conversationDone: false,
      hasInbound: true,
      inboundReason: 'checked',
      now: 1000,
      cooldownUntil: 0,
      dailyCount: 0,
      consecutiveAutoSends: 0
    },
    overrides
  );
}

test('a clean context passes', () => {
  assert.equal(sm.checkGuards(ctx({})).pass, true);
});

test('FR-9: disabled blocks automatic sends but not manual ones', () => {
  const settings = storage.normalize({ enabled: false });
  assert.equal(sm.checkGuards(ctx({ settings })).reason, 'disabled');
  assert.equal(sm.checkGuards(ctx({ settings, manual: true })).pass, true);
});

test('FR-7: a non-empty input aborts, and only an explicit opt-in overrides it', () => {
  assert.equal(sm.checkGuards(ctx({ inputEmpty: false })).reason, 'input-not-empty');
  assert.equal(
    sm.checkGuards(ctx({ inputEmpty: false, manual: true })).reason,
    'input-not-empty',
    'a manual send still protects typed text by default'
  );
  const settings = storage.normalize({ enabled: true, send: { overwriteOnManual: true } });
  assert.equal(sm.checkGuards(ctx({ inputEmpty: false, manual: true, settings })).pass, true);
});

test('FR-12: one auto-send per conversation; manual bypasses it deliberately', () => {
  assert.equal(sm.checkGuards(ctx({ conversationDone: true })).reason, 'already-sent-here');
  assert.equal(sm.checkGuards(ctx({ conversationDone: true, manual: true })).pass, true);
});

test('no conversation key means no automatic send', () => {
  assert.equal(sm.checkGuards(ctx({ conversationKey: '' })).reason, 'no-conversation-key');
});

test('FR-13: cooldown is reported last so it cannot mask a permanent problem', () => {
  const cooled = ctx({ now: 1000, cooldownUntil: 5000 });
  const verdict = sm.checkGuards(cooled);
  assert.equal(verdict.reason, 'cooldown');
  assert.equal(verdict.state, sm.S.COOLDOWN);
  assert.equal(verdict.retryInMs, 4000);

  // Same cooldown, but also no message body: the body is the real problem.
  assert.equal(sm.checkGuards(Object.assign(cooled, { hasBody: false })).reason, 'no-message-body');
});

test('volume limits bound the day, not just the rate (review item 8)', () => {
  const settings = storage.normalize({ enabled: true, limits: { dailyMaxSends: 5, maxConsecutiveAutoSends: 3 } });
  assert.equal(sm.checkGuards(ctx({ settings, dailyCount: 5 })).reason, 'daily-limit-reached');
  assert.equal(sm.checkGuards(ctx({ settings, consecutiveAutoSends: 3 })).reason, 'auto-run-limit-reached');
  assert.equal(
    sm.checkGuards(ctx({ settings, consecutiveAutoSends: 3, manual: true })).pass,
    true,
    'a human sending by hand resets the run'
  );
  assert.equal(
    sm.checkGuards(ctx({ settings, dailyCount: 5, manual: true })).reason,
    'daily-limit-reached',
    'the daily cap is hard — manual sends count too'
  );
});

test('the inbound-reply guard refuses to guess when unconfigured', () => {
  const settings = storage.normalize({ enabled: true, guards: { requireInboundMessage: true } });
  assert.equal(
    sm.checkGuards(ctx({ settings, inboundReason: 'unconfigured' })).reason,
    'inbound-guard-unconfigured'
  );
  assert.equal(sm.checkGuards(ctx({ settings, hasInbound: false })).reason, 'waiting-for-reply');
  assert.equal(sm.checkGuards(ctx({ settings, hasInbound: true })).pass, true);
});

test('transitions: only the documented edges are legal (section 11)', () => {
  assert.ok(sm.canTransition(sm.S.IDLE, sm.S.DETECTED));
  assert.ok(sm.canTransition(sm.S.ARMED, sm.S.CANCELLED));
  assert.ok(sm.canTransition(sm.S.SENDING, sm.S.SENT));
  assert.ok(!sm.canTransition(sm.S.IDLE, sm.S.SENDING), 'no sending without passing the guards');
  assert.ok(!sm.canTransition(sm.S.SENT, sm.S.SENDING), 'a finished flow cannot re-send');
});

test('the machine refuses illegal transitions instead of wedging', () => {
  const machine = sm.createMachine({});
  assert.equal(machine.state, sm.S.IDLE);
  assert.equal(machine.to(sm.S.SENDING), false);
  assert.equal(machine.state, sm.S.IDLE);
  assert.ok(machine.to(sm.S.DETECTED));
  assert.equal(machine.isBusy(), true, 'a busy machine drops new triggers (re-entrancy)');
  machine.reset();
  assert.equal(machine.state, sm.S.IDLE);
});

test('every state has indicator text', () => {
  for (const state of Object.values(sm.S)) {
    assert.ok(sm.INDICATOR_TEXT[state], `missing indicator text for ${state}`);
  }
});
