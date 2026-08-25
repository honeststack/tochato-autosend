/**
 * Structural checks that stand in for "load it in a browser and see".
 *
 * Every failure mode here produces the same symptom in the wild — a silently
 * dead popup or content script with one ReferenceError in a console nobody is
 * looking at — so they are worth catching mechanically.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const MODULES = [
  'env', 'msg', 'storage', 'selectors', 'inserter',
  'sender', 'conversation', 'stateMachine', 'indicator', 'i18n'
];

/** Modules it pulled out of globalThis.TAS in its destructuring line. */
function modulesDestructuredBy(source) {
  const match = source.match(/const\s*\{([^}]*)\}\s*=\s*(?:globalThis\.TAS|TAS)\s*;/);
  if (!match) return null;
  return match[1].split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Names bound locally in a file (params, consts). Two module names collide with
 * ordinary local names — `sender` is also the messaging callback's parameter,
 * and `indicator` is also a settings sub-object — so a file that binds the name
 * itself is skipped rather than guessed at.
 */
function locallyBound(source) {
  const names = new Set();
  const params = [
    ...source.matchAll(/function\s*\w*\s*\(([^)]*)\)/g),
    ...source.matchAll(/\(([^)]*)\)\s*=>/g),
    ...source.matchAll(/catch\s*\(([^)]*)\)/g)
  ];
  for (const match of params) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(/[\s=]/)[0];
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  for (const match of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) {
    names.add(match[1]);
  }
  return names;
}

/**
 * Modules an entry script dereferences, e.g. `selectors.isVisible`.
 * The lookbehind keeps `settings.indicator.show` from reading as the module.
 */
function modulesUsedBy(source) {
  const bound = locallyBound(source);
  const destructured = new Set(modulesDestructuredBy(source) || []);
  return MODULES.filter((name) => {
    if (bound.has(name) && !destructured.has(name)) return false;
    return new RegExp(`(?<![.\\w$])${name}\\s*\\.`).test(source);
  });
}

for (const entry of ['popup.js', 'options.js', 'content.js']) {
  test(`${entry} destructures every TAS module it uses`, () => {
    const source = read(entry);
    const declared = modulesDestructuredBy(source);
    assert.ok(declared, `${entry} should destructure from globalThis.TAS`);
    for (const used of modulesUsedBy(source)) {
      assert.ok(
        declared.includes(used),
        `${entry} uses ${used}.* but never destructures it — that is a ReferenceError at runtime`
      );
    }
  });
}

test('every page loads the lib files its script needs, in dependency order', () => {
  const pages = { 'popup.html': 'popup.js', 'options.html': 'options.js' };
  for (const [page, script] of Object.entries(pages)) {
    const html = read(page);
    const loaded = [...html.matchAll(/<script src="(lib\/[^"]+)"><\/script>/g)].map((m) => m[1]);
    const used = modulesUsedBy(read(script));
    for (const mod of used) {
      assert.ok(
        loaded.includes(`lib/${mod === 'msg' ? 'messaging' : mod}.js`),
        `${page} uses ${mod} but never loads lib/${mod}.js`
      );
    }
    // env must come first: every other module's factory reads TAS.env.
    assert.equal(loaded[0], 'lib/env.js', `${page} must load lib/env.js first`);
  }
});

test('the manifest injects every lib the content script needs, before it', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const files = manifest.content_scripts[0].js;
  assert.equal(files[files.length - 1], 'content.js', 'content.js must load last');
  assert.equal(files[0], 'lib/env.js', 'env.js must load first');

  for (const mod of modulesUsedBy(read('content.js'))) {
    const file = `lib/${mod === 'msg' ? 'messaging' : mod}.js`;
    assert.ok(files.includes(file), `content.js uses ${mod} but the manifest never injects ${file}`);
  }

  // inserter's factory consumes TAS.selectors; sender's consumes both.
  assert.ok(files.indexOf('lib/selectors.js') < files.indexOf('lib/inserter.js'));
  assert.ok(files.indexOf('lib/inserter.js') < files.indexOf('lib/sender.js'));
});

test('the background imports every lib it uses', () => {
  const source = read('background.js');
  const imported = [...source.matchAll(/'(lib\/[^']+)'/g)].map((m) => m[1]);
  for (const mod of modulesUsedBy(source)) {
    const file = `lib/${mod === 'msg' ? 'messaging' : mod}.js`;
    assert.ok(imported.includes(file), `background.js uses ${mod} but never imports ${file}`);
  }
});

test('every msg.TYPES.X referenced anywhere actually exists', () => {
  const declared = Object.keys(require('../lib/messaging.js').TYPES);
  for (const file of ['background.js', 'content.js', 'popup.js', 'options.js']) {
    const used = [...read(file).matchAll(/msg\.TYPES\.([A-Z_]+)/g)].map((m) => m[1]);
    for (const type of used) {
      assert.ok(declared.includes(type), `${file} references msg.TYPES.${type}, which is not defined`);
    }
  }
});

test('every message type the background routes is one a caller sends', () => {
  const background = read('background.js');
  const routed = [...background.matchAll(/\[msg\.TYPES\.([A-Z_]+)\]:/g)].map((m) => m[1]);
  const callers = ['content.js', 'popup.js', 'options.js'].map(read).join('\n');
  for (const type of routed) {
    assert.ok(
      new RegExp(`msg\\.TYPES\\.${type}\\b`).test(callers),
      `background routes ${type} but nothing ever sends it`
    );
  }
});

test('every getElementById in a page script exists in its HTML', () => {
  for (const [page, script] of Object.entries({ 'popup.html': 'popup.js', 'options.html': 'options.js' })) {
    const html = read(page);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const wanted = [...read(script).matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
    for (const id of wanted) {
      assert.ok(ids.has(id), `${script} looks up #${id}, which does not exist in ${page}`);
    }
  }
});

test('every settings path the options form binds actually exists in the schema', () => {
  const defaults = require('../lib/storage.js').DEFAULTS;
  const source = read('options.js');
  const getters = [...source.matchAll(/\(s\) => s\.([A-Za-z.]+)/g)].map((m) => m[1]);
  assert.ok(getters.length > 15, 'expected the options FIELDS table to be found');
  for (const chain of getters) {
    let node = defaults;
    for (const key of chain.split('.')) {
      assert.ok(
        node !== undefined && Object.prototype.hasOwnProperty.call(node, key),
        `options.js binds settings.${chain}, which is not in the schema`
      );
      node = node[key];
    }
  }
});

test('the content script and the manifest agree on the default target origins', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const defaults = require('../lib/storage.js').DEFAULTS.targetOrigins;
  const selectors = require('../lib/selectors.js');
  // Every origin the manifest injects into must be one the content script will
  // act on, or the script loads and immediately stands down (a silent failure).
  for (const pattern of manifest.content_scripts[0].matches) {
    const sample = pattern.replace('*://', 'https://').replace('*.', '').replace(/\/\*$/, '/');
    assert.ok(
      selectors.originMatches(defaults, sample),
      `the manifest injects into ${pattern} but the default targetOrigins would stand down there`
    );
  }
});

test('the locale file covers every __MSG__ key and every data-i18n key', () => {
  const locale = JSON.parse(read('_locales/en/messages.json'));
  const manifestKeys = [...read('manifest.json').matchAll(/__MSG_(\w+)__/g)].map((m) => m[1]);
  const htmlKeys = [...(read('popup.html') + read('options.html')).matchAll(/data-i18n="([^"]+)"/g)]
    .map((m) => m[1]);
  for (const key of [...manifestKeys, ...htmlKeys]) {
    assert.ok(locale[key], `missing locale string: ${key}`);
  }
});
