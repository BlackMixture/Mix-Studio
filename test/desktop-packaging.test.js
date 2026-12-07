'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts));

test('the native requirements lock matches the requirements exactly as checked out', () => {
  // desktop/native-runtime-manager.cjs refuses to set up when this digest differs.
  // A checkout that rewrites line endings would break every build made from it.
  const requirements = read('native-engine', 'requirements.txt');
  const lock = read('native-engine', 'requirements-windows.lock').toString();
  assert.equal(requirements.includes('\r\n'), false, 'requirements.txt must keep LF line endings');
  const digest = crypto.createHash('sha256').update(requirements).digest('hex');
  assert.ok(lock.includes(`# mix-studio-requirements-sha256: ${digest}\n`), 'the lock was generated from a different requirements.txt');
});

test('hash-checked and bundled desktop files are pinned to stable line endings', () => {
  const attributes = read('.gitattributes').toString();
  for (const rule of ['native-engine/** text=auto eol=lf', 'desktop/** text=auto eol=lf', 'third-party/** -text', 'companion/** -text']) {
    assert.ok(attributes.includes(rule), rule);
  }
  for (const file of ['worker.py', 'inference_core.py', 'model-manifest.json', 'download-catalog.json']) {
    assert.equal(read('native-engine', file).includes('\r\n'), false, file);
  }
});

test('the bundled Android companion matches its recorded size and checksum', () => {
  const companion = JSON.parse(read('companion', 'companion.json'));
  const apk = read('companion', companion.file);
  assert.equal(apk.length, companion.bytes);
  assert.equal(crypto.createHash('sha256').update(apk).digest('hex'), companion.sha256);
});

test('package metadata, build info and the release file agree on one version', () => {
  const pkg = JSON.parse(read('package.json')), release = JSON.parse(read('release.json')), build = JSON.parse(read('desktop', 'build-info.json'));
  assert.equal(release.version, pkg.version);
  assert.equal(build.version, pkg.version);
  assert.equal(pkg.main, 'desktop/main.cjs');
  assert.equal(pkg.build.appId, 'com.blackmixture.mixstudio', 'changing the app id would stop new installers from upgrading existing installs');
  assert.match(read('desktop', 'main.cjs').toString(), /setAppUserModelId\('com\.blackmixture\.mixstudio'\)/);
});

test('the installer bundles the server, the native engine and the notices the app expects', () => {
  const pkg = JSON.parse(read('package.json'));
  const backend = pkg.build.extraResources.find(entry => entry.to === 'backend');
  for (const pattern of ['server.js', 'release.json', 'LICENSE', 'lib/**', 'public/**', 'installer/**', 'native-engine/**']) assert.ok(backend.filter.includes(pattern), pattern);
  assert.ok(backend.filter.includes('!**/__pycache__/**'));
  assert.deepEqual(pkg.build.extraResources.filter(entry => entry.to !== 'backend').map(entry => entry.to).sort(), ['companion', 'third-party']);
  assert.ok(pkg.build.asarUnpack.includes('node_modules/7zip-bin/**'), 'the bundled extractor must be runnable from disk');
  assert.match(read('desktop', 'main.cjs').toString(), /app\.isPackaged \? path\.join\(resourcesPath, 'backend'\) : path\.resolve\(__dirname, '\.\.'\)/);
  for (const dev of ['electron', 'electron-builder']) assert.match(pkg.devDependencies[dev], /^\d+\.\d+\.\d+$/, dev + ' is pinned to an exact version');
});