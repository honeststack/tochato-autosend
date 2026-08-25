#!/usr/bin/env node
/**
 * build.js — produces dist/chrome and dist/firefox.
 *
 * The only real transform is the manifest. Firefox MV3 does NOT accept
 * `background.service_worker` (review item 5): it needs `background.scripts`,
 * which also means the shared lib files must be listed explicitly there,
 * because an event page has no importScripts().
 *
 * Flags:
 *   --dev            also match http://localhost and 127.0.0.1 (mock harness)
 *   --zip <target>   zip the built folder (chrome | firefox | all)
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const SOURCES = [
  'background.js',
  'content.js',
  'popup.html',
  'popup.js',
  'options.html',
  'options.js',
  'ui.css',
  'lib',
  '_locales',
  'icons'
];

const DEV_ORIGINS = ['http://localhost/*', 'http://127.0.0.1/*'];

const LIB_ORDER = [
  'lib/env.js',
  'lib/messaging.js',
  'lib/storage.js',
  'lib/selectors.js',
  'lib/stateMachine.js'
];

function args() {
  const argv = process.argv.slice(2);
  return {
    dev: argv.includes('--dev'),
    zip: argv.includes('--zip') ? argv[argv.indexOf('--zip') + 1] || 'all' : null
  };
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function copy(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) copy(path.join(src, entry), path.join(dest, entry));
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function addDevOrigins(manifest) {
  manifest.host_permissions = manifest.host_permissions.concat(DEV_ORIGINS);
  manifest.content_scripts[0].matches = manifest.content_scripts[0].matches.concat(DEV_ORIGINS);
  return manifest;
}

function firefoxManifest(base) {
  const m = JSON.parse(JSON.stringify(base));
  // Event page, not a service worker, and no importScripts: list the modules.
  m.background = { scripts: LIB_ORDER.concat(['background.js']) };
  m.browser_specific_settings = {
    gecko: {
      id: 'tochato-autosend@example.invalid',
      strict_min_version: '121.0'
    }
  };
  // Firefox grants host permissions post-install; the extension already
  // handles the not-yet-granted state (content script simply never runs).
  return m;
}

function chromeManifest(base) {
  const m = JSON.parse(JSON.stringify(base));
  m.minimum_chrome_version = '111';
  return m;
}

function zipDir(dir, outFile) {
  rmrf(outFile);
  try {
    if (process.platform === 'win32') {
      execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `Compress-Archive -Path '${dir}\\*' -DestinationPath '${outFile}' -Force`],
        { stdio: 'inherit' }
      );
    } else {
      execFileSync('zip', ['-qr', outFile, '.'], { cwd: dir, stdio: 'inherit' });
    }
    console.log('  zipped ->', path.relative(ROOT, outFile));
  } catch (err) {
    console.warn('  zip skipped (no archiver available):', err.message);
  }
}

function buildTarget(name, manifest, opts) {
  const out = path.join(DIST, name);
  rmrf(out);
  fs.mkdirSync(out, { recursive: true });
  for (const entry of SOURCES) {
    const src = path.join(ROOT, entry);
    if (!fs.existsSync(src)) {
      console.warn('  missing (skipped):', entry);
      continue;
    }
    copy(src, path.join(out, entry));
  }
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  if (opts.dev) {
    // targetOrigins is a SECOND gate behind the manifest: the content script
    // stands down when the page is not in it. Widening only the manifest would
    // leave the mock harness silently dead, so widen the defaults to match.
    const storagePath = path.join(out, 'lib', 'storage.js');
    const before = fs.readFileSync(storagePath, 'utf8');
    const needle = "targetOrigins: ['https://tochato.com/*', 'https://*.tochato.com/*'],";
    if (!before.includes(needle)) {
      throw new Error('build --dev could not patch targetOrigins in lib/storage.js');
    }
    const replacement =
      'targetOrigins: [\n' +
      "      'https://tochato.com/*',\n" +
      "      'https://*.tochato.com/*',\n" +
      DEV_ORIGINS.map((o) => `      '${o}'`).join(',\n') +
      '\n    ],';
    fs.writeFileSync(storagePath, before.replace(needle, replacement));
  }

  console.log(`built dist/${name}${opts.dev ? ' (dev origins included)' : ''}`);
  return out;
}

function main() {
  const opts = args();
  let base = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  if (opts.dev) base = addDevOrigins(base);

  fs.mkdirSync(DIST, { recursive: true });
  const chromeDir = buildTarget('chrome', chromeManifest(base), opts);
  const firefoxDir = buildTarget('firefox', firefoxManifest(base), opts);

  if (opts.zip === 'chrome' || opts.zip === 'all') {
    zipDir(chromeDir, path.join(DIST, 'tochato-autosend-chrome.zip'));
  }
  if (opts.zip === 'firefox' || opts.zip === 'all') {
    zipDir(firefoxDir, path.join(DIST, 'tochato-autosend-firefox.zip'));
  }
}

main();
