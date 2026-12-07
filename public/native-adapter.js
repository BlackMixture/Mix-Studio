(function (root, factory) {
  const adapter = factory();
  if (typeof module === 'object' && module.exports) module.exports = adapter;
  else root.MixNativeAdapter = adapter;
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';
  const supported = new Set(['image.krea2', 'edit.krea2', 'edit.krea2remix', 'edit.krea2ref', 'edit.klein9', 'edit.klein4', 'edit.qwen', 'video.h3', 'video.ltx25', 'video.eros', 'video.wan', 'video.scail']);
  function feature(key, snapshot) {
    if (key === 'video.ltxFaceId') return snapshot?.capabilities?.faceIdentity === true;
    // Krea 2 Edit needs the Identity Edit LoRA in the model library.
    if (key === 'image.qwen21' || key === 'edit.qwen21') return snapshot?.capabilities?.qwen21?.[key.startsWith('image.') ? 'textToImage' : 'imageEdit'] === true;
    return /^(image|edit|video)\./.test(String(key)) ? supported.has(key) : true;
  }
  function createTimingTicker({ now = () => performance.now(), schedule = setInterval, unschedule = clearInterval,
    isActive, profile = () => '', onTick }) {
    const entries = new Map();
    let timer = null;
    function stopIfIdle() {
      if (!entries.size && timer !== null) { unschedule(timer); timer = null; }
    }
    function project(entry, at) {
      const delta = Math.max(0, at - entry.at);
      const data = { ...entry.data };
      if (Number.isFinite(data.elapsedMs) && entry.running) data.elapsedMs += delta;
      for (const key of ['remainingMs', 'stageRemainingMs']) {
        if (Number.isFinite(data[key])) data[key] = data[key] > delta ? data[key] - delta : null;
      }
      return data;
    }
    function prune() {
      for (const [id, entry] of entries) {
        if (entry.profile !== profile() || !isActive(id, entry.data)) entries.delete(id);
      }
      stopIfIdle();
    }
    function tick() {
      prune();
      const at = now();
      for (const entry of entries.values()) onTick(project(entry, at));
    }
    return {
      record(data) {
        if (!data?.jobId || !isActive(data.jobId, data) || (data.profileId && data.profileId !== profile())) return;
        prune();
        const at = now(), previous = entries.get(data.jobId);
        const merged = { ...(previous ? project(previous, at) : {}), ...data };
        entries.set(data.jobId, { data: merged, at, profile: profile(), running: merged.startedAt != null || !!merged.stage });
        if (timer === null) timer = schedule(tick, 1000);
      },
      forget(id) { entries.delete(id); stopIfIdle(); },
      clear() { entries.clear(); stopIfIdle(); },
      has(id) { return entries.has(id); },
      prune,
      get size() { return entries.size; },
    };
  }
  function promptAvailable(snapshot, feature) {
    const ai = snapshot?.promptAi;
    // The built-in encoder covers the prompt assistant and image descriptions without an external provider.
    if (ai?.builtIn === true && ['revise', 'describe', 'autoMotion', 'enhance'].includes(feature)) return ai[feature] === true;
    return ai?.configured === true && ['ollama', 'lmstudio', 'openai', 'gemini'].includes(ai.provider) && ai[feature === 'describe' ? 'autoMotion' : feature] === true;
  }
  function enhanceAvailable(state, snapshot) {
    if (state.view === 'video' && state.vidEngine === 'ltx_faceid') return false;
    if (state.view === 'create' && state.createMode === 'region') return false;
    // Klein, Krea 2 Edit and Remix follow the written instruction as is.
    if (state.view === 'edit' && ['klein9', 'klein4', 'krea2ref', 'krea2remix'].includes(state.editEngine)) return false;
    if (promptAvailable(snapshot, 'enhance')) return ['create', 'edit', 'video'].includes(state.view);
    if (snapshot?.promptAi?.provider && snapshot.promptAi.provider !== 'local') return false;
    return state.view === 'create' && state.createMode === 'image' && state.imageEngine !== 'qwen21' && !(state.createGuideActive && state.createRef);
  }
  function smartSelectAvailable(snapshot) {
    return snapshot?.capabilities?.smartSelect === true
      && snapshot.library?.pipelines?.some((pipeline) => pipeline.id === 'smart-mask' && pipeline.ready === true) === true;
  }
  function depthAvailable(snapshot, preview = false) {
    const capability = preview ? 'depthPreview' : 'depthGuide';
    const ids = preview ? ['depth-preview'] : ['krea2-depth', 'krea2-depth-raw'];
    return snapshot?.capabilities?.[capability] === true
      && snapshot.library?.pipelines?.some(pipeline => ids.includes(pipeline.id) && pipeline.ready === true) === true;
  }
  function selection(state) {
    if ((state.view === 'edit' && state.editEngine === 'qwen21') || (state.view === 'create' && state.createMode === 'image' && state.imageEngine === 'qwen21')) return { engine: 'qwen21' };
    if (state.view === 'edit' && ['klein9', 'klein4'].includes(state.editEngine)) return { engine: 'klein', variant: state.editEngine };
    if (state.view === 'edit' && state.editEngine === 'krea2ref') return { engine: 'krea2', identityEdit: true };
    if (state.view === 'edit' && state.editEngine === 'qwen') return { engine: 'qwen', quality: state.qwenQuality === 'fast' ? 'fast' : 'quality' };
    if (state.view === 'video' && state.vidEngine === 'ltx25') return { engine: 'ltx25', quality: state.vidLtx25Quality ? 'quality' : 'fast' };
    if (state.view === 'video' && state.vidEngine === 'ltx_faceid') return { engine: 'ltx_faceid' };
    if (state.view === 'video' && state.vidEngine === 'eros') return { engine: 'eros' };
    if (state.view === 'video' && state.vidEngine === 'scail') return { engine: 'scail' };
    if (state.view === 'video' && state.vidEngine === 'wan') return { engine: 'wan', mode: state.vidRef ? 'i2v' : 't2v', quality: state.vidWanQuality ? 'quality' : 'fast' };
    if (state.view === 'video') return { engine: 'h3', turbo: !!state.vidH3Turbo, mode: state.vidH3Mode === 'reference' ? 'reference' : 'frames' };
    return { engine: 'krea2', turbo: state.view === 'create' && state.createMode === 'region' ? true : state.krea2Turbo !== false,
      ...(state.view === 'create' && state.createMode === 'image' && state.createGuideActive && state.createRef && state.createGuideMode === 'depth' ? { imageGuideMode: 'depth' } : {}) };
  }
  function readiness(snapshot, choice) {
    if (!snapshot) return { ready: false, message: 'Checking model setup.' };
    if (snapshot.downloads?.busy || snapshot.model?.downloading) return { ready: false, busy: true, message: 'Model setup is running. Wait for it to finish or pause its download.' };
    if ((choice.imageGuideMode === 'depth' || choice.engine === 'depth_preview') && !depthAvailable(snapshot, choice.engine === 'depth_preview')) {
      return { ready: false, message: 'Depth guidance is unavailable. Check setup and depth models in Models & storage.' };
    }
    if (choice.engine === 'qwen21' && !snapshot.capabilities?.qwen21) return { ready: false, message: 'Update Mix Studio to use Qwen Image 2.1. Check Models & storage.' };
    if (choice.engine === 'ltx_faceid' && snapshot.capabilities?.faceIdentity !== true) return { ready: false, message: 'Update Mix Studio to use Face ID.' };
    const id = choice.engine === 'klein' ? (choice.variant === 'klein4' ? 'klein4' : 'klein9') : choice.identityEdit ? 'krea2-identity' : choice.engine === 'ltx_faceid' ? 'ltx-faceid' : ['rife', 'video_interpolate'].includes(choice.engine) ? 'rife' : choice.engine === 'qwen21' ? 'qwen21' : choice.engine === 'ltx25_alpha' ? (choice.alphaModelMode === 'int8' ? 'ltx25-alpha-int8' : 'ltx25-alpha') : choice.engine === 'wan' ? `wan-${choice.mode === 'i2v' ? 'i2v' : 't2v'}${choice.quality === 'quality' ? '-quality' : ''}`
      : choice.engine === 'ltx25' ? (choice.quality === 'quality' ? 'ltx25-quality' : 'ltx25') : choice.engine === 'qwen' ? (choice.quality === 'fast' ? 'qwen' : 'qwen-quality')
      : choice.engine === 'h3' ? (choice.mode === 'reference' ? 'h3-reference' : 'h3') : choice.engine === 'eros' ? 'eros' : choice.engine === 'scail' ? 'scail'
      : choice.engine === 'upscale' ? (choice.method === 'seedvr2' ? 'seedvr2' : 'upscale')
        : choice.engine === 'depth_preview' ? 'depth-preview'
        : choice.imageGuideMode === 'depth' ? (choice.turbo === false ? 'krea2-depth-raw' : 'krea2-depth')
        : choice.turbo === false ? 'krea2-raw' : 'krea2';
    if (choice.engine === 'upscale' && choice.method === 'lanczos') return { ready: true, missing: [] };
    const pipeline = snapshot.library?.pipelines?.find((entry) => entry.id === id);
    const missing = [...(pipeline?.missing || [])];
    if (choice.engine === 'h3' && choice.turbo) {
      const role = choice.mode === 'reference' ? 'h3ReferenceTurboLora' : 'h3TurboLora';
      const selected = snapshot.library?.selections?.[role];
      const file = snapshot.library?.files?.find((entry) => entry.id === selected);
      if (!file || !/\.safetensors$/i.test(file.name)) missing.push(role);
    }
    const ready = pipeline?.ready === true && missing.length === 0;
    return { ready, missing, message: ready ? 'Models ready.' : ['qwen21', 'qwen', 'ltx25', 'ltx25_alpha', 'eros', 'wan', 'scail'].includes(choice.engine)
      ? `Choose existing ${{ qwen21: 'Qwen Image 2.1', qwen: 'Qwen', ltx25: 'LTX 2.5', ltx25_alpha: 'LTX 2.5 Alpha Gen', eros: '10Eros', wan: 'Wan 2.2', scail: 'SCAIL 2' }[choice.engine]} model files or review setup in Models and storage.`
      : 'Choose existing model files or review missing downloads in Models and storage.' };
  }
  function phoneAccess(mobile) {
    let url = '';
    if (mobile?.phase === 'ready' && mobile.url) {
      try {
        const parsed = new URL(mobile.url);
        const octets = parsed.hostname.split('.').map(Number);
        if (parsed.protocol === 'http:' && octets.length === 4 && octets.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
          && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127 && parsed.hostname === mobile.address
          && Number(parsed.port) === Number(mobile.port) && !parsed.username && !parsed.password && parsed.pathname === '/' && !parsed.search && !parsed.hash) url = parsed.origin;
      } catch { /* Only the verified listener address is a usable phone link. */ }
    }
    return { url, message: url
      ? 'Connect your phone to the same Tailscale network, then open this link and choose your profile. Keep Mix Studio open on this computer.'
      : mobile?.phase !== 'ready' && mobile?.message ? String(mobile.message)
        : 'Connect Tailscale on this computer to use Mix Studio from your phone. Mobile access will reconnect automatically.' };
  }
  function normalize(state, snapshot) {
    if (state.imageEngine !== 'qwen21') state.imageEngine = 'krea2';
    if (!['h3', 'ltx25', 'ltx_faceid', 'eros', 'wan', 'scail'].includes(state.vidEngine)) state.vidEngine = 'h3';
    if (!['h3', 'ltx25', 'eros', 'wan'].includes(state.animEngine)) state.animEngine = 'h3';
    if (!['dmd', 'card', 'v5'].includes(state.vidSigma)) state.vidSigma = 'dmd';
    if (!['dmd', 'card', 'v5'].includes(state.animSigma)) state.animSigma = 'dmd';
    if (state.view === 'create' && !['image', 'region'].includes(state.createMode)
      && !(state.createMode === 'smart' && typeof smartModeEnabled === 'function' && smartModeEnabled())) state.createMode = 'image';
    for (const region of state.regions || []) region.enhance = false;
    if (!enhanceAvailable(state, snapshot)) state.enhance = false;
    // With only the built-in encoder, Enhance adds about a minute wherever the prompt is rewritten before
    // the job (video, edits, Qwen Image 2.1 and Krea 2 image guides), so it starts off there and stays a choice.
    const builtInOnly = snapshot?.promptAi?.builtIn === true && snapshot.promptAi.configured !== true;
    const slowEnhance = !builtInOnly ? '' : ['edit', 'video'].includes(state.view) ? state.view
      : state.view === 'create' && state.createMode === 'image' && (state.imageEngine === 'qwen21' || (state.createGuideActive && state.createRef)) ? 'create' : '';
    if (slowEnhance) {
      if (state.builtInEnhanceView !== slowEnhance) { state.enhance = false; state.builtInEnhanceView = slowEnhance; }
    } else state.builtInEnhanceView = '';
    if (!['depth', 'style'].includes(state.createGuideMode)) state.createGuideMode = 'image';
    if (state.vidEngine === 'ltx_faceid' || !promptAvailable(snapshot, 'autoMotion')) state.vidAutoMotionPrompt = false;
    if (!['krea2', 'qwen', 'klein9', 'klein4'].includes(state.editEngine)) state.editOutpaint = false;
    for (const prefix of ['create', 'edit']) {
      const finish = imageFinishing({ method: state[`${prefix}UpscaleMethod`], scale: state[`${prefix}UpscaleScale`] });
      state[`${prefix}UpscaleMethod`] = finish.method;
      state[`${prefix}UpscaleScale`] = finish.scale;
    }
    // The camera angle tool works with Klein in the built-in engine.
    if (!(state.view === 'edit' && ['klein9', 'klein4'].includes(state.editEngine))) state.qwenAnglesMode = false;
    state.vidH3LongContext = false; state.vidH3AttentionBackend = 'standard';
    state.vidH3TurboStrength = Number.isFinite(Number(state.vidH3TurboStrength)) ? Math.max(0.8, Math.min(1.2, Number(state.vidH3TurboStrength))) : 1;
    if (state.vidH3Mode !== 'reference') state.vidH3Mode = 'frames';
    if (![1, 2, 3, 4].includes(state.vidSmooth)) state.vidSmooth = 1;
    state.vidScailMode = 'direct';
    state.vidScailFps = Number(state.vidScailFps) === 24 ? 24 : 16;
    if (!['match', 'max'].includes(state.vidH3RefImageSize)) state.vidH3RefImageSize = 'match';
    if (state.kreaMaskTool === 'smart' && !smartSelectAvailable(snapshot)) state.kreaMaskTool = 'brush';
    if (['krea2', 'qwen', 'klein9', 'klein4'].includes(state.editEngine)) {
      state.editMaskInfluence = Math.max(state.editEngine === 'krea2' ? 75 : 25, Math.min(100, Number(state.editMaskInfluence) || 78));
    }
    state.vidH3Xl = false;
    // Camera move chips are written into the prompt. A custom guide video still needs ComfyUI.
    state.videoCameraGuide = null;
    for (const stack of [state.loras, state.qwen21Loras, state.editLoras, state.videoLoras]) {
      for (const lora of stack || []) lora.strengthHunt = false;
    }
    return state;
  }
  function imageFinishing(value = {}) {
    return { method: ['seedvr2', 'neural', 'lanczos'].includes(value.method) ? value.method : 'seedvr2',
      scale: [1.5, 2, 3, 4].includes(Number(value.scale)) ? Number(value.scale) : 2 };
  }
  function imageRequests(body) {
    const count = Math.max(1, Math.min(8, Math.trunc(Number(body.batch) || 1)));
    const preset = body.mode === 'edit' && body.editEngine === 'qwen'
      ? (body.qwenQuality === 'fast' ? { steps: 4, cfg: 1 } : { steps: 20, cfg: 4 }) : {};
    return Array.from({ length: count }, (_, index) => ({ ...body, ...preset, batch: 1,
      seed: body.seed == null ? undefined : Number(body.seed) + index }));
  }
  function videoDimensions(width, height) {
    const scale = Math.min(1, 1280 / Math.max(Number(width) || 1280, Number(height) || 768));
    return { width: Math.max(256, Math.round((Number(width) || 1280) * scale / 64) * 64),
      height: Math.max(256, Math.round((Number(height) || 768) * scale / 64) * 64) };
  }
  function faceIdDimensions(width, height) {
    width = Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : 1024;
    height = Number.isFinite(Number(height)) && Number(height) > 0 ? Number(height) : 1024;
    const side = Math.min(1, 2048 / Math.max(width, height)); width *= side; height *= side;
    const scale = Math.min(1, Math.sqrt(2359296 / (width * height)));
    return { width: Math.max(256, Math.floor(width * scale / 32) * 32), height: Math.max(256, Math.floor(height * scale / 32) * 32) };
  }
  function scailDimensions(width, height) {
    const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 768;
    width = positive(width); height = positive(height);
    // Bound the sides before multiplying, including extreme imported aspect ratios.
    const sideScale = Math.min(1, 2048 / Math.max(width, height));
    width *= sideScale; height *= sideScale;
    const areaScale = Math.min(1, Math.sqrt(1048576 / (width * height)));
    const fit = (value) => Math.max(256, Math.min(2048, Math.floor(value * areaScale / 32) * 32));
    return { width: fit(width), height: fit(height) };
  }
  function scailDuration(seconds, fps, roundDown = false) {
    fps = Number(fps) === 24 ? 24 : 16;
    const requested = Number.isFinite(Number(seconds)) ? Number(seconds) : 5;
    const groups = (requested * fps - 5) / 4;
    const frames = 5 + 4 * Math.max(0, Math.min(59, roundDown ? Math.floor(groups + 1e-7) : Math.round(groups)));
    return frames / fps;
  }
  function imageModelLabel(item, compact = false) {
    if (!item?.nativeParams && item?.backend !== 'native') return '';
    const params = item.nativeParams || {};
    const engine = params.engine || item.imageEngine || item.editEngine;
    if (engine === 'upscale') {
      const method = params.method || item.upscaleMethod || String(item.upscaleEngine || '').replace(/^native-/, '');
      return { seedvr2: 'SeedVR2', neural: 'Neural Upscale', lanczos: 'Lanczos' }[method] || 'Image Upscale';
    }
    if (engine === 'klein') return (params.variant || item.editEngine) === 'klein4' ? 'Flux Klein 4B' : 'Flux Klein 9B';
    if (engine === 'qwen21') return 'Qwen Image 2.1';
    if (engine === 'qwen') return 'Qwen Edit';
    if (engine === 'krea2' && (params.identityEdit || item.editEngine === 'krea2ref')) return 'Krea 2 Edit';
    if (engine === 'krea2' && (params.remix || item.editEngine === 'krea2remix')) return 'Krea 2 Remix';
    if (engine === 'krea2') {
      const variant = (params.turbo ?? item.krea2Turbo ?? item.turbo) === false ? 'Raw' : 'Turbo';
      return compact && item.mode === 't2i' ? variant : `Krea 2 ${variant}`;
    }
    return '';
  }
  function upscaleModelLabel(name) {
    return String(name || '').split(/[\\/]/).pop().replace(/\.(?:safetensors|pth|pt|ckpt)$/i, '').replace(/_+/g, ' ')
      .replace(/^(\d+(?:\.\d+)?)x\s*/i, '$1× ').replace(/\b[a-z]/g, (letter) => letter.toUpperCase()).trim();
  }
  function upscaleModel(snapshot) {
    const library = snapshot?.library;
    const selected = library?.files?.find((file) => file.id === library.selections?.upscaleModel);
    const fileName = String(selected?.name || '').split(/[\\/]/).pop();
    return { fileName, label: upscaleModelLabel(fileName) || 'Choose model' };
  }
  function reusableItem(item) {
    const params = item.nativeParams;
    if (!params) return item;
    return { ...item, ...(params.engine === 'qwen21' ? { imageEngine: 'qwen21', ...(item.mode === 'edit' ? { editEngine: 'qwen21' } : {}) } : {}), prompt: params.prompt ?? item.prompt, steps: params.steps ?? item.steps, cfg: params.cfg ?? item.cfg,
      ...(params.imageFinishing ? { postUpscale: { enabled: true, ...imageFinishing(params.imageFinishing) },
        width: item.imageFinishing?.sourceWidth || item.width, height: item.imageFinishing?.sourceHeight || item.height } : {}),
      negativePrompt: params.negativePrompt || '', denoise: params.denoise, krea2Turbo: params.turbo !== false, qwenQuality: params.quality, enhance: params.enhance === true,
      imageGuideMode: params.imageGuideMode || item.imageGuideMode, depthStrength: params.depthStrength ?? item.depthStrength,
      maskImageName: params.maskImageName || item.maskImageName, editMaskMode: params.editMaskMode || item.editMaskMode,
      editMaskFeather: params.editMaskFeather ?? item.editMaskFeather, editMaskInvert: params.editMaskInvert ?? item.editMaskInvert,
      editMaskInfluence: params.maskInfluence ?? item.editMaskInfluence
        ?? (params.maskImageName && Number.isFinite(params.denoise) ? Math.round(params.denoise * 100) : undefined),
      editMaskExpand: params.maskExpand ?? item.editMaskExpand,
      refImages: params.refImages || item.refImages || [], editAspectOverride: item.mode === 'edit',
      ...(params.regions?.length ? { regions: params.regions.map(({ lora, ...region }) => ({ ...region, lora: lora?.id || 'None', strength: lora?.strength ?? 1, enabled: true, enhance: false })) } : {}),
      loras: Array.isArray(params.loras) ? params.loras.map((lora) => ({ name: lora.id, strength: lora.strength, on: true })) : item.loras };
  }
  function reusableVideo(item, video) {
    if (video.info?.alphaMatte || video.info?.processed === 'alpha' || video.info?.nativeParams?.engine === 'ltx25_alpha') return video;
    const params = video.info?.generationParams || video.info?.nativeParams || item.nativeParams;
    if (!params || !['h3', 'ltx25', 'ltx_faceid', 'eros', 'wan', 'scail'].includes(params.engine)) return video;
    const baseFps = params.engine === 'scail' ? params.fps || 16 : params.engine === 'wan' ? 16 : params.fps || 24;
    const actualSmooth = Number(video.info?.fps) / baseFps;
    const reusedSmooth = (video.info?.processed === 'interpolate' || [2, 4].includes(video.info?.smooth)) && [2, 4].includes(actualSmooth)
      ? actualSmooth : params.videoFinishing?.interpolate || ([2, 4].includes(video.info?.smooth) ? video.info.smooth : 1);
    if (params.engine === 'ltx_faceid') return { ...video, info: { ...video.info, engine: 'ltx_faceid',
      motionPrompt: params.prompt || item.prompt, negativePrompt: params.negativePrompt || '',
      width: params.width, height: params.height, srcWidth: params.width, srcHeight: params.height,
      seed: params.seed, steps: 8, cfg: 1, frames: params.frames, fps: 24, seconds: params.frames / 24,
      faceId: true, faceImageName: params.refImages?.[0], imageName: undefined, endImageName: undefined,
      audioName: params.audioName, enhance: false, autoMotionPrompt: false, fourK: false, fast: true,
      smooth: reusedSmooth, exactFrameCount: true, t2v: true, videoFinishing: params.videoFinishing || video.info?.videoFinishing,
      loras: (params.loras || []).map(lora => ({ name: lora.id, strength: lora.strength, on: true })) } };
    if (params.engine === 'scail') {
      const fps = Number(params.scailFps ?? params.fps) === 24 ? 24 : 16;
      return { ...video, info: { ...video.info, engine: 'scail', motionPrompt: params.prompt || item.prompt,
        negativePrompt: params.negativePrompt || '', width: params.width, height: params.height,
        srcWidth: params.width, srcHeight: params.height,
        seed: params.seed, steps: params.steps, cfg: params.cfg, frames: params.frames, fps,
        seconds: params.frames / fps, scailFps: fps, scailMode: 'direct',
        imageName: params.refImages?.[0], driveVideoName: params.driveVideoName,
        driveStartSeconds: params.driveStartSeconds, driveDurSeconds: params.driveDurSeconds,
        driveHasAudio: params.driveAudio === true, t2v: false, enhance: params.enhance === true, fourK: false, smooth: reusedSmooth, exactFrameCount: true, videoFinishing: params.videoFinishing || video.info?.videoFinishing,
        loras: (params.loras || []).map((lora) => ({ name: lora.id, strength: lora.strength, on: true })) } };
    }
    if (['ltx25', 'eros', 'wan'].includes(params.engine)) return { ...video, info: { ...video.info, engine: params.engine,
      motionPrompt: params.prompt || item.prompt, negativePrompt: params.negativePrompt || '',
      width: params.width, height: params.height, seed: params.seed, steps: params.engine === 'eros' ? 12 : params.engine === 'wan' ? (params.quality === 'quality' ? 20 : 4) : (params.quality === 'quality' ? 33 : 11),
      frames: params.frames, fps: params.engine === 'wan' ? 16 : 24, seconds: params.frames / (params.engine === 'wan' ? 16 : 24),
      fast: params.quality !== 'quality', ltx25Quality: params.engine === 'ltx25' && params.quality === 'quality',
      enhance: params.enhance === true, fourK: false, smooth: reusedSmooth, exactFrameCount: true, videoFinishing: params.videoFinishing || video.info?.videoFinishing, t2v: !(params.refImages?.length),
      imageName: params.refImages?.[0], endImageName: params.refImages?.[1], audioName: params.audioName,
      ...(params.engine === 'eros' ? { sigmaPreset: params.sigmaPreset } : {}),
      loras: (params.loras || []).map((lora) => ({ name: lora.id, strength: lora.strength, on: true })) } };
    const refs = params.refImages || [], reference = params.mode === 'reference';
    return { ...video, info: { ...video.info, engine: 'h3', motionPrompt: params.prompt || item.prompt,
      width: params.width, height: params.height, seed: params.seed, steps: params.steps,
      frames: params.frames, fps: 24, seconds: params.frames / 24,
      h3Mode: reference ? 'reference' : 'frames', h3Turbo: !!params.turbo, h3TurboStrength: params.turboStrength ?? 1,
      h3MatchSource: false, h3MatchReferenceVideo: false, h3RefImageSize: params.refImageSize || 'match', enhance: params.enhance === true, fourK: false, smooth: reusedSmooth, exactFrameCount: true, videoFinishing: params.videoFinishing || video.info?.videoFinishing,
      t2v: !refs.length && !(params.refVideos?.length || params.refAudios?.length), imageName: !reference ? refs[0] : undefined, endImageName: !reference ? refs[1] : undefined,
      h3References: reference ? { images: refs.map((name) => ({ name })),
        videos: (params.refVideos || []).map((entry) => ({ ...video.info?.h3References?.videos?.find((saved) => saved.name === entry.name), ...entry })),
        audios: (params.refAudios || []).map((entry) => ({ ...video.info?.h3References?.audios?.find((saved) => saved.name === entry.name), ...entry })) } : undefined,
      loras: (params.loras || []).map((lora) => ({ name: lora.id, strength: lora.strength, on: true })) } };
  }
  return Object.freeze({ feature, createTimingTicker, promptAvailable, enhanceAvailable, smartSelectAvailable, depthAvailable, selection, readiness, phoneAccess, normalize, imageFinishing, imageRequests, videoDimensions, faceIdDimensions, scailDimensions, scailDuration, imageModelLabel, upscaleModelLabel, upscaleModel, reusableItem, reusableVideo });
});
