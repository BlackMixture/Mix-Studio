'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { pathToFileURL } = require('node:url');
const { createServerProcess, createRollingLog } = require('./server-process.cjs');
const { createModelLibraryControls } = require('./model-library-controls.cjs');
const { createStudioAuthorization } = require('./studio-controls.cjs');
const { CHROME_ARGUMENT, windowChromeOptions, installWindowChrome } = require('./window-chrome.cjs');
const { sameDocument, sameStudioOrigin, safeExternalUrl, trustedShellEvent, trustedStudioEvent, secureWebPreferences } = require('./security.cjs');

function readConfig(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a configuration object.');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Could not read ${path.basename(file)}: ${error.message}`);
  }
}

function writeConfig(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.new';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function backendRoot(app, resourcesPath = process.resourcesPath) {
  return app.isPackaged ? path.join(resourcesPath, 'backend') : path.resolve(__dirname, '..');
}

function chooseLoopbackPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function privateBackendConfig(config, preferences, choosePort = chooseLoopbackPort) {
  if (config?.comfy?.mode !== 'managed') return config || {};
  if (!Number.isInteger(preferences.backendPort) || preferences.backendPort < 1 || preferences.backendPort > 65535) {
    preferences.backendPort = await choosePort();
  }
  // Keep this address stable. An occupied persisted port is an ownership error,
  // never permission to attach to, stop, or silently replace another backend.
  return { ...config, comfy: { ...config.comfy, url: `http://127.0.0.1:${preferences.backendPort}` } };
}

async function runStudioAction(authorization, event, handler, args, allowMaintenance) {
  const options = { allowMaintenance };
  await authorization.authorize(event, options);
  try {
    return await handler(event, ...args);
  } finally {
    // An authorized installation or scan can outlive a profile change. Check
    // again before exposing its private paths, including paths in failures.
    await authorization.authorize(event, options);
  }
}

async function startDesktop(electron, dependencies = {}) {
  const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = electron;
  const smoke = process.argv.includes('--desktop-smoke');
  if (app.isPackaged && smoke && !path.isAbsolute(process.env.MIX_DESKTOP_USER_DATA || '')) {
    throw new Error('A packaged smoke test requires an absolute MIX_DESKTOP_USER_DATA fixture directory.');
  }
  if ((!app.isPackaged || smoke) && process.env.MIX_DESKTOP_USER_DATA) {
    app.setPath('userData', path.resolve(process.env.MIX_DESKTOP_USER_DATA));
  }
  if (!app.requestSingleInstanceLock()) { app.quit(); return null; }
  let launcherWindow = null, studioWindow = null, studioUrl = '', quitting = false, quitPending = false;
  app.on('second-instance', () => {
    const window = studioWindow || launcherWindow;
    if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); }
  });
  await app.whenReady();
  app.setAppUserModelId('com.blackmixture.mixstudio');
  const userData = app.getPath('userData');
  const root = backendRoot(app);
  const configFile = path.join(userData, 'install.json');
  const preferencesFile = path.join(userData, 'desktop.json');
  const preferences = readConfig(preferencesFile);
  let installConfig = readConfig(configFile);
  let dataDir = path.resolve(preferences.dataDir || installConfig.dataDir || path.join(userData, 'data'));
  let runtimeDir = path.resolve(preferences.runtimeDir || path.join(userData, 'runtime'));
  fs.mkdirSync(dataDir, { recursive: true });
  const log = createRollingLog(path.join(userData, 'logs', 'desktop.log'));
  const shellPath = path.join(__dirname, 'renderer', 'index.html');
  const shellUrl = pathToFileURL(shellPath).href;
  let runtime, updater, server = null, runtimeBusy = false, operationBusy = false, updatePreparing = false;
  let everStarted = preferences.openStudioOnLaunch === true, backendPromise = null;
  let connectionChanges = Promise.resolve();
  let runtimeState = { phase: 'idle', mode: null, supported: false };
  let launchConfig = {};
  let lastError = '';
  let modelLibrary, modelLibraryState = null, modelScanning = false, modelSequence = Promise.resolve(), modelOperations = 0;
  function initModelLibrary() {
    const factory = dependencies.createModelLibrary || require(path.join(root, 'lib', 'model-library.js')).createModelLibrary;
    modelLibrary = factory({ configFile: path.join(dataDir, 'model-library.json'), defaultDownloadDir: path.join(dataDir, 'models') });
    modelLibraryState = modelLibrary.snapshot();
  }
  initModelLibrary();
  const state = () => ({
    version: app.getVersion(), platform: process.platform,
    stage: lastError ? 'error' : backendPromise ? 'starting' : server?.getState().phase === 'ready' ? 'ready'
      : server?.getState().phase === 'starting' ? 'starting' : 'setup',
    storage: { dataDir, runtimeDir, canChange: !everStarted && !runtimeBusy && (!runtimeState.mode
      || runtimeState.mode === 'native' && !runtimeState.ready && !runtimeState.version) },
    runtime: { ...runtimeState, backend: preferences.backend || 'native' },
    modelLibrary: { ...modelLibraryState, scanning: modelScanning },
    server: server?.getState() || { phase: 'stopped', url: '', error: '', restarts: 0 },
    update: updater?.getState() || { phase: 'unavailable', message: 'Updates are unavailable.' },
    error: lastError,
  });
  const publish = () => {
    if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.webContents.send('mix-desktop:state', state());
    // Only a notification crosses into Studio. Any state read must pass its
    // current profile authorization, including after switching profiles.
    if (studioWindow && !studioWindow.isDestroyed()) studioWindow.webContents.send('mix-desktop:state-changed');
  };
  const modelControls = createModelLibraryControls({ dialog, window: () => launcherWindow, library: () => modelLibrary });
  function refreshModels(action = modelControls.scan) {
    modelOperations++; modelScanning = true; publish();
    const operation = modelSequence.then(async () => { modelLibraryState = await action(); return state(); });
    modelSequence = operation.catch(() => {});
    return operation.finally(() => { modelOperations--; modelScanning = modelOperations > 0; publish(); });
  }
  function persist() {
    installConfig = { ...installConfig, schemaVersion: 1, installMode: 'desktop', dataDir,
      backend: preferences.backend || 'native', native: launchConfig.native || installConfig.native || {},
      update: { ...installConfig.update, provider: 'desktop', ...launchConfig.update },
      comfy: preferences.backend === 'native' ? { mode: 'unconfigured', url: '', path: '' }
        : launchConfig.comfy ? { ...launchConfig.comfy } : { ...installConfig.comfy } };
    writeConfig(configFile, installConfig);
    writeConfig(preferencesFile, { ...preferences, dataDir, runtimeDir });
  }
  async function initRuntime(backend = preferences.backend || installConfig.backend || (installConfig.comfy?.mode ? 'comfy' : 'native')) {
    preferences.backend = backend;
    const factory = backend === 'native'
      ? dependencies.createNativeRuntimeManager || require('./native-runtime-manager.cjs').createNativeRuntimeManager
      : dependencies.createRuntimeManager || require('./runtime-manager.cjs').createRuntimeManager;
    let extractorPath = dependencies.extractorPath;
    if (!extractorPath) { try { extractorPath = require('7zip-bin').path7za.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep); } catch { /* Runtime reports missing extraction support when needed. */ } }
    runtime = factory({ root: backend === 'native' ? path.join(runtimeDir, 'native') : runtimeDir, sourceRoot: root, extractorPath, onProgress(value) { runtimeState = { ...runtimeState, ...value }; publish(); } });
    runtimeState = await runtime.status();
    try {
      const active = await runtime.launchConfig();
      const saved = installConfig.comfy;
      if (backend !== 'native' && saved && saved.mode !== 'managed' && ['external', 'unconfigured', 'configured'].includes(saved.mode)
        && ['url', 'path', 'modelsPath', 'pythonPath'].some((key) => (saved[key] || '') !== (active?.comfy?.[key] || ''))) {
        // A user may have changed Generation Setup immediately before the shell
        // closed. The private install file is the durable source for that edit.
        await adoptConnection(saved);
      } else launchConfig = await privateBackendConfig(active, preferences);
    }
    catch (error) { launchConfig = {}; lastError = error.message; }
    persist();
  }
  async function adoptConnection(connection) {
    if (preferences.backend === 'native') return;
    if (connection.mode === 'managed' && connection.path === launchConfig.comfy?.path
      && connection.url === launchConfig.comfy?.url) return;
    if (!connection.url) {
      // The in-app installer can intentionally leave endpoint choice pending.
      // Do not turn an empty address into the conventional shared port 8188.
      launchConfig = { comfy: { ...connection, mode: 'external', url: '' } };
      runtimeState = { ...runtimeState, phase: 'idle', installed: false, mode: 'external', message: 'Choose your generation engine connection in Studio.' };
    } else {
      await runtime.adopt({ path: connection.path || '', modelsPath: connection.modelsPath || '',
        pythonPath: connection.pythonPath || '', url: connection.url });
      runtimeState = await runtime.status(); launchConfig = await runtime.launchConfig() || {};
    }
    persist(); publish();
  }
  await initRuntime();

  function protectWindow(window, allowed, isStudio = false) {
    const contents = window.webContents;
    const external = (url) => { const safe = safeExternalUrl(url); if (safe) shell.openExternal(safe).catch((error) => log(error.message)); };
    contents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
    contents.on('will-navigate', (event, url) => { if (!allowed(url)) { event.preventDefault(); external(url); } });
    contents.on('will-redirect', (event, url) => { if (!allowed(url)) event.preventDefault(); });
    contents.on('will-frame-navigate', (event, details) => {
      const url = typeof details === 'string' ? details : details?.url;
      if (url && !allowed(url)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.session.setPermissionCheckHandler((_webContents, permission, origin) =>
      Boolean(isStudio && allowed(origin) && ['media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen'].includes(permission)));
    contents.session.setPermissionRequestHandler(async (requester, permission, callback, details) => {
      if (!isStudio || requester !== contents || !allowed(details.requestingUrl || requester.getURL())) return callback(false);
      if (permission === 'fullscreen' || permission === 'clipboard-sanitized-write') return callback(true);
      if (permission === 'clipboard-read') return callback(window.isFocused());
      if (permission !== 'media') return callback(false);
      try {
        const result = await dialog.showMessageBox(window, { type: 'question', title: 'Allow media access?',
          message: 'Allow Mix Studio to use your microphone or camera?',
          detail: 'This is used when you record audio or capture an image.', buttons: ['Allow', 'Cancel'], defaultId: 1, cancelId: 1 });
        callback(result.response === 0);
      } catch { callback(false); }
    });
  }
  function chromePreferences(preload, partition) {
    return { ...secureWebPreferences(preload, partition),
      ...(process.platform === 'win32' ? { additionalArguments: [CHROME_ARGUMENT] } : {}) };
  }
  function configureChrome(window, kind) {
    installWindowChrome(window, { kind, nativeTheme: electron.nativeTheme,
      openSettings: () => showDesktopSettings().catch(reportError),
      openStudio: () => exclusive(openStudio).catch(reportError) });
  }
  async function showLauncher() {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
      launcherWindow.show(); launcherWindow.focus();
      if (!modelScanning) refreshModels().catch((error) => log(`[models] ${error.message}\n`));
      return;
    }
    launcherWindow = new BrowserWindow({ width: 1040, height: 760, minWidth: 620, minHeight: 620,
      title: 'Mix Studio', backgroundColor: '#101010', show: false,
      ...windowChromeOptions(process.platform, 'launcher', electron.nativeTheme?.shouldUseDarkColors),
      webPreferences: chromePreferences(path.join(__dirname, 'preload.cjs'), 'mix-desktop-launcher') });
    const window = launcherWindow;
    configureChrome(window, 'launcher');
    protectWindow(window, (url) => sameDocument(url, shellUrl));
    window.once('ready-to-show', () => window.show());
    window.on('close', (event) => {
      if (!quitting) { event.preventDefault(); if (studioWindow) window.hide(); else app.quit(); }
    });
    window.on('closed', () => { if (launcherWindow === window) launcherWindow = null; });
    await window.loadFile(shellPath);
    publish();
    if (!modelScanning) refreshModels().catch((error) => log(`[models] ${error.message}\n`));
  }
  async function openModelSettings() {
    if (studioWindow && !studioWindow.isDestroyed()) {
      studioWindow.show(); studioWindow.focus();
      studioWindow.webContents.send('mix-desktop:open-models-view');
      return { ok: true };
    }
    await showLauncher();
    await launcherWindow.webContents.executeJavaScript("document.getElementById('modelLibrary').scrollIntoView({block:'start'}); document.getElementById('browseModelFolders').focus();");
    return { ok: true };
  }
  async function showDesktopSettings() {
    if (studioWindow && !studioWindow.isDestroyed()) {
      studioWindow.show(); studioWindow.focus();
      studioWindow.webContents.send('mix-desktop:open-settings-view');
      return { ok: true };
    }
    await showLauncher(); return { ok: true };
  }
  function ensureServer() {
    if (server) return server;
    server = (dependencies.createServerProcess || createServerProcess)({
      root, dataDir, configFile, port: preferences.serverPort, log,
      environment() {
        const git = launchConfig.gitExecutable || launchConfig.update?.gitExecutable;
        const python = preferences.backend === 'native' ? '' : launchConfig.pythonPath || launchConfig.comfy?.pythonPath;
        return { MIX_ANDROID_COMPANION_DIR: app.isPackaged
          ? path.join(path.dirname(root), 'companion') : path.join(root, '.desktop-build', 'companion'),
          ...(python ? { COMFYUI_PYTHON: python } : {}),
          ...(git ? { MIX_STUDIO_GIT: git, GIT_PYTHON_GIT_EXECUTABLE: git,
            PATH: path.dirname(git) + path.delimiter + (process.env.PATH || process.env.Path || '') } : {}) };
      },
    });
    server.on('state', (value) => {
      if (value.phase === 'error') { lastError = value.error; showDesktopSettings().catch(log); }
      if (value.phase === 'ready') lastError = '';
      publish();
    });
    server.on('ready', (value) => {
      preferences.serverPort = Number(new URL(value.url).port); persist();
      if (studioWindow && !studioWindow.isDestroyed()) {
        prepareBackend().then(() => studioWindow?.loadURL(value.url)).catch(reportError);
      }
    });
    server.on('connection', (connection) => {
      connectionChanges = connectionChanges.then(() => adoptConnection(connection)).catch(reportError);
    });
    return server;
  }
  function prepareBackend() {
    if (preferences.backend !== 'native' && launchConfig.comfy?.mode !== 'managed') return Promise.resolve();
    if (!backendPromise) {
      backendPromise = ensureServer().request('ensure-backend', 240000).finally(() => { backendPromise = null; publish(); });
      publish();
    }
    return backendPromise;
  }
  async function openStudio() {
    if (runtimeBusy) throw new Error('Wait for the generation environment to finish installing.');
    if (preferences.backend === 'native' && runtimeState.ready !== true) throw new Error('Install the native generation engine first.');
    everStarted = true; lastError = ''; publish();
    const ready = await ensureServer().start();
    studioUrl = ready.url;
    await prepareBackend();
    if (!studioWindow || studioWindow.isDestroyed()) {
      studioWindow = new BrowserWindow({ width: 1440, height: 940, minWidth: 620, minHeight: 520,
        title: 'Mix Studio', backgroundColor: '#101010', show: false,
        ...windowChromeOptions(process.platform, 'studio'),
        webPreferences: chromePreferences(path.join(__dirname, 'studio-preload.cjs'), 'persist:mix-studio') });
      const window = studioWindow;
      configureChrome(window, 'studio');
      protectWindow(window, (url) => sameStudioOrigin(url, server?.getState().url || studioUrl), true);
      window.once('ready-to-show', () => window.show());
      window.on('close', (event) => { if (!quitting) { event.preventDefault(); app.quit(); } });
      window.on('closed', () => { if (studioWindow === window) studioWindow = null; });
      await window.loadURL(ready.url);
    } else {
      if (!sameStudioOrigin(studioWindow.webContents.getURL(), ready.url)) await studioWindow.loadURL(ready.url);
      studioWindow.show(); studioWindow.focus();
    }
    preferences.openStudioOnLaunch = true; persist();
    launcherWindow?.hide(); publish(); return state();
  }
  async function rollbackUpdate() {
    // A setup/startup guard may refuse installation before this updater has
    // frozen or stopped anything. It must not restart a server while runtime
    // installation or another owner operation is deliberately keeping it down.
    if (!updatePreparing) return;
    quitting = false;
    try {
      if (server?.getState().phase === 'ready') await server.request('resume');
      else if (everStarted) await ensureServer().start();
    } finally { updatePreparing = false; publish(); }
  }
  const updaterFactory = dependencies.createDesktopUpdater || require('./update-manager.cjs').createDesktopUpdater;
  const autoUpdater = dependencies.autoUpdater || require('electron-updater').autoUpdater;
  updater = updaterFactory({ app, autoUpdater, onState: publish, channel: preferences.updateChannel || 'stable',
    async prepareInstall() {
      if (runtimeBusy || operationBusy || updatePreparing) throw new Error('Wait for setup to finish before installing an update.');
      if (server?.getState().phase === 'starting') throw new Error('Wait for Mix Studio to finish starting.');
      updatePreparing = true;
      if (server?.getState().phase === 'ready') {
        await server.request('prepare-update');
        try { await server.stop(); } catch (error) { await server.request('resume').catch(() => {}); throw error; }
      }
      quitting = true;
    }, resumeAfterFailedInstall: rollbackUpdate,
  });
  async function exclusive(operation) {
    if (updatePreparing) throw new Error('Mix Studio is preparing to install an update.');
    if (operationBusy) throw new Error('Another setup operation is still running.');
    operationBusy = true; lastError = ''; publish();
    try { return await operation(); }
    catch (error) { lastError = error.message; throw error; }
    finally { operationBusy = false; publish(); }
  }
  async function changeRuntime(operation, beforeStop) {
    return exclusive(async () => {
      await connectionChanges;
      if (beforeStop) await beforeStop();
      if (server) await server.stop();
      runtimeBusy = true; publish();
      try {
        await operation(); runtimeState = await runtime.status();
        launchConfig = await privateBackendConfig(await runtime.launchConfig(), preferences); persist();
        return state();
      } finally { runtimeBusy = false; runtimeState = await runtime.status(); publish(); }
    });
  }
  const handlers = {
    'get-state': () => state(),
    'choose-storage': () => exclusive(async () => {
      if (!state().storage.canChange) throw new Error('Storage is already in use. Choose its location before starting setup.');
      const result = await dialog.showOpenDialog(launcherWindow, { title: 'Choose storage for Mix Studio',
        buttonLabel: 'Use this folder', properties: ['openDirectory', 'createDirectory'], defaultPath: path.dirname(dataDir) });
      if (result.canceled || !result.filePaths[0]) return state();
      await modelSequence;
      const previousModels = modelLibrary.readConfig(), oldDownloadDir = path.join(dataDir, 'models');
      dataDir = path.join(result.filePaths[0], 'library'); runtimeDir = path.join(result.filePaths[0], 'runtime');
      fs.mkdirSync(dataDir, { recursive: true });
      const nextModelFile = path.join(dataDir, 'model-library.json');
      if (!fs.existsSync(nextModelFile)) writeConfig(nextModelFile, { ...previousModels,
        downloadDir: previousModels.downloadDir === oldDownloadDir ? path.join(dataDir, 'models') : previousModels.downloadDir });
      initModelLibrary(); await initRuntime(); await refreshModels(); return state();
    }),
    'browse-model-folders': () => exclusive(() => refreshModels(modelControls.folders)),
    'browse-model-files': () => exclusive(() => refreshModels(modelControls.files)),
    'choose-model-download-dir': () => exclusive(() => refreshModels(modelControls.downloads)),
    'rescan-models': () => exclusive(() => refreshModels()),
    'remove-model-location': (_event, selection) => exclusive(() => refreshModels(() => modelControls.remove(selection))),
    'install-runtime': (_event, selection) => changeRuntime(async () => {
      const backend = selection?.backend || preferences.backend || 'native';
      if (!['native', 'comfy'].includes(backend)) throw new Error('Choose a supported generation engine.');
      if (backend !== preferences.backend) await initRuntime(backend);
      return runtime.install();
    }),
    'repair-runtime': () => changeRuntime(() => runtime.install({ repair: true }), async () => {
      if (preferences.backend !== 'native' || !runtimeState.version) throw new Error('Install the native generation engine before repairing it.');
      await assertStudioIdle();
    }),
    'cancel-runtime': async () => { await runtime.cancel(); runtimeState = await runtime.status(); publish(); return state(); },
    'connect-existing': async (_event, connection) => {
      if (connection === undefined) {
        const result = await dialog.showOpenDialog(launcherWindow, { title: 'Choose your ComfyUI folder', properties: ['openDirectory'] });
        if (result.canceled || !result.filePaths[0]) return state();
        connection = { path: result.filePaths[0] };
      }
      if (!connection || typeof connection !== 'object' || Array.isArray(connection)) throw new Error('Choose a ComfyUI folder or enter its address.');
      const selected = {};
      for (const key of ['path', 'pythonPath', 'url']) {
        if (connection[key] !== undefined) {
          if (typeof connection[key] !== 'string' || connection[key].length > 4096 || connection[key].includes('\0')) throw new Error('Invalid connection value.');
          selected[key] = connection[key].trim();
        }
      }
      return changeRuntime(async () => {
        if (preferences.backend !== 'comfy') await initRuntime('comfy');
        return runtime.adopt(selected);
      });
    },
    'open-studio': () => exclusive(openStudio),
    'check-updates': () => updater.check(),
    'download-update': () => updater.download(),
    'install-update': () => updater.install(),
  };
  for (const [name, handler] of Object.entries(handlers)) ipcMain.handle('mix-desktop:' + name, (event, ...args) => {
    if (!trustedShellEvent(event, launcherWindow, shellUrl)) throw new Error('Desktop controls are only available from the Mix Studio launcher.');
    return handler(event, ...args);
  });
  const studioAuthorization = createStudioAuthorization({ window: () => studioWindow, url: () => server?.getState().url || studioUrl,
    fetch: dependencies.fetch || fetch, maintenance: () => runtimeBusy || updatePreparing || server?.getState().phase !== 'ready' });
  const assertStudioIdle = async () => {
    if (runtimeBusy || updatePreparing || backendPromise) throw new Error('Wait for generation setup to finish.');
    if (server?.getState().phase === 'ready') {
      const status = await server.request('status');
      if (!status.idle) throw new Error(status.reason || 'Wait for generation and downloads to finish.');
    }
  };
  function studioModelControls(event) {
    return createModelLibraryControls({ dialog, window: () => studioWindow, library: () => modelLibrary,
      beforeApply: async () => { await studioAuthorization.authorize(event); await assertStudioIdle(); } });
  }
  async function studioRuntimeAction(event, selection, handler) {
    try { await handler(event, selection); }
    finally {
      const usable = preferences.backend === 'native' ? runtimeState.ready === true : runtimeState.phase === 'ready';
      if (!quitting && usable && server?.getState().phase !== 'ready') await exclusive(openStudio).catch((error) => { lastError = error.message; publish(); });
    }
    return { ...state(), owner: true };
  }
  async function studioState() {
    let activity = null;
    if (server?.getState().phase === 'ready') {
      try {
        const status = await server.request('status');
        activity = { idle: status?.idle === true,
          reason: status?.idle === true ? '' : typeof status?.reason === 'string' && status.reason.trim()
            ? status.reason.slice(0, 500) : 'Wait for generation and downloads to finish.' };
      } catch {
        activity = { idle: false, reason: 'Could not confirm that generation is idle. Try again shortly.' };
      }
    }
    // Keep private worker/download details inside the server. Settings needs
    // only the same idle decision used immediately before maintenance actions.
    return { ...state(), owner: true, activity };
  }
  const studioHandlers = {
    'get-state': studioState,
    'browse-model-folders': (event) => exclusive(async () => { await assertStudioIdle(); return refreshModels(studioModelControls(event).folders); }),
    'browse-model-files': (event) => exclusive(async () => { await assertStudioIdle(); return refreshModels(studioModelControls(event).files); }),
    'choose-model-download-dir': (event) => exclusive(async () => { await assertStudioIdle(); return refreshModels(studioModelControls(event).downloads); }),
    'rescan-models': () => exclusive(() => refreshModels()),
    'install-runtime': (event, selection) => studioRuntimeAction(event, selection, handlers['install-runtime']),
    'repair-runtime': (event) => studioRuntimeAction(event, undefined, handlers['repair-runtime']),
    'cancel-runtime': handlers['cancel-runtime'],
    'connect-existing': (event, connection) => studioRuntimeAction(event, connection, async (_event, value) => {
      if (value === undefined) {
        const result = await dialog.showOpenDialog(studioWindow, { title: 'Choose your ComfyUI folder', properties: ['openDirectory'] });
        if (result.canceled || !result.filePaths[0]) return;
        await studioAuthorization.authorize(event);
        value = { path: result.filePaths[0] };
      }
      return handlers['connect-existing'](event, value);
    }),
    'check-updates': handlers['check-updates'],
    'download-update': handlers['download-update'],
    'install-update': handlers['install-update'],
    'set-update-channel': (_event, channel) => {
      updater.setChannel(channel); preferences.updateChannel = channel; persist(); publish();
      return { ...state(), owner: true };
    },
  };
  for (const [name, handler] of Object.entries(studioHandlers)) ipcMain.handle('mix-desktop:studio-' + name, async (event, ...args) => {
    return runStudioAction(studioAuthorization, event, handler, args,
      ['get-state', 'install-runtime', 'repair-runtime', 'cancel-runtime', 'connect-existing'].includes(name));
  });
  ipcMain.handle('mix-desktop:open-model-settings', (event) => {
    if (!trustedStudioEvent(event, studioWindow, server?.getState().url || studioUrl)) throw new Error('Model settings are only available from this Mix Studio window.');
    return openModelSettings();
  });
  ipcMain.handle('mix-desktop:open-settings', (event) => {
    if (!trustedStudioEvent(event, studioWindow, server?.getState().url || studioUrl)) throw new Error('Desktop settings are only available from this Mix Studio window.');
    return showDesktopSettings();
  });
  function refreshMenu() {
    if (process.platform === 'win32') { Menu.setApplicationMenu(null); return; }
    Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Mix Studio', submenu: [
      { label: 'Open Studio', accelerator: 'CmdOrCtrl+Shift+O', click: () => exclusive(openStudio).catch(reportError) },
      { label: 'Setup and Updates…', click: () => showDesktopSettings().catch(reportError) },
      { label: 'Models and Storage…', click: () => openModelSettings().catch(reportError) },
      { label: 'Update Channel', enabled: updater.getState().enabled, submenu: ['stable', 'preview'].map((channel) => ({
        label: channel === 'stable' ? 'Stable' : 'Preview', type: 'radio', checked: updater.getState().channel === channel,
        click() {
          try { updater.setChannel(channel); preferences.updateChannel = channel; persist(); }
          catch (error) { reportError(error); }
          finally { refreshMenu(); }
        },
      })) },
      { type: 'separator' }, { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
  ])); }
  refreshMenu();
  function reportError(error) { lastError = error.message; log(`[desktop] ${error.stack || error}\n`); showDesktopSettings().catch(log); publish(); }
  let suppressFailedUpdateQuit = false;
  electron.autoUpdater?.on('before-quit-for-update', () => {
    if (!updater.consumeFailedInstallQuit?.()) return;
    suppressFailedUpdateQuit = true;
    // BaseUpdater emits this event immediately before app.quit in the same
    // callback. Do not let an orphaned signal suppress a later user close.
    setImmediate(() => { suppressFailedUpdateQuit = false; });
  });
  app.on('before-quit', (event) => {
    if (suppressFailedUpdateQuit) {
      suppressFailedUpdateQuit = false;
      event.preventDefault();
      return;
    }
    if (quitting) return;
    event.preventDefault();
    if (updatePreparing) return;
    if (quitPending) return;
    quitPending = true;
    (async () => {
      try {
        if (runtimeBusy) throw new Error('Finish or cancel the generation environment installation before closing Mix Studio.');
        if (operationBusy || backendPromise) throw new Error('Wait for Mix Studio to finish opening or changing its setup before closing.');
        if (server) await server.stop();
        // A nested quit inside before-quit is ignored by some Electron versions.
        quitting = true; setImmediate(() => app.quit());
      } catch (error) {
        quitPending = false; reportError(error);
        await dialog.showMessageBox(studioWindow || launcherWindow, { type: 'info', title: 'Mix Studio is still running',
          message: 'Mix Studio could not close yet.', detail: error.message, buttons: ['Keep open'] });
      }
    })();
  });
  app.on('window-all-closed', () => { if (!quitting) app.quit(); });
  app.on('activate', () => { if (!studioWindow) showLauncher().catch(reportError); else { studioWindow.show(); studioWindow.focus(); } });
  await showLauncher();
  if (!smoke && updater.getState().enabled) {
    const backgroundUpdates = require('./update-scheduler.cjs').scheduleDesktopUpdates({ updater,
      isBusy: () => runtimeBusy || operationBusy || updatePreparing,
      isClosing: () => quitting,
      onError: error => log(`[updates] ${error.message}\n`),
    });
    app.once('will-quit', () => backgroundUpdates.stop());
  }
  if (smoke) {
    await modelSequence;
    const settle = () => launcherWindow.webContents.executeJavaScript('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
    const capture = async (name) => { await settle(); const shot = await launcherWindow.webContents.capturePage(); fs.writeFileSync(path.join(userData, name), shot.toPNG()); };
    await capture('desktop-smoke.png');
    if (process.argv.includes('--desktop-smoke-models')) {
      launcherWindow.setMinimumSize(360, 620);
      for (const theme of ['light', 'dark']) {
        electron.nativeTheme.themeSource = theme;
        launcherWindow.setSize(1040, 1120); await settle();
        await launcherWindow.webContents.executeJavaScript("document.getElementById('modelLibrary').scrollIntoView({block:'end'});");
        await capture(`desktop-models-${theme}.png`);
        launcherWindow.setSize(390, 844); await settle();
        await launcherWindow.webContents.executeJavaScript("document.getElementById('modelLibrary').scrollIntoView({block:'start'});");
        await capture(`phone-models-${theme}.png`);
      }
    }
    log('[desktop] Launcher smoke test passed.\n'); app.quit();
  } else if (preferences.openStudioOnLaunch) {
    await exclusive(openStudio).catch(reportError);
  }
  return { getState: state, openStudio, showLauncher };
}

// Recent Electron loaders do not always set require.main to the application file.
if (process.versions.electron && process.type === 'browser') {
  const electron = require('electron');
  startDesktop(electron).catch((error) => {
    electron.dialog.showErrorBox('Mix Studio could not start', error.message);
    electron.app.exit(1);
  });
}

module.exports = { backendRoot, readConfig, writeConfig, privateBackendConfig, runStudioAction, startDesktop };
