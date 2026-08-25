/**
 * Loads background.js in a stubbed extension environment.
 *
 * Two jobs:
 *   1. catch anything that throws at load time — the failure that surfaces as
 *      "Service worker registration failed" with no further explanation;
 *   2. drive real messages through the real onMessage handler, with a
 *      controllable clock, so the cooldown and the volume caps are tested as
 *      the background actually enforces them.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function makeChromeStub() {
  const listeners = {};
  const store = { local: {}, sync: {}, session: {} };
  const calls = [];

  const area = (name) => ({
    async get(key) {
      const bag = store[name];
      if (key == null) return Object.assign({}, bag);
      return bag[key] === undefined ? {} : { [key]: bag[key] };
    },
    async set(obj) {
      Object.assign(store[name], JSON.parse(JSON.stringify(obj)));
    },
    async setAccessLevel(o) {
      calls.push('setAccessLevel:' + o.accessLevel);
    }
  });

  const event = (name) => ({
    addListener(fn) {
      (listeners[name] = listeners[name] || []).push(fn);
    }
  });

  return {
    chrome: {
      runtime: {
        id: 'stub-extension-id',
        getManifest: () => ({ version: '1.0.0' }),
        getURL: (p) => 'chrome-extension://stub/' + p,
        onMessage: event('runtime.onMessage'),
        onInstalled: event('runtime.onInstalled'),
        onStartup: event('runtime.onStartup'),
        async sendMessage() {
          throw new Error('Receiving end does not exist.');
        }
      },
      storage: {
        local: area('local'),
        sync: area('sync'),
        session: area('session'),
        onChanged: event('storage.onChanged')
      },
      tabs: {
        async query() {
          return [];
        },
        async sendMessage() {
          throw new Error('Receiving end does not exist.');
        },
        onRemoved: event('tabs.onRemoved')
      },
      action: {
        async setBadgeText(o) {
          calls.push('badge:' + o.text);
        },
        async setBadgeBackgroundColor() {}
      },
      commands: { onCommand: event('commands.onCommand') },
      scripting: {
        async executeScript() {
          return [];
        }
      }
    },
    listeners,
    store,
    calls
  };
}

function loadBackground() {
  const stub = makeChromeStub();
  const clock = { now: 1700000000000 };
  const RealDate = Date;

  // A Date whose "now" we control, so cooldown and day-rollover are testable.
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(clock.now);
      else super(...args);
    }
    static now() {
      return clock.now;
    }
  }

  const sandbox = {
    chrome: stub.chrome,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date: FakeDate,
    Math,
    JSON,
    Promise,
    URL,
    URLSearchParams,
    Set,
    Map,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const context = vm.createContext(sandbox);
  sandbox.importScripts = (...files) => {
    for (const file of files) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
    }
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), context, {
    filename: 'background.js'
  });

  const handler = () => stub.listeners['runtime.onMessage'][0];
  const send = (type, payload, sender) =>
    new Promise((resolve) => {
      const handled = handler()(
        { __tas: 1, type, payload: payload || {} },
        sender || { tab: { id: 1 }, frameId: 0 },
        resolve
      );
      if (!handled) resolve(undefined);
    });

  return { sandbox, stub, clock, send };
}

/** Most tests need auto-send on; the default is off by design (FR-3). */
async function enabled() {
  const ctx = loadBackground();
  await ctx.send('TOGGLE_ENABLED', { value: true });
  return ctx;
}

test('background.js loads without throwing', () => {
  const { sandbox } = loadBackground();
  assert.ok(sandbox.TAS, 'importScripts should have populated TAS');
  for (const mod of ['env', 'msg', 'storage', 'selectors', 'stateMachine']) {
    assert.ok(sandbox.TAS[mod], `background needs TAS.${mod}`);
  }
});

test('background registers every listener it needs', () => {
  const { stub } = loadBackground();
  for (const name of [
    'runtime.onMessage',
    'runtime.onInstalled',
    'runtime.onStartup',
    'commands.onCommand',
    'tabs.onRemoved'
  ]) {
    assert.ok(stub.listeners[name] && stub.listeners[name].length, `missing listener: ${name}`);
  }
});

test('the background refuses to authorise a send while auto-send is off', async () => {
  const { send } = loadBackground();
  const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:a' });
  assert.equal(claim.granted, false);
  assert.equal(claim.reason, 'disabled', 'the off switch is enforced server-side, not just in the page');
});

test('only one frame can hold the send slot at a time', async () => {
  const { send } = await enabled();

  const first = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:a' }, { tab: { id: 1 }, frameId: 0 });
  assert.equal(first.granted, true);

  const second = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:b' }, { tab: { id: 1 }, frameId: 7 });
  assert.equal(second.granted, false);
  assert.equal(second.reason, 'flow-in-progress', 'a second frame must not send concurrently');

  await send('RELEASE_SEND_SLOT', { token: first.token, ok: true });
});

test('the cooldown holds after a successful send and lifts on time (FR-13)', async () => {
  const { send, clock } = await enabled();

  const first = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:a' });
  await send('RELEASE_SEND_SLOT', { token: first.token, ok: true });

  const tooSoon = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:b' });
  assert.equal(tooSoon.reason, 'cooldown');
  assert.equal(tooSoon.retryInMs, 8000, 'the default gap is 8s');

  clock.now += 7999;
  assert.equal((await send('CLAIM_SEND_SLOT', { conversationKey: 'u:b' })).granted, false);

  clock.now += 2;
  assert.equal((await send('CLAIM_SEND_SLOT', { conversationKey: 'u:b' })).granted, true);
});

test('a cancelled send gives the cooldown back', async () => {
  const { send } = await enabled();
  const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:a' });
  await send('RELEASE_SEND_SLOT', { token: claim.token, ok: false, cancelled: true });

  const next = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:b' });
  assert.equal(next.granted, true, 'changing your mind must not burn the cooldown');
});

test('a failed send keeps the cooldown, so a broken setup cannot hammer the site', async () => {
  const { send } = await enabled();
  const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:a' });
  await send('RELEASE_SEND_SLOT', { token: claim.token, ok: false, hardFailure: true });

  const next = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:b' });
  assert.equal(next.reason, 'cooldown');
});

test('a stale token cannot release another flow', async () => {
  const { send } = await enabled();
  const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:a' });

  const bad = await send('RELEASE_SEND_SLOT', { token: 'not-the-token', ok: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'stale-token');

  const good = await send('RELEASE_SEND_SLOT', { token: claim.token, ok: true });
  assert.equal(good.ok, true);
});

test('FR-24: consecutive hard failures disable auto-send', async () => {
  const { send, clock } = await enabled();

  let release;
  for (let i = 0; i < 3; i++) {
    const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:' + i });
    assert.equal(claim.granted, true, `claim ${i} should be granted`);
    release = await send('RELEASE_SEND_SLOT', { token: claim.token, ok: false, hardFailure: true });
    clock.now += 8001; // wait out the cooldown the failure held
  }

  assert.equal(release.consecutiveErrors, 3);
  assert.equal(release.autoDisabled, true, 'three failures must stop the loop');
  assert.equal((await send('GET_SNAPSHOT', {})).settings.enabled, false);

  const blocked = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:after' });
  assert.equal(blocked.reason, 'disabled');
});

test('turning auto-send back on clears the error latch', async () => {
  const { send, clock } = await enabled();
  for (let i = 0; i < 3; i++) {
    const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:' + i });
    await send('RELEASE_SEND_SLOT', { token: claim.token, ok: false, hardFailure: true });
    clock.now += 8001;
  }
  await send('TOGGLE_ENABLED', { value: true });
  assert.equal((await send('CLAIM_SEND_SLOT', { conversationKey: 'u:fresh' })).granted, true);
});

test('the daily cap is enforced and resets the next day (review item 8)', async () => {
  const { send, clock, sandbox } = await enabled();
  const settings = (await send('GET_SNAPSHOT', {})).settings;
  settings.limits.dailyMaxSends = 2;
  await sandbox.TAS.storage.setSettings(settings);

  for (let i = 0; i < 2; i++) {
    const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:' + i });
    assert.equal(claim.granted, true, `send ${i + 1} of the daily allowance`);
    await send('RELEASE_SEND_SLOT', { token: claim.token, ok: true });
    clock.now += 8001;
  }

  const capped = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:third' });
  assert.equal(capped.reason, 'daily-limit-reached');

  clock.now += 24 * 60 * 60 * 1000; // next day
  assert.equal((await send('CLAIM_SEND_SLOT', { conversationKey: 'u:tomorrow' })).granted, true);
});

test('the consecutive-auto-send run pauses automation until a human sends', async () => {
  const { send, clock, sandbox } = await enabled();
  const settings = (await send('GET_SNAPSHOT', {})).settings;
  settings.limits.maxConsecutiveAutoSends = 2;
  await sandbox.TAS.storage.setSettings(settings);

  for (let i = 0; i < 2; i++) {
    const claim = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:' + i, manual: false });
    await send('RELEASE_SEND_SLOT', { token: claim.token, ok: true, manual: false });
    clock.now += 8001;
  }

  const auto = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:x', manual: false });
  assert.equal(auto.reason, 'auto-run-limit-reached');

  const manual = await send('CLAIM_SEND_SLOT', { conversationKey: 'u:x', manual: true });
  assert.equal(manual.granted, true, 'a human can always still send by hand');
  await send('RELEASE_SEND_SLOT', { token: manual.token, ok: true, manual: true });
  clock.now += 8001;

  assert.equal(
    (await send('CLAIM_SEND_SLOT', { conversationKey: 'u:y', manual: false })).granted,
    true,
    'the manual send resets the automatic run'
  );
});

test('the log keeps the newest entries and can be cleared (FR-21)', async () => {
  const { send } = loadBackground();
  await send('LOG_EVENT', { ts: 1, state: 'sent', detail: 'first' });
  await send('LOG_EVENT', { ts: 2, state: 'skipped', detail: 'second' });

  let snapshot = await send('GET_SNAPSHOT', {});
  assert.equal(snapshot.volatile.log.length, 2);
  assert.equal(snapshot.volatile.log[0].detail, 'second', 'newest first');

  await send('CLEAR_LOG', {});
  snapshot = await send('GET_SNAPSHOT', {});
  assert.equal(snapshot.volatile.log.length, 0);
});

test('GET_SNAPSHOT answers even with no active tab', async () => {
  const { send } = loadBackground();
  const snapshot = await send('GET_SNAPSHOT', {});
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.tab.onTarget, false);
  assert.ok(Array.isArray(snapshot.volatile.log));
});

test('unknown message types are ignored rather than answered', async () => {
  const { send } = loadBackground();
  assert.equal(await send('NOT_A_REAL_TYPE', {}), undefined);
});

test('onInstalled opens session storage to content scripts (review item 6)', async () => {
  const { stub } = loadBackground();
  const onInstalled = stub.listeners['runtime.onInstalled'][0];
  await onInstalled({ reason: 'update' });
  assert.ok(
    stub.calls.some((c) => c === 'setAccessLevel:TRUSTED_AND_UNTRUSTED_CONTEXTS'),
    'the default access level excludes content scripts and reads return empty'
  );
});
