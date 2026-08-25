const test = require('node:test');
const assert = require('node:assert');
const conversation = require('../lib/conversation.js');

test('the url strategy ignores cache-busting noise', () => {
  const a = conversation.computeKey('url', { href: 'https://talk.tochato.com/room/7?utm_source=x&t=1699' });
  const b = conversation.computeKey('url', { href: 'https://talk.tochato.com/room/7?utm_source=y&t=1700' });
  assert.equal(a, b, 'the same room must not read as a new conversation on every render');
});

test('the url strategy distinguishes rooms, including hash routes', () => {
  const room7 = conversation.computeKey('url', { href: 'https://talk.tochato.com/#/room/7' });
  const room8 = conversation.computeKey('url', { href: 'https://talk.tochato.com/#/room/8' });
  assert.notEqual(room7, room8);
});

test('empty signals produce an empty key, which blocks auto-send', () => {
  assert.equal(conversation.computeKey('header', { headerText: '' }), '');
  assert.equal(conversation.computeKey('custom', { customText: '' }), '');
  assert.equal(conversation.computeKey('node', { nodeToken: '' }), '');
  assert.equal(conversation.computeKey('nonsense', {}), '');
});

test('the system-message strategy keys off the counter', () => {
  assert.notEqual(
    conversation.computeKey('system', { systemCounter: 1 }),
    conversation.computeKey('system', { systemCounter: 2 })
  );
});

test('the system-message regex matches the phrasings these sites use', () => {
  const hits = [
    "You're now chatting with a random stranger. Say hi!",
    'You are now talking to a stranger',
    'Connected to a new partner',
    'Stranger has connected'
  ];
  for (const line of hits) {
    assert.ok(conversation.SYSTEM_MESSAGE_RE.test(line), `should match: ${line}`);
  }
  assert.ok(!conversation.SYSTEM_MESSAGE_RE.test('hey how are you'), 'ordinary chat must not count');
});

test('normalizeUrl survives a non-url string', () => {
  assert.equal(conversation.normalizeUrl('nonsense'), 'nonsense');
});

test('the done set de-duplicates and is bounded', () => {
  const done = conversation.createDoneSet();
  done.add('a');
  done.add('a');
  assert.equal(done.size, 1);
  assert.ok(done.has('a'));

  for (let i = 0; i < conversation.DONE_KEYS_MAX + 10; i++) done.add('k' + i);
  assert.ok(done.size <= conversation.DONE_KEYS_MAX, 'a long session must not grow without bound');
  assert.ok(!done.has('k0'), 'the oldest keys are evicted first');
  assert.ok(done.has('k' + (conversation.DONE_KEYS_MAX + 9)));

  done.clear();
  assert.equal(done.size, 0);
});

test('a blank key is never marked done', () => {
  const done = conversation.createDoneSet();
  done.add('');
  assert.equal(done.size, 0);
});

test('the inbound guard reports why it could not check', () => {
  const doc = { querySelectorAll: () => [] };
  assert.deepEqual(
    conversation.hasInboundMessage(doc, { selectors: { inboundMessage: '' } }),
    { ok: false, reason: 'unconfigured' }
  );
  const throwing = {
    querySelectorAll() {
      throw new Error('bad selector');
    }
  };
  assert.equal(
    conversation.hasInboundMessage(throwing, { selectors: { inboundMessage: '>>x' } }).reason,
    'invalid-selector'
  );
  const withOne = { querySelectorAll: () => [{}] };
  assert.equal(conversation.hasInboundMessage(withOne, { selectors: { inboundMessage: '.in' } }).ok, true);
});
