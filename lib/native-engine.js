'use strict';

// A small JSON-lines process boundary. Native generation never uses ComfyUI
// graphs, HTTP endpoints, custom nodes, or another installation's Python.
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');

function engineError(message, code = 'native_engine_error') {
  return Object.assign(new Error(message), { code });
}

function absolutePath(value, name, required = false) {
  if (!value && !required) return '';
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw engineError(`${name} must be an absolute path.`, 'native_invalid_path');
  }
  return path.normalize(value);
}

function nativeEnvironment(options = {}) {
  const env = { ...(options.env || process.env) };
  for (const key of ['MIX_NATIVE_CORE_PATH', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'VIRTUAL_ENV', 'CONDA_PREFIX',
    'COMFYUI_PATH', 'COMFYUI_PYTHON', 'COMFYUI_MODELS_DIR', 'COMFYUI_MODEL_ROOT', 'ELECTRON_RUN_AS_NODE',
    'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'CUDA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES',
    'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES', 'MIX_NATIVE_MEMORY_MODE', 'MIX_NATIVE_VRAM_BUDGET_GB']) delete env[key];
  // The worker opts into downloads only for download-model. Generation uses
  // local_files_only; disable telemetry and interactive prompts for both.
  env.PYTHONUNBUFFERED = '1';
  env.PYTHONNOUSERSITE = '1';
  env.HF_HUB_DISABLE_TELEMETRY = '1';
  env.HF_HUB_DISABLE_PROGRESS_BARS = '1';
  env.TOKENIZERS_PARALLELISM = 'false';
  if (options.cacheDir) {
    env.HF_HOME = options.cacheDir;
    env.HF_HUB_CACHE = path.join(options.cacheDir, 'hub');
  }
  if (options.inferenceCorePath) env.MIX_NATIVE_CORE_PATH = absolutePath(options.inferenceCorePath, 'Inference library');
  env.MIX_NATIVE_MEMORY_MODE = memoryModeValue(options.memoryMode || 'auto');
  return env;
}

function memoryModeValue(value) {
  if (!['auto', 'low', 'balanced', 'high'].includes(value)) throw engineError('Choose Automatic, Low VRAM, Balanced, or High VRAM.', 'native_invalid_memory_mode');
  return value;
}

function createNativeEngine(options = {}) {
  const pythonPath = absolutePath(options.pythonPath, 'Native Python', true);
  const workerPath = absolutePath(options.workerPath, 'Native worker', true);
  const cacheDir = absolutePath(options.cacheDir, 'Model cache');
  let modelPath = absolutePath(options.modelPath, 'Model folder');
  let memoryMode = memoryModeValue(options.memoryMode || 'auto'), changingMemory = false;
  const events = new EventEmitter(), pending = new Map(), jobs = new Map(), queue = [];
  const launch = options.spawn || spawn;
  let child = null, startup = null, resolveStartup = null, rejectStartup = null, startupTimer = null;
  let stopping = false, stopPromise = null, pumping = false, activeJobId = null;
  let phase = 'stopped', ready = false, lastError = '', capabilitiesValue = null;
  const imageInspections = new Map(), imageInspectionCache = new Map();
  let imageInspectionTail = Promise.resolve();

  function status() {
    return { backend: 'native', phase, ready, pid: child?.pid || null,
      busy: jobs.size > 0, activeJobId, queuedJobs: queue.filter((id) => jobs.has(id)).length,
      modelPath, cacheDir, memoryMode, changingMemory, error: lastError, capabilities: capabilitiesValue && structuredClone(capabilitiesValue) };
  }
  const log = (message) => { try { options.onLog?.(String(message).slice(-8192)); } catch { /* Consumer logging is optional. */ } };
  function emit(event) {
    try { options.onEvent?.(event); } catch (error) { log(error.message); }
    try { events.emit('event', event); events.emit(event.type === 'error' ? 'job-error' : event.type, event); }
    catch (error) { log(error.message); }
  }
  function changed() { emit({ type: 'status', ...status() }); }
  function finishStartup(error) {
    clearTimeout(startupTimer); startupTimer = null;
    const resolve = resolveStartup, reject = rejectStartup;
    startup = resolveStartup = rejectStartup = null;
    if (error) reject?.(error); else resolve?.(status());
  }
  function failPending(error) {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
  }
  function rejectQueued(error) {
    for (const id of queue.splice(0)) {
      const job = jobs.get(id);
      if (!job) continue;
      jobs.delete(id); job.reject(error);
      emit({ type: 'error', id, action: job.action, code: error.code, message: error.message });
    }
  }
  function finishChild(target, code, signal) {
    if (child !== target) return;
    child = null; ready = false; capabilitiesValue = null;
    const error = stopping
      ? engineError('The native engine stopped.', 'native_shutdown')
      : engineError(`The native engine exited (${signal || (code ?? 'unknown')}).`, 'native_engine_exited');
    phase = stopping ? 'stopped' : 'error';
    if (!stopping) lastError = error.message;
    finishStartup(error); failPending(error); rejectQueued(error);
    changed(); events.emit('worker-exit', target);
  }
  function send(action, params = {}, id = randomUUID(), timeoutMs = 15000) {
    const target = child;
    if (!target?.stdin || target.stdin.destroyed) return Promise.reject(engineError('The native engine is not connected.', 'native_not_ready'));
    if (pending.has(id)) return Promise.reject(engineError('This native request ID is already running.', 'native_duplicate_id'));
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        pending.delete(id); reject(engineError(`The native engine did not answer ${action}.`, 'native_timeout'));
      }, timeoutMs) : null;
      pending.set(id, { action, resolve, reject, timer });
      try {
        target.stdin.write(JSON.stringify({ id, action, params }) + '\n', (error) => {
          const entry = pending.get(id);
          if (!error || !entry) return;
          pending.delete(id); clearTimeout(entry.timer); reject(error);
        });
      } catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }
  function receive(target, message) {
    if (child !== target || !message || typeof message !== 'object' || Array.isArray(message)) return;
    if (message.type === 'ready' && !ready && !stopping) {
      if (message.protocolVersion !== 1 || message.backend !== 'native') {
        const error = engineError('The native worker uses an unsupported protocol.', 'native_protocol_mismatch');
        phase = 'error'; lastError = error.message; finishStartup(error); changed(); target.kill(); return;
      }
      ready = true; phase = 'ready'; lastError = ''; changed(); finishStartup(); return;
    }
    const id = typeof message.id === 'string' ? message.id : '';
    const entry = pending.get(id);
    if (!entry) return;
    if (message.type === 'progress') {
      const job = jobs.get(id);
      if (!job || activeJobId !== id) return;
      const { type, id: _id, ...progress } = message;
      if (progress.memoryPolicy?.applied === true) capabilitiesValue = { ...(capabilitiesValue || { backend: 'native', engines: [] }), memoryPolicy: structuredClone(progress.memoryPolicy) };
      try { job.onProgress?.(progress); } catch (error) { log(error.message); }
      emit({ ...progress, type: 'progress', id, action: job.action }); return;
    }
    if (!['result', 'error'].includes(message.type)) return;
    pending.delete(id); clearTimeout(entry.timer);
    if (message.type === 'error') {
      entry.reject(engineError(message.message || message.error?.message || 'Native generation failed.',
        message.code || message.error?.code || 'native_engine_error'));
    } else {
      const { type, id: _id, ...result } = message;
      entry.resolve(message.result && typeof message.result === 'object' ? message.result : result);
    }
  }
  function start() {
    if (changingMemory) return Promise.reject(engineError('GPU memory settings are being updated. Try again shortly.', 'native_reconfiguring'));
    if (stopping || stopPromise) return Promise.reject(engineError('The native engine is stopping.', 'native_stopping'));
    if (child && ready) return Promise.resolve(status());
    if (startup) return startup;
    if (child) return Promise.reject(engineError('The previous native process is still exiting.', 'native_stopping'));
    phase = 'starting'; lastError = '';
    startup = new Promise((resolve, reject) => { resolveStartup = resolve; rejectStartup = reject; });
    const promise = startup;
    let target;
    try {
      target = launch(pythonPath, ['-I', '-u', workerPath], { cwd: path.dirname(workerPath),
        shell: false, detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: nativeEnvironment({ ...options, cacheDir, memoryMode }) });
      child = target;
    } catch (error) { phase = 'error'; lastError = error.message; finishStartup(error); changed(); return promise; }
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    target.stdout.on('data', (chunk) => {
      if (child !== target) return;
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > (options.maxLineBytes || 1024 * 1024)) {
        const error = engineError('The native engine sent an oversized response.', 'native_protocol_error');
        lastError = error.message; phase = 'error'; finishStartup(error); failPending(error); rejectQueued(error); changed();
        target.kill(); return;
      }
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try { receive(target, JSON.parse(line)); }
        catch (error) { log(`Native worker output: ${line.slice(0, 1000)}`); }
      }
    });
    target.stderr.on('data', (chunk) => log(chunk));
    target.stdin.on('error', (error) => {
      if (child !== target) return;
      lastError = error.message; failPending(error); rejectQueued(error); changed();
      try { target.kill(); } catch { /* close/error completes cleanup. */ }
    });
    target.on('error', (error) => {
      if (child !== target) return;
      lastError = error.message;
      // An error from kill() does not prove a previously spawned process exited.
      if (target.pid && target.exitCode === null && target.signalCode === null) {
        ready = false; phase = 'error'; finishStartup(error); failPending(error); rejectQueued(error); changed();
      } else finishChild(target, null, error.code || 'spawn error');
    });
    // close follows stdout delivery; exit alone can precede the last JSON result.
    target.once('close', (code, signal) => finishChild(target, code, signal));
    startupTimer = setTimeout(() => {
      if (child !== target || ready) return;
      const error = engineError('The native engine did not start in time.', 'native_start_timeout');
      lastError = error.message; phase = 'error'; finishStartup(error); changed();
      try { target.kill(); } catch (error) { log(error.message); }
    }, options.startupTimeoutMs ?? 60000);
    changed(); return promise;
  }
  async function pump() {
    if (pumping || activeJobId || stopping || !queue.length) return;
    pumping = true;
    try {
      await start();
      if (stopping) return;
      let job;
      while (queue.length && !job) job = jobs.get(queue.shift());
      if (!job) return;
      activeJobId = job.id; phase = job.action === 'download-model' ? 'downloading' : 'generating'; lastError = ''; changed();
      try {
        const result = await send(job.action, job.params, job.id, 0);
        if (job.action === 'download-model') {
          if (typeof result.modelId !== 'string' || !result.modelId || typeof result.revision !== 'string' || !result.revision) {
            throw engineError('The native worker returned an incomplete model installation.', 'native_invalid_result');
          }
          modelPath = absolutePath(result.modelPath, 'Downloaded model folder', true);
        } else {
          const output = absolutePath(result.path, 'Generated image', true);
          let sameOutput = output === job.params.outputPath;
          if (!sameOutput) {
            try { sameOutput = fs.realpathSync(output) === fs.realpathSync(job.params.outputPath); } catch { /* Missing outputs are not equivalent. */ }
          }
          const deterministicVideo = job.action === 'composite-image' || ['video_rtx_upscale', 'video_alpha_export', 'video_composite', 'video_interpolate'].includes(job.params.engine);
          const invalidSeed = (!deterministicVideo || result.seed !== undefined) && !Number.isSafeInteger(result.seed);
          if (!sameOutput || !Number.isInteger(result.width) || result.width < 1
            || !Number.isInteger(result.height) || result.height < 1 || invalidSeed) {
            throw engineError('The native worker returned an invalid generation result.', 'native_invalid_result');
          }
        }
        jobs.delete(job.id); job.resolve(result);
        emit({ type: 'result', id: job.id, action: job.action, result });
      } catch (error) {
        jobs.delete(job.id); lastError = error.code === 'cancelled' || error.code === 'native_cancelled' ? '' : error.message;
        job.reject(error); emit({ type: 'error', id: job.id, action: job.action, message: error.message, code: error.code });
      } finally {
        activeJobId = null;
        if (child && ready && !stopping) phase = 'ready';
        changed();
      }
    } catch (error) { rejectQueued(error); }
    finally { pumping = false; if (queue.length && !stopping) queueMicrotask(pump); }
  }
  function submit(action, params = {}, callbacks = {}) {
    let id = params.jobId || randomUUID();
    let promise;
    try {
      if (typeof id !== 'string' || !id || id.length > 128 || /[\x00-\x1f]/.test(id)) throw engineError('Invalid native job ID.', 'native_invalid_id');
      if (changingMemory) throw engineError('GPU memory settings are being updated. Try again shortly.', 'native_reconfiguring');
      if (stopping || stopPromise) throw engineError('The native engine is stopping.', 'native_stopping');
      if (jobs.has(id) || pending.has(id)) throw engineError('This native job ID is already running.', 'native_duplicate_id');
      const values = { ...params }; delete values.jobId;
      if (action !== 'composite-image') values.engine ||= 'klein4';
      if (values.engine === 'klein4') {
        if (!values.modelPath && modelPath) values.modelPath = modelPath;
        if (!values.modelId && options.modelId) values.modelId = options.modelId;
      }
      if (action === 'download-model') values.cacheDir = absolutePath(values.cacheDir || cacheDir, 'Model cache', true);
      else delete values.cacheDir;
      if (values.modelPath) values.modelPath = absolutePath(values.modelPath, 'Model folder');
      if (action === 'generate' || action === 'composite-image') {
        values.outputPath = absolutePath(values.outputPath, 'Generation output', true);
        if (values.videoPath !== undefined) values.videoPath = absolutePath(values.videoPath, 'Source video', true);
        if (values.sourceVideoPath !== undefined) values.sourceVideoPath = absolutePath(values.sourceVideoPath, 'Source video', true);
        if (values.driveVideoPath !== undefined) values.driveVideoPath = absolutePath(values.driveVideoPath, 'Driving video', true);
        if (values.mattePath !== undefined) values.mattePath = absolutePath(values.mattePath, 'Alpha matte', true);
        if (values.previewPath !== undefined) values.previewPath = absolutePath(values.previewPath, 'Video preview', true);
        if (values.images !== undefined && !Array.isArray(values.images)) throw engineError('Reference images must be a list.', 'native_invalid_images');
        if (values.images !== undefined || !['video_upscale', 'ltx25_alpha', 'video_alpha_export', 'video_rtx_upscale', 'video_composite', 'video_interpolate'].includes(values.engine)) {
          values.images = (values.images || []).map((file) => absolutePath(file, 'Reference image', true));
        }
      }
      promise = new Promise((resolve, reject) => { jobs.set(id, { id, action, params: values, onProgress: callbacks.onProgress, resolve, reject }); });
      queue.push(id); changed(); queueMicrotask(pump);
    } catch (error) { promise = Promise.reject(error); }
    Object.defineProperty(promise, 'jobId', { value: id, enumerable: true });
    return promise;
  }
  async function cancel(jobId = activeJobId) {
    if (!jobId) return { cancelled: false };
    const job = jobs.get(jobId);
    if (!job) return { cancelled: false };
    if (jobId !== activeJobId) {
      jobs.delete(jobId); const index = queue.indexOf(jobId); if (index !== -1) queue.splice(index, 1);
      const error = engineError('Native generation was cancelled.', 'cancelled');
      job.reject(error); emit({ type: 'error', id: jobId, action: job.action, code: error.code, message: error.message });
      changed(); return { cancelled: true, queued: true, jobId };
    }
    phase = 'cancelling'; changed();
    return send('cancel', { jobId });
  }
  function waitForExit(target, timeoutMs) {
    if (child !== target) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onExit = (value) => { if (value === target) { clearTimeout(timer); events.off('worker-exit', onExit); resolve(true); } };
      const timer = setTimeout(() => { events.off('worker-exit', onExit); resolve(false); }, timeoutMs);
      events.on('worker-exit', onExit);
    });
  }
  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true; phase = 'stopping'; ready = false;
    const error = engineError('The native engine is shutting down.', 'native_shutdown');
    rejectQueued(error); finishStartup(error); changed();
    stopPromise = (async () => {
      const target = child;
      if (target) {
        send('shutdown', {}, randomUUID(), 0).catch(() => {});
        if (!(await waitForExit(target, options.shutdownTimeoutMs ?? 15000))) {
          target.kill('SIGTERM');
          if (!(await waitForExit(target, options.killTimeoutMs ?? 3000))) {
            target.kill('SIGKILL');
            if (!(await waitForExit(target, options.killTimeoutMs ?? 3000))) throw engineError('The native process has not exited.', 'native_stop_timeout');
          }
        }
      }
      phase = 'stopped'; ready = false; lastError = ''; changed();
      return status();
    })().catch((error) => { phase = 'error'; lastError = error.message; changed(); throw error; })
      .finally(() => { stopping = false; stopPromise = null; });
    return stopPromise;
  }
  return {
    start, status, cancel, stop,
    async releaseMemory() {
      if (changingMemory || stopping || stopPromise || startup || pumping || jobs.size || pending.size || imageInspections.size) {
        throw engineError('Wait for the native engine to finish before releasing GPU memory.', 'native_busy');
      }
      changingMemory = true;
      try {
        await stop();
        capabilitiesValue = null;
      } finally { changingMemory = false; changed(); }
      return status();
    },
    async setMemoryMode(value, persist = () => {}) {
      const next = memoryModeValue(value);
      if (changingMemory || stopping || stopPromise || startup || pumping || jobs.size || pending.size || imageInspections.size) {
        throw engineError('Wait for the native engine to finish before changing GPU memory settings.', 'native_busy');
      }
      if (next === memoryMode) return status();
      changingMemory = true;
      try {
        await stop();
        // Persistence happens after the old worker exits, under the same gate
        // that blocks submission. Failure leaves the previous setting intact.
        await persist(next);
        memoryMode = next;
        capabilitiesValue = null;
      } finally { changingMemory = false; changed(); }
      return status();
    },
    generate: (params, callbacks) => submit('generate', params, callbacks),
    compositeImage: (params, callbacks) => submit('composite-image', params, callbacks),
    downloadModel: (params, callbacks) => submit('download-model', params, callbacks),
    async inspectImage(file) {
      const imagePath = absolutePath(file, 'Source image', true);
      const stat = await fs.promises.lstat(imagePath).catch(() => { throw engineError('The source image is no longer available.', 'native_invalid_image'); });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > 256 * 1024 * 1024) {
        throw engineError('Choose a regular, nonempty image file up to 256 MiB.', 'native_invalid_image');
      }
      const key = JSON.stringify([imagePath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
      if (imageInspectionCache.has(key)) return { ...imageInspectionCache.get(key) };
      if (!imageInspections.has(key)) {
        const task = imageInspectionTail.catch(() => {}).then(async () => {
          await start();
          const result = await send('inspect-image', { path: imagePath }, randomUUID(), options.inspectionTimeoutMs ?? 30000);
          if (!Number.isSafeInteger(result.width) || !Number.isSafeInteger(result.height) || result.width <= 0 || result.height <= 0
              || result.width * result.height > 64 * 1024 * 1024 || typeof result.format !== 'string' || !/^[A-Z0-9]{1,20}$/.test(result.format)) {
            throw engineError('The native worker returned invalid image dimensions.', 'native_invalid_result');
          }
          const dimensions = { width: result.width, height: result.height, format: result.format };
          imageInspectionCache.set(key, dimensions);
          if (imageInspectionCache.size > 64) imageInspectionCache.delete(imageInspectionCache.keys().next().value);
          return dimensions;
        }).finally(() => imageInspections.delete(key));
        imageInspections.set(key, task); imageInspectionTail = task;
      }
      return { ...await imageInspections.get(key) };
    },
    async capabilities() {
      await start();
      const result = await send('capabilities');
      if (result.backend !== 'native' || !Array.isArray(result.engines)) throw engineError('The native worker returned invalid capabilities.', 'native_invalid_result');
      capabilitiesValue = result; changed(); return structuredClone(capabilitiesValue);
    },
    on: events.on.bind(events),
  };
}

module.exports = { createNativeEngine, nativeEnvironment };
