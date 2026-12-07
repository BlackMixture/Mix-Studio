'use strict';

const fs = require('node:fs');
const path = require('node:path');

function updateError(code, message) {
  return Object.assign(new Error(message), { code });
}

function readBuildInfo(app) {
  try { return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'desktop', 'build-info.json'), 'utf8')); }
  catch { return {}; }
}

function createDesktopUpdater({ app, autoUpdater, prepareInstall, resumeAfterFailedInstall,
  onState = () => {}, buildInfo = readBuildInfo(app), platform = process.platform, channel = 'stable', now = Date.now }) {
  const supported = ['win32', 'darwin'].includes(platform);
  const enabled = Boolean(app.isPackaged && supported && buildInfo.updatesEnabled === true
    && buildInfo.platform === platform && (platform !== 'win32' || buildInfo.publisher));
  let operation = '';
  let downloaded = false;
  let rollback = null;
  let recovery = null;
  let installFailure = null;
  let preparingInstall = false;
  let installerInvoked = false;
  let failedQuitUntil = 0;
  let state = {
    enabled, status: enabled ? 'idle' : 'disabled', channel: channel === 'preview' ? 'preview' : 'stable',
    version: app.getVersion(), availableVersion: null, progress: null, error: null, checkedAt: null,
    message: enabled ? 'Check for a new desktop release.' : !app.isPackaged
      ? 'Desktop updates are available in signed installed releases.'
      : 'Automatic updates are disabled in this unsigned preview. Install a newer preview manually.',
  };

  function getState() {
    return { ...state, progress: state.progress && { ...state.progress }, error: state.error && { ...state.error } };
  }
  function publish(changes) {
    state = { ...state, ...changes };
    try { onState(getState()); } catch { /* UI callbacks cannot change update safety. */ }
    return getState();
  }
  function fail(error, status = 'error') {
    publish({ status, error: { code: error.code || 'desktop_update_failed', message: error.message }, message: error.message });
  }
  function recover() {
    if (recovery) return recovery;
    const restore = rollback || resumeAfterFailedInstall;
    rollback = null;
    recovery = Promise.resolve().then(async () => {
      try { await restore?.(); }
      finally {
        // Pinned electron-updater 6.8.11 leaves BaseUpdater's duplicate-install
        // latch set after an asynchronous NSIS launch failure. A backend restore
        // failure must not leave the next explicit install permanently blocked.
        if (installerInvoked && Object.hasOwn(autoUpdater, 'quitAndInstallCalled') && autoUpdater.quitAndInstallCalled === true) {
          autoUpdater.quitAndInstallCalled = false;
        }
      }
    });
    return recovery;
  }
  function configureChannel() {
    autoUpdater.allowPrerelease = state.channel === 'preview';
    autoUpdater.channel = state.channel === 'preview' ? 'beta' : 'latest';
    // Setting electron-updater.channel enables downgrades internally; reset it after every change.
    autoUpdater.allowDowngrade = false;
  }
  function assertAvailable() {
    if (!enabled) throw updateError('desktop_update_disabled', state.message);
    if (operation) throw updateError('desktop_update_busy', 'Another desktop update operation is in progress.');
  }
  function assertInstallerPresent() {
    if (platform !== 'win32') return;
    let descriptor;
    try {
      const file = autoUpdater.installerPath;
      if (typeof file !== 'string' || !file || !fs.lstatSync(file).isFile()) throw new Error('Missing installer');
      descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size === 0) throw new Error('Empty installer');
    } catch {
      downloaded = false;
      const error = updateError('desktop_update_cache_missing', 'The downloaded update is unavailable. Download it again before restarting.');
      publish({ status: 'available', progress: null, error: { code: error.code, message: error.message }, message: error.message });
      throw error;
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  }

  // No downloads or installations happen implicitly when a user closes an active generation.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.disableDifferentialDownload = false;
  configureChannel();

  autoUpdater.on('checking-for-update', () => publish({ status: 'checking', message: 'Checking for updates…', error: null }));
  autoUpdater.on('update-available', (info) => {
    downloaded = false;
    publish({ status: 'available', availableVersion: info.version, progress: null,
      message: `Mix Studio ${info.version} is available.`, error: null });
  });
  autoUpdater.on('update-not-available', () => {
    downloaded = false;
    publish({ status: 'idle', availableVersion: null, progress: null, message: 'Mix Studio is up to date.', error: null });
  });
  autoUpdater.on('download-progress', (progress) => publish({ status: 'downloading', progress: {
    percent: Math.min(100, Math.max(0, Number(progress.percent) || 0)),
    transferred: Number(progress.transferred) || 0, total: Number(progress.total) || 0,
    bytesPerSecond: Number(progress.bytesPerSecond) || 0,
  }, message: 'Downloading the desktop update…' }));
  autoUpdater.on('update-downloaded', (info) => {
    downloaded = true;
    publish({ status: 'downloaded', availableVersion: info.version, progress: null,
      message: 'Update ready. Restart to install when your work is finished.', error: null });
  });
  autoUpdater.on('error', (error) => {
    fail(error);
    if (operation === 'install') {
      installFailure ||= error;
      if (installerInvoked) failedQuitUntil = now() + 30000;
      if (!preparingInstall) recover().catch((recoveryError) => fail(recoveryError)).finally(() => { operation = ''; });
    }
  });

  return {
    getState,
    consumeFailedInstallQuit() {
      // BaseUpdater schedules a native before-quit-for-update + app.quit even
      // when its asynchronous installer spawn fails. Only that one tagged quit
      // may be cancelled; ordinary user close and future attempts remain free.
      const suppress = failedQuitUntil > 0 && now() <= failedQuitUntil;
      failedQuitUntil = 0;
      return suppress;
    },
    setChannel(next) {
      assertAvailable();
      if (!['stable', 'preview'].includes(next)) throw updateError('desktop_update_channel', 'Choose Stable or Preview updates.');
      if (next !== state.channel) {
        downloaded = false;
        publish({ channel: next, status: 'idle', availableVersion: null, progress: null, error: null });
        configureChannel();
      }
      return getState();
    },
    async check() {
      assertAvailable();
      operation = 'check';
      publish({ status: 'checking', error: null, message: 'Checking for updates…' });
      try {
        await autoUpdater.checkForUpdates();
        return publish({ checkedAt: new Date().toISOString() });
      } catch (error) { fail(error); throw error; }
      finally { operation = ''; }
    },
    async download() {
      assertAvailable();
      if (!state.availableVersion) throw updateError('desktop_update_unavailable', 'Check for an available update first.');
      if (downloaded) return getState();
      operation = 'download';
      publish({ status: 'downloading', error: null, message: 'Downloading the desktop update…' });
      try { await autoUpdater.downloadUpdate(); return getState(); }
      catch (error) { fail(error); throw error; }
      finally { operation = ''; }
    },
    async install() {
      assertAvailable();
      if (!downloaded) throw updateError('desktop_update_not_downloaded', 'Download the desktop update before installing it.');
      if (typeof prepareInstall !== 'function') throw updateError('desktop_update_guard_missing', 'The desktop server is not ready to safely install an update.');
      // The pinned NSIS updater can silently quit after ENOENT: Electron's
      // openPath fallback resolves an error string instead of rejecting.
      // Refuse an absent cache before stopping the working application.
      assertInstallerPresent();
      operation = 'install';
      recovery = null;
      installFailure = null;
      installerInvoked = false;
      failedQuitUntil = 0;
      preparingInstall = true;
      publish({ status: 'installing', error: null, message: 'Waiting for the studio to close safely…' });
      try {
        // This is the final operation before installation: freeze new jobs, check both queues,
        // stop the owned server, and return a recovery callback if installation fails.
        const prepared = await prepareInstall();
        if (typeof prepared === 'function') rollback = prepared;
        preparingInstall = false;
        if (installFailure) throw installFailure;
        if (prepared?.busy || prepared?.idle === false) {
          throw updateError('desktop_update_busy', 'Finish active generation and downloads before installing an update.');
        }
        assertInstallerPresent();
        installerInvoked = true;
        autoUpdater.quitAndInstall(false, true);
        // electron-updater can emit an error synchronously instead of throwing.
        // Wait for recovery before returning or permitting another operation.
        if (installFailure) throw installFailure;
        return getState();
      } catch (error) {
        preparingInstall = false;
        if (installerInvoked) failedQuitUntil = now() + 30000;
        try { await recover(); } catch (recoveryError) { error.message += ` Recovery: ${recoveryError.message}`; }
        fail(error, error.code === 'desktop_update_cache_missing' ? 'available' : 'error');
        throw error;
      } finally { if (state.status !== 'installing') operation = ''; }
    },
  };
}

module.exports = { createDesktopUpdater, readBuildInfo };
