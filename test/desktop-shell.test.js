'use strict';

// The desktop shell's original unit tests were not part of the installed build
// the source was recovered from. These cover the safety-critical pieces again.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const security = require('../desktop/security.cjs');
const { createDesktopUpdater } = require('../desktop/update-manager.cjs');
const { validateManifest } = require('../desktop/runtime-manager.cjs');
const { NATIVE_RUNTIME, cleanNativeEnvironment } = require('../desktop/native-runtime-manager.cjs');

test('only https links leave the app and only the local studio is trusted', () => {
  assert.equal(security.safeExternalUrl('https://www.patreon.com/BlackMixture'), 'https://www.patreon.com/BlackMixture');
  for (const bad of ['http://example.com', 'file:///C:/Windows/system32', 'javascript:alert(1)', 'https://user:pass@example.com', 'ms-settings:', '']) {
    assert.equal(security.safeExternalUrl(bad), null, bad);
  }
  const studio = 'http://127.0.0.1:65274/';
  assert.equal(security.sameStudioOrigin('http://127.0.0.1:65274/api/meta', studio), true);
  for (const bad of ['http://127.0.0.1:1234/', 'https://127.0.0.1:65274/', 'http://localhost:65274/', 'http://user@127.0.0.1:65274/', 'http://evil.test/']) {
    assert.equal(security.sameStudioOrigin(bad, studio), false, bad);
  }
  assert.equal(security.sameDocument('file:///app/index.html#models', 'file:///app/index.html'), true);
  assert.equal(security.sameDocument('file:///app/other.html', 'file:///app/index.html'), false);
});

test('every window is sandboxed without Node access', () => {
  const preferences = security.secureWebPreferences('/app/preload.cjs', 'persist:studio');
  assert.deepEqual({ contextIsolation: preferences.contextIsolation, sandbox: preferences.sandbox, nodeIntegration: preferences.nodeIntegration,
    webSecurity: preferences.webSecurity, webviewTag: preferences.webviewTag, allowRunningInsecureContent: preferences.allowRunningInsecureContent },
  { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false });
  const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.cjs'), 'utf8');
  assert.match(main, /setWindowOpenHandler\(\(\{ url \}\) => \{ external\(url\); return \{ action: 'deny' \}; \}\)/, 'new windows always open in the browser, never inside the app');
});

function updater({ packaged = true, buildInfo, channel } = {}) {
  const autoUpdater = Object.assign(new EventEmitter(), { checkForUpdates: async () => ({}), downloadUpdate: async () => [], quitAndInstall() {} });
  const states = [];
  const instance = createDesktopUpdater({ app: { isPackaged: packaged, getVersion: () => '1.4.0-alpha.11', getAppPath: () => __dirname },
    autoUpdater, onState: state => states.push(state), platform: 'win32', channel,
    buildInfo: buildInfo || { version: '1.4.0-alpha.11', updatesEnabled: true, publisher: 'Black Mixture LLC', platform: 'win32' } });
  return { instance, autoUpdater, states };
}

test('unsigned previews and source runs never auto-update', async () => {
  const unsigned = updater({ buildInfo: { version: '1.4.0-alpha.11', updatesEnabled: false, publisher: '', platform: 'win32' } });
  assert.equal(unsigned.instance.getState().enabled, false);
  assert.match(unsigned.instance.getState().message, /unsigned preview/);
  await assert.rejects(async () => unsigned.instance.check());
  const noPublisher = updater({ buildInfo: { version: '1.4.0-alpha.11', updatesEnabled: true, publisher: '', platform: 'win32' } });
  assert.equal(noPublisher.instance.getState().enabled, false, 'Windows updates require a signed publisher');
  const source = updater({ packaged: false });
  assert.equal(source.instance.getState().enabled, false);
  assert.match(source.instance.getState().message, /signed installed releases/);
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'desktop', 'build-info.json'), 'utf8'));
  assert.equal(updater({ buildInfo: shipped }).instance.getState().enabled, false, 'this repository builds unsigned previews');
});

test('a signed build follows update events and keeps prereleases behind the Preview channel', () => {
  const { instance, autoUpdater, states } = updater();
  assert.equal(instance.getState().enabled, true);
  assert.equal(autoUpdater.allowPrerelease, false);
  autoUpdater.emit('update-available', { version: '1.4.1' });
  assert.equal(instance.getState().status, 'available'); assert.equal(instance.getState().availableVersion, '1.4.1');
  autoUpdater.emit('download-progress', { percent: 250, transferred: 5, total: 10, bytesPerSecond: 1 });
  assert.equal(instance.getState().progress.percent, 100);
  autoUpdater.emit('update-downloaded', { version: '1.4.1' });
  assert.equal(instance.getState().status, 'downloaded');
  assert.equal(instance.setChannel('preview').channel, 'preview');
  assert.equal(autoUpdater.allowPrerelease, true);
  assert.equal(instance.getState().availableVersion, null, 'changing channel forgets the previous offer');
  assert.throws(() => instance.setChannel('nightly'), { code: 'desktop_update_channel' });
  assert.ok(states.length >= 4);
  autoUpdater.emit('error', new Error('network down'));
  assert.equal(instance.getState().status, 'error'); assert.equal(instance.getState().error.message, 'network down');
});

test('the bundled ComfyUI manifests are valid and pin every download by hash', () => {
  for (const name of ['runtime-manifest.json', 'runtime-manifest-modern.json']) {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'desktop', name), 'utf8'));
    assert.doesNotThrow(() => validateManifest(manifest), name);
    for (const asset of manifest.assets) {
      assert.match(asset.url, /^https:\/\/github\.com\//, asset.id);
      assert.match(asset.sha256, /^[a-f0-9]{64}$/, asset.id);
      assert.ok(Number.isSafeInteger(asset.bytes) && asset.bytes > 0, asset.id);
    }
  }
});

test('the built-in engine pins its tools by hash and ignores the host Python environment', () => {
  for (const asset of [NATIVE_RUNTIME.uv, NATIVE_RUNTIME.inferenceCore, NATIVE_RUNTIME.rtxVideo]) {
    assert.match(asset.url, /^https:\/\//, asset.id);
    assert.match(asset.sha256, /^[a-f0-9]{64}$/, asset.id);
  }
  const cleaned = cleanNativeEnvironment({ PATH: 'C:\\Windows', PYTHONPATH: 'C:\\evil', PIP_INDEX_URL: 'http://evil', VIRTUAL_ENV: 'C:\\venv',
    CONDA_PREFIX: 'C:\\conda', HF_TOKEN: 'secret', COMFYUI_PATH: 'C:\\comfy', SystemRoot: 'C:\\Windows' }, 'C:\\runtime');
  for (const key of ['PYTHONPATH', 'PIP_INDEX_URL', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'HF_TOKEN', 'COMFYUI_PATH']) assert.equal(cleaned[key], undefined, key);
  assert.equal(cleaned.PYTHONNOUSERSITE, '1');
  assert.equal(cleaned.SystemRoot, 'C:\\Windows');
});
test('people on the built-in engine are told where the other workflows are', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const settings = fs.readFileSync(path.join(__dirname, '..', 'public', 'desktop-settings.js'), 'utf8');
  assert.match(html, /id="desktopEngineMoreWorkflows" hidden>[^<]*Director, Smart mode, Klein editing[^<]*ComfyUI compatibility/);
  assert.match(settings, /el\('desktopEngineMoreWorkflows'\)\.hidden = engineName !== 'Mix Studio' \|\| !view\.ready/);
  const launcher = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'renderer', 'index.html'), 'utf8');
  assert.match(launcher, /value="managed">[\s\S]{0,260}Every Mix Studio workflow, including Director, Smart mode, Klein editing and photo to 3D/);
  assert.match(launcher, /value="native" checked>[\s\S]{0,260}Nothing else to install/);
});
test('the ComfyUI setup keeps its folders short enough for Windows path limits', () => {
  const { runtimeFolderName, runtimePathHeadroom, LONGEST_RUNTIME_PATH } = require('../desktop/runtime-manager.cjs');
  const win = path.win32;
  assert.equal(runtimeFolderName('7cd4e493-4398-42b1-a845-d2657bdec1f6'), 'v-7cd4e493');
  // A default install lives under %APPDATA%\mix-studio\runtime. With the old
  // "<manifest id>-<uuid>" folder name ComfyUI's Python could not load its own
  // modules there and exited during startup.
  const typical = 'C:\\Users\\natha\\AppData\\Roaming\\mix-studio\\runtime';
  assert.ok(runtimePathHeadroom(typical, win) >= 20, 'a normal profile has room to spare');
  assert.ok(runtimePathHeadroom('C:\\Users\\christopher.johnson-smith\\AppData\\Roaming\\mix-studio\\runtime', win) >= 0, 'long user names still fit');
  assert.ok(runtimePathHeadroom('D:\\' + 'deep\\'.repeat(16) + 'runtime', win) < 0, 'a very deep folder is refused up front');
  const oldName = 'comfyui-v0.42.1-cu130-mingit-2.56.0.2-7cd4e493-4398-42b1-a845-d2657bdec1f6';
  assert.ok(win.join(typical, 'versions', oldName).length + 1 + LONGEST_RUNTIME_PATH + 25 > 259, 'the old name overflowed, which is the bug this guards against');
  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'runtime-manager.cjs'), 'utf8');
  assert.match(source, /const destination = path\.join\(root, 'versions', short\)/);
  assert.match(source, /code: 'runtime_path_too_long'/);
});