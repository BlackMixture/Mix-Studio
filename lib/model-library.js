'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const REFERENCE_COMPATIBLE_TURBO = require('./h3-turbo-presets').H3_TURBO_LORAS.referenceRecommended.toLowerCase();

const EXTENSIONS = new Set(['.safetensors', '.gguf', '.pt', '.pth']);
const ROLES = Object.freeze(['krea2Diffusion', 'krea2RawDiffusion', 'krea2TextEncoder', 'krea2Vae', 'krea2TurboLora', 'krea2DepthModel', 'krea2DepthLora', 'krea2IdentityLora', 'kleinDiffusion', 'kleinTextEncoder', 'kleinVae',
  'qwenDiffusion', 'qwenTextEncoder', 'qwenVae', 'qwenLightningLora',
  'qwen21Diffusion', 'qwen21TextEncoder', 'qwen21Vae',
  'h3Diffusion', 'h3ReferenceDiffusion', 'h3TextEncoder', 'h3VideoVae', 'h3AudioVae', 'h3TurboLora', 'h3ReferenceTurboLora',
  'ltx25Diffusion', 'ltx25TextEncoder', 'ltx25VideoVae', 'ltx25AudioVae', 'ltx25Upscaler',
  'ltx25QualityDiffusion', 'ltx25QualityTextEncoder', 'ltx25DistilledLora',
  'ltx25AlphaDiffusion', 'ltx25AlphaTextEncoder', 'ltx25AlphaInt8Diffusion', 'ltx25AlphaInt8TextEncoder', 'ltx25AlphaLora',
  'erosCheckpoint', 'erosTextEncoder', 'erosDmdLora', 'erosUpscaler',
  'ltxFaceIdCheckpoint', 'ltxFaceIdTextEncoder', 'ltxFaceIdDistilledLora', 'ltxFaceIdLora', 'ltxFaceIdGemmaLora',
  'wanI2vHigh', 'wanI2vLow', 'wanT2vHigh', 'wanT2vLow', 'wanTextEncoder', 'wanVae',
  'wanI2vHighLora', 'wanI2vLowLora', 'wanT2vHighLora', 'wanT2vLowLora',
  'scailDiffusion', 'scailSam', 'scailClipVision', 'scailLightxLora', 'smartMaskSam',
  'upscaleModel', 'seedvr2Model', 'upscaleVae', 'rifeModel', 'lora']);
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'python_embeded', 'python_embedded']);
const MAX_HEADER_BYTES = 4 * 1024 * 1024;
function roleSupportsFile(role, file) {
  const extension = path.extname(file).toLowerCase();
  if (role === 'rifeModel') return extension === '.pth';
  return role === 'upscaleModel' ? ['.safetensors', '.pt', '.pth'].includes(extension) : extension === '.safetensors';
}

function libraryError(message, code = 'model_library_invalid', status = 400, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}
function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) throw libraryError('Choose an absolute file or folder path.');
  return path.normalize(value);
}
function pathKey(value) { return process.platform === 'win32' ? value.toLowerCase() : value; }
function fileId(value) { return crypto.createHash('sha256').update(pathKey(value)).digest('hex').slice(0, 24); }
function uniquePaths(values) {
  if (!Array.isArray(values)) throw libraryError('Choose a list of files or folders.');
  const seen = new Set();
  return values.map(absolute).filter((value) => { const key = pathKey(value); if (seen.has(key)) return false; seen.add(key); return true; });
}
function classifyModel(name, header = {}) {
  const lower = name.toLowerCase(), normalized = lower.replace(/[ -]+/g, '_');
  const roles = [];
  if (/^rife49\.pth$/.test(lower)) roles.push('rifeModel');
  if (/^krea[_-]?2[_-]turbo[_-](?:fp8|int8|bf16|fp16)/.test(lower)) roles.push('krea2Diffusion');
  if (/^krea[_-]?2[_-]raw[_-](?:fp8|int8|bf16|fp16)/.test(lower)) roles.push('krea2RawDiffusion');
  if (/^(?:huihui[_-]qwen3[_-]vl[_-]4b[_-]instruct[_-]abliterated|qwen3vl[_-]4b)(?:[_-]|\.)/.test(lower)) roles.push('krea2TextEncoder');
  if (/^qwen_image_vae(?:[_-](?:fp16|bf16|fp32))?\.safetensors$/.test(lower)) roles.push('krea2Vae', 'qwenVae');
  if (/^qwen[_-]image[_-]2\.1[_-](?:bf16|int8[_-]convrot)\.safetensors$/.test(lower)) roles.push('qwen21Diffusion');
  if (/^qwen3vl[_-]8b[_-](?:bf16|int8[_-]convrot|w4a8)\.safetensors$/.test(lower)) roles.push('qwen21TextEncoder');
  if (/^qwen[_-]image[_-]2\.1[_-]vae[_-]bf16\.safetensors$/.test(lower)) roles.push('qwen21Vae');
  if (/^qwen[_-]image[_-]edit[_-]2511(?:[_-]|\.)/.test(lower) && !/lightning|lora/i.test(lower)) roles.push('qwenDiffusion');
  if (/^qwen[_-]2\.5[_-]vl[_-]7b(?:[_-]|\.)/.test(lower)) roles.push('qwenTextEncoder');
  if (/^qwen[_-]image[_-]edit[_-]2511[_-]lightning[_-]4steps(?:[_-]|\.)/.test(lower)) roles.push('qwenLightningLora');
  if (/^krea[_-]?2[_-]turbo[_-]lora/.test(lower)) roles.push('krea2TurboLora');
  if (/^krea[_-]?2[_-]identity[_-]edit/.test(lower)) roles.push('krea2IdentityLora');
  if (/^flux[-_]?2[-_]klein[-_](?:4b|9b)(?:[-_]|\.)/.test(lower) && !/lora/.test(lower)) roles.push('kleinDiffusion');
  if (/^qwen[_-]3[_-](?:4b|8b)(?:[_-]|\.)/.test(lower)) roles.push('kleinTextEncoder');
  if (/^flux2[-_]vae(?:[-_]|\.)/.test(lower)) roles.push('kleinVae');
  if (/^minimax[_-]h3[_-]fl2va[_-]/.test(lower)) roles.push('h3Diffusion');
  if (/^minimax[_-]h3[_-]ref2va[_-]/.test(lower)) roles.push('h3ReferenceDiffusion');
  if (/^qwen3vl[_-]32b[_-]minimax[_-]h3[_-]/.test(lower)) roles.push('h3TextEncoder');
  if (/^minimax[_-]h3[_-]video[_-]vae[_-]/.test(lower)) roles.push('h3VideoVae');
  if (/^minimax[_-]h3[_-]audio[_-]vae[_-]/.test(lower)) roles.push('h3AudioVae');
  if (/^minimax[_-]h3[_-](?:turbo[_-]|fl2v[_-].*turbo)/.test(lower)) roles.push('h3TurboLora');
  if (/^minimax[_-]h3[_-]ref2v[_-].*turbo/.test(lower) || lower === REFERENCE_COMPATIBLE_TURBO) roles.push('h3ReferenceTurboLora');
  if (/^ltx[_-]2\.5[_-]22b[_-]distilled[_-]transformer[_-]/.test(lower)) roles.push('ltx25Diffusion');
  if (/^ltx[_-]2\.5[_-]22b[_-]distilled[_-]transformer[_-]bf16(?:[_-]|\.)/.test(lower)) roles.push('ltx25AlphaDiffusion');
  if (/^ltx[_-]2\.5[_-]22b[_-]distilled[_-]transformer[_-]comfy[_-]int8[_-]convrot\.safetensors$/.test(lower)) roles.push('ltx25AlphaInt8Diffusion');
  if (/^ltx[_-]2\.5[_-]22b[_-]ic[_-]lora[_-]alpha[_-]gen[_-]/.test(lower)) roles.push('ltx25AlphaLora');
  if (/^ltx[_-]2\.5[_-]22b[_-]dev[_-]transformer[_-]/.test(lower)) roles.push('ltx25QualityDiffusion');
  if (/^ltx[_-]2\.5[_-]22b[_-]distilled[_-]lora[_-]/.test(lower)) roles.push('ltx25DistilledLora');
  if (/^gemma4[_-]12b[_-]with[_-]proj[_-]ltx[_-]2\.5[_-]/.test(lower)) roles.push('ltx25TextEncoder');
  if (/^gemma4[_-]12b[_-]with[_-]proj[_-]ltx[_-]2\.5[_-]bf16/.test(lower)) roles.push('ltx25QualityTextEncoder');
  if (/^gemma4[_-]12b[_-]with[_-]proj[_-]ltx[_-]2\.5[_-]bf16(?:[_-]|\.)/.test(lower)) roles.push('ltx25AlphaTextEncoder');
  if (/^gemma4[_-]12b[_-]with[_-]proj[_-]ltx[_-]2\.5[_-]comfy[_-]int8[_-]convrot\.safetensors$/.test(lower)) roles.push('ltx25AlphaInt8TextEncoder');
  if (/^ltx[_-]2\.5[_-]video[_-]vae[_-]/.test(lower)) roles.push('ltx25VideoVae');
  if (/^ltx[_-]2\.5[_-]audio[_-]vae[_-]/.test(lower)) roles.push('ltx25AudioVae');
  if (/^ltx[_-]2\.5[_-]latent[_-]spatial[_-]upscaler[_-]x2[_-]/.test(lower)) roles.push('ltx25Upscaler');
  if (/^ltx[_-]2\.3[_-]22b[_-]dev(?:[_-](?:fp8|fp16|bf16))?\.safetensors$/.test(lower)) roles.push('ltxFaceIdCheckpoint');
  if (/^gemma[_-]3[_-]12b[_-]/.test(lower) && !/lora/i.test(lower)) roles.push('ltxFaceIdTextEncoder');
  if (/^ltx[_-]2\.3[_-]22b[_-]distilled[_-]1\.1[_-]lora[_-]dynamic[_-]fro09[_-]avg[_-]rank[_-]111[_-]bf16\.safetensors$/.test(lower)) roles.push('ltxFaceIdDistilledLora');
  if (/^best[_-]faceid[_-]v1\.0[_-]lora\.safetensors$/.test(lower)) roles.push('ltxFaceIdLora');
  if (/^gemma[_-]3[_-]12b[_-]it[_-]abliterated[_-]lora[_-]rank64[_-]bf16\.safetensors$/.test(lower)) roles.push('ltxFaceIdGemmaLora');
  if (/^10eros[_-]/.test(lower)) roles.push('erosCheckpoint');
  if (/^gemma[_-]3[_-]12b[_-]/.test(lower)) roles.push('erosTextEncoder');
  if (/^ltx2\.3[_-]dmd[_-]/.test(lower)) roles.push('erosDmdLora');
  if (/^ltx[_-]2\.3[_-]spatial[_-]upscaler[_-]x2[_-]/.test(lower)) roles.push('erosUpscaler');
  for (const [mode, prefix] of [['i2v', 'wanI2v'], ['t2v', 'wanT2v']]) {
    for (const [level, suffix] of [['high', 'High'], ['low', 'Low']]) {
      if (new RegExp(`^wan2\\.2[_-]${mode}[_-]${level}[_-]noise[_-]14b[_-]`).test(lower)) roles.push(prefix + suffix);
      if (new RegExp(`^wan2\\.2[_-]${mode}[_-]lightx2v[_-]4steps[_-]lora.*[_-]${level}[_-]noise`).test(lower)) {
        roles.push(prefix + suffix + 'Lora');
        if (mode === 't2v') roles.push('wanI2v' + suffix + 'Lora');
      }
    }
  }
  if (/^umt5[_-]xxl[_-]/.test(lower)) roles.push('wanTextEncoder');
  if (/^wan[_-]2\.1[_-]vae(?:[_-]|\.)/.test(lower)) roles.push('wanVae');
  if (/^wan2\.1[_-]14b[_-]scail[_-]2[_-](?:fp16|bf16|fp8[_-]scaled|int8[_-]convrot|mxfp8|nvfp4[_-]mxpf8[_-]mix)\.safetensors$/.test(lower)) roles.push('scailDiffusion');
  if (/^sam3\.1[_-]multiplex[_-](?:fp16|bf16|fp32)\.safetensors$/.test(lower)) roles.push('scailSam');
  if (/^clip[_-]vision[_-]h\.safetensors$/.test(lower)) roles.push('scailClipVision');
  if (/^wan21[_-]i2v[_-]14b[_-]lightx2v[_-]cfg[_-]step[_-]distill[_-]lora[_-]rank64\.safetensors$/.test(lower)) roles.push('scailLightxLora');
  if (/^lightx2v[_-]i2v[_-]14b[_-]480p[_-]cfg[_-]step[_-]distill[_-]rank64[_-]bf16\.safetensors$/.test(lower)) roles.push('scailLightxLora');
  const upscaleVae = /^(?:seedvr2[_-])?ema_vae_(?:fp16|bf16|fp32)\.safetensors$/.test(lower);
  if (/(?:realesrgan|real_esrgan|ultrasharp|ultramix|remacri|nomos|4x_foolhardy)/.test(normalized)) roles.push('upscaleModel');
  if (!upscaleVae && /^seedvr2[_-].*\.(?:safetensors|gguf)$/.test(lower)) roles.push('seedvr2Model');
  if (upscaleVae) roles.push('upscaleVae');
  const keys = Object.keys(header).filter((key) => key !== '__metadata__');
  const shape = (key, expected) => JSON.stringify(header[key]?.shape) === JSON.stringify(expected);
  if (shape('model.backbone.pretrained.patch_embed.proj.weight', [1024, 3, 14, 14])
    && shape('model.head.projects.0.weight', [256, 2048, 1, 1])
    && shape('model.backbone.pretrained.camera_token', [1, 2, 1024])
    && Array.from({ length: 24 }, (_, i) => `model.backbone.pretrained.blocks.${i}.attn.qkv.weight`).every((key) => keys.includes(key))) roles.push('krea2DepthModel');
  if (shape('first.weight', [6144, 128]) && shape('first.bias', [6144]) && Array.from({ length: 28 }, (_, i) => i).every((i) =>
    ['attn.gate', 'attn.wk', 'attn.wo', 'attn.wq', 'attn.wv', 'mlp.down', 'mlp.gate', 'mlp.up'].every((target) =>
      header[`blocks.${i}.${target}.A`]?.shape?.[0] === 64 && header[`blocks.${i}.${target}.B`]?.shape?.[1] === 64))) roles.push('krea2DepthLora');
  if (keys.includes('detector.backbone.vision_backbone.trunk.blocks.0.attn.qkv.weight')
    && keys.includes('detector.transformer.decoder.query_embed.weight')
    && keys.some((key) => key.startsWith('tracker.'))
    && keys.some((key) => key.includes('language_backbone') && !key.includes('resizer'))) roles.push('smartMaskSam');
  const metadata = header.__metadata__ || {};
  const isLora = roles.some((role) => /Lora$/.test(role)) || keys.some((key) => /(?:lora_[AB]|lora_(?:up|down)|\.lora\.|\.lokr_w[12](?:_[ab])?$)/.test(key))
    || /lora/i.test(String(metadata.ss_network_module || ''));
  if (isLora && !roles.includes('krea2DepthLora')) roles.push('lora');
  const engine = roles.some((role) => role.startsWith('krea2')) ? 'krea2'
    : roles.some((role) => role.startsWith('qwen21')) ? 'qwen21' : roles.some((role) => role.startsWith('qwen')) ? 'qwen' : roles.some((role) => role.startsWith('h3')) ? 'h3'
      : roles.some((role) => role.startsWith('ltx25')) ? 'ltx25' : roles.some((role) => role.startsWith('ltxFaceId')) ? 'ltx_faceid' : roles.some((role) => role.startsWith('eros')) ? 'eros' : roles.some((role) => role.startsWith('scail')) ? 'scail' : roles.some((role) => role.startsWith('wan')) ? 'wan' : roles.some((role) => ['upscaleModel', 'seedvr2Model', 'upscaleVae'].includes(role)) ? 'upscale' : roles.some((role) => role.startsWith('klein')) ? 'klein' : undefined;
  const kind = isLora ? 'lora' : roles.some((role) => /Vae$/.test(role)) ? 'vae'
    : roles.some((role) => /TextEncoder$/.test(role)) ? 'textEncoder' : roles.some((role) => ['upscaleModel', 'seedvr2Model'].includes(role)) ? 'upscale' : 'model';
  return { roles: [...new Set(roles)], kind, ...(engine ? { engine } : {}) };
}

async function inspectModel(file, size) {
  const extension = path.extname(file).toLowerCase();
  if (!EXTENSIONS.has(extension)) throw libraryError('Unsupported model extension.', 'model_invalid_file');
  const handle = await fsp.open(file, 'r');
  try {
    const prefix = Buffer.alloc(8), { bytesRead } = await handle.read(prefix, 0, 8, 0);
    if (bytesRead < 4) throw libraryError('The model file is empty or incomplete.', 'model_invalid_file');
    if (extension === '.safetensors') {
      if (bytesRead < 8) throw libraryError('The safetensors header is incomplete.', 'model_invalid_file');
      const bytes = prefix.readBigUInt64LE();
      if (bytes < 2n || bytes > BigInt(MAX_HEADER_BYTES) || bytes > BigInt(size - 8)) throw libraryError('The safetensors header is invalid or too large to inspect.', 'model_invalid_file');
      const data = Buffer.alloc(Number(bytes));
      const read = await handle.read(data, 0, data.length, 8);
      if (read.bytesRead !== data.length) throw libraryError('The safetensors header is incomplete.', 'model_invalid_file');
      let header;
      try { header = JSON.parse(data.toString('utf8')); } catch { throw libraryError('The safetensors header is unreadable.', 'model_invalid_file'); }
      if (!header || typeof header !== 'object' || Array.isArray(header)) throw libraryError('The safetensors header is invalid.', 'model_invalid_file');
      const tensors = Object.entries(header).filter(([key]) => key !== '__metadata__');
      if (!tensors.length || tensors.some(([, tensor]) => !tensor || !Array.isArray(tensor.shape) || !Array.isArray(tensor.data_offsets)
        || tensor.data_offsets.length !== 2 || !tensor.data_offsets.every(Number.isSafeInteger)
        || tensor.data_offsets[0] < 0 || tensor.data_offsets[1] < tensor.data_offsets[0] || tensor.data_offsets[1] > size - 8 - Number(bytes))) {
        throw libraryError('The safetensors tensor records are invalid or incomplete.', 'model_invalid_file');
      }
      // Safetensors requires the complete data buffer to be indexed without
      // holes. Catch appended/corrupt data while scanning, before GPU loading.
      // https://github.com/safetensors/safetensors#format
      const intervals = tensors.map(([, tensor]) => tensor.data_offsets).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let covered = 0;
      for (const [start, end] of intervals) {
        if (start !== covered) throw libraryError('The safetensors file contains overlapping or missing tensor data. Select an intact model file.', 'model_invalid_file');
        covered = end;
      }
      if (covered !== size - 8 - Number(bytes)) throw libraryError('The safetensors file contains extra data after its tensors. Select an intact model file; the original has not been changed.', 'model_invalid_file');
      return header;
    }
    if (extension === '.gguf') {
      if (prefix.subarray(0, 4).toString() !== 'GGUF' || bytesRead < 8 || ![2, 3].includes(prefix.readUInt32LE(4))) throw libraryError('The GGUF header is invalid.', 'model_invalid_file');
    } else if (!(prefix[0] === 0x80 && prefix[1] >= 2 && prefix[1] <= 5) && !prefix.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
      throw libraryError('The PyTorch file header is invalid.', 'model_invalid_file');
    }
    // Never deserialize pickle-based checkpoints while indexing a library.
    return {};
  } finally { await handle.close(); }
}

function createModelLibrary(options = {}) {
  const configFile = absolute(options.configFile), defaultDownloadDir = absolute(options.defaultDownloadDir);
  const limits = { directories: options.maxDirectories ?? 20000, files: options.maxFiles ?? 50000, entries: options.maxEntries ?? 250000, depth: options.maxDepth ?? 64 };
  let config = { schemaVersion: 1, roots: [], manualFiles: [], downloadDir: defaultDownloadDir, selections: {} };
  let configWarning = '', loadedSignature = 'missing';
  function statSignature(stat) { return `${stat.mtimeNs}:${stat.size}:${stat.ino}`; }
  function reloadConfig(strict = false) { try {
    // Read identity and contents from the same handle: an atomic rename from
    // the other process must not pair old contents with a new version stamp.
    const fd = fs.openSync(configFile, 'r');
    let saved, signature;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.size > 1024n * 1024n) throw new Error('Model library configuration is too large.');
      saved = JSON.parse(fs.readFileSync(fd, 'utf8')); signature = statSignature(stat);
    } finally { fs.closeSync(fd); }
    config = { schemaVersion: 1, roots: uniquePaths(saved.roots || []), manualFiles: uniquePaths(saved.manualFiles || []),
      downloadDir: absolute(saved.downloadDir || defaultDownloadDir), selections: {} };
    for (const [role, id] of Object.entries(saved.selections || {})) if (ROLES.includes(role) && typeof id === 'string') config.selections[role] = id;
    configWarning = ''; loadedSignature = signature;
  } catch (error) {
    if (error.code === 'ENOENT') return;
    configWarning = 'Could not read the saved model library: ' + error.message;
    if (strict) throw libraryError(configWarning, 'model_config_invalid', 409);
  } }
  reloadConfig();
  let files = [], warnings = [], selections = {}, sequence = Promise.resolve(), scannedSignature = null;
  const clone = (value) => structuredClone(value);
  const enqueue = (action) => { const pending = sequence.then(action); sequence = pending.catch(() => {}); return pending; };
  function configSignature() {
    try { return statSignature(fs.statSync(configFile, { bigint: true })); }
    catch (error) { if (error.code === 'ENOENT') return 'missing'; throw error; }
  }
  function readConfig() { reloadConfig(); return clone(config); }
  async function lockConfig() {
    await fsp.mkdir(path.dirname(configFile), { recursive: true });
    const lockFile = configFile + '.lock', token = crypto.randomUUID(), deadline = Date.now() + 5000;
    while (true) {
      try {
        const fd = fs.openSync(lockFile, 'wx', 0o600);
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token })); } finally { fs.closeSync(fd); }
        return () => { try { if (JSON.parse(fs.readFileSync(lockFile, 'utf8')).token === token) fs.unlinkSync(lockFile); } catch { /* Already released. */ } };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const text = fs.readFileSync(lockFile, 'utf8'); let stale = false;
          try {
            const owner = JSON.parse(text);
            if (Number.isInteger(owner.pid) && owner.pid > 0) {
              try { process.kill(owner.pid, 0); } catch (probe) { stale = probe.code === 'ESRCH'; }
            } else stale = Date.now() - fs.statSync(lockFile).mtimeMs > 30000;
          } catch { stale = Date.now() - fs.statSync(lockFile).mtimeMs > 30000; }
          if (stale && fs.readFileSync(lockFile, 'utf8') === text) { fs.unlinkSync(lockFile); continue; }
        } catch (probe) { if (probe.code === 'ENOENT') continue; }
        if (Date.now() >= deadline) throw libraryError('Another window is updating the model library. Try again shortly.', 'model_library_busy', 409);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }
  async function persist() {
    await fsp.mkdir(path.dirname(configFile), { recursive: true });
    const temporary = configFile + '.' + crypto.randomUUID() + '.tmp';
    try { await fsp.writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 }); await fsp.rename(temporary, configFile); configWarning = ''; }
    finally { await fsp.unlink(temporary).catch(() => {}); }
  }
  function chosen(role) {
    const id = selections[role];
    return id ? files.find((file) => file.id === id) : null;
  }
  function resolveFile(id, allowedRoles) {
    const file = files.find((entry) => entry.id === id);
    if (!file) throw libraryError('That model is not available. Rescan its folder or select another file.', 'model_missing', 409);
    const roles = allowedRoles === undefined ? null : Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];
    if (roles && !roles.some((role) => file.roles.includes(role))) throw libraryError('That file is not selected for a compatible model role.', 'model_role_mismatch');
    try {
      if (pathKey(fs.realpathSync(file.path)) !== pathKey(file.path) || !fs.statSync(file.path).isFile()) throw new Error('File changed.');
    } catch { throw libraryError('The selected model is no longer available. Rescan its folder.', 'model_missing', 409); }
    return file.path;
  }
  function pipeline(engine, opts = {}, verify = true) {
    const models = {}, missing = [], used = {};
    const need = (role, key) => { const file = chosen(role); if (!file) missing.push(role); else { models[key] = file.path; used[role] = file; } };
    let loras, turboLora, lightningLora, distilledLora, highLora, lowLora, lightxLora;
    if (engine === 'krea2') {
      if (opts.turbo === false) need('krea2RawDiffusion', 'diffusion');
      else if (chosen('krea2Diffusion') || Object.hasOwn(config.selections, 'krea2Diffusion')) need('krea2Diffusion', 'diffusion');
      else {
        need('krea2RawDiffusion', 'diffusion'); need('krea2TurboLora', 'turboLora');
        if (models.turboLora) { loras = [{ path: models.turboLora, strength: 1 }]; delete models.turboLora; }
      }
      need('krea2TextEncoder', 'textEncoder'); need('krea2Vae', 'vae');
      if (opts.imageGuideMode === 'depth') { need('krea2DepthModel', 'depth'); need('krea2DepthLora', 'depthLora'); }
      if (opts.identityEdit) need('krea2IdentityLora', 'identityLora');
    } else if (engine === 'depth_preview') {
      need('krea2DepthModel', 'depth');
    } else if (engine === 'qwen21') {
      need('qwen21Diffusion', 'diffusion'); need('qwen21TextEncoder', 'textEncoder'); need('qwen21Vae', 'vae');
    } else if (engine === 'qwen') {
      need('qwenDiffusion', 'diffusion'); need('qwenTextEncoder', 'textEncoder'); need('qwenVae', 'vae');
      if (opts.quality !== 'quality') {
        need('qwenLightningLora', 'lightningLora');
        if (models.lightningLora) { lightningLora = { path: models.lightningLora, strength: 1 }; delete models.lightningLora; }
      }
    } else if (engine === 'h3') {
      const strength = opts.turboStrength === undefined ? 1 : Number(opts.turboStrength);
      if (!Number.isFinite(strength) || strength < 0.8 || strength > 1.2) throw libraryError('Choose an H3 Turbo strength between 0.8 and 1.2.', 'model_options');
      need(opts.reference || opts.mode === 'reference' ? 'h3ReferenceDiffusion' : 'h3Diffusion', 'diffusion');
      need('h3TextEncoder', 'textEncoder'); need('h3VideoVae', 'videoVae'); need('h3AudioVae', 'audioVae');
      if (opts.turbo === true) {
        need(opts.reference || opts.mode === 'reference' ? 'h3ReferenceTurboLora' : 'h3TurboLora', 'turboLora');
        if (models.turboLora) {
          turboLora = { path: models.turboLora, strength, kind: /(?:turbo_v4_step600|turbo_4step_ema_ckpt850)/i.test(path.basename(models.turboLora)) ? 'larry' : 'standard' };
          delete models.turboLora;
        }
      }
    } else if (engine === 'ltx_faceid') {
      need('ltxFaceIdCheckpoint', 'checkpoint'); need('ltxFaceIdTextEncoder', 'textEncoder');
      need('ltxFaceIdDistilledLora', 'distilledLora'); need('ltxFaceIdLora', 'faceLora'); need('ltxFaceIdGemmaLora', 'gemmaLora');
    } else if (engine === 'eros') {
      need('erosCheckpoint', 'checkpoint'); need('erosTextEncoder', 'textEncoder'); need('erosDmdLora', 'dmdLora'); need('erosUpscaler', 'upscaler');
    } else if (engine === 'ltx25') {
      need(opts.quality === 'quality' ? 'ltx25QualityDiffusion' : 'ltx25Diffusion', 'diffusion');
      need(opts.quality === 'quality' ? 'ltx25QualityTextEncoder' : 'ltx25TextEncoder', 'textEncoder');
      need('ltx25VideoVae', 'videoVae'); need('ltx25AudioVae', 'audioVae'); need('ltx25Upscaler', 'upscaler');
      if (opts.quality === 'quality') {
        need('ltx25DistilledLora', 'distilledLora');
        if (models.distilledLora) { distilledLora = { path: models.distilledLora, strength: 0.8 }; delete models.distilledLora; }
      }
    } else if (engine === 'ltx25_alpha') {
      if (opts.alphaModelMode !== undefined && !['configured', 'int8'].includes(opts.alphaModelMode)) throw libraryError('Choose configured or INT8 Alpha models.', 'model_options');
      need(opts.alphaModelMode === 'int8' ? 'ltx25AlphaInt8Diffusion' : 'ltx25AlphaDiffusion', 'diffusion');
      need(opts.alphaModelMode === 'int8' ? 'ltx25AlphaInt8TextEncoder' : 'ltx25AlphaTextEncoder', 'textEncoder');
      need('ltx25VideoVae', 'videoVae'); need('ltx25AudioVae', 'audioVae'); need('ltx25AlphaLora', 'alphaLora');
    } else if (engine === 'wan') {
      const prefix = opts.mode === 't2v' ? 'wanT2v' : 'wanI2v';
      need(prefix + 'High', 'high'); need(prefix + 'Low', 'low'); need('wanTextEncoder', 'textEncoder'); need('wanVae', 'vae');
      if (opts.quality !== 'quality') {
        need(prefix + 'HighLora', 'highLora'); need(prefix + 'LowLora', 'lowLora');
        if (models.highLora) { highLora = { path: models.highLora, strength: 1 }; delete models.highLora; }
        if (models.lowLora) { lowLora = { path: models.lowLora, strength: 1 }; delete models.lowLora; }
      }
    } else if (engine === 'smart_mask') {
      need('smartMaskSam', 'sam');
      if (models.sam && !used.smartMaskSam.roles.includes('smartMaskSam')) throw libraryError('Choose a complete SAM checkpoint.', 'model_unsupported', 409, { missing: ['smartMaskSam'] });
    } else if (engine === 'scail') {
      need('scailDiffusion', 'diffusion'); need('wanTextEncoder', 'textEncoder'); need('wanVae', 'vae');
      need('scailSam', 'sam'); need('scailClipVision', 'clipVision'); need('scailLightxLora', 'lightxLora');
      if (models.lightxLora) { lightxLora = { path: models.lightxLora, strength: 1 }; delete models.lightxLora; }
      // A known older SAM checkpoint must not become compatible through a
      // manual role assignment. Renamed checkpoints are validated by the worker.
      if (models.sam && /^sam(?:[_-]?3|3\.1)(?:[_-]|\.)/i.test(path.basename(models.sam))
        && !/^sam3\.1[_-]multiplex[_-]/i.test(path.basename(models.sam))) {
        throw libraryError('SCAIL 2 requires SAM 3.1 Multiplex. Choose its checkpoint instead of SAM 3.', 'model_unsupported', 409, { missing: ['scailSam'] });
      }
    } else if (engine === 'rife' || engine === 'video_interpolate') {
      need('rifeModel', 'rife');
    } else if (engine === 'upscale') {
      if (opts.method === 'seedvr2') {
        const legacy = chosen('upscaleModel');
        if (!chosen('seedvr2Model') && !Object.hasOwn(config.selections, 'seedvr2Model')
          && Object.hasOwn(config.selections, 'upscaleModel') && legacy && /^seedvr2[_-]/i.test(legacy.name)) need('upscaleModel', 'model');
        else need('seedvr2Model', 'model');
        need('upscaleVae', 'vae');
      } else {
        need('upscaleModel', 'model');
        if (models.model && /^seedvr2[_-]/i.test(path.basename(models.model))) {
          throw libraryError('Choose the SeedVR2 method for this model, or select a RealESRGAN or Spandrel-compatible model for neural upscale.', 'model_unsupported', 409, { missing: ['supportedUpscaleModel'] });
        }
      }
    } else if (engine === 'klein') {
      // Klein 9B pairs with the Qwen3 8B encoder and Klein 4B with the 4B encoder.
      const variant = opts.variant === 'klein4' ? [/4b/i, /4b/i] : [/9b/i, /8b/i];
      const pick = (role, pattern, key) => {
        const selected = chosen(role);
        const file = selected && pattern.test(selected.name) ? selected
          : files.find((entry) => entry.roles.includes(role) && pattern.test(entry.name) && roleSupportsFile(role, entry.path));
        if (!file) missing.push(role); else { models[key] = file.path; used[role] = file; }
      };
      pick('kleinDiffusion', variant[0], 'diffusion'); pick('kleinTextEncoder', variant[1], 'textEncoder'); need('kleinVae', 'vae');
    } else throw libraryError('Choose a supported native pipeline.', 'model_pipeline_unknown');
    for (const role of ['krea2DepthModel', 'krea2DepthLora']) if (used[role] && !used[role].roles.includes(role)) throw libraryError('Choose a compatible Depth Guide checkpoint.', 'model_unsupported', 409, { missing: [role] });
    if (missing.length) throw libraryError('Select the missing models before generating.', 'model_missing', 409, { missing });
    for (const [role, file] of Object.entries(used)) if (!roleSupportsFile(role, file.path)) {
      throw libraryError(`The selected ${role} file uses a format this native pipeline cannot load yet. Choose an existing safetensors file${role === 'upscaleModel' ? ' or supported PyTorch upscaler' : ''}.`,
        'model_unsupported', 409, { missing: [role] });
    }
    if (verify) for (const file of Object.values(used)) resolveFile(file.id);
    return { engine, models, ...(loras ? { loras } : {}), ...(turboLora ? { turboLora } : {}), ...(lightningLora ? { lightningLora } : {}),
      ...(distilledLora ? { distilledLora } : {}), ...(highLora ? { highLora } : {}), ...(lowLora ? { lowLora } : {}), ...(lightxLora ? { lightxLora } : {}) };
  }
  function snapshot() {
    const pipelines = [ ['krea2', 'krea2', {}], ['krea2-raw', 'krea2', { turbo: false }], ['krea2-depth', 'krea2', { imageGuideMode: 'depth' }], ['krea2-depth-raw', 'krea2', { imageGuideMode: 'depth', turbo: false }], ['depth-preview', 'depth_preview', {}], ['qwen21', 'qwen21', {}], ['qwen', 'qwen', {}], ['qwen-quality', 'qwen', { quality: 'quality' }], ['h3', 'h3', {}],
      ['h3-reference', 'h3', { reference: true }], ['ltx25', 'ltx25', {}], ['ltx25-quality', 'ltx25', { quality: 'quality' }],
      ['ltx25-alpha', 'ltx25_alpha', {}], ['ltx25-alpha-int8', 'ltx25_alpha', { alphaModelMode: 'int8' }],
      ['eros', 'eros', {}], ['ltx-faceid', 'ltx_faceid', {}],
      ['scail', 'scail', {}], ['smart-mask', 'smart_mask', {}], ['rife', 'rife', {}],
      ['wan-i2v', 'wan', { mode: 'i2v' }], ['wan-i2v-quality', 'wan', { mode: 'i2v', quality: 'quality' }],
      ['wan-t2v', 'wan', { mode: 't2v' }], ['wan-t2v-quality', 'wan', { mode: 't2v', quality: 'quality' }],
      ['upscale', 'upscale', {}], ['seedvr2', 'upscale', { method: 'seedvr2' }] ].map(([id, engine, opts]) => {
      try { pipeline(engine, opts, false); return { id, ready: true, missing: [] }; }
      catch (error) { return { id, ready: false, missing: error.missing || [], ...(error.code === 'model_unsupported' ? { reason: error.message } : {}) }; }
    });
    return clone({ roots: config.roots, manualFiles: config.manualFiles, downloadDir: config.downloadDir,
      files, selections: { ...selections, ...config.selections }, pipelines, warnings });
  }
  async function scanNow() {
    const signature = loadedSignature;
    const discovered = new Map(), directories = new Set(), warningList = configWarning ? [configWarning] : [];
    const counts = { directories: 0, entries: 0 }, limited = new Set();
    const warnLimit = (kind) => { if (!limited.has(kind)) { limited.add(kind); warningList.push(`The ${kind} scan limit was reached. Add a more specific model folder to scan the rest.`); } };
    async function addFile(candidate) {
      if (!EXTENSIONS.has(path.extname(candidate).toLowerCase())) return;
      if (discovered.size >= limits.files) { warnLimit('files'); return; }
      try {
        const real = await fsp.realpath(candidate), key = pathKey(real);
        if (discovered.has(key)) return;
        const stat = await fsp.stat(real); if (!stat.isFile()) return;
        try {
          await fsp.lstat(real + '.mixstudio-pending');
          warningList.push(`${candidate}: This new download was interrupted while saving. Its private partial remains available, but this unfinished file cannot be used. Choose another download folder or remove only the interrupted new file and its .mixstudio-pending marker before retrying.`);
          return;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        const header = await inspectModel(real, stat.size);
        const classified = classifyModel(path.basename(candidate), header);
        discovered.set(key, { id: fileId(real), name: path.basename(candidate), path: real, size: stat.size, ...classified });
      } catch (error) { warningList.push(`${candidate}: ${error.message}`); }
    }
    async function visit(candidate, depth, optional = false) {
      if (depth > limits.depth) { warnLimit('depth'); return; }
      if (counts.directories >= limits.directories) { warnLimit('directories'); return; }
      try {
        const real = await fsp.realpath(candidate), key = pathKey(real);
        if (directories.has(key)) return;
        const stat = await fsp.stat(real);
        if (!stat.isDirectory()) { warningList.push(`${candidate}: Choose a folder here, or add this as an individual model file.`); return; }
        directories.add(key); counts.directories++;
        const directory = await fsp.opendir(real);
        for await (const entry of directory) {
          if (++counts.entries > limits.entries) { warnLimit('entries'); break; }
          const file = path.join(real, entry.name);
          if (entry.isDirectory()) { if (!SKIP_DIRECTORIES.has(entry.name)) await visit(file, depth + 1); }
          else if (entry.isSymbolicLink()) {
            try { if ((await fsp.stat(file)).isDirectory()) { if (!SKIP_DIRECTORIES.has(entry.name)) await visit(file, depth + 1); } else await addFile(file); }
            catch (error) { warningList.push(`${file}: ${error.message}`); }
          } else if (entry.isFile()) await addFile(file);
          if (counts.entries > limits.entries) break;
        }
      } catch (error) { if (!(optional && error.code === 'ENOENT')) warningList.push(`${candidate}: ${error.message}`); }
    }
    // Explicit files get priority even when a very large root reaches a limit.
    for (const file of config.manualFiles) await addFile(file);
    for (const root of config.roots) await visit(root, 0);
    await visit(config.downloadDir, 0, true);
    files = [...discovered.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    selections = { ...config.selections };
    for (const [role, id] of Object.entries(config.selections)) {
      const file = files.find((entry) => entry.id === id);
      if (file && !file.roles.includes(role) && !['smartMaskSam', 'krea2DepthModel', 'krea2DepthLora'].includes(role)) file.roles.push(role);
      if (file && (role === 'lora' || /Lora$/.test(role))) {
        if (!file.roles.includes('lora')) file.roles.push('lora');
        file.kind = 'lora';
      }
      if (file && !file.engine) {
        if (role.startsWith('krea2')) file.engine = 'krea2';
        else if (role.startsWith('qwen21')) file.engine = 'qwen21';
        else if (role.startsWith('qwen')) file.engine = 'qwen';
        else if (role.startsWith('h3')) file.engine = 'h3';
        else if (role.startsWith('ltx25')) file.engine = 'ltx25';
        else if (role.startsWith('wan')) file.engine = 'wan';
        else if (role.startsWith('scail')) file.engine = 'scail';
        else if (['upscaleModel', 'seedvr2Model', 'upscaleVae'].includes(role)) file.engine = 'upscale';
      }
      if (!file) warningList.push(`The selected ${role} model is unavailable. Its selection is preserved until you choose another file.`);
    }
    for (const role of ROLES) if (!Object.hasOwn(selections, role)) {
      const matches = files.filter((entry) => entry.roles.includes(role));
      const compatible = matches.filter((entry) => roleSupportsFile(role, entry.path));
      const sharedFastRole = { ltx25AlphaInt8Diffusion: 'ltx25Diffusion', ltx25AlphaInt8TextEncoder: 'ltx25TextEncoder' }[role];
      const file = (sharedFastRole ? compatible.find((entry) => entry.id === selections[sharedFastRole]) : null)
        || (role === 'krea2IdentityLora' ? compatible.slice().sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))[0] : null)
        || (role === 'h3ReferenceTurboLora' ? compatible.find((entry) => /[_-]ref2v[_-]/i.test(entry.name)) : null)
        || (['ltx25Diffusion', 'ltx25TextEncoder'].includes(role) ? compatible.find((entry) => /comfy[_-]int8[_-]convrot/i.test(entry.name)) : null)
        || compatible[0] || matches[0]; if (file) selections[role] = file.id;
    }
    warnings = warningList; scannedSignature = signature; return snapshot();
  }
  function mutate(update) { return enqueue(async () => {
    const release = await lockConfig();
    try {
      reloadConfig(true);
      const previous = config; config = clone(config);
      try { await update(config); await persist(); } catch (error) { config = previous; throw error; }
    } finally { release(); }
    reloadConfig(); return scanNow();
  }); }
  return {
    readConfig, snapshot, resolveFile, resolvePipeline: pipeline,
    scan: () => enqueue(() => { reloadConfig(); return scanNow(); }),
    refreshIfChanged: () => enqueue(() => {
      if (scannedSignature === configSignature()) return snapshot();
      reloadConfig(); return scanNow();
    }),
    addRoots: (values) => mutate((next) => { next.roots = uniquePaths([...next.roots, ...uniquePaths(values)]); }),
    addFiles: (values) => mutate((next) => {
      const paths = uniquePaths(values);
      if (paths.some((file) => !EXTENSIONS.has(path.extname(file).toLowerCase()))) throw libraryError('Choose a safetensors, GGUF, PT, or PTH model file.');
      next.manualFiles = uniquePaths([...next.manualFiles, ...paths]);
    }),
    removeRoot: (value) => mutate((next) => { const key = pathKey(absolute(value)); next.roots = next.roots.filter((root) => pathKey(root) !== key); }),
    removeFile: (value) => mutate((next) => { const key = pathKey(absolute(value)); next.manualFiles = next.manualFiles.filter((file) => pathKey(file) !== key); }),
    setDownloadDir: (value) => mutate(async (next) => {
      const destination = absolute(value), previous = next.downloadDir;
      if (pathKey(destination) !== pathKey(previous)) {
        // Changing future downloads must keep completed models at the old
        // location discoverable. An unused default is not a missing root.
        const stat = await fs.promises.stat(previous).catch(() => null);
        if (stat?.isDirectory()) next.roots = uniquePaths([...next.roots, previous]);
      }
      next.downloadDir = destination;
    }),
    select: (role, id) => mutate((next) => {
      if (!ROLES.includes(role)) throw libraryError('Unknown model role.');
      if (id === null || id === '') { delete next.selections[role]; return; }
      resolveFile(id); next.selections[role] = id;
    }),
  };
}

module.exports = { createModelLibrary, classifyModel, inspectModel, ROLES };
