'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
// These helpers only download, hash, and safely extract archives. No graph engine is installed.
const { downloadAsset, extractArchive } = require('./runtime-manager.cjs');

const NATIVE_RUNTIME = Object.freeze({
  version: '2', python: '3.12.15', uvVersion: '0.13.4', torch: '2.14.1', torchvision: '0.29.1',
  uv: { id: 'uv', file: 'uv-x86_64-pc-windows-msvc.zip', bytes: 15237259,
    url: 'https://github.com/astral-sh/uv/releases/download/0.13.4/uv-x86_64-pc-windows-msvc.zip',
    sha256: 'ccec7508a07d9933d7cb1261880633efcf1f30d6e6eddab21823f1dae6f23225' },
  torchHashes: { cu126: '97e3bc87ea74367518b740d912a7f5259c25a3c8115bf5916abee1d53ff115a4',
    cu130: '0a09031e93632d14ef49553acd6211ece3ae9cdc0969a369b8c24e3cc4d15be9' },
  torchvisionHashes: { cu126: 'ab045bfb0ac014b80afb478190d14c6f7d3b57ade0d1fcd6ffc07414a0266b96',
    cu130: '14d3195e5e657fef46d08de0d3470da03a983fa383d8aa279e36e47e95d991c6' },
  inferenceCore: { id: 'inference-core', file: 'inference-core-d80736d2.zip', bytes: 13532596,
    revision: 'd80736d2aa63d318bbe60417e75dd1d49d532eaf',
    url: 'https://codeload.github.com/Comfy-Org/ComfyUI/zip/d80736d2aa63d318bbe60417e75dd1d49d532eaf',
    sha256: '9682f98ca3245dd94a76a226a0187f7b9dcbdf06391972f39b8fec5a3b2552fe' },
  // A separately downloaded NVIDIA SDK, with its own bundled license notices.
  // It is never copied from a user's Comfy installation or packaged in app.asar.
  rtxVideo: { id: 'rtx-video-sdk', file: 'nvidia_vfx-0.1.0.1-cp312-abi3-win_amd64.whl', bytes: 490396952,
    version: '0.1.0.1', url: 'https://pypi.nvidia.com/nvidia-vfx/nvidia_vfx-0.1.0.1-cp312-abi3-win_amd64.whl',
    sha256: 'b6cfaff5f435ad18329a1e1c1ac3ceb36f2aa6cfb0774d271c0bcc3aeaf31c53',
    license: 'LicenseRef-NvidiaProprietary', source: 'https://developer.nvidia.com/video-effects' },
});

function cleanNativeEnvironment(base, root) {
  const result = { ...base };
  for (const key of Object.keys(result)) {
    if (/^(?:PYTHON|PIP_|UV_|CONDA_|VIRTUAL_ENV|HF_|HUGGINGFACE_|TRANSFORMERS_|COMFYUI_)/i.test(key)
      || /^(?:CUDA|NVIDIA|HIP|ROCR)_VISIBLE_DEVICES$/i.test(key)) delete result[key];
  }
  return { ...result, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
    UV_CACHE_DIR: path.join(root, 'cache', 'uv'), UV_PYTHON_INSTALL_DIR: path.join(root, 'python'),
    UV_PYTHON_INSTALL_BIN: '0', UV_PYTHON_INSTALL_REGISTRY: '0', UV_NO_CONFIG: '1',
    HF_HOME: path.join(root, 'models'), HF_HUB_DISABLE_TELEMETRY: '1' };
}

function runCommand(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(Object.assign(new Error('Generation setup cancelled.'), { name: 'AbortError' }));
    let output = '', settled = false, failure = null, stopping = false;
    let closeReceived = false, closeCode = null, terminatorPending = false;
    const child = (options.spawn || spawn)(executable, args, { cwd: options.cwd, env: options.env,
      windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve(output);
    };
    const complete = () => {
      if (closeReceived && !terminatorPending) finish(failure || (closeCode === 0 ? null
        : new Error(`Generation setup failed (${closeCode}): ${output.slice(-2000).trim()}`)));
    };
    const terminate = () => {
      if (stopping || settled) return;
      stopping = true;
      // Windows venv launchers spawn the managed Python interpreter. Killing
      // only the launcher leaves validation running against a deleted stage.
      if ((options.platform || process.platform) === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
        terminatorPending = true;
        const killer = (options.spawnTerminator || spawn)(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
        killer.once('error', () => { terminatorPending = false; if (!closeReceived) child.kill(); complete(); });
        killer.once('close', (code) => { terminatorPending = false; if (code && !closeReceived) child.kill(); complete(); });
      } else child.kill();
    };
    const abort = () => {
      failure ||= Object.assign(new Error('Generation setup cancelled.'), { name: 'AbortError' });
      terminate();
    };
    const timer = setTimeout(() => {
      failure = new Error('Generation setup timed out. Retry setup to use cached downloads.');
      terminate();
    }, options.timeoutMs || 3600000);
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    const receive = (chunk) => {
      const text = String(chunk);
      output = (output + text).slice(-65536);
      options.onOutput?.(text);
    };
    child.stdout?.on('data', receive); child.stderr?.on('data', receive);
    child.on('error', (error) => {
      failure ||= error;
      // AbortSignal emits an error before the child and its output handles
      // close. Do not remove its staging directory while it is still writing.
      if (!child.pid) finish(failure);
    });
    child.once('close', (code) => { closeReceived = true; closeCode = code; complete(); });
  });
}

async function detectNativeHardware(options = {}) {
  if ((options.platform || process.platform) !== 'win32' || (options.arch || process.arch) !== 'x64') {
    return { supported: false, reason: 'Generation setup currently supports Windows x64 with an NVIDIA GPU.' };
  }
  try {
    const result = await (options.runCommand || runCommand)('nvidia-smi', ['--query-gpu=name,compute_cap,driver_version', '--format=csv,noheader,nounits'], { timeoutMs: 10000 });
    const gpus = result.trim().split(/\r?\n/).map((row) => {
      const [name, capability, driver] = row.split(',').map((part) => part.trim());
      return { name, capability: Number(capability), driver };
    }).filter((gpu) => gpu.name && Number.isFinite(gpu.capability));
    if (!gpus.length || gpus[0].capability < 8) throw new Error('Generation requires an NVIDIA Ampere GPU or newer.');
    // The worker selects device 0; do not silently switch to a second GPU.
    return { supported: true, gpus, runtimeVariant: gpus[0].capability >= 10 ? 'cu130' : 'cu126' };
  } catch (error) {
    return { supported: false, reason: 'Generation requires an NVIDIA RTX 30-series or newer GPU with a current driver.' };
  }
}

async function atomicJson(file, value) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fsp.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fsp.rename(temporary, file);
  } finally { await fsp.rm(temporary, { force: true }).catch(() => {}); }
}

function createNativeRuntimeManager(options = {}) {
  if (!options.root || !path.isAbsolute(options.root)) throw new Error('An absolute path to a private generation setup folder is required.');
  const root = path.resolve(options.root);
  const sourceRoot = path.resolve(options.sourceRoot || path.join(__dirname, '..'));
  const requirementsFile = path.join(sourceRoot, 'native-engine', 'requirements.txt');
  const lockFile = path.join(sourceRoot, 'native-engine', 'requirements-windows.lock');
  const stateFile = path.join(root, 'native-active.json');
  const run = options.runCommand || runCommand;
  let initialized = false, initializing = null, active = null, activeReady = false, hardware = null, operation = null, controller = null;
  let current = { phase: 'idle', mode: 'native', supported: false, ready: false, progress: null, message: '', error: null };

  function report(value) {
    current = { ...current, ...value };
    try { options.onProgress?.(snapshot()); } catch { /* UI cannot interrupt setup. */ }
  }
  function fingerprint() {
    const requirements = fs.readFileSync(requirementsFile);
    const lock = fs.readFileSync(lockFile);
    const digest = crypto.createHash('sha256').update(requirements).digest('hex');
    if (!lock.toString().includes(`# mix-studio-requirements-sha256: ${digest}\n`)) throw new Error('The required components do not match this application. Reinstall Mix Studio.');
    return `native-${NATIVE_RUNTIME.version}-${hardware?.runtimeVariant || 'cu126'}-${crypto.createHash('sha256').update(requirements).update(lock).update(JSON.stringify(NATIVE_RUNTIME)).digest('hex').slice(0, 12)}`;
  }
  function snapshot() {
    let desired = '';
    try { desired = fingerprint(); } catch { /* Missing packaged requirements are reported when installation is requested. */ }
    return { ...current, version: active?.version || null, desiredVersion: desired,
      updateAvailable: Boolean(active && desired && active.version !== desired),
      modelsPath: path.join(root, 'models'), gpus: hardware?.gpus || [] };
  }
  async function validateActive(record) {
    if (record?.schemaVersion !== 1 || !/^native-[a-zA-Z0-9._-]+$/.test(record.directory || '')) throw new Error('The saved generation setup configuration is invalid.');
    const directory = path.join(root, 'versions', record.directory);
    const stat = await fsp.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The generation setup folder is invalid.');
    const realDirectory = await fsp.realpath(directory);
    const python = path.join(directory, 'venv', 'Scripts', 'python.exe');
    for (const file of [python, ...['comfy/sd.py', 'node_helpers.py', 'LICENSE'].map((relative) => path.join(directory, 'inference-core', relative))]) {
      const fileStat = await fsp.lstat(file);
      const relative = path.relative(realDirectory, await fsp.realpath(file));
      if (!fileStat.isFile() || fileStat.isSymbolicLink() || !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('The required components are incomplete or outside their version folder. Run setup again.');
      }
    }
    return python;
  }
  async function initialize() {
    if (initialized) return;
    if (initializing) return initializing;
    initializing = (async () => {
      hardware = await (options.detectHardware || detectNativeHardware)({ platform: options.platform, arch: options.arch, runCommand: run });
      try {
        const record = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        await validateActive(record); active = record; activeReady = true;
      } catch (error) {
        if (error.code !== 'ENOENT') current.error = error.message;
      }
      initialized = true;
      report({ supported: hardware.supported, ready: activeReady, phase: activeReady ? 'ready' : current.error ? 'error' : 'idle',
        message: activeReady ? 'Generation setup is ready.' : current.error || hardware.reason || 'Set up image and video generation.',
        mode: 'native' });
    })();
    try { await initializing; } finally { initializing = null; }
  }

  async function install(installOptions = {}) {
    if (!installOptions || typeof installOptions !== 'object' || Array.isArray(installOptions)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(installOptions))
      || Reflect.ownKeys(installOptions).some((key) => key !== 'repair')
      || (Object.hasOwn(installOptions, 'repair') && typeof installOptions.repair !== 'boolean')) {
      throw new Error('Generation setup accepts only an optional boolean repair setting.');
    }
    const repair = installOptions.repair === true;
    if (operation) throw new Error('Generation setup is already running.');
    controller = new AbortController();
    const signal = controller.signal;
    operation = (async () => {
      await initialize();
      signal.throwIfAborted();
      if (!hardware.supported) throw new Error(hardware.reason);
      const version = fingerprint();
      if (active) {
        try {
          await validateActive(active); activeReady = true;
          // An explicit repair also replaces environments whose launch files
          // exist but whose installed packages or native DLLs are damaged.
          if (active.version === version && !repair) {
            report({ phase: 'ready', ready: true, error: null, progress: null, message: 'Generation setup is ready.' });
            return snapshot();
          }
        } catch { activeReady = false; /* Repair in a new directory; never modify the damaged version. */ }
      }
      const env = cleanNativeEnvironment(options.env || process.env, root);
      const directory = `${version}-${crypto.randomUUID().slice(0, 8)}`;
      const staging = path.join(root, 'versions', directory);
      let activated = false, stagingCreated = false;
      try {
        await fsp.mkdir(path.join(root, 'versions'), { recursive: true });
        for (const directory of [root, path.join(root, 'versions')]) {
          const stat = await fsp.lstat(directory);
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Generation setup needs a private folder, not a filesystem link.');
        }
        const freeBytes = options.availableBytes ? await options.availableBytes(root)
          : await fsp.statfs(root).then((stat) => stat.bavail * stat.bsize);
        if (!Number.isFinite(freeBytes) || freeBytes < 10 * 1024 ** 3) throw new Error('Generation setup needs at least 10 GB of free space. Models download separately.');
        await fsp.mkdir(staging);
        stagingCreated = true;
        await fsp.mkdir(path.join(root, 'models'), { recursive: true });
        report({ phase: 'downloading', ready: activeReady, message: 'Downloading required setup tools…', error: null });
        const archive = await (options.downloadAsset || downloadAsset)(NATIVE_RUNTIME.uv, path.join(root, 'cache', 'downloads'), {
          signal, fetch: options.fetch, onProgress: (done, total) => report({ progress: { downloaded: done, total, percent: total ? done / total * 100 : 0 } }),
        });
        const toolsDir = path.join(staging, 'tools');
        await (options.extractArchive || extractArchive)(archive, toolsDir, { extractorPath: options.extractorPath, signal });
        const uv = path.join(toolsDir, 'uv.exe');
        if (!(await fsp.lstat(uv)).isFile()) throw new Error('The required setup tools are incomplete.');
        report({ phase: 'downloading', message: 'Preparing required image and video components…' });
        const coreArchive = await (options.downloadAsset || downloadAsset)(NATIVE_RUNTIME.inferenceCore, path.join(root, 'cache', 'downloads'), { signal, fetch: options.fetch });
        const coreExtract = path.join(staging, 'core-source');
        await (options.extractArchive || extractArchive)(coreArchive, coreExtract, { extractorPath: options.extractorPath, signal });
        const coreSource = path.join(coreExtract, `ComfyUI-${NATIVE_RUNTIME.inferenceCore.revision}`);
        const inferenceCorePath = path.join(staging, 'inference-core');
        await fsp.mkdir(inferenceCorePath);
        // The upstream application, server, graph executor, node registry, and
        // custom-node loader never enter the executable runtime library.
        for (const relative of ['comfy', 'node_helpers.py', 'LICENSE']) {
          const source = path.join(coreSource, relative);
          const stat = await fsp.lstat(source);
          if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) throw new Error('The required components archive is invalid.');
          await fsp.cp(source, path.join(inferenceCorePath, relative), { recursive: true, errorOnExist: true });
        }
        await fsp.writeFile(path.join(inferenceCorePath, 'SOURCE.json'), JSON.stringify(NATIVE_RUNTIME.inferenceCore, null, 2));
        await fsp.rm(coreExtract, { recursive: true, force: true });
        const common = { env, cwd: staging, signal, onOutput: (text) => report({ detail: text.trim().slice(-500) }) };
        report({ phase: 'installing', progress: null, message: 'Installing required Python components…' });
        await run(uv, ['python', 'install', NATIVE_RUNTIME.python, '--no-bin', '--no-registry', '--install-dir', env.UV_PYTHON_INSTALL_DIR], common);
        await run(uv, ['venv', '--python', NATIVE_RUNTIME.python, '--managed-python', '--no-python-downloads', path.join(staging, 'venv')], common);
        const python = path.join(staging, 'venv', 'Scripts', 'python.exe');
        report({ phase: 'installing', message: 'Installing required GPU components. Downloads are cached for later updates…' });
        const variant = hardware.runtimeVariant;
        const wheel = `https://download-r2.pytorch.org/whl/${variant}/torch-${NATIVE_RUNTIME.torch}%2B${variant}-cp312-cp312-win_amd64.whl#sha256=${NATIVE_RUNTIME.torchHashes[variant]}`;
        await run(uv, ['pip', 'install', '--python', python, '--no-build', '--no-deps', '--default-index', 'https://pypi.org/simple', `torch @ ${wheel}`], common);
        const visionWheel = `https://download-r2.pytorch.org/whl/${variant}/torchvision-${NATIVE_RUNTIME.torchvision}%2B${variant}-cp312-cp312-win_amd64.whl#sha256=${NATIVE_RUNTIME.torchvisionHashes[variant]}`;
        await run(uv, ['pip', 'install', '--python', python, '--no-build', '--no-deps', '--default-index', 'https://pypi.org/simple', `torchvision @ ${visionWheel}`], common);
        await run(uv, ['pip', 'install', '--python', python, '--no-build', '--no-deps', '--require-hashes', '--default-index', 'https://pypi.org/simple', '--requirements', lockFile], common);
        report({ phase: 'downloading', message: 'Preparing NVIDIA RTX video upscale. This SDK download is cached for later updates…' });
        const rtxArchive = await (options.downloadAsset || downloadAsset)(NATIVE_RUNTIME.rtxVideo, path.join(root, 'cache', 'downloads'), {
          signal, fetch: options.fetch,
          onProgress: (downloaded, total) => report({ progress: { downloaded, total, percent: total ? downloaded / total * 100 : 0 } }),
        });
        // uv identifies wheel compatibility from the filename; the verified
        // resumable download cache deliberately uses a hash + .partial name.
        const rtxWheel = path.join(toolsDir, NATIVE_RUNTIME.rtxVideo.file);
        await fsp.copyFile(rtxArchive, rtxWheel, fs.constants.COPYFILE_EXCL);
        report({ phase: 'installing', progress: null, message: 'Installing NVIDIA RTX video upscale components…' });
        await run(uv, ['pip', 'install', '--python', python, '--no-build', '--no-deps', '--no-index', rtxWheel], common);
        await fsp.unlink(rtxWheel);
        await run(uv, ['pip', 'check', '--python', python], common);
        report({ phase: 'validating', message: 'Checking generation setup and your GPU…' });
        await run(python, ['-I', '-c',
          `import sys; sys.path.insert(0, ${JSON.stringify(inferenceCorePath)}); import torch; import comfy.options; comfy.options.enable_args_parsing(False); from comfy.cli_args import args; args.disable_dynamic_vram=True; import comfy.sd; import av; import spandrel; assert torch.cuda.is_available(), 'CUDA is unavailable. Update your NVIDIA driver.'; assert torch.cuda.is_bf16_supported(), 'This workflow requires an NVIDIA GPU with BF16 support.'; assert torch.__version__.split('+')[0] == '${NATIVE_RUNTIME.torch}'; assert torch.version.cuda.startswith('${variant === 'cu130' ? '13.0' : '12.6'}'); x=torch.ones(1,device='cuda')+1; torch.cuda.synchronize(); print(torch.__version__)`], common);
        await run(python, ['-I', '-c',
          `import sys,json,importlib.metadata; sys.path.insert(0, ${JSON.stringify(path.join(sourceRoot, 'native-engine'))}); import torch; import nvvfx; assert importlib.metadata.version('nvidia-vfx') == '${NATIVE_RUNTIME.rtxVideo.version}'; from video_rtx_backend import smoke_test; print(json.dumps(smoke_test()))`], common);
        signal.throwIfAborted();
        const record = { schemaVersion: 1, directory, version, variant, createdAt: new Date().toISOString() };
        await validateActive(record);
        await atomicJson(stateFile, record);
        active = record; activeReady = true; activated = true;
        report({ phase: 'ready', ready: true, progress: null, detail: '', error: null, message: 'Generation setup is ready. Select your image, video, and upscale models.' });
        return snapshot();
      } finally {
        // Never move a venv: its launchers can contain absolute paths. An unpublished
        // version directory is staging; activation only swaps this small state file.
        if (stagingCreated && !activated) await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    })().catch((error) => {
      report({ phase: signal.aborted ? (activeReady ? 'ready' : 'idle') : 'error', ready: activeReady, progress: null,
        error: signal.aborted ? null : error.message, message: signal.aborted ? 'Setup cancelled. Cached downloads will be reused.' : error.message });
      throw error;
    });
    try { return await operation; }
    finally { operation = null; controller = null; }
  }

  return {
    status: async () => { await initialize(); return snapshot(); },
    install,
    cancel: async () => { controller?.abort(); if (operation) await operation.catch(() => {}); return snapshot(); },
    launchConfig: async () => {
      await initialize();
      if (!active) return null;
      let pythonPath;
      try { pythonPath = await validateActive(active); activeReady = true; }
      catch (error) {
        activeReady = false;
        report({ phase: 'error', ready: false, error: error.message, message: 'Generation setup needs repair. Run setup again.' });
        throw error;
      }
      return { backend: 'native', native: { pythonPath, cacheDir: path.join(root, 'models'),
        inferenceCorePath: path.join(root, 'versions', active.directory, 'inference-core'), version: active.version }, pythonPath };
    },
  };
}

module.exports = { createNativeRuntimeManager, detectNativeHardware, cleanNativeEnvironment, runCommand, NATIVE_RUNTIME };
