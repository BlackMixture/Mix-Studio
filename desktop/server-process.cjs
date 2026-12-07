'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');

function createRollingLog(file, maxBytes = 4 * 1024 * 1024) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* First launch. */ }
  return (chunk) => {
    try {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (size + data.length > maxBytes) {
        fs.rmSync(file + '.previous', { force: true });
        if (fs.existsSync(file)) fs.renameSync(file, file + '.previous');
        size = 0;
      }
      fs.appendFileSync(file, data); size += data.length;
    } catch { /* Logging must not take down a running generation. */ }
  };
}

function serverEnvironment(options, port) {
  const environment = { ...(options.env || process.env) };
  // The private installation file owns these values. A development shell or
  // global machine variable must never redirect desktop setup into another app.
  for (const key of ['COMFYUI_PATH', 'COMFYUI_PYTHON', 'COMFYUI_MODELS_DIR', 'COMFYUI_MODEL_ROOT',
    'MIXBOX_COMFY_MODE', 'MIXBOX_COMFY_URL', 'MIXBOX_COMFY_SERVICE', 'MIXBOX_UPDATES_DIR',
    'MIX_STUDIO_GIT', 'GIT_PYTHON_GIT_EXECUTABLE', 'MIX_ANDROID_COMPANION_DIR']) delete environment[key];
  Object.assign(environment, options.environmentValues || {});
  // These inherited Node switches can change how the bundled server executes.
  delete environment.NODE_OPTIONS;
  delete environment.NODE_PATH;
  delete environment.NODE_INSPECT_RESUME_ON_START;
  if (environment.PATH) for (const key of Object.keys(environment)) {
    if (key !== 'PATH' && key.toLowerCase() === 'path') delete environment[key];
  }
  return {
    ...environment, ELECTRON_RUN_AS_NODE: '1',
    MIXBOX_INSTALL_MODE: 'desktop', MIXBOX_UPDATE_PROVIDER: 'desktop',
    MIXBOX_RESTART_MODE: 'launcher', MIXBOX_HOST: '127.0.0.1',
    MIXBOX_DATA_DIR: options.dataDir, MIXBOX_INSTALL_CONFIG: options.configFile,
    PORT: String(port || 0),
  };
}

function createServerProcess(options) {
  const events = new EventEmitter();
  const launch = options.spawn || spawn;
  const log = options.log || (() => {});
  const now = options.now || Date.now;
  const delay = options.setTimeout || setTimeout;
  const cancelDelay = options.clearTimeout || clearTimeout;
  const pending = new Map();
  let child = null, readyPromise = null, resolveReady, rejectReady;
  let startupTimer = null, restartTimer = null, stopping = false, stopPromise = null, launchCount = 0;
  let preferredPort = Number(options.port) || 0;
  let restartTimes = [];
  let state = { phase: 'stopped', url: '', error: '', restarts: 0, mobile: null };
  const emit = (value) => { state = { ...state, ...value }; events.emit('state', { ...state }); };
  const clearPending = (error) => {
    for (const entry of pending.values()) { cancelDelay(entry.timer); entry.reject(error); }
    pending.clear();
  };
  function rejectStartup(error) {
    cancelDelay(startupTimer); startupTimer = null;
    if (rejectReady) rejectReady(error);
    resolveReady = rejectReady = null; readyPromise = null;
  }
  function recover(code, signal, wasReady) {
    state = { ...state, mobile: null };
    clearPending(new Error('The local server disconnected.'));
    cancelDelay(startupTimer); startupTimer = null;
    if (stopping) {
      rejectStartup(new Error('The local server was stopped.'));
      emit({ phase: 'stopped', url: '' }); events.emit('stopped'); return;
    }
    if (!wasReady) preferredPort = 0; // An occupied remembered port gets a fresh assignment.
    const error = new Error(`The local server exited (${signal || (code ?? 'unknown')}). See the desktop log for details.`);
    rejectStartup(error);
    restartTimes = restartTimes.filter((time) => now() - time < (options.restartWindowMs || 60000));
    if (restartTimes.length >= (options.maxRestarts ?? 3)) {
      emit({ phase: 'error', url: '', error: error.message + ' Automatic recovery was paused.' }); return;
    }
    restartTimes.push(now());
    emit({ phase: 'starting', url: '', error: code === 75 ? '' : error.message, restarts: restartTimes.length });
    restartTimer = delay(() => {
      restartTimer = null;
      if (!stopping) start(false).catch(() => {});
    }, options.restartDelayMs ?? Math.min(500 * restartTimes.length, 2000));
  }
  function start(manual = true) {
    if ((stopping && child) || stopPromise) return Promise.reject(new Error('The local server is still stopping.'));
    if (state.phase === 'ready' && child) return Promise.resolve({ ...state });
    if (readyPromise) return readyPromise;
    if (child) return Promise.reject(new Error('The previous local server is still running. Close it before starting another.'));
    if (restartTimer) { cancelDelay(restartTimer); restartTimer = null; }
    if (manual && state.phase === 'error') restartTimes = [];
    stopping = false;
    emit({ phase: 'starting', error: '', url: '', mobile: null });
    readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const promise = readyPromise;
    let launched;
    try {
      const extra = options.environment ? options.environment() : {};
      launched = launch(options.executable || process.execPath, [path.join(options.root, 'server.js')], {
        cwd: options.root, shell: false, detached: false, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: serverEnvironment({ ...options, environmentValues: extra }, preferredPort),
      });
      child = launched; launchCount++;
      log(`\n[desktop] Starting local server (attempt ${launchCount}).\n`);
      launched.stdout?.on('data', log); launched.stderr?.on('data', log);
    } catch (error) {
      rejectStartup(error); emit({ phase: 'error', error: error.message }); return promise;
    }
    let wasReady = false, handledExit = false;
    launched.on('message', (message) => {
      if (child !== launched || !message || typeof message !== 'object') return;
      if (message.type === 'desktop:ready' && !wasReady && !stopping) {
        if (!Number.isInteger(message.port) || message.port < 1 || message.port > 65535
          || typeof message.instanceId !== 'string' || !message.instanceId || message.instanceId.length > 128) return;
        wasReady = true; preferredPort = message.port;
        cancelDelay(startupTimer); startupTimer = null;
        emit({ phase: 'ready', url: `http://127.0.0.1:${message.port}`, error: '', instanceId: message.instanceId });
        const resolve = resolveReady;
        resolveReady = rejectReady = null; readyPromise = null;
        resolve?.({ ...state }); events.emit('ready', { ...state });
      } else if (message.type === 'desktop:mobile' && message.mobile && typeof message.mobile === 'object' && !Array.isArray(message.mobile)) {
        emit({ mobile: { ...message.mobile } });
      } else if (message.type === 'desktop:connection-changed' && message.comfy && typeof message.comfy === 'object' && !Array.isArray(message.comfy)) {
        events.emit('connection', { ...message.comfy });
      } else if (message.type === 'desktop:response' && typeof message.id === 'string') {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id); cancelDelay(entry.timer);
        if (message.ok === true) entry.resolve(message.result);
        else {
          const error = new Error(typeof message.error === 'string' ? message.error : message.error?.message || 'The server could not complete this operation.');
          error.code = message.error?.code; entry.reject(error);
        }
      }
    });
    function exited(code, signal) {
      if (handledExit || child !== launched) return;
      handledExit = true; child = null;
      log(`[desktop] Local server exited: ${code ?? signal}.\n`);
      recover(code, signal, wasReady);
    }
    launched.on('error', (error) => {
      if (child !== launched) return;
      log(`[desktop] ${error.message}\n`);
      // kill/send errors do not prove that an owned process exited. Keep its
      // handle and refuse a replacement until its exit event actually arrives.
      if (launched.pid && launched.exitCode === null && launched.signalCode === null) {
        rejectStartup(error); clearPending(error); emit({ phase: 'error', error: error.message });
      } else exited(null, error.code || 'spawn error');
    });
    launched.once('exit', exited);
    startupTimer = delay(() => {
      if (child !== launched || wasReady) return;
      log('[desktop] Local server startup timed out.\n');
      const error = new Error('The local server did not start in time. See the desktop log for details.');
      rejectStartup(error); emit({ phase: 'error', error: error.message, url: '' });
      // A process which never completed startup has not accepted work through this app.
      try { launched.kill(); } catch (error) { log(`[desktop] ${error.message}\n`); }
    }, options.startTimeoutMs ?? 60000);
    return promise;
  }
  function request(action, timeoutMs = 15000) {
    if (!['status', 'prepare-update', 'resume', 'shutdown', 'ensure-backend'].includes(action)) return Promise.reject(new Error('Unsupported desktop operation.'));
    if (!child?.connected || state.phase !== 'ready') return Promise.reject(new Error('The local server is not ready.'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = delay(() => { pending.delete(id); reject(new Error(`The local server did not answer ${action}.`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.send({ type: 'desktop:request', id, action }, (error) => {
          if (error && pending.has(id)) { pending.delete(id); cancelDelay(timer); reject(error); }
        });
      } catch (error) { pending.delete(id); cancelDelay(timer); reject(error); }
    });
  }
  function waitForExit(target, timeoutMs) {
    if (child !== target) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => { cancelDelay(timer); resolve(true); };
      const timer = delay(() => { target.off('exit', done); resolve(false); }, timeoutMs);
      target.once('exit', done);
    });
  }
  async function performStop() {
    if (restartTimer) { cancelDelay(restartTimer); restartTimer = null; }
    if (!child) { stopping = true; emit({ phase: 'stopped', url: '' }); return; }
    const target = child;
    if (state.phase === 'ready') {
      // No signal is sent until the server verifies both queues and cleans up its owned runtime.
      stopping = true;
      try { await request('shutdown', options.stopTimeoutMs ?? 30000); }
      catch (error) { stopping = false; throw error; }
    }
    stopping = true;
    if (child !== target) return;
    const shouldSignal = !target.connected || state.phase !== 'ready';
    emit({ phase: 'stopping' });
    if (shouldSignal) target.kill();
    if (await waitForExit(target, options.stopExitTimeoutMs ?? 5000)) return;
    if (!shouldSignal) target.kill();
    if (await waitForExit(target, options.stopKillTimeoutMs ?? 5000)) return;
    const error = new Error('The local server has not exited. Try closing Mix Studio again.');
    error.code = 'desktop_stop_timeout';
    emit({ phase: 'error', error: error.message });
    throw error;
  }
  function stop() {
    if (stopPromise) return stopPromise;
    stopPromise = performStop().finally(() => { stopPromise = null; });
    return stopPromise;
  }
  return { start, request, stop, getState: () => ({ ...state }), on: events.on.bind(events) };
}

module.exports = { createServerProcess, createRollingLog, serverEnvironment };
