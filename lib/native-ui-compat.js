'use strict';

// Translate the existing studio UI's requests into the curated native protocol.
// This module has no network or ComfyUI dependency.
const { DEFAULT_FEATURES } = require('./features');
const { h3FramesForSeconds, h3Dimensions } = require('./video-workflows');
const { h3TurboFixedCanvas } = require('./h3-turbo-presets');
const { ensureCameraMotionPrompt, normalizeCameraMotions } = require('../public/camera-motion');
const { editAnglePrompt, normalizeEditAngle } = require('./edit-angle');
const { ltx25FramesForSeconds, LTX25_NEGATIVE } = require('./ltx25-workflow');
const { generationRequest } = require('./native-studio');
const { alphaExportSource } = require('./video-finishing');

function unsupported(message) { throw Object.assign(new Error(message), { status: 409, code: 'native_unsupported' }); }
function active(value) { return value !== undefined && value !== null && value !== false && value !== '' && value !== 0 && !(Array.isArray(value) && !value.length); }
function selectedFile(library, role) { return library?.files?.find((file) => file.id === library.selections?.[role]); }
function galleryInputName(id) { return `native-gallery-${id}.png`; }
function galleryInputId(name) { return /^native-gallery-([a-f0-9-]{16,64})\.png$/.exec(name)?.[1] || null; }
function galleryVideoInputName(itemId, videoId) { return `native-video-${itemId}--${videoId}.mp4`; }
function galleryVideoInputIds(name) { const match = /^native-video-([a-f0-9-]{16,64})--([a-f0-9-]{16,64})\.mp4$/.exec(name); return match ? { itemId: match[1], videoId: match[2] } : null; }
function nativeLoras(loras, library) {
  if (loras === undefined) return [];
  if (!Array.isArray(loras)) unsupported('Choose LoRAs from your model library.');
  return loras.filter((entry) => entry?.on !== false).map((entry) => {
    const value = entry?.id || entry?.name;
    const matches = (library?.files || []).filter((file) => file.roles.includes('lora') && (file.id === value || file.name === value));
    if (matches.length !== 1) unsupported('Choose this LoRA again from Models: its saved name is missing or ambiguous.');
    return { id: matches[0].id, strength: entry.strength ?? 1 };
  });
}

const COMMON_KEYS = ['prompt', 'negativePrompt', 'promptTemplate', 'promptPresets', 'seed', 'width', 'height', 'steps', 'cfg', 'loras', 'enhance', 'sourceItemId', 'folder'];
const IMAGE_KEYS = ['mode', 'imageEngine', 'editEngine', 'qwenQuality', 'krea2Turbo', 'krea2RawTurboLora', 'composite', 'editOutpaint', 'editOutpaintPosition', 'editOutpaintOffsetX', 'editOutpaintOffsetY', 'editOutpaintScale', 'editOutpaintFeather', 'editOutpaintMaskOffset', 'editOutpaintSourceWidth', 'editOutpaintSourceHeight', 'editSequence', 'editAspectOverride', 'qwenAngle', 'angleGroupId', 'krea2RefBoost', 'postUpscale', 'batch', 'denoise', 'refImages', 'imageName', 'imageGuideMode', 'depthStrength', 'styleStrength', 'regions', 'maskImageName', 'editMaskMode', 'editMaskFeather', 'editMaskInvert', 'maskInfluence', 'maskExpand', 'strengthHuntConfirmed', 'lowVramChoice'];
const VIDEO_KEYS = ['id', 'engine', 'seconds', 'frames', 'autoMotionPrompt', 'preparedMotionPrompt', 'fourK', 'fast', 'motionFreedom', 'sigmaPreset', 'smooth', 'h3Mode', 'h3Turbo', 'h3LongContext', 'h3TurboStrength', 'h3ResolutionSize', 'h3AspectRatio', 'h3MatchSource', 'h3MatchReferenceVideo', 'attentionBackend', 'sageAttention', 'h3RefImageSize', 'h3References', 'cameraMotions', 'audioName', 'faceImageName', 'endImageName', 'imageName', 'videoFinishing'];
const SCAIL_KEYS = ['scailMode', 'scailFps', 'scailStableTracking', 'scailChunkFrames', 'scailChunkOverlap', 'driveVideoName', 'driveHasAudio', 'driveStartSeconds', 'driveDurSeconds'];
const UPSCALE_KEYS = ['id', 'engine', 'method', 'upscaleMode', 'resolution', 'scaleFactor', 'scale', 'preScale', 'profile', 'noise', 'prompt', 'seed'];

function imageFinishingRequest(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !['enabled', 'method', 'scale'].includes(key))
      || (value.enabled !== undefined && typeof value.enabled !== 'boolean')) unsupported('Choose a supported native upscale finish.');
  if (value.enabled === false) return undefined;
  if (!['seedvr2', 'neural', 'lanczos'].includes(value.method) || typeof value.scale !== 'number'
      || !Number.isFinite(value.scale) || value.scale < 1 || value.scale > 4) unsupported('Choose an upscale model and a multiplier between 1× and 4×.');
  return { method: value.method, scale: value.scale };
}

function legacyRequest(route, body, library, sourceItem, options = {}) {
  const normalize = (value) => generationRequest(value, options);
  if (!body || typeof body !== 'object' || Array.isArray(body)) unsupported('A generation request is required.');
  for (const key of ['autoMotionPrompt', 'preparedMotionPrompt']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') unsupported('Prompt preparation switches must be on or off.');
  }
  if (body.preparedMotionPrompt && !body.autoMotionPrompt) unsupported('Prepared motion prompts require Auto Motion.');
  if (route === '/api/video/export-alpha') {
    if (Object.keys(body).some((key) => !['id', 'videoId', 'sourceVideoId', 'format', 'quality', 'gifSize'].includes(key))) unsupported('Choose a matte and a supported transparent export format.');
    const { source, matte } = alphaExportSource(sourceItem, body.videoId, body.format, body.sourceVideoId);
    const info = source.info || {};
    return normalize({ engine: 'video_alpha_export', videoName: galleryVideoInputName(sourceItem.id, source.id),
      matteName: galleryVideoInputName(sourceItem.id, matte.id), format: body.format, ...(body.quality !== undefined ? { quality: body.quality } : {}), ...(body.gifSize !== undefined ? { gifSize: body.gifSize } : {}),
      width: info.width || sourceItem.width, height: info.height || sourceItem.height, frames: info.frames, fps: info.fps });
  }
  if (route === '/api/video/alpha') {
    if (Object.keys(body).some((key) => !['id', 'videoId', 'seed', 'alphaModelMode'].includes(key))) unsupported('Choose a gallery video for Alpha Gen.');
    const video = sourceItem?.videos?.find((entry) => entry.id === body.videoId);
    if (!video) unsupported('Choose an available gallery video.');
    const info = video.info || {};
    if (info.alphaMatte || info.processed === 'alpha') unsupported('Choose the original video, rather than its alpha matte.');
    return normalize({ engine: 'ltx25_alpha', videoName: galleryVideoInputName(sourceItem.id, video.id), seed: body.seed,
      ...(body.alphaModelMode !== undefined ? { alphaModelMode: body.alphaModelMode } : {}),
      width: info.width || sourceItem.width, height: info.height || sourceItem.height, frames: info.frames, fps: info.fps });
  }
  if (route === '/api/video/interpolate') {
    if (Object.keys(body).some((key) => !['id', 'videoId', 'multiplier'].includes(key))) unsupported('Choose a gallery video and 2× or 4× Smooth.');
    const video = sourceItem?.videos?.find((entry) => entry.id === body.videoId);
    if (!video || video.info?.alphaMatte || video.info?.transparent) unsupported('Choose the original color video for Smooth. Create a new aligned alpha matte afterward.');
    const info = video.info || {};
    return normalize({ engine: 'video_interpolate', videoName: galleryVideoInputName(sourceItem.id, video.id), multiplier: body.multiplier ?? 2,
      width: info.width || sourceItem.width, height: info.height || sourceItem.height, frames: info.frames, fps: info.fps });
  }
  if (route === '/api/video/upscale') {
    if (Object.keys(body).some((key) => !['id', 'videoId', 'engine', 'scale'].includes(key)) || !['seedvr2', 'rtx'].includes(body.engine)) unsupported('Choose SeedVR2 or available RTX video restoration.');
    const video = sourceItem?.videos?.find((entry) => entry.id === body.videoId);
    if (!video) unsupported('Choose an available gallery video.');
    const info = video.info || {};
    return normalize({ engine: 'video_upscale', method: body.engine, videoName: galleryVideoInputName(sourceItem.id, video.id),
      scale: body.scale ?? 2, width: info.width || sourceItem.width, height: info.height || sourceItem.height, frames: info.frames, fps: info.fps });
  }
  const keys = route === '/api/generate' ? [...COMMON_KEYS, ...IMAGE_KEYS] : route === '/api/animate' ? [...COMMON_KEYS, ...VIDEO_KEYS, ...(body.engine === 'scail' ? SCAIL_KEYS : [])] : UPSCALE_KEYS;
  for (const key of Object.keys(body)) if (!keys.includes(key) && body[key] !== undefined) unsupported(`The native engine does not support ${key} yet.`);
  for (const key of ['fourK', 'h3LongContext', 'sageAttention', 'editSequence', 'strengthHuntConfirmed']) {
    if (active(body[key])) unsupported(`${key} is not available in the native engine yet.`);
  }
  if (body.attentionBackend && body.attentionBackend !== 'standard') unsupported('The native engine currently uses Standard PyTorch attention.');
  if (body.smooth !== undefined && ![1, 2, 4].includes(body.smooth)) unsupported('Choose 1×, 2× or 4× Smooth in the native engine.');
  if (body.smooth > 1 && route !== '/api/animate') unsupported('Smooth applies to video generation.');
  if (body.smooth > 1 && body.videoFinishing?.interpolate !== undefined && body.videoFinishing.interpolate !== body.smooth) unsupported('Choose one matching Smooth multiplier.');
  if (body.batch !== undefined && Number(body.batch) !== 1) unsupported('Queue native images individually.');
  // The whole-image editors ignore the Preserve toggle and any negative prompt left in the shared form.
  const wholeImageEdit = ['klein9', 'klein4', 'krea2ref', 'krea2remix'].includes(body.editEngine) && body.mode === 'edit';
  if (active(body.composite) && !body.editOutpaint && !wholeImageEdit) unsupported('Preserve is currently supported for native Expand.');
  const boundedSteps = (fallback, low, high) => Math.max(low, Math.min(high, Math.round(Number(body.steps) || fallback)));
  if (body.h3TurboStrength !== undefined && Number(body.h3TurboStrength) !== 1 && (route !== '/api/animate' || body.engine !== 'h3')) unsupported('Turbo strength applies to H3 video generation.');
  const common = { ...(body.autoMotionPrompt ? { autoMotionPrompt: true, preparedMotionPrompt: body.preparedMotionPrompt === true } : {}), prompt: body.prompt, seed: body.seed, width: body.width, height: body.height, steps: body.steps, enhance: body.enhance, loras: nativeLoras(body.loras, library),
    ...(body.videoFinishing !== undefined || body.smooth > 1 ? { videoFinishing: { ...body.videoFinishing, ...(body.smooth > 1 ? { interpolate: body.smooth } : {}) } } : {}) };
  if (route === '/api/generate') {
    const imageFinishing = imageFinishingRequest(body.postUpscale);
    if (imageFinishing) common.imageFinishing = imageFinishing;
    const mode = body.mode || 't2i';
    if (body.regions !== undefined && !Array.isArray(body.regions)) unsupported('Choose a list of regions.');
    const regionInputs = (body.regions || []).filter((region) => region?.enabled !== false);
    if (regionInputs.length && mode === 'edit' && body.editEngine !== 'krea2') unsupported('Regions are available with Krea2.');
    const regions = regionInputs.map((region) => {
      if (!region || typeof region !== 'object' || Object.keys(region).some((key) => !['id', 'description', 'refinedDescription', 'x', 'y', 'w', 'h', 'lora', 'strength', 'refImageName', 'color', 'enabled', 'enhance'].includes(key))) unsupported('Choose supported region controls.');
      const { lora, strength, enabled, ...fields } = region;
      const selected = lora && lora !== 'None' ? nativeLoras([{ name: lora, strength }], library)[0] : null;
      return { ...fields, ...(selected ? { lora: selected } : {}) };
    });
    if (!['t2i', 'edit'].includes(mode) || (mode === 't2i' && body.imageEngine && !['krea2', 'qwen21'].includes(body.imageEngine)) || (mode === 'edit' && body.editEngine && !['krea2', 'krea2ref', 'krea2remix', 'qwen', 'qwen21', 'klein9', 'klein4'].includes(body.editEngine))) unsupported('Choose Krea2, Qwen Edit, or Qwen Image 2.1 in the native image workspace.');
    if (body.imageGuideMode && !['image', 'depth', 'style'].includes(body.imageGuideMode)) unsupported('Choose image, depth or style guidance.');
    if (['depth', 'style'].includes(body.imageGuideMode) && mode !== 't2i') unsupported('Depth and style guidance are available in Create with Krea2.');
    let refs = body.refImages || [];
    if (body.imageName) {
      if (refs.length) unsupported('Choose one source image.');
      refs = [body.imageName];
    }
    if (mode === 'edit' && !refs.length) unsupported('Add one image to edit.');
    if ((mode === 'edit' ? body.editEngine : body.imageEngine) === 'qwen21') {
      if (body.maskImageName || body.editOutpaint || regions.length || active(body.maskInfluence) || active(body.maskExpand)
        || (body.imageGuideMode && body.imageGuideMode !== 'image') || active(body.depthStrength)) {
        unsupported('Qwen Image 2.1 supports whole-image generation and editing. Masks, Expand, depth, style, and regions use their existing models.');
      }
      if (common.imageFinishing) unsupported('Automatic upscale is unavailable for Qwen Image 2.1 because it would discard transparency.');
      if (body.editAspectOverride !== undefined && typeof body.editAspectOverride !== 'boolean') unsupported('Choose whether to override the reference image aspect ratio.');
      // The shared form serializes hidden 2511/Krea denoise values. The original
      // Qwen 2.1 workflow always uses full denoise, with its own empty latent.
      return normalize({ ...common, engine: 'qwen21', refImages: refs,
        ...(refs.length && !body.editAspectOverride ? { width: undefined, height: undefined } : {}),
        editAspectOverride: body.editAspectOverride === true, cfg: body.cfg, negativePrompt: body.negativePrompt });
    }
    if (mode === 'edit' && body.editEngine === 'krea2ref') {
      // Krea 2 Edit keeps one or two references recognisable with the Identity Edit LoRA.
      if (body.maskImageName || regions.length || active(body.maskInfluence) || active(body.maskExpand)
        || (body.imageGuideMode && body.imageGuideMode !== 'image') || active(body.depthStrength)) unsupported('Krea 2 Edit works on the whole image. Masks, regions, depth and negative prompts use Krea 2.');
      if (body.editOutpaint) unsupported('Expand uses Krea 2 in the built-in engine. Choose Krea 2 to expand this image.');
      if (refs.length > 2) unsupported('Krea 2 Edit uses up to two reference images.');
      return normalize({ ...common, steps: boundedSteps(10, 8, 12), engine: 'krea2', identityEdit: true, refBoost: body.krea2RefBoost,
        cfg: Math.max(1, Math.min(5, Number(body.cfg) || 1)), refImages: refs, enhance: false,
        ...(body.editAspectOverride ? {} : { width: undefined, height: undefined }) });
    }
    if (active(body.qwenAngle) && !(mode === 'edit' && ['klein9', 'klein4'].includes(body.editEngine))) unsupported('Camera angles are available with Klein in the built-in engine.');
    if (mode === 'edit' && ['klein9', 'klein4'].includes(body.editEngine)) {
      // FLUX.2 Klein editing: up to three references, four steps.
      if (regions.length || (body.imageGuideMode && body.imageGuideMode !== 'image') || active(body.depthStrength)) unsupported('Klein edits an image, a painted area or an expanded canvas in the built-in engine. Regions use Krea 2.');
      if (refs.length > 3) unsupported('Klein uses up to three reference images.');
      if (body.editOutpaint && (refs.length !== 1 || body.maskImageName)) unsupported('Expand needs one source image and no painted mask.');
      // The angle tool rewrites the prompt for Klein, as it does with ComfyUI.
      const angle = normalizeEditAngle(body.qwenAngle);
      if (body.qwenAngle && !angle) unsupported('Choose a valid camera angle.');
      if (body.editOutpaint) return normalize({ prompt: String(body.prompt || '').trim() || 'Extend the surrounding scene naturally.', seed: body.seed, loras: common.loras, engine: 'klein', variant: body.editEngine, refImages: refs,
        width: body.width, height: body.height, outpaint: { position: body.editOutpaintPosition, offsetX: body.editOutpaintOffsetX, offsetY: body.editOutpaintOffsetY,
          scale: body.editOutpaintScale, feather: body.editOutpaintFeather, preserve: body.composite === true },
        ...(common.imageFinishing ? { imageFinishing: common.imageFinishing } : {}) });
      return normalize({ prompt: angle ? editAnglePrompt(body.editEngine, angle, body.prompt) : body.prompt, seed: body.seed, loras: common.loras, engine: 'klein', variant: body.editEngine, refImages: refs,
        ...(body.editAspectOverride && !body.maskImageName ? { width: body.width, height: body.height } : {}),
        ...(body.maskImageName ? { maskImageName: body.maskImageName, maskExpand: body.maskExpand, denoise: Number(body.maskInfluence ?? 78) / 100 } : {}),
        ...(common.imageFinishing ? { imageFinishing: common.imageFinishing } : {}) });
    }
    if (mode === 'edit' && body.editEngine === 'krea2remix') {
      // Krea 2 Remix lets up to four references steer a fresh image.
      if (body.maskImageName || regions.length || active(body.maskInfluence) || active(body.maskExpand) || body.editOutpaint
        || (body.imageGuideMode && body.imageGuideMode !== 'image') || active(body.depthStrength)) unsupported('Krea 2 Remix works on the whole image. Masks, Expand, regions, depth and negative prompts use Krea 2.');
      if (refs.length > 4) unsupported('Krea 2 Remix uses up to four reference images.');
      return normalize({ ...common, steps: boundedSteps(8, 4, 12), engine: 'krea2', remix: true, refImages: refs, enhance: false,
        ...(body.editAspectOverride ? {} : { width: undefined, height: undefined }) });
    }
    if (body.maskImageName && mode !== 'edit') unsupported('Masks require image edit mode.');
    if (body.editOutpaint && (mode !== 'edit' || refs.length !== 1)) unsupported('Expand needs one source image in Edit.');
    const outpaint = body.editOutpaint ? { outpaint: { position: body.editOutpaintPosition, offsetX: body.editOutpaintOffsetX, offsetY: body.editOutpaintOffsetY,
      scale: body.editOutpaintScale, feather: body.editOutpaintFeather, preserve: body.composite === true } } : {};
    if (body.editOutpaint) common.prompt = String(body.prompt || '').trim() || 'Extend the surrounding scene naturally.';
    const mask = body.maskImageName ? { maskImageName: body.maskImageName, maskExpand: body.maskExpand } : {};
    if (mode === 'edit' && body.editEngine === 'qwen') return normalize({ ...common,
      ...(body.editAspectOverride || body.editOutpaint ? {} : { width: undefined, height: undefined }), engine: 'qwen', quality: body.qwenQuality || 'fast',
      cfg: body.cfg, negativePrompt: body.negativePrompt, refImages: refs,
      ...(body.maskImageName ? { denoise: Number(body.maskInfluence ?? 78) / 100 } : {}), ...mask, ...outpaint, ...(body.editOutpaint ? { denoise: 1 } : {}) });
    const loras = common.loras;
    if (body.krea2Turbo === false && body.krea2RawTurboLora?.on) {
      for (const lora of nativeLoras([body.krea2RawTurboLora], library)) if (!loras.some((entry) => entry.id === lora.id)) loras.push(lora);
    }
    return normalize({ ...common, engine: 'krea2', turbo: body.krea2Turbo ?? true, cfg: body.cfg, negativePrompt: body.negativePrompt, ...(regions.length ? { regions } : {}),
      ...(body.imageGuideMode === 'depth' ? { imageGuideMode: 'depth', depthStrength: body.depthStrength } : {}),
      ...(body.imageGuideMode === 'style' ? { imageGuideMode: 'style', styleStrength: body.styleStrength ?? 1, enhance: false } : {}),
      denoise: ['depth', 'style'].includes(body.imageGuideMode) ? 1 : body.maskImageName ? Number(body.maskInfluence ?? 78) / 100 : body.denoise, refImages: refs, ...mask, ...outpaint, ...(body.editOutpaint ? { denoise: 1 } : {}) });
  }
  if (route === '/api/animate') {
    // Camera moves are written into the prompt for the engines that follow them. H3 and SCAIL take
    // their motion from references and driving video, so the chips are ignored there.
    if (['ltx25', 'eros', 'wan'].includes(body.engine)) {
      const cameraMotions = normalizeCameraMotions(body.cameraMotions);
      if (cameraMotions.length) common.prompt = ensureCameraMotionPrompt(String(body.prompt || '').trim(), cameraMotions);
    }
    const faceId = body.engine === 'ltx_faceid' || (body.engine === 'ltx' && active(body.faceImageName));
    if (active(body.faceImageName) && !faceId) unsupported('Face ID requires the Face ID engine.');
    if (faceId) {
      if (!body.faceImageName || active(body.imageName) || active(body.endImageName) || sourceItem || active(body.motionFreedom) || body.fast === false
        || active(body.enhance) || active(body.autoMotionPrompt) || (body.h3References && Object.values(body.h3References).some(active))) unsupported('Face ID uses one face and optional audio, without first/last frames, Enhance or refinement.');
      const seconds = Number(body.seconds ?? 5);
      if (body.frames === undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 481 / 24)) unsupported('Choose a Face ID duration of up to 20 seconds.');
      return normalize({ ...common, engine: 'ltx_faceid', width: body.width ?? 1024, height: body.height ?? 1024,
        frames: body.frames ?? Math.max(25, Math.round(seconds * 24 / 8) * 8 + 1), fps: 24, cfg: body.cfg,
        negativePrompt: body.negativePrompt, refImages: [body.faceImageName], ...(body.audioName ? { audioName: body.audioName } : {}) });
    }
    if (body.engine === 'scail') {
      if (active(body.audioName) || active(body.endImageName) || (body.h3References && Object.values(body.h3References).some(active))) unsupported('SCAIL Direct uses one reference image and one driving video.');
      if ((body.scailMode ?? 'direct') !== 'direct') unsupported('Native SCAIL supports Direct mode. Chunked and Infinity modes are unavailable.');
      // The original form serializes these hidden chunk controls in Direct mode.
      // They cannot enable tracking variants without a supported mode.
      if (body.scailStableTracking !== undefined && typeof body.scailStableTracking !== 'boolean') unsupported('Choose a supported SCAIL tracking setting.');
      if (body.scailChunkFrames !== undefined && ![41, 61, 81].includes(body.scailChunkFrames)) unsupported('Choose a supported SCAIL chunk size.');
      if (body.scailChunkOverlap !== undefined && ![5, 9, 13, 17].includes(body.scailChunkOverlap)) unsupported('Choose a supported SCAIL overlap.');
      const refs = [body.imageName || (sourceItem ? galleryInputName(sourceItem.id) : '')].filter(Boolean);
      const fps = body.scailFps ?? 16, seconds = Number(body.seconds ?? 5);
      if (body.frames === undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 241 / Number(fps))) unsupported('Choose a SCAIL Direct duration of up to 241 frames.');
      let width = Number(body.width || sourceItem?.width || 768), height = Number(body.height || sourceItem?.height || 768);
      if (!body.width && !body.height) {
        const scale = Math.min(1, Math.sqrt(1048576 / (width * height)));
        width = Math.max(256, Math.floor(width * scale / 32) * 32);
        height = Math.max(256, Math.floor(height * scale / 32) * 32);
      }
      const selectedSeconds = body.driveDurSeconds === undefined ? seconds : Math.min(seconds, Number(body.driveDurSeconds));
      // A 5-second, 16 fps driving clip has 80 frames, not the legacy graph's
      // 81. Fit the 4n+1 lattice within the actual selection so we never ask the
      // native decoder to invent a frame beyond the end of the driving clip.
      const frameBudget = Math.floor(selectedSeconds * Number(fps) + 1e-7);
      const frames = Math.floor((frameBudget - 1) / 4) * 4 + 1;
      return normalize({ ...common, engine: 'scail', scailMode: 'direct', width, height, fps, cfg: body.cfg,
        frames: body.frames ?? frames, negativePrompt: body.negativePrompt, refImages: refs,
        driveVideoName: body.driveVideoName, driveStartSeconds: body.driveStartSeconds, driveDurSeconds: body.driveDurSeconds, driveAudio: body.driveHasAudio });
    }
    if (body.engine === 'eros') {
      if (active(body.negativePrompt)) unsupported('10Eros uses its fixed zero-negative guidance.');
      if (body.h3References && Object.values(body.h3References).some(active)) unsupported('10Eros supports first/last images and one audio input.');
      const refs = [body.imageName || (sourceItem ? galleryInputName(sourceItem.id) : ''), body.endImageName].filter(Boolean);
      if (!body.imageName && !sourceItem) unsupported('Add a first image for 10Eros.');
      const seconds = Number(body.seconds ?? 5);
      if (body.frames === undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 481 / 24)) unsupported('Choose a 10Eros duration of up to 20 seconds.');
      const sourceWidth = Number(body.width || sourceItem?.width || 1280), sourceHeight = Number(body.height || sourceItem?.height || 768);
      const scale = body.width && body.height ? 1 : Math.min(1, 1280 / Math.max(sourceWidth, sourceHeight));
      return normalize({ ...common, engine: 'eros', width: Math.max(256, Math.round(sourceWidth * scale / 64) * 64),
        height: Math.max(256, Math.round(sourceHeight * scale / 64) * 64), steps: body.steps ?? 12,
        frames: body.frames ?? Math.max(25, Math.round(seconds * 24 / 8) * 8 + 1), sigmaPreset: body.sigmaPreset || 'dmd',
        refImages: refs, audioName: body.audioName });
    }
    if (body.engine === 'ltx25') {
      if (body.h3References && Object.values(body.h3References).some(active)) unsupported('LTX 2.5 supports first/last images and one audio input.');
      if (body.endImageName && !body.imageName && !sourceItem) unsupported('Add the first frame before the last frame.');
      const seconds = Number(body.seconds ?? 5);
      if (body.frames === undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 481 / 24)) unsupported('Choose an LTX 2.5 duration of up to 20 seconds.');
      const refs = [body.imageName || (sourceItem ? galleryInputName(sourceItem.id) : ''), body.endImageName].filter(Boolean);
      const sourceWidth = Number(body.width || sourceItem?.width || 1280), sourceHeight = Number(body.height || sourceItem?.height || 768);
      const scale = body.width && body.height ? 1 : Math.min(1, 1280 / Math.max(sourceWidth, sourceHeight));
      const width = Math.max(256, Math.round(sourceWidth * scale / 64) * 64), height = Math.max(256, Math.round(sourceHeight * scale / 64) * 64);
      const quality = body.fast === false ? 'quality' : 'fast';
      return normalize({ ...common, engine: 'ltx25', quality, width, height, steps: body.steps ?? (quality === 'quality' ? 33 : 11),
        frames: body.frames ?? ltx25FramesForSeconds(seconds), negativePrompt: body.negativePrompt ?? LTX25_NEGATIVE,
        refImages: refs, audioName: body.audioName });
    }
    if (body.engine === 'wan') {
      if (active(body.audioName) || active(body.endImageName) || (body.h3References && Object.values(body.h3References).some(active))) unsupported('Wan supports a first image or a text prompt without additional media.');
      const refs = [body.imageName || (sourceItem ? galleryInputName(sourceItem.id) : '')].filter(Boolean);
      const seconds = Number(body.seconds ?? 5);
      if (body.frames === undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 241 / 16)) unsupported('Choose a Wan duration of up to 15 seconds.');
      const width = Math.max(256, Math.round(Number(body.width || sourceItem?.width || 768) / 16) * 16);
      const height = Math.max(256, Math.round(Number(body.height || sourceItem?.height || 768) / 16) * 16);
      return normalize({ ...common, engine: 'wan', quality: body.fast === false ? 'quality' : 'fast', mode: refs.length ? 'i2v' : 't2v',
        width, height, cfg: body.cfg, frames: body.frames ?? Math.max(5, Math.round(seconds * 16 / 4) * 4 + 1), negativePrompt: body.negativePrompt, refImages: refs });
    }
    if (body.engine !== 'h3') unsupported('Choose MiniMax H3 in the native video workspace.');
    if (active(body.audioName)) unsupported('Use H3 reference mode to add audio clips.');
    if (active(body.negativePrompt)) unsupported('The native H3 workflow does not use a negative prompt.');
    const mode = body.h3Mode || 'frames';
    if (!['frames', 'reference'].includes(mode)) unsupported('Choose first/last frames or reference mode for H3.');
    const references = body.h3References || {};
    if (typeof references !== 'object' || Array.isArray(references)
      || ['images', 'videos', 'audios'].some((key) => references[key] !== undefined && !Array.isArray(references[key]))) unsupported('Choose supported H3 references.');
    for (const key of Object.keys(references)) if (!['images', 'videos', 'audios'].includes(key)) unsupported('Choose supported H3 references.');
    if (mode !== 'reference' && Object.values(references).some(active)) unsupported('Use reference mode for image, video, and audio references.');
    const clips = (kind) => (references[kind] || []).map((entry) => ({ name: typeof entry === 'string' ? entry : entry?.name,
      trimStart: typeof entry === 'object' ? entry?.trimStart : undefined, trimEnd: typeof entry === 'object' ? entry?.trimEnd : undefined }));
    const refs = mode === 'reference' ? (references.images || []).map((entry) => typeof entry === 'string' ? entry : entry?.name)
      : [body.imageName || (sourceItem ? galleryInputName(sourceItem.id) : ''), body.endImageName].filter(Boolean);
    if (mode === 'frames' && body.endImageName && !body.imageName && !sourceItem) unsupported('Add the first frame before the last frame.');
    let width = body.width || sourceItem?.width || 768, height = body.height || sourceItem?.height || 768;
    if (body.h3AspectRatio !== undefined || body.h3ResolutionSize !== undefined) {
      const ratio = Number(body.h3AspectRatio || width / height), size = Number(body.h3ResolutionSize || 1);
      if (!Number.isFinite(ratio) || ratio < 0.25 || ratio > 4 || !Number.isFinite(size) || size <= 0 || size > 3) unsupported('Choose a supported H3 resolution.');
      ({ W: width, H: height } = h3Dimensions(ratio, 1, size));
    }
    if (body.h3Turbo) {
      const file = selectedFile(library, mode === 'reference' ? 'h3ReferenceTurboLora' : 'h3TurboLora');
      const fixed = h3TurboFixedCanvas({ h3TurboLora: file?.name, h3RefTurboLora: file?.name }, mode);
      if (fixed) ({ width, height } = fixed);
    }
    const seconds = Number(body.seconds ?? 5);
    if (body.frames === undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds > h3FramesForSeconds(15) / 24)) unsupported('Choose an H3 duration of up to 15 seconds.');
    const params = normalize({ ...common, engine: 'h3', width, height, mode, turbo: body.h3Turbo ?? false, turboStrength: body.h3TurboStrength, frames: body.frames ?? h3FramesForSeconds(seconds),
      refImages: refs, refVideos: clips('videos'), refAudios: clips('audios'), refImageSize: body.h3RefImageSize || 'match' });
    if (body.steps === undefined || body.steps === '') delete params.steps; // The selected Turbo preset supplies its own default.
    return params;
  }
  const method = body.method || body.engine || 'seedvr2';
  if (!['seedvr2', 'neural', 'lanczos'].includes(method)) unsupported('Choose SeedVR2, Neural or Lanczos.');
  if (body.upscaleMode && !['scale', 'resolution'].includes(body.upscaleMode)) unsupported('Choose a target resolution or an upscale multiplier.');
  if (body.upscaleMode === 'resolution' && (!Number.isSafeInteger(body.resolution) || body.resolution < 256 || body.resolution > 8192)) unsupported('Choose a whole target resolution between 256 and 8192 pixels.');
  if (active(body.noise) || active(body.preScale) || (body.profile && body.profile !== 'faithful') || active(body.prompt)) unsupported('Native upscaling currently preserves the source without prompt, noise, or profile adjustments.');
  if (!sourceItem) unsupported('Choose a gallery image to upscale.');
  return normalize({ engine: 'upscale', method, ...(body.upscaleMode === 'resolution' ? { targetShortEdge: body.resolution } : { scale: body.scaleFactor ?? body.scale ?? 2 }),
    seed: body.seed, refImages: [galleryInputName(sourceItem.id)] });
}

function nativeMetadata(snapshot, app, loraThumbs = {}) {
  const library = snapshot.library, fileStatus = (role) => {
    const file = selectedFile(library, role); return { ok: !!file, name: file?.name || '' };
  };
  const loraFiles = (library?.files || []).filter((file) => file.roles.includes('lora'));
  const features = Object.fromEntries(Object.keys(DEFAULT_FEATURES).map((key) => [key, false]));
  Object.assign(features, { 'image.krea2': true, 'image.qwen21': true, 'edit.krea2': true, 'edit.qwen': true, 'edit.qwen21': true, 'video.h3': true, 'video.h3R2V': true, 'video.ltx25': true, 'video.eros': true, 'video.wan': true, 'video.scail': true, 'upscale.seedvr2': true, 'create.smart': true, 'edit.krea2remix': true });
  // Krea 2 Edit needs the Identity Edit LoRA in the model library.
  // These editors stay listed so their missing models can be reviewed in Models and storage.
  Object.assign(features, { 'edit.krea2ref': true, 'edit.klein9': true, 'edit.klein4': true });
  features['video.ltxFaceId'] = snapshot.capabilities?.faceIdentity === true;
  return { ok: true, connected: true, backend: 'native', app, native: snapshot, features,
    loras: loraFiles.map((file) => file.id),
    lorasInfo: Object.fromEntries(loraFiles.map((file) => [file.id, { name: file.name, displayName: file.name, category: /h3|minimax/i.test(file.name) ? 'h3' : /krea/i.test(file.name) ? 'krea2' : /qwen(?:[ _-]?image)?[ _-]?2[._-]?1/i.test(file.name) ? 'qwen21' : /qwen/i.test(file.name) ? 'qwen' : /ltx/i.test(file.name) ? 'ltx' : /wan/i.test(file.name) ? 'wan' : 'unknown' }])),
    loraThumbs, missing: {}, models: {
      krea2: { unet: fileStatus('krea2Diffusion'), raw: fileStatus('krea2RawDiffusion'), clip: fileStatus('krea2TextEncoder'), vae: fileStatus('krea2Vae'), turboLora: fileStatus('krea2TurboLora'), clipType: { ok: true } },
      qwen: { unet: fileStatus('qwenDiffusion'), clip: fileStatus('qwenTextEncoder'), vae: fileStatus('qwenVae'), lora: fileStatus('qwenLightningLora') },
      qwen21: { unet: fileStatus('qwen21Diffusion'), clip: fileStatus('qwen21TextEncoder'), vae: fileStatus('qwen21Vae') },
      ltxFaceId: { checkpoint: fileStatus('ltxFaceIdCheckpoint'), textEncoder: fileStatus('ltxFaceIdTextEncoder'), distilledLora: fileStatus('ltxFaceIdDistilledLora'), faceLora: fileStatus('ltxFaceIdLora'), gemmaLora: fileStatus('ltxFaceIdGemmaLora') },
      ltx25: { model: fileStatus('ltx25Diffusion'), clip: fileStatus('ltx25TextEncoder'), vae: fileStatus('ltx25VideoVae'), audioVae: fileStatus('ltx25AudioVae'), upscaler: fileStatus('ltx25Upscaler') },
      ltx25Alpha: { model: fileStatus('ltx25AlphaDiffusion'), clip: fileStatus('ltx25AlphaTextEncoder'), alphaLora: fileStatus('ltx25AlphaLora') },
      ltx25AlphaInt8: { model: fileStatus('ltx25AlphaInt8Diffusion'), clip: fileStatus('ltx25AlphaInt8TextEncoder'), alphaLora: fileStatus('ltx25AlphaLora') },
      ltx25Quality: { model: fileStatus('ltx25QualityDiffusion'), clip: fileStatus('ltx25QualityTextEncoder'), lora: fileStatus('ltx25DistilledLora') },
      eros: { checkpoint: fileStatus('erosCheckpoint'), textEncoder: fileStatus('erosTextEncoder'), lora: fileStatus('erosDmdLora'), upscaler: fileStatus('erosUpscaler') },
      wan: { high: fileStatus('wanI2vHigh'), low: fileStatus('wanI2vLow'), clip: fileStatus('wanTextEncoder'), vae: fileStatus('wanVae'), highLora: fileStatus('wanI2vHighLora'), lowLora: fileStatus('wanI2vLowLora') },
      scail: { unet: fileStatus('scailDiffusion'), textEncoder: fileStatus('wanTextEncoder'), vae: fileStatus('wanVae'), sam: fileStatus('scailSam'), clipVision: fileStatus('scailClipVision'), lightx: fileStatus('scailLightxLora') },
      h3Turbo: { lora: fileStatus('h3TurboLora') }, h3RefTurbo: { lora: fileStatus('h3ReferenceTurboLora') },
      seedvr2: { model: fileStatus('seedvr2Model'), vae: fileStatus('upscaleVae') },
    }, krea2: { modelVariant: 'native', rawUnet: fileStatus('krea2RawDiffusion').name, turboLora: fileStatus('krea2TurboLora').name },
    qwen21: { supported: true, maxReferenceImages: 10, license: 'qwen-research', licenseUrl: 'https://huggingface.co/Qwen/Qwen-Image-2.1/blob/main/LICENSE' },
    minimaxH3: { supported: true, nativeAudioSampling: true, lora: { frames: { supported: true }, reference: { supported: true } }, turbo: { frames: { supported: true }, reference: { supported: true } } },
    dependencies: { canInstall: false, components: [], missingComponents: [], diagnostics: { components: [] }, install: { state: 'idle' } },
    capabilities: { video: { ltx_faceid: { supported: snapshot.capabilities?.faceIdentity === true }, h3: { supported: true }, ltx25: { supported: true }, eros: { supported: true }, wan: { supported: true }, scail: { supported: true, modes: ['direct'], maxFrames: 241, fps: [16, 24] } } }, queue: snapshot.jobs?.length || 0 };
}

function nativeQueue(snapshot, contexts = new Map(), history = [], now = Date.now()) {
  const rows = (snapshot.jobs || []).map((job) => {
    const context = contexts.get(job.id), queuedAt = job.queuedAt ?? context?.queuedAt ?? now;
    const startedAt = job.startedAt ?? null;
    return { jobId: job.id, kind: ['h3', 'ltx25', 'ltx_faceid', 'eros', 'wan', 'scail', 'video_upscale', 'ltx25_alpha', 'video_alpha_export', 'video_composite', 'video_interpolate'].includes(job.engine) ? 'video' : job.engine === 'upscale' ? 'upscale' : 'image',
      label: job.phase === 'cancelling' ? 'Cancel requested…' : context?.label || ({ ltx_faceid: 'LTX Face ID', h3: 'MiniMax H3', ltx25_alpha: 'Alpha matte', ltx25: 'LTX 2.5', eros: '10Eros', wan: 'Wan 2.2', scail: 'SCAIL 2', qwen21: 'Qwen Image 2.1', qwen: 'Qwen Edit', krea2: 'Krea2', upscale: 'Image upscale', smart_mask: 'Smart Select', depth_preview: 'Depth preview', video_composite: 'Video comparison', video_interpolate: 'Smooth motion' }[job.engine] || 'Generation'),
      owned: true, cancellable: job.phase !== 'cancelling', reorderable: false, recoverableGeneration: !['upscale', 'image_composite', 'video_composite', 'video_interpolate', 'smart_mask', 'depth_preview'].includes(job.engine),
      itemId: context?.itemId || null, thumbnail: context?.thumbnail || null, queuedAt, startedAt,
      elapsedMs: job.elapsedMs ?? (startedAt === null ? 0 : Math.max(0, now - startedAt)), queueMs: job.queueMs ?? Math.max(0, (startedAt ?? now) - queuedAt),
      estimatedDurationMs: job.estimatedDurationMs, remainingMs: job.remainingMs, stageRemainingMs: job.stageRemainingMs,
      estimateSamples: job.estimateSamples, estimateSource: job.estimateSource, estimateScope: job.estimateScope,
      phase: job.phase, progress: job.progress };
  });
  const downloads = snapshot.downloads?.busy ? [{ id: 'native-models', label: snapshot.downloads.progress?.name || 'Model setup', message: snapshot.downloads.phase, canCancel: snapshot.owner === true,
    downloaded: (snapshot.downloads.progress?.completedBytes || 0) + (snapshot.downloads.progress?.downloadedBytes || 0), downloadTotal: snapshot.downloads.progress?.totalBytes || 0 }] : [];
  return { ok: true, backend: 'native', native: snapshot, preparing: [], running: rows.filter((row) => !['queued', 'preparing'].includes(row.phase)), pending: rows.filter((row) => ['queued', 'preparing'].includes(row.phase)),
    upcoming: [], finalizing: [], downloads, history, health: { state: snapshot.worker?.busy ? 'active' : 'idle', message: snapshot.worker?.error || 'Native engine', gpu: {} } };
}

function nativeProgressEvent(data) {
  const isSampling = data.engine !== 'video_upscale' && ['sampling', 'generating', 'refining', 'generating-high', 'generating-low', 'generating-alpha'].includes(data.stage);
  const labels = { 'loading-depth-model': 'Loading depth model…', 'estimating-depth': 'Reading image depth…', 'encoding-depth': 'Applying depth guidance…', 'inspecting-video': 'Checking source video…', 'loading-vae': 'Loading video encoder…', 'encoding-video': 'Encoding source video…', loading: 'Loading models…', loading_models: 'Loading models…', 'loading-diffusion': 'Loading generation model…',
    'loading-tracker': 'Loading motion tracker…', 'tracking-reference': 'Finding the reference subject…', 'tracking-motion': 'Tracking driving motion…', 'loading-vision-encoder': 'Loading image encoder…', 'encoding-motion': 'Encoding driving motion…',
    'loading-rtx': 'Loading NVIDIA RTX…', 'upscaling-rtx': 'Upscaling frames…', 'exporting-alpha': 'Exporting transparent video…',
    'verifying-alpha': 'Checking exported transparency…', 'retrying-alpha-quality': 'Improving transparency quality…',
    'loading-images': 'Reading comparison images…', 'compositing-images': 'Building image comparison…',
    'interpolating': 'Smoothing motion…', 'interpolating-video': 'Smoothing motion…', 'loading-rife': 'Loading RIFE…', 'compositing-video': 'Building video comparison…',
    'verifying-video': 'Checking video…', 'preserving-audio': 'Keeping soundtrack…',
    'loading-text-encoder': 'Loading text encoder…', 'loading-lora': 'Loading LoRA…', 'enhancing-prompt': 'Enhancing prompt…',
    'loading-regional-lora': 'Loading region LoRAs…', 'encoding-region-reference': 'Encoding region references…',
    'encoding-prompt': 'Encoding prompt…', 'encoding-image': 'Encoding image…', 'upscaling-latent': 'Upsampling video…',
    'loading-alpha-lora': 'Loading Alpha Gen…', 'encoding-source-video': 'Encoding source video…', 'generating-alpha': 'Generating alpha matte…', 'decoding-alpha': 'Decoding alpha matte…',
    'decoding-video': 'Decoding video…', 'decoding-audio': 'Decoding audio…', 'restoring-video': 'Restoring video…',
    'loading-seedvr2': 'Loading SeedVR2…', 'encoding-seedvr2': 'Encoding for restoration…', 'restoring-seedvr2': 'Restoring detail…',
    'decoding-seedvr2': 'Decoding restored detail…', encoding: 'Encoding…', decoding: 'Decoding…', saving: 'Saving…', sampling: 'Generating…',
    generating: 'Generating…', refining: 'Refining video…', 'generating-high': 'Generating motion…', 'generating-low': 'Refining detail…' };
  const section = Number.isInteger(data.segment) && Number.isInteger(data.segments) && data.segments > 1
    && data.segments <= 5 && data.segment > 0 && data.segment <= data.segments ? ` · section ${data.segment} of ${data.segments}` : '';
  const text = (data.finishingStage ? (data.finishingStage === 'interpolate' ? 'Smooth · ' : data.finishingStage === 'alpha' ? 'Alpha matte · ' : data.finishingStage === 'image-upscale' ? 'Image upscale · ' : 'RTX upscale · ') : '')
    + (labels[data.stage] || String(data.stage || 'Working').replace(/[-_]/g, ' ') + '…') + section;
  const progressUnit = ['loading-images', 'compositing-images'].includes(data.stage) ? 'images' : ['loading-regional-lora', 'encoding-region-reference'].includes(data.stage) ? 'regions' : data.engine === 'video_upscale' || ['tracking-motion', 'tracking-reference', 'restoring-video', 'upscaling-rtx', 'exporting-alpha', 'verifying-alpha', 'verifying-video', 'compositing-video', 'interpolating', 'interpolating-video'].includes(data.stage) ? 'frames'
    : data.stage === 'enhancing-prompt' ? 'tokens' : isSampling ? 'steps' : undefined;
  if (data.totalSteps > 0 && Number.isFinite(Number(data.step))) return ['progress', { ...data, text, progressUnit,
    value: Number(data.step), max: Number(data.totalSteps), nodeId: data.stage || 'native', isSampling }];
  return ['status', { ...data, text, progressUnit, isSampling }];
}

function mergeNativeGalleryResult(item, original, context) {
  if (item.nativeParams?.engine === 'krea2' && item.nativeParams.imageGuideMode === 'depth') {
    item.imageGuideMode = 'depth'; item.depthStrength = item.nativeParams.depthStrength;
  }
  if (item.mode === 'video' && item.nativeParams?.engine === 'video_alpha_export') {
    for (const video of item.videos || []) video.info = {
      ...(context?.originalVideoInfo || {}), ...video.info, engine: context?.originalVideoInfo?.engine || 'native',
      processed: 'alpha-export', alphaMatte: false, transparent: true, parentVideoId: context?.videoId,
      alphaMatteId: context?.alphaMatteId, sourceVideoId: context?.sourceVideoId, nativeParams: item.nativeParams,
    };
    if (context?.kind === 'export' && original) {
      original.downloads = [...(original.downloads || []), ...(item.videos || []).map((entry) => ({ ...entry, previewFile: item.file }))];
      return original;
    }
  }
  if (item.mode === 'video' && item.nativeParams?.engine === 'ltx25_alpha') {
    for (const video of item.videos || []) video.info = {
      ...(context?.originalVideoInfo || {}), ...video.info,
      engine: 'ltx25', processed: 'alpha', alphaMatte: true, parentVideoId: context?.videoId,
      sourceEngine: context?.originalVideoInfo?.engine, sourceSeed: context?.originalVideoInfo?.seed,
      nativeParams: item.nativeParams, hasAudio: false, preservedAudio: false,
      prompt: context?.originalVideoInfo?.prompt || context?.originalVideoInfo?.motionPrompt || original?.prompt,
    };
  }
  if (item.mode === 'video' && item.nativeParams?.engine === 'video_interpolate') {
    for (const video of item.videos || []) video.info = {
      ...(context?.originalVideoInfo || {}), ...video.info,
      engine: context?.originalVideoInfo?.engine || 'native', processed: 'interpolate', smooth: item.nativeParams.multiplier,
      exactFrameCount: true, parentVideoId: context?.videoId, nativeParams: item.nativeParams,
      generationParams: video.info.generationParams || context?.originalVideoInfo?.generationParams || context?.originalVideoInfo?.nativeParams,
      sourceFrames: video.info.sourceFrames ?? context?.originalVideoInfo?.frames, sourceFps: video.info.sourceFps ?? context?.originalVideoInfo?.fps,
      prompt: context?.originalVideoInfo?.prompt || context?.originalVideoInfo?.motionPrompt || original?.prompt,
      preservedAudio: video.info.hasAudio === true,
    };
  }
  if (item.mode === 'video' && item.nativeParams?.engine === 'video_upscale') {
    for (const video of item.videos || []) video.info = {
      ...(context?.originalVideoInfo || {}), ...video.info,
      engine: context?.originalVideoInfo?.engine || 'native', processed: 'upscale', upscaleEngine: item.nativeParams.method || 'seedvr2',
      upscaleScale: item.nativeParams.scale, parentVideoId: context?.videoId, nativeParams: item.nativeParams,
      prompt: context?.originalVideoInfo?.prompt || context?.originalVideoInfo?.motionPrompt || original?.prompt,
      seed: context?.originalVideoInfo?.seed, upscaleSeed: item.nativeParams.seed,
      preservedAudio: video.info.hasAudio === true,
    };
  }
  if (item.mode === 'video' && ['ltx25', 'ltx_faceid', 'eros', 'wan', 'scail'].includes(item.nativeParams?.engine)) {
    const params = item.nativeParams, refs = params.refImages || [];
    for (const video of item.videos || []) Object.assign(video.info, {
      nativeParams: params, motionPrompt: params.prompt, negativePrompt: params.negativePrompt,
      seconds: Number(video.info.frames) / Number(video.info.fps), fast: params.quality !== 'quality', enhance: params.enhance === true, autoMotionPrompt: params.autoMotionPrompt === true, fourK: false, smooth: params.videoFinishing?.interpolate || 1, exactFrameCount: true,
      t2v: !refs.length, imageName: refs[0], endImageName: refs[1], audioName: params.audioName,
      ...(params.engine === 'ltx_faceid' ? { faceId: true, faceImageName: refs[0], t2v: true, imageName: undefined, endImageName: undefined } : {}),
      ...(params.engine === 'eros' ? { sigmaPreset: params.sigmaPreset } : {}),
      ...(params.engine === 'scail' ? { scailMode: 'direct', scailFps: params.fps, motionVideo: true, driveVideoName: params.driveVideoName,
        driveHasAudio: params.driveAudio, drivenAudio: video.info.hasAudio === true, driveStartSeconds: params.driveStartSeconds,
        driveDurSeconds: params.driveDurSeconds ?? Number(video.info.frames) / Number(video.info.fps) } : {}),
      loras: (params.loras || []).map((lora) => ({ name: lora.id, strength: lora.strength, on: true })),
    });
  }
  if (item.mode === 'video' && item.nativeParams?.engine === 'h3') {
    const params = item.nativeParams, refs = params.refImages || [], reference = params.mode === 'reference';
    for (const video of item.videos || []) Object.assign(video.info, {
      nativeParams: params, motionPrompt: params.prompt, seconds: Number(video.info.frames) / Number(video.info.fps),
      h3Mode: params.mode, h3Turbo: params.turbo, h3TurboStrength: params.turboStrength ?? 1, h3MatchSource: false, h3MatchReferenceVideo: false,
      enhance: params.enhance === true, autoMotionPrompt: params.autoMotionPrompt === true, fourK: false, smooth: params.videoFinishing?.interpolate || 1, exactFrameCount: true, t2v: !(refs.length || params.refVideos?.length || params.refAudios?.length),
      imageName: !reference ? refs[0] : undefined, endImageName: !reference ? refs[1] : undefined,
      h3References: reference ? { images: refs.map((name) => ({ name })), videos: params.refVideos || [], audios: params.refAudios || [] } : undefined,
      h3RefImageSize: params.refImageSize || 'match',
      loras: (params.loras || []).map((lora) => ({ name: lora.id, strength: lora.strength, on: true })),
    });
  }
  if (!context?.itemId || !original) return item;
  if (context.kind === 'video') { original.videos = [...(original.videos || []), ...(item.videos || [])]; return original; }
  if (context.kind === 'upscale') {
    original.upscaled = item.file; original.upscaledWidth = item.width; original.upscaledHeight = item.height;
    original.upscaleEngine = item.upscaleEngine; original.upscaleMethod = item.upscaleMethod; original.upscaleScale = item.scale;
    original.upscaleModelName = item.upscaleModelName;
    original.upscaleSeed = item.seed; original.upscaleNativeParams = item.nativeParams;
    original.upscaleDurationMs = item.durationMs; original.upscaleNativeTiming = item.nativeTiming; return original;
  }
  return item;
}

module.exports = { legacyRequest, nativeMetadata, nativeQueue, nativeProgressEvent, nativeLoras, galleryInputName, galleryInputId, galleryVideoInputName, galleryVideoInputIds, mergeNativeGalleryResult };
