'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const CATALOG = require('../native-engine/download-catalog.json');
const QWEN21_LICENSE_URL = 'https://huggingface.co/Qwen/Qwen-Image-2.1/blob/d26bb61231c349cf6b7896fa83353113880e1ba3/LICENSE';
const { MODEL_REPOSITORIES, validateAccess, fetchModel, safeDownloadError } = require('./native-model-access');

function problem(message, code = 'model_download_invalid') { return Object.assign(new Error(message), { code, status: 409 }); }
function sourceAccessError(asset) {
  return Object.assign(problem('Access was denied. Accept the publisher’s terms on Hugging Face, then set a read token with access to this model and review the download again.', 'model_download_access'), { source: `https://huggingface.co/${asset.repo}` });
}
function validateCatalog(catalog) {
  if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.assets)) throw problem('The model download catalog is invalid.');
  const roles = new Set(), filenames = new Map();
  for (const asset of catalog.assets) {
    if (roles.has(asset.role) || !/^[a-zA-Z0-9]+$/.test(asset.role) || !/^[\w.-]+\.safetensors$/.test(asset.name)
      || !MODEL_REPOSITORIES.has(asset.repo) || !/^[a-f0-9]{40}$/.test(asset.revision)
      || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 1
      || !/^[\w./-]+$/.test(asset.file) || asset.file.split('/').includes('..') || (path.posix.basename(asset.file) !== asset.name && asset.renamed !== true)
      || asset.url !== `https://huggingface.co/${asset.repo}/resolve/${asset.revision}/${asset.file}`
      || asset.source !== `https://huggingface.co/${asset.repo}/blob/${asset.revision}/${asset.file}`
      || (asset.licenseUrl !== undefined && asset.licenseUrl !== QWEN21_LICENSE_URL)
      || (asset.access !== undefined && !['public', 'gated'].includes(asset.access))) {
      throw problem('The model download catalog contains an unpinned or invalid asset.');
    }
    const identity = `${asset.bytes}:${asset.sha256}`, prior = filenames.get(asset.name.toLowerCase());
    if (prior && prior !== identity) throw problem('The model download catalog contains conflicting file identities.');
    filenames.set(asset.name.toLowerCase(), identity);
    roles.add(asset.role);
  }
  return catalog;
}
function validateOptions(engine, opts) {
  const options = { krea2: ['turbo', 'identityEdit', 'imageGuideMode'], klein: ['variant'], h3: ['reference', 'mode', 'turbo', 'turboStrength'], qwen: ['quality'], qwen21: [],
    ltx25: ['quality'], ltx25_alpha: ['alphaModelMode'], eros: [], scail: [], smart_mask: [], ltx_faceid: [], wan: ['mode', 'quality'], upscale: ['method'] };
  const keys = Object.hasOwn(options, engine) ? options[engine] : null;
  if (!keys || !opts || typeof opts !== 'object' || Array.isArray(opts) || Object.keys(opts).some((key) => !keys.includes(key))) {
    throw problem('Choose valid options for a supported model pipeline.');
  }
  if (opts.variant !== undefined && !['klein9', 'klein4'].includes(opts.variant)) throw problem('Choose Klein 9B or Klein 4B.');
  for (const key of ['turbo', 'reference', 'identityEdit']) if (opts[key] !== undefined && typeof opts[key] !== 'boolean') throw problem(`Choose a valid ${key} option.`);
  if (opts.alphaModelMode !== undefined && !['configured', 'int8'].includes(opts.alphaModelMode)) throw problem('Choose configured or INT8 Alpha models.');
  if (opts.quality !== undefined && !['fast', 'quality'].includes(opts.quality)) throw problem('Choose the Fast or Quality preset.');
  if (opts.mode !== undefined && !(engine === 'wan' ? ['i2v', 't2v'] : ['frames', 'reference']).includes(opts.mode)) throw problem('Choose a valid video mode.');
  if (opts.method !== undefined && !['seedvr2', 'neural', 'lanczos'].includes(opts.method)) throw problem('Choose a supported image upscale method.');
  if (opts.turboStrength !== undefined && (typeof opts.turboStrength !== 'number' || !Number.isFinite(opts.turboStrength) || opts.turboStrength < 0.8 || opts.turboStrength > 1.2)) throw problem('Choose an H3 Turbo strength between 0.8 and 1.2.');
}
function requiredRoles(engine, opts, snapshot, config) {
  if (engine === 'krea2') {
    const selected = (role) => snapshot.selections[role] || config.selections[role];
    const diffusion = opts.turbo === false ? ['krea2RawDiffusion'] : selected('krea2Diffusion') ? ['krea2Diffusion']
      : selected('krea2RawDiffusion') ? ['krea2RawDiffusion', 'krea2TurboLora'] : ['krea2Diffusion'];
    return [...diffusion, 'krea2TextEncoder', 'krea2Vae', ...(opts.identityEdit ? ['krea2IdentityLora'] : []),
      ...(opts.imageGuideMode === 'depth' ? ['krea2DepthModel', 'krea2DepthLora'] : [])];
  }
  if (engine === 'klein') {
    const variant = opts.variant === 'klein4' ? 'klein4' : 'klein9';
    return [variant + 'Diffusion', variant + 'TextEncoder', 'kleinVae'];
  }
  if (engine === 'h3') return [opts.reference || opts.mode === 'reference' ? 'h3ReferenceDiffusion' : 'h3Diffusion',
    'h3TextEncoder', 'h3VideoVae', 'h3AudioVae', ...(opts.turbo ? [opts.reference || opts.mode === 'reference' ? 'h3ReferenceTurboLora' : 'h3TurboLora'] : [])];
  if (engine === 'qwen21') return ['qwen21Diffusion', 'qwen21TextEncoder', 'qwen21Vae'];
  if (engine === 'qwen') return ['qwenDiffusion', 'qwenTextEncoder', 'qwenVae', ...(opts.quality === 'quality' ? [] : ['qwenLightningLora'])];
  if (engine === 'ltx25') return [opts.quality === 'quality' ? 'ltx25QualityDiffusion' : 'ltx25Diffusion',
    opts.quality === 'quality' ? 'ltx25QualityTextEncoder' : 'ltx25TextEncoder', 'ltx25VideoVae', 'ltx25AudioVae', 'ltx25Upscaler',
    ...(opts.quality === 'quality' ? ['ltx25DistilledLora'] : [])];
  if (engine === 'ltx25_alpha') return [opts.alphaModelMode === 'int8' ? 'ltx25AlphaInt8Diffusion' : 'ltx25AlphaDiffusion', opts.alphaModelMode === 'int8' ? 'ltx25AlphaInt8TextEncoder' : 'ltx25AlphaTextEncoder', 'ltx25VideoVae', 'ltx25AudioVae', 'ltx25AlphaLora'];
  if (engine === 'eros') return ['erosCheckpoint', 'erosTextEncoder', 'erosDmdLora', 'erosUpscaler'];
  if (engine === 'scail') return ['scailDiffusion', 'wanTextEncoder', 'wanVae', 'scailSam', 'scailClipVision', 'scailLightxLora'];
  if (engine === 'wan') {
    const prefix = opts.mode === 't2v' ? 'wanT2v' : 'wanI2v';
    return [prefix + 'High', prefix + 'Low', 'wanTextEncoder', 'wanVae', ...(opts.quality === 'quality' ? [] : [prefix + 'HighLora', prefix + 'LowLora'])];
  }
  if (engine === 'upscale' && opts.method === 'seedvr2') return ['seedvr2Model', 'upscaleVae'];
  if (engine === 'upscale' && opts.method === 'lanczos') return [];
  if (engine === 'upscale') return ['upscaleModel'];
  if (engine === 'smart_mask') return ['smartMaskSam'];
  if (engine === 'ltx_faceid') return ['ltxFaceIdCheckpoint', 'ltxFaceIdTextEncoder', 'ltxFaceIdDistilledLora', 'ltxFaceIdLora', 'ltxFaceIdGemmaLora'];
  throw problem('Choose a supported pipeline before reviewing model downloads.');
}
async function regularSize(file) {
  try {
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw problem('A download path is occupied by another file or link.', 'model_download_conflict');
    return stat.size;
  } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}
async function digest(file, signal, progress) {
  const hash = crypto.createHash('sha256'); let bytes = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) {
    signal.throwIfAborted(); hash.update(chunk); bytes += chunk.length; progress?.(bytes);
  }
  signal.throwIfAborted(); return hash.digest('hex');
}
async function lockDownloads(directory) {
  const file = path.join(directory, 'downloads.lock');
  const text = JSON.stringify({ owner: 'mixstudio-native-download', pid: process.pid, token: crypto.randomUUID() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fsp.open(file, 'wx', 0o600);
      try { await handle.writeFile(text); } finally { await handle.close(); }
      return async () => { try { if (await fsp.readFile(file, 'utf8') === text) await fsp.unlink(file); } catch { /* Never remove another writer's lock. */ } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const stat = await fsp.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw problem('The download folder is locked.', 'model_download_busy');
        const contents = await fsp.readFile(file, 'utf8'), owner = JSON.parse(contents);
        if (owner.owner !== 'mixstudio-native-download' || !Number.isInteger(owner.pid) || owner.pid < 1) throw problem('The download folder is locked.', 'model_download_busy');
        try { process.kill(owner.pid, 0); }
        catch (probe) {
          if (probe.code === 'ESRCH' && await fsp.readFile(file, 'utf8') === contents) { await fsp.unlink(file); continue; }
        }
      } catch (probe) { if (probe.code === 'ENOENT') continue; }
      throw problem('Another Mix Studio process is downloading into this folder. Wait for it to finish.', 'model_download_busy');
    }
  }
  throw problem('The model download folder is busy.', 'model_download_busy');
}
async function downloadPinned(asset, directory, options) {
  const { signal, report } = options;
  const partial = path.join(directory, asset.sha256 + '.partial');
  let downloaded = await regularSize(partial);
  if (downloaded > asset.bytes) throw problem('A partial download is larger than its pinned file. Choose another download folder.', 'model_download_conflict');
  if (downloaded < asset.bytes) {
    const timeout = new AbortController(); let timer;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => timeout.abort(problem('The model download stopped responding. Retry to resume.', 'model_download_timeout')), options.idleTimeoutMs || 120000); timer.unref?.(); };
    const combined = AbortSignal.any([signal, timeout.signal]);
    arm();
    try {
      const response = await fetchModel(asset, { signal: combined, headers: { 'Accept-Encoding': 'identity', ...(downloaded ? { Range: `bytes=${downloaded}-` } : {}) } }, options);
      if (![200, 206].includes(response.status) || !response.body) {
        await response.body?.cancel?.();
        if ([401, 403].includes(response.status)) throw sourceAccessError(asset);
        throw problem(`Model download returned HTTP ${response.status}.`, 'model_download_http');
      }
      if (response.status === 206) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
        if (!match || Number(match[1]) !== downloaded || Number(match[2]) !== asset.bytes - 1 || Number(match[3]) !== asset.bytes) {
          await response.body.cancel?.(); throw problem('The server returned an invalid download resume range.', 'model_download_range');
        }
      } else downloaded = 0; // The server ignored Range: replace only our own partial file.
      const length = response.headers.get('content-length');
      if (length && Number(length) !== asset.bytes - downloaded) { await response.body.cancel?.(); throw problem('The server returned an unexpected model size.', 'model_download_size'); }
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (downloaded ? fs.constants.O_APPEND : fs.constants.O_TRUNC) | (fs.constants.O_NOFOLLOW || 0);
      const handle = await fsp.open(partial, flags, 0o600);
      try {
        for await (const chunk of response.body) {
          combined.throwIfAborted(); arm();
          if (downloaded + chunk.length > asset.bytes) throw problem('The downloaded model exceeds its pinned size.', 'model_download_size');
          let offset = 0;
          while (offset < chunk.length) { const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset); offset += bytesWritten; }
          downloaded += chunk.length; report('downloading', downloaded);
        }
        await handle.sync();
      } finally { await handle.close(); }
      combined.throwIfAborted();
      if (downloaded !== asset.bytes) throw problem('The model download is incomplete. Retry to resume.', 'model_download_size');
    } finally { clearTimeout(timer); }
  }
  report('verifying', 0);
  const hash = await digest(partial, signal, (bytes) => report('verifying', bytes));
  if (hash !== asset.sha256) {
    await fsp.unlink(partial); // Only this app's content-addressed, unactivated partial is removed.
    throw problem('The model did not match its pinned SHA256. Retry the download.', 'model_download_hash');
  }
  return partial;
}

function createNativeModelDownloads(options) {
  const { library } = options;
  const catalog = validateCatalog(options.catalog || CATALOG), assets = new Map(catalog.assets.map((asset) => [asset.role, asset]));
  const plans = new Map(), reviewSalt = crypto.randomBytes(32).toString('hex'); let task = null, controller = null, accessToken = '', accessRevision = 0;
  let value = { phase: 'idle', busy: false, plan: null, progress: null, error: null };
  let lastReportedAt = 0; const now = options.now || Date.now;
  function status() { return { ...structuredClone(value), access: { tokenConfigured: Boolean(accessToken), sessionOnly: true } }; }
  function configureAccess(input) {
    if (task) throw problem('Wait for the active model download or cancel it before changing access.', 'model_download_busy');
    accessToken = validateAccess(input); accessRevision++; plans.clear();
    // Retain the prior plan for recovery, but its expired ID cannot authorize
    // a download after the access state changes. The UI must request a review.
    publish({ error: null });
    return status();
  }
  function publish(next) {
    const previous = value; value = { ...value, ...next };
    const transition = value.phase !== previous.phase || value.busy !== previous.busy
      || value.error?.code !== previous.error?.code || value.error?.message !== previous.error?.message;
    const time = now();
    if (!transition && time - lastReportedAt < 250) return;
    lastReportedAt = time;
    try { options.onProgress?.(status()); } catch { /* UI callbacks cannot change the install. */ }
  }
  async function unknownReview(engine, opts, snapshot, config, files, acknowledgedToken) {
    const identities = [];
    for (const file of files) {
      let identity;
      try { const stat = await fsp.stat(file.path, { bigint: true }); identity = [String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs), String(stat.dev), String(stat.ino)]; }
      catch (error) { identity = ['unavailable', error.code || 'unknown']; }
      identities.push([file.id, file.name, file.size, ...identity]);
    }
    const token = crypto.createHash('sha256').update(JSON.stringify({ reviewSalt, accessRevision, engine,
      options: Object.fromEntries(Object.entries(opts).sort(([a], [b]) => a.localeCompare(b))), config,
      files: snapshot.files.map(file => [file.id, file.name, file.size, file.roles]), identities, catalog })).digest('hex');
    if (acknowledgedToken && acknowledgedToken !== token) throw problem('The model library or setup changed. Review the unrecognized files again.', 'model_download_review_stale');
    return { token, acknowledged: acknowledgedToken === token, files: files.map(({ id, name, size }) => ({ id, name, size })) };
  }
  async function buildPlan(engine, opts = {}, review = {}) {
    const snapshot = await library.scan(), config = library.readConfig();
    const roles = requiredRoles(engine, opts, snapshot, config), reuse = [], downloads = [], blocked = [];
    let ready = false, unsupported;
    try { if (engine === 'upscale' && opts.method === 'lanczos') ready = true; else { library.resolvePipeline(engine, opts); ready = true; } }
    catch (error) {
      if (!['model_missing', 'model_unsupported'].includes(error.code)) throw error;
      if (error.code === 'model_unsupported') unsupported = error;
    }
    for (const role of roles) {
      const id = snapshot.selections[role], file = snapshot.files.find((entry) => entry.id === id);
      if (file) {
        if (unsupported?.missing?.includes(role)) {
          blocked.push({ role, code: 'unsupported_file', message: unsupported.message }); continue;
        }
        const extension = path.extname(file.path).toLowerCase();
        if (role === 'upscaleModel' ? !['.safetensors', '.pt', '.pth'].includes(extension) || /^seedvr2[_-]/i.test(file.name) : extension !== '.safetensors') {
          blocked.push({ role, code: 'unsupported_file', message: `Choose a supported existing file for ${role}.` });
        } else { library.resolveFile(id); reuse.push({ role, id, name: file.name }); }
        continue;
      }
      if (config.selections[role]) { blocked.push({ role, code: 'selected_missing', message: `Reconnect or select the existing ${role} file. Its saved selection will not be replaced by a download.` }); continue; }
      // Smart Select reads the same SAM 3.1 Multiplex checkpoint as SCAIL 2.
      const asset = assets.get(role) || (role === 'smartMaskSam' && assets.has('scailSam') ? { ...assets.get('scailSam'), role } : undefined);
      if (!asset) {
        blocked.push({ role, code: 'not_curated', message: `Select an existing ${role} file. This download is not in the curated catalog.` }); continue;
      }
      if (asset.access === 'gated' && !accessToken) blocked.push({ role, code: 'source_access_required',
        message: `Accept the publisher’s access terms for ${asset.name} on Hugging Face and set a session read token, or select your existing file.`, source: `https://huggingface.co/${asset.repo}` });
      downloads.push({ ...asset, ...(asset.access === 'gated' ? { accessUrl: `https://huggingface.co/${asset.repo}` } : {}) });
    }
    if (ready) { downloads.length = 0; blocked.length = 0; }
    let unclassifiedReview;
    if (downloads.length) {
      if (snapshot.warnings.length) blocked.push({ code: 'scan_warning', message: 'Reconnect inaccessible model locations and resolve scan warnings before downloading missing models.' });
      const unknown = snapshot.files.filter((file) => !file.roles.length);
      if (unknown.length) {
        unclassifiedReview = await unknownReview(engine, opts, snapshot, config, unknown, review.unclassifiedReviewToken);
        if (!unclassifiedReview.acknowledged) blocked.push({ code: 'unclassified_files', message: 'Review the unrecognized files below. Assign an existing model or confirm these files are unrelated before downloading missing models.' });
      }
      for (const asset of downloads) {
        try { await fsp.lstat(path.join(config.downloadDir, asset.name)); blocked.push({ role: asset.role, code: 'destination_exists', message: `${asset.name} already exists in the download folder. Rescan or select it; it will not be overwritten.` }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      // Review only private partial-file metadata. Hashing and activation still
      // happen after explicit approval; existing model weights are never read.
      const staging = path.join(config.downloadDir, '.mixstudio-downloads');
      let inspectCache = false;
      try {
        const stat = await fsp.lstat(staging);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw problem('The private download cache is occupied by a file or link. Choose another download folder.', 'model_download_conflict');
        inspectCache = true;
      } catch (error) {
        if (error.code !== 'ENOENT') blocked.push({ code: 'download_cache_conflict', message: error.code === 'model_download_conflict' ? error.message : 'The private download cache cannot be inspected. Reconnect this folder or choose another download folder.' });
      }
      for (const asset of downloads) {
        asset.cachedBytes = 0;
        if (inspectCache) try {
          const size = await regularSize(path.join(staging, asset.sha256 + '.partial'));
          if (size > asset.bytes) throw problem('A saved partial exceeds its pinned model size. Choose another download folder.', 'model_download_conflict');
          asset.cachedBytes = size;
        } catch (error) {
          blocked.push({ role: asset.role, code: 'download_cache_conflict', message: error.code === 'model_download_conflict' ? error.message : 'A saved partial cannot be inspected. Reconnect this folder or choose another download folder.' });
        }
        asset.remainingBytes = asset.bytes - asset.cachedBytes;
      }
    }
    if (review.unclassifiedReviewToken && !unclassifiedReview) throw problem('The model library or setup changed. Review its requirements again.', 'model_download_review_stale');
    return { engine, options: { ...opts }, ...(engine === 'qwen21' ? { licenseNotices: [{ name: 'Qwen Research License', message: 'Qwen Image 2.1 is licensed for research and evaluation only. Commercial use requires a separate license from its publisher.', url: QWEN21_LICENSE_URL }] } : {}), ready, canStart: !ready && downloads.length > 0 && blocked.length === 0,
      downloadDir: config.downloadDir, reuse, downloads, blocked, ...(unclassifiedReview ? { unclassifiedReview } : {}),
      totalBytes: downloads.reduce((sum, asset) => sum + asset.bytes, 0),
      cachedBytes: downloads.reduce((sum, asset) => sum + asset.cachedBytes, 0),
      remainingBytes: downloads.reduce((sum, asset) => sum + asset.remainingBytes, 0) };
  }
  const fingerprint = (plan) => JSON.stringify(plan);
  async function plan(engine, opts = {}, review = {}) {
    if (task) throw problem('Wait for the active model download or cancel it first.', 'model_download_busy');
    validateOptions(engine, opts);
    if (!review || typeof review !== 'object' || Array.isArray(review) || Object.keys(review).some(key => key !== 'unclassifiedReviewToken')
      || (review.unclassifiedReviewToken !== undefined && (typeof review.unclassifiedReviewToken !== 'string' || !/^[a-f0-9]{64}$/.test(review.unclassifiedReviewToken)))) {
      throw problem('Review the current unrecognized model files before continuing.', 'model_download_review_invalid');
    }
    const result = await buildPlan(engine, opts, review), id = crypto.randomUUID();
    if (plans.size >= 12) plans.delete(plans.keys().next().value);
    plans.set(id, result); return { id, ...structuredClone(result) };
  }
  function start(id) {
    if (task) throw problem('A model download is already running.', 'model_download_busy');
    const reviewed = plans.get(id);
    if (!reviewed || !reviewed.canStart) throw problem('Review a valid missing-model download plan first.', 'model_download_plan_required');
    controller = new AbortController(); const signal = controller.signal; let releaseLock, published = false;
    publish({ phase: 'preparing', busy: true, plan: { id, ...reviewed }, progress: null, error: null });
    task = (async () => {
      const fresh = await buildPlan(reviewed.engine, reviewed.options, reviewed.unclassifiedReview?.acknowledged ? { unclassifiedReviewToken: reviewed.unclassifiedReview.token } : {});
      if (fingerprint(fresh) !== fingerprint(reviewed)) throw problem('The model library changed. Review an updated download plan before continuing.', 'model_download_plan_stale');
      signal.throwIfAborted();
      // Alpha and its base live behind separate publisher gates. Check every
      // required gated repository before transferring any large file, so a
      // missing second approval cannot surprise the user after a 70 GB download.
      const checked = new Set();
      for (const asset of reviewed.downloads) if (asset.access === 'gated' && !checked.has(asset.repo)) {
        checked.add(asset.repo);
        const response = await fetchModel(asset, { method: 'HEAD', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) }, { token: accessToken, fetch: options.fetch || fetch });
        await response.body?.cancel?.();
        if ([401, 403].includes(response.status)) throw sourceAccessError(asset);
        if (![200, 206].includes(response.status)) throw problem(`Model access check returned HTTP ${response.status}.`, 'model_download_http');
      }
      signal.throwIfAborted();
      await fsp.mkdir(reviewed.downloadDir, { recursive: true });
      const destinationRoot = await fsp.realpath(reviewed.downloadDir), staging = path.join(destinationRoot, '.mixstudio-downloads');
      await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
      const stat = await fsp.lstat(staging);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw problem('The download staging location must be a private folder.', 'model_download_conflict');
      releaseLock = await lockDownloads(staging);
      // Probe whether this drive can publish by hard link. FAT/exFAT can still
      // use exclusive copy, with an extra full-file disk reservation below.
      const probe = path.join(staging, crypto.randomUUID() + '.probe'), probeLink = probe + '.link';
      let hardLinks = true;
      try {
        await fsp.writeFile(probe, 'Mix Studio filesystem probe', { flag: 'wx', mode: 0o600 });
        try { await (options.link || fsp.link)(probe, probeLink); }
        catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(error.code)) hardLinks = false; else throw error; }
      }
      finally { await fsp.unlink(probeLink).catch(() => {}); await fsp.unlink(probe).catch(() => {}); }
      const available = options.freeBytes ? await options.freeBytes(destinationRoot) : await fsp.statfs(destinationRoot).then((s) => Number(s.bavail) * Number(s.bsize));
      let needed = 0;
      for (const asset of reviewed.downloads) needed += Math.max(0, asset.bytes - await regularSize(path.join(staging, asset.sha256 + '.partial')));
      if (!hardLinks) needed += Math.max(...reviewed.downloads.map((asset) => asset.bytes));
      if (available < needed + (options.reserveBytes ?? 64 * 1024 * 1024)) throw problem('The chosen model folder does not have enough free space for this plan.', 'model_download_space');
      let completedBytes = 0;
      for (const asset of reviewed.downloads) {
        signal.throwIfAborted();
        const partial = await downloadPinned(asset, staging, { signal, token: accessToken, fetch: options.fetch || fetch, idleTimeoutMs: options.idleTimeoutMs,
          report(phase, downloadedBytes) { publish({ phase, progress: { role: asset.role, name: asset.name, downloadedBytes,
            assetBytes: asset.bytes, completedBytes, totalBytes: reviewed.totalBytes } }); } });
        signal.throwIfAborted();
        const destination = path.join(destinationRoot, asset.name);
        // Both operations fail if a user file appeared mid-download. Only a
        // newly downloaded, verified partial can be copied on FAT/exFAT; files
        // already present anywhere in the model library are never copied.
        try {
          publish({ phase: 'finalizing', progress: { role: asset.role, name: asset.name, downloadedBytes: asset.bytes,
            assetBytes: asset.bytes, completedBytes, totalBytes: reviewed.totalBytes } });
          if (hardLinks) await (options.link || fsp.link)(partial, destination);
          else {
            const marker = destination + '.mixstudio-pending';
            await fsp.writeFile(marker, JSON.stringify({ owner: 'mixstudio-native-download', sha256: asset.sha256, bytes: asset.bytes }) + '\n', { flag: 'wx', mode: 0o600 });
            try { await (options.copyFile || fsp.copyFile)(partial, destination, fs.constants.COPYFILE_EXCL); }
            catch (error) { if (error.code === 'EEXIST') await fsp.unlink(marker); throw error; }
            await fsp.unlink(marker);
          }
          published = true;
        }
        catch (error) { if (error.code === 'EEXIST') throw problem('A model appeared in the destination while downloading. Rescan and review the plan again.', 'model_download_conflict'); throw error; }
        await fsp.unlink(partial); completedBytes += asset.bytes;
      }
      publish({ phase: 'complete', progress: { completedBytes, totalBytes: reviewed.totalBytes }, error: null });
    })().catch((error) => {
      const safe = safeDownloadError(error, accessToken);
      if (error.code === 'model_download_access' && reviewed.downloads.some((asset) => error.source === `https://huggingface.co/${asset.repo}`)) safe.source = error.source;
      publish({ phase: signal.aborted ? 'cancelled' : 'error', error: signal.aborted ? null : safe });
    }).finally(async () => {
      if (published) {
        try { await library.scan(); }
        catch (error) {
          if (!value.error && value.phase !== 'cancelled') publish({ phase: 'error', error: { code: 'model_download_rescan', message: error.message } });
        }
      }
      await releaseLock?.(); task = null; controller = null; publish({ busy: false });
    });
    return status();
  }
  async function cancel() { controller?.abort(problem('Model download cancelled.', 'cancelled')); if (task) await task; return status(); }
  return { status, plan, start, cancel, configureAccess, busy: () => Boolean(task) };
}

module.exports = { createNativeModelDownloads, validateCatalog };
