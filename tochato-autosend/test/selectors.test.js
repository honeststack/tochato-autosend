const test = require('node:test');
const assert = require('node:assert');
const selectors = require('../lib/selectors.js');

const TARGETS = ['https://tochato.com/*', 'https://*.tochato.com/*'];

test('FR-10: only the configured origins match', () => {
  assert.ok(selectors.originMatches(TARGETS, 'https://tochato.com/'));
  assert.ok(selectors.originMatches(TARGETS, 'https://tochato.com/links/launchapp'));
  assert.ok(selectors.originMatches(TARGETS, 'https://talk.tochato.com/room/9'));
  assert.ok(!selectors.originMatches(TARGETS, 'http://tochato.com/'), 'http is not https');
  assert.ok(!selectors.originMatches(TARGETS, 'https://tochato.com.evil.example/'));
  assert.ok(!selectors.originMatches(TARGETS, 'https://nottochato.com/'));
  assert.ok(!selectors.originMatches(TARGETS, 'https://example.com/'));
});

test('a bare wildcard subdomain pattern still matches the apex', () => {
  assert.ok(selectors.originMatches(['https://*.tochato.com/*'], 'https://tochato.com/x'));
});

test('path patterns are honoured', () => {
  const p = ['https://tochato.com/chat/*'];
  assert.ok(selectors.originMatches(p, 'https://tochato.com/chat/42'));
  assert.ok(!selectors.originMatches(p, 'https://tochato.com/about'));
});

test('malformed input is rejected, not thrown', () => {
  assert.equal(selectors.originMatches(TARGETS, 'not a url'), false);
  assert.equal(selectors.originMatches(['garbage'], 'https://tochato.com/'), false);
  assert.equal(selectors.originMatches(undefined, 'https://tochato.com/'), false);
});

test('dev origins can be added for the mock harness', () => {
  const dev = TARGETS.concat(['http://localhost/*']);
  assert.ok(selectors.originMatches(dev, 'http://localhost:8777/?variant=plain'));
});

test('validatePattern accepts real match patterns and rejects junk', () => {
  assert.ok(selectors.validatePattern('https://tochato.com/*'));
  assert.ok(selectors.validatePattern('https://*.tochato.com/*'));
  assert.ok(selectors.validatePattern('*://tochato.com/*'));
  assert.ok(!selectors.validatePattern('tochato.com'));
  assert.ok(!selectors.validatePattern('ftp://tochato.com/*'));
  assert.ok(!selectors.validatePattern(''));
});

test('safeQueryAll reports an invalid selector instead of throwing (section 15)', () => {
  const fakeScope = {
    querySelectorAll(sel) {
      if (sel === '>>bad') throw new Error("'>>bad' is not a valid selector");
      return [];
    }
  };
  const bad = selectors.safeQueryAll(fakeScope, '>>bad');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not a valid selector/);

  const blank = selectors.safeQueryAll(fakeScope, '   ');
  assert.equal(blank.ok, true);
  assert.equal(blank.used, false, 'a blank selector means "use heuristics", not "no matches"');
});
