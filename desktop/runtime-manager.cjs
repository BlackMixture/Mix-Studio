'use strict';

// This module only writes beneath the private desktop runtime root. It never
// executes a downloaded installer, updates a global PATH, or touches galleries.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const DEFAULT_MANIFEST = require('./runtime-manifest.json');
const MODERN_MANIFEST = require('./runtime-manifest-modern.json');

const MODEL_FOLDERS = [
  'checkpoints', 'clip', 'clip_vision', 'configs', 'controlnet', 'diffusion_models',
  'embeddings', 'hypernetworks', 'loras', 'text_encoders', 'unet', 'upscale_models',
  'vae', 'vae_approx', 'audio_encoders', 'model_patches', 'style_models',
  'depthanything3', 'SEEDVR2', 'latent_upscale_models', 'sams',
];

function relativePath(value) {
  const text = String(value || '').replace(/\\/g, '/');
  if (!text || text.startsWith('/') || /[:\x00-\x1f]/.test(text)
    || text.split('/').some((part) => !part || part === '.' || part === '..'
      || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('Unsafe path in runtime archive or manifest.');
  }
  return text;
}

function within(root, value) {
  return path.join(root, ...relativePath(value).split('/'));
}

function validateManifest(manifest) {
  if (manifest?.schemaVersion !== 1 || !/^[a-zA-Z0-9._-]+$/.test(manifest.id || '')
    || !Array.isArray(manifest.assets) || !manifest.assets.length) throw new Error('Invalid runtime manifest.');
  const ids = new Set();
  for (const asset of manifest.assets) {
    if (!/^[a-z0-9-]+$/.test(asset.id || '') || ids.has(asset.id)) throw new Error('Invalid runtime asset ID.');
    ids.add(asset.id);
    relativePath(asset.file); relativePath(asset.destination);
    if (asset.file.includes('/') || asset.file.includes('\\')) throw new Error('Invalid runtime archive filename.');
    const url = new URL(asset.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.hostname !== 'github.com'
      || !/^\/(Comfy-Org\/ComfyUI|git-for-windows\/git)\/releases\/download\/[^/]+\//.test(url.pathname)
      || url.pathname.includes('/latest/')) throw new Error('Runtime downloads must use pinned official releases.');
    if (!/^[a-f0-9]{64}$/.test(asset.sha256 || '') || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) {
      throw new Error('Runtime assets need an exact size and SHA-256 digest.');
    }
    if (!Array.isArray(asset.requiredFiles) || !asset.requiredFiles.length) throw new Error('Runtime assets need required files.');
    asset.requiredFiles.forEach(relativePath);
  }
  ['comfyDirectory', 'pythonExecutable', 'gitExecutable'].forEach((key) => relativePath(manifest[key]));
  return manifest;
}

function abortError() {
  const error = new Error('Setup cancelled. Your download will resume when you try again.');
  error.name = 'AbortError';
  return error;
}

async function isFile(file) {
  try { return (await fsp.lstat(file)).isFile(); } catch { return false; }
}

async function atomicJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fsp.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fsp.rename(temporary, file);
  } finally { await fsp.rm(temporary, { force: true }).catch(() => {}); }
}

function command(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(abortError());
    let child;
    try { child = (options.spawn || spawn)(executable, args, {
      cwd: options.cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env || process.env,
    }); } catch (error) { reject(error); return; }
    let output = '', errors = '', outputBytes = 0, failure;
    const stop = () => { failure = abortError(); child.kill(); };
    const timeout = setTimeout(() => { failure = new Error('Runtime setup command timed out.'); child.kill(); }, options.timeoutMs || 30 * 60 * 1000);
    timeout.unref?.();
    options.signal?.addEventListener('abort', stop, { once: true });
    child.stdout?.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > (options.maxOutputBytes || 64 * 1024 * 1024)) {
        failure = new Error('Runtime archive listing exceeds the supported limit.'); child.kill();
      } else output += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => { errors = (errors + chunk.toString()).slice(-8192); });
    const cleanup = () => { clearTimeout(timeout); options.signal?.removeEventListener('abort', stop); };
    child.once('error', (error) => { cleanup(); reject(failure || error); });
    child.once('close', (code) => {
      cleanup();
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`Runtime setup command failed (${code}). ${errors.trim()}`));
      else resolve(output);
    });
  });
}

function validateArchiveListing(listing) {
  const records = String(listing).replace(/\r/g, '').split(/\n\s*\n/);
  let files = 0;
  for (const record of records) {
    const entry = Object.fromEntries(record.split('\n').map((line) => {
      const separator = line.indexOf(' = ');
      return separator < 0 ? [] : [line.slice(0, separator), line.slice(separator + 3)];
    }).filter((pair) => pair.length === 2));
    if (!entry.Path) continue;
    relativePath(entry.Path);
    if (entry['Symbolic Link'] || entry['Hard Link'] || entry['Alternate Stream'] === '+'
      || /(?:^|\s)l[rwx-]{9}/.test(entry.Attributes || '') || /^l/.test(entry.Mode || '')) {
      throw new Error('Runtime archives must not contain symbolic links, hard links, or alternate streams.');
    }
    files++;
  }
  if (!files) throw new Error('Runtime archive contains no files.');
  return files;
}

async function validateExtractedTree(root, signal) {
  const pending = [root];
  while (pending.length) {
    signal?.throwIfAborted();
    const dir = pending.pop();
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      relativePath(entry.name);
      const file = path.join(dir, entry.name);
      const stat = await fsp.lstat(file);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink > 1)) {
        throw new Error('Extracted runtime contains an unsupported file or link.');
      }
      if (stat.isDirectory()) pending.push(file);
    }
  }
}

async function extractArchive(archive, destination, options = {}) {
  if (!options.extractorPath || !(await isFile(options.extractorPath))) {
    throw new Error('The application archive extractor is missing. Reinstall Mix Studio.');
  }
  const run = options.runCommand || command;
  const common = { signal: options.signal, spawn: options.spawn };
  const listing = await run(options.extractorPath, ['l', '-slt', '-ba', archive], common);
  validateArchiveListing(listing);
  await fsp.mkdir(destination, { recursive: true });
  await run(options.extractorPath, ['x', '-y', '-bd', '-bb0', '-o' + destination, archive], common);
  await validateExtractedTree(destination, options.signal);
}

async function sha256(file, signal, onProgress) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(file);
  const abort = () => stream.destroy(abortError());
  signal?.addEventListener('abort', abort, { once: true });
  let bytes = 0;
  try {
    signal?.throwIfAborted();
    for await (const chunk of stream) { signal?.throwIfAborted(); hash.update(chunk); bytes += chunk.length; onProgress?.(bytes); }
    return hash.digest('hex');
  } finally { signal?.removeEventListener('abort', abort); stream.destroy(); }
}

async function downloadAsset(asset, cache, options = {}) {
  const label = asset.label || asset.file || asset.id || 'runtime';
  await fsp.mkdir(cache, { recursive: true });
  const partial = path.join(cache, asset.sha256 + '.partial');
  let size = 0;
  try {
    const stat = await fsp.lstat(partial);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe runtime download cache.');
    size = stat.size;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (size > asset.bytes) { await fsp.rm(partial); size = 0; }
  options.onProgress?.(size, asset.bytes);
  if (size < asset.bytes) {
    // Bound inactivity, not total download time: multi-GB packages can take
    // hours on a slow connection. Disk writes and hashing use no network timer.
    const request = new AbortController();
    const cancel = () => request.abort(abortError());
    const timeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs : 120000;
    const signal = request.signal;
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    const networkWait = async (operation) => {
      signal.throwIfAborted();
      let timer, abort;
      const interrupted = new Promise((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => request.abort(Object.assign(
          new Error(`The ${label} download stopped responding. Retry setup to resume saved data.`),
          { code: 'runtime_download_timeout' })), timeoutMs);
      });
      try { return await Promise.race([Promise.resolve().then(operation), interrupted]); }
      finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
    };
    let response, reader, completed = false;
    try {
      const headers = { 'Accept-Encoding': 'identity', ...(size ? { Range: `bytes=${size}-` } : {}) };
      response = await networkWait(() => (options.fetch || fetch)(asset.url, { headers, signal, redirect: 'follow' }));
      signal.throwIfAborted();
      if (!response.ok || !response.body) throw new Error(`Could not download ${label} (HTTP ${response.status}).`);
      if (response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
        if (!range || Number(range[1]) !== size || Number(range[3]) !== asset.bytes || Number(range[2]) !== asset.bytes - 1) {
          throw new Error('The download server returned an invalid resume range.');
        }
      } else if (response.status === 200) size = 0;
      else throw new Error(`Unexpected download response (${response.status}).`);
      const expectedLength = asset.bytes - size;
      const length = response.headers.get('content-length');
      if (length && Number(length) !== expectedLength) {
        throw new Error('The runtime download size does not match its manifest.');
      }
      reader = response.body.getReader();
      const file = await fsp.open(partial, size ? 'a' : 'w', 0o600);
      try {
        while (true) {
          const { done, value: chunk } = await networkWait(() => reader.read());
          signal.throwIfAborted();
          if (done) break;
          if (size + chunk.length > asset.bytes) throw new Error('Runtime download exceeded its expected size.');
          await file.writeFile(chunk); size += chunk.length;
          options.onProgress?.(size, asset.bytes);
        }
      } finally { await file.close(); }
      if (size !== asset.bytes) throw new Error('Runtime download was interrupted. Retry to resume it.');
      completed = true;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      if (!completed) {
        request.abort();
        // A stalled response must not keep setup waiting during cancellation.
        // Native fetch closes its socket on abort; also release injected streams.
        try { void (reader ? reader.cancel() : response?.body?.cancel?.())?.catch(() => {}); } catch { /* Preserve the original error. */ }
      }
      try { reader?.releaseLock(); } catch { /* An aborted read may still settle. */ }
    }
  }
  options.onVerify?.();
  const digest = await sha256(partial, options.signal, options.onVerifyProgress);
  if (digest !== asset.sha256) {
    await fsp.rm(partial, { force: true });
    throw new Error(`The ${label} download failed its SHA-256 integrity check. Retry to download a fresh copy.`);
  }
  return partial;
}

function normalizeUrl(value) {
  const parsed = new URL(String(value || 'http://127.0.0.1:8188'));
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
    || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname)) {
    throw new Error('Enter a ComfyUI HTTP or HTTPS address without credentials, a path, or query parameters.');
  }
  return parsed.origin;
}

async function detectHardware(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  if (platform !== 'win32' || arch !== 'x64') {
    return { supported: false, reason: 'Managed setup currently requires Windows x64 with an NVIDIA GPU. You can connect an existing ComfyUI installation.' };
  }
  const run = options.runCommand || command;
  try {
    const output = await run('nvidia-smi', ['--query-gpu=name,compute_cap,driver_version', '--format=csv,noheader,nounits'],
      { spawn: options.spawn, timeoutMs: 10000, signal: options.signal });
    const gpus = output.trim().split('\n').map((line) => {
      const [name, capability, driver] = line.split(',').map((part) => part.trim());
      return { name, capability: Number(capability), driver };
    }).filter((gpu) => gpu.name && Number.isFinite(gpu.capability) && gpu.capability > 0);
    if (!gpus.length) throw new Error('No NVIDIA device reported.');
    // CUDA 12.6 predates Blackwell; CUDA 13 drops older architectures. Never
    // silently select a different device on a machine with mixed generations.
    const modern = gpus.some((gpu) => gpu.capability >= 10);
    if (modern && gpus.some((gpu) => gpu.capability < 7.5)) return { supported: false, gpus,
      reason: 'These GPUs need different CUDA runtimes. Connect an existing ComfyUI installation configured for the GPU you want to use.' };
    return { supported: true, gpus, runtimeVariant: modern ? 'cu130' : 'cu126', reason: '' };
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    return { supported: false, reason: 'No NVIDIA GPU driver was detected. Install its driver or connect an existing ComfyUI installation.' };
  }
}

async function availableBytes(root) {
  let current = path.resolve(root);
  while (true) {
    try { const stat = await fsp.statfs(current); return stat.bavail * stat.bsize; }
    catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(current) === current) throw error;
      current = path.dirname(current);
    }
  }
}

async function requiredFiles(root, files) {
  for (const file of files) if (!(await isFile(within(root, file)))) throw new Error(`The generation environment is incomplete: ${file}`);
}

async function validateRuntime(root, manifest, options = {}) {
  const run = options.runCommand || command;
  const python = within(root, manifest.pythonExecutable);
  const git = within(root, manifest.gitExecutable);
  const common = { signal: options.signal, spawn: options.spawn, timeoutMs: 120000,
    cwd: within(root, manifest.comfyDirectory), env: { ...process.env, PYTHONNOUSERSITE: '1' } };
  await run(git, ['--version'], common);
  await run(python, ['-s', '-c',
    'import torch, aiohttp, yaml, sqlite3; assert torch.cuda.is_available(), "CUDA is unavailable. Check your NVIDIA driver."; x = torch.ones(1, device="cuda") + 1; torch.cuda.synchronize(); print(torch.__version__)'], common);
}

function createRuntimeManager(options = {}) {
  if (!options.root || !path.isAbsolute(options.root)) throw new Error('A private absolute runtime root is required.');
  const root = path.resolve(options.root);
  let manifest = validateManifest(options.manifest || DEFAULT_MANIFEST);
  const stateFile = path.join(root, 'active.json');
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const supported = platform === manifest.platform && arch === manifest.arch;
  let active, activeReady = false, initialized = false, initializing, operation = null, controller = null;
  let state = { phase: 'idle', message: 'Choose how to set up generation.', mode: null, version: null,
    supported, reason: supported ? '' : 'Managed setup currently requires Windows x64. Connect an existing ComfyUI installation.',
    compatibility: manifest.compatibility, label: manifest.label, runtimeVariant: manifest.variant,
    downloadBytes: manifest.assets.reduce((sum, item) => sum + item.bytes, 0),
    minimumFreeBytes: manifest.minimumFreeBytes, progress: null };
  const snapshot = () => JSON.parse(JSON.stringify({ ...state, installed: !!active && activeReady,
    updateAvailable: !!(activeReady && active?.comfy?.mode === 'managed' && active.manifestId !== manifest.id),
    availableVersion: manifest.version,
    path: active?.comfy?.path || '', modelsPath: active?.comfy?.modelsPath || '' }));
  const report = (value) => { state = { ...state, ...value }; try { options.onProgress?.(snapshot()); } catch { /* UI listeners cannot interrupt an install. */ } };
  function selectManifest(selected) {
    manifest = validateManifest(selected);
    report({ compatibility: manifest.compatibility, label: manifest.label, runtimeVariant: manifest.variant,
      downloadBytes: manifest.assets.reduce((sum, asset) => sum + asset.bytes, 0), minimumFreeBytes: manifest.minimumFreeBytes });
  }
  async function initialize() {
    if (initialized) return;
    if (initializing) return initializing;
    initializing = (async () => {
      try {
        const saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        if (saved.schemaVersion !== 1 || !['managed', 'external'].includes(saved.current?.comfy?.mode)) throw new Error('The saved runtime configuration is invalid.');
        active = saved.current;
        await validateConfig(active);
        activeReady = true;
        if (!options.manifest && (active.runtimeVariant === 'cu130' || active.manifestId === MODERN_MANIFEST.id)) selectManifest(MODERN_MANIFEST);
        report({ phase: 'ready', mode: active.comfy.mode, version: active.version || null,
          message: active.comfy.mode === 'managed' ? 'Generation environment is installed. Choose workflows and models in Mix Studio.' : 'Existing ComfyUI connection is configured.' });
      } catch (error) {
        if (error.code !== 'ENOENT') report({ phase: 'error', message: error.message });
      }
      initialized = true;
    })();
    return initializing;
  }
  async function validateConfig(config) {
    normalizeUrl(config.comfy.url);
    if (config.comfy.mode === 'managed') {
      if (!config.directory || !path.isAbsolute(config.directory) || path.dirname(config.directory) !== path.join(root, 'versions')) {
        throw new Error('The managed runtime path is invalid.');
      }
      const url = new URL(config.comfy.url);
      if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Managed generation requires a local HTTP address.');
      const directoryStat = await fsp.lstat(config.directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('The managed runtime directory is invalid.');
      const realDirectory = await fsp.realpath(config.directory);
      for (const file of [path.join(config.comfy.path, 'main.py'), config.pythonPath, config.gitExecutable, config.comfy.modelConfigPath]) {
        if (!file || !(await isFile(file))) throw new Error('The installed generation environment needs repair. Run setup again.');
        const relative = path.relative(config.directory, path.resolve(file));
        const realRelative = path.relative(realDirectory, await fsp.realpath(file));
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)
          || !realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) throw new Error('The managed runtime files must stay inside their version folder.');
      }
      for (const [key, expected] of Object.entries({ modelsPath: path.join(root, 'models'),
        inputPath: path.join(root, 'workspace', 'input'), outputPath: path.join(root, 'workspace', 'output'), userPath: path.join(root, 'workspace', 'user') })) {
        if (config.comfy[key] !== expected) throw new Error('The managed runtime storage configuration is invalid.');
      }
      if (await fsp.realpath(path.join(config.comfy.path, 'models')) !== await fsp.realpath(config.comfy.modelsPath)) {
        throw new Error('The generation environment model folder needs repair. Run setup again.');
      }
    } else if (config.comfy.path && !(await isFile(path.join(config.comfy.path, 'main.py')))) {
      throw new Error('The selected ComfyUI folder is no longer available. Choose its current location.');
    }
  }
  async function save(config) {
    await atomicJson(stateFile, { schemaVersion: 1, current: config, previous: active || null });
    active = config; activeReady = true;
  }
  async function install(settings = {}) {
    if (operation) return operation;
    controller = new AbortController();
    const signal = controller.signal;
    operation = (async () => {
      await initialize();
      if (!supported) throw new Error(state.reason);
      report({ phase: 'checking', progress: null, message: 'Checking your graphics card and available storage…' });
      const hardware = await (options.checkHardware || detectHardware)({ ...options, platform, arch, signal });
      if (!hardware.supported) throw new Error(hardware.reason);
      report({ hardware });
      if (!options.manifest) selectManifest(hardware.runtimeVariant === 'cu130' ? MODERN_MANIFEST : DEFAULT_MANIFEST);
      if (!settings.repair && active?.manifestId === manifest.id) {
        try { await validateConfig(active); report({ phase: 'ready', message: 'Generation environment is installed.' }); return snapshot(); }
        catch { /* Repair a partial or damaged runtime in a fresh directory. */ }
      }
      const free = await (options.availableBytes || availableBytes)(root);
      if (!Number.isFinite(free) || free < manifest.minimumFreeBytes) {
        throw new Error(`Generation setup needs at least ${Math.ceil(manifest.minimumFreeBytes / 1024 ** 3)} GB of free storage, plus space for your models.`);
      }
      if (platform === 'win32' && runtimePathHeadroom(root, path) < 0) {
        throw Object.assign(new Error('This storage folder is too deep for ComfyUI on Windows. Choose a shorter location, such as a folder at the top of a drive, then set up again.'),
          { code: 'runtime_path_too_long' });
      }
      signal.throwIfAborted();
      const nonce = crypto.randomUUID();
      // Keep these folder names short. ComfyUI's bundled Python has files 190
      // characters deep, and Windows refuses to load a DLL past 260 characters
      // in total. A long name here ("<manifest id>-<uuid>", 74 characters) made
      // ComfyUI fail to start when installed under a normal user profile.
      const short = runtimeFolderName(nonce);
      const stage = path.join(root, 'staging', short);
      const destination = path.join(root, 'versions', short);
      const cache = path.join(root, 'downloads');
      let moved = false, committed = false;
      try {
        await fsp.mkdir(stage, { recursive: true });
        for (const [index, asset] of manifest.assets.entries()) {
          report({ phase: 'downloading', message: `Downloading ${asset.label.toLowerCase()}…`, asset: asset.id, assetIndex: index + 1, assetCount: manifest.assets.length });
          let lastProgressAt = 0;
          const archive = await downloadAsset(asset, cache, {
            fetch: options.fetch, signal,
            onProgress: (downloadedBytes, totalBytes) => {
              const now = Date.now();
              if (now - lastProgressAt < 150 && downloadedBytes !== totalBytes) return;
              lastProgressAt = now;
              report({ progress: { downloadedBytes, totalBytes, percent: Math.floor(downloadedBytes * 100 / totalBytes) } });
            },
            onVerify: () => report({ phase: 'verifying', message: `Verifying ${asset.label.toLowerCase()}…`, progress: null }),
          });
          signal.throwIfAborted();
          report({ phase: 'extracting', message: `Installing ${asset.label.toLowerCase()}…`, progress: null });
          const target = within(stage, asset.destination);
          await (options.extractArchive || extractArchive)(archive, target, { ...options, signal });
          await validateExtractedTree(target, signal);
          await requiredFiles(target, asset.requiredFiles);
        }
        report({ phase: 'checking', message: 'Checking the installed Python, graphics runtime, and workflow tools…', progress: null });
        await (options.validateRuntime || validateRuntime)(stage, manifest, { ...options, signal });
        const modelsPath = path.join(root, 'models');
        const inputPath = path.join(root, 'workspace', 'input');
        const outputPath = path.join(root, 'workspace', 'output');
        const userPath = path.join(root, 'workspace', 'user');
        for (const dir of [inputPath, outputPath, userPath, ...MODEL_FOLDERS.map((folder) => path.join(modelsPath, folder))]) await fsp.mkdir(dir, { recursive: true });
        // Some custom nodes use folder_paths.models_dir directly instead of
        // looking up a category in extra_model_paths.yaml. A private junction
        // lets those nodes share models across runtime versions too. This link
        // is created by us only after all downloaded archive links are rejected.
        const bundledModels = within(stage, manifest.comfyDirectory + '/models');
        try { await fsp.cp(bundledModels, modelsPath, { recursive: true, force: false, errorOnExist: false }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await fsp.rm(bundledModels, { recursive: true, force: true });
        try { await fsp.symlink(modelsPath, bundledModels, 'junction'); }
        catch (error) { throw new Error(`The generation storage folder must support directory junctions (for example an NTFS drive). ${error.message}`); }
        // JSON string scalars are valid YAML and safely quote Windows paths.
        const yaml = ['mix_studio:', `  base_path: ${JSON.stringify(modelsPath)}`, '  is_default: true',
          ...MODEL_FOLDERS.map((folder) => `  ${folder}: ${folder}`), ''].join('\n');
        const configRelative = manifest.comfyDirectory + '/extra_model_paths.yaml';
        await fsp.writeFile(within(stage, configRelative), yaml, 'utf8');
        await atomicJson(path.join(stage, 'runtime-manifest.json'), manifest);
        signal.throwIfAborted();
        await fsp.mkdir(path.dirname(destination), { recursive: true });
        await fsp.rename(stage, destination); moved = true;
        const pythonPath = within(destination, manifest.pythonExecutable);
        const gitExecutable = within(destination, manifest.gitExecutable);
        const config = { version: manifest.version, manifestId: manifest.id, runtimeVariant: manifest.variant, directory: destination, installedAt: new Date().toISOString(),
          comfy: { mode: 'managed', path: within(destination, manifest.comfyDirectory), modelsPath, pythonPath,
            modelConfigPath: within(destination, configRelative), inputPath, outputPath, userPath,
            url: 'http://127.0.0.1:8188' }, pythonPath, gitExecutable, update: { gitExecutable } };
        await validateConfig(config);
        signal.throwIfAborted();
        await save(config); committed = true;
        report({ phase: 'ready', mode: 'managed', version: manifest.version, progress: null,
          message: 'Generation environment is installed. Choose workflows and models in Mix Studio.' });
        return snapshot();
      } finally {
        await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
        if (moved && !committed) await fsp.rm(destination, { recursive: true, force: true }).catch(() => {});
      }
    })().catch((error) => {
      const cancelled = signal.aborted || error.name === 'AbortError';
      report({ phase: cancelled ? (activeReady ? 'ready' : 'idle') : 'error', progress: null,
        message: cancelled ? abortError().message : error.message });
      if (cancelled) return snapshot();
      throw error;
    }).finally(() => { operation = null; controller = null; });
    return operation;
  }
  async function adopt(value = {}) {
    if (operation) throw new Error('Finish or cancel the current setup before changing your ComfyUI connection.');
    await initialize();
    const url = normalizeUrl(value.url);
    let base = String(value.path || '').trim();
    if (base) {
      base = path.resolve(base);
      if (!(await isFile(path.join(base, 'main.py'))) && await isFile(path.join(base, 'ComfyUI', 'main.py'))) base = path.join(base, 'ComfyUI');
      if (!(await isFile(path.join(base, 'main.py')))) throw new Error('Choose a ComfyUI folder containing main.py, or leave the folder empty to connect by address.');
    }
    const pythonPath = value.pythonPath ? path.resolve(String(value.pythonPath)) : '';
    if (pythonPath && !(await isFile(pythonPath))) throw new Error('The selected Python executable does not exist.');
    let modelsPath = base ? path.join(base, 'models') : '';
    if (value.modelsPath !== undefined) {
      modelsPath = String(value.modelsPath || '').trim();
      if (modelsPath) {
        modelsPath = path.resolve(modelsPath);
        let exists = false;
        try { exists = (await fsp.stat(modelsPath)).isDirectory(); } catch { /* Report a useful setup error. */ }
        if (!exists) throw new Error('The selected models folder does not exist.');
      }
    }
    const config = { version: null, comfy: { mode: 'external', path: base, modelsPath, url, pythonPath }, pythonPath };
    await save(config);
    report({ phase: 'ready', mode: 'external', version: null, progress: null, message: 'Existing ComfyUI connection is configured.' });
    return snapshot();
  }
  return {
    status: async () => { await initialize(); return snapshot(); },
    install,
    cancel: async () => { controller?.abort(); if (operation) await operation.catch(() => {}); return snapshot(); },
    adopt,
    launchConfig: async () => {
      await initialize();
      if (!active) return null;
      try { await validateConfig(active); activeReady = true; }
      catch (error) { activeReady = false; report({ phase: 'error', message: error.message }); throw error; }
      return JSON.parse(JSON.stringify(active));
    },
  };
}

// The longest Python source path inside the ComfyUI portable package, relative
// to the version folder, measured on v0.42.1 (a transformers module under
// python_embeded). Its compiled .pyc is 25 characters longer, and Python simply
// skips a .pyc it cannot reach, so the source path is the one that must fit.
const LONGEST_RUNTIME_PATH = 165;
const WINDOWS_MAX_PATH = 259;
function runtimeFolderName(nonce) { return 'v-' + String(nonce).replace(/-/g, '').slice(0, 8); }
// How many characters of headroom a runtime root leaves before Windows path
// limits are hit. Negative means some files cannot be loaded from this location.
function runtimePathHeadroom(root, pathApi = path) {
  return WINDOWS_MAX_PATH - (pathApi.join(root, 'versions', runtimeFolderName('0'.repeat(32))).length + 1 + LONGEST_RUNTIME_PATH);
}

module.exports = { runtimeFolderName, runtimePathHeadroom, LONGEST_RUNTIME_PATH, createRuntimeManager, validateManifest, validateArchiveListing, validateExtractedTree,
  extractArchive, downloadAsset, detectHardware, normalizeUrl, MODEL_FOLDERS, validateRuntime };
