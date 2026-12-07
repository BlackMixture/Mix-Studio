'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MODEL = require('../native-engine/model-manifest.json');
const { createSmartMask } = require('./native-smart-mask');
const { createDepthPreview } = require('./native-depth-preview');
const { createSmartPlanner } = require('./native-smart-planner');
const { validateRegions, reusableRegions } = require('./native-regions');
const { createTiming, createChainTiming, recordProgress, completeTiming, timingSnapshot, estimateTiming } = require('./native-timings');
const { ALPHA_MAX_FRAMES, ALPHA_MAX_SIDE, ALPHA_MAX_PIXELS, alphaModelMode, normalizeVideoFinishing, validateInterpolationGeometry, validateFinishingGeometry, alphaExportQuality, alphaGifSize } = require('./video-finishing');
const { normalizeImageFinishing, needsSourceDimensions, generationDimensions, validateImageFinishingGeometry } = require('./native-image-finishing');
function problem(message, code = 'native_request', status = 400) { return Object.assign(new Error(message), { code, status }); }
function alphaResultMetadata(result, mode) {
  const precision = result.alphaModelPrecision;
  const valid = (value) => ['bf16', 'fp16', 'fp32', 'int8'].includes(value);
  return { alphaModelMode: mode || 'configured',
    ...(precision && valid(precision.diffusion) && valid(precision.textEncoder)
      ? { alphaModelPrecision: { diffusion: precision.diffusion, textEncoder: precision.textEncoder } } : {}) };
}
function number(value, fallback, min, max, integer = false) {
  const n = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw problem(`Choose a ${integer ? 'whole ' : ''}number between ${min} and ${max}.`);
  return n;
}
function videoOutputMatches(expected, dimensions, result, scale = 1) {
  const actual = { ...dimensions, frames: result.frames, fps: result.fps };
  return ['width', 'height', 'frames', 'fps'].every((key) => {
    const requested = expected[key] ?? (key === 'fps' && expected.engine === 'h3' ? 24 : undefined);
    if (!Number.isFinite(requested) || requested <= 0) return true;
    const wanted = ['width', 'height'].includes(key) ? Math.round(requested * scale) : requested;
    return Number.isFinite(actual[key]) && (key === 'fps'
      ? Math.abs(actual[key] - wanted) <= Math.max(1, wanted) * 1e-8 : actual[key] === wanted);
  });
}
function referenceMedia(entries, kind) {
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || entries.length > 3) throw problem(`Choose up to three reference ${kind}.`);
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some((key) => !['name', 'trimStart', 'trimEnd'].includes(key))
      || typeof entry.name !== 'string' || !/^[\w.-]+$/.test(entry.name)) throw problem('Choose an uploaded reference clip.');
    const trimStart = number(entry.trimStart, 0, 0, 86400);
    const trimEnd = number(entry.trimEnd, trimStart + 15, 0, 86400);
    if (trimEnd <= trimStart || trimEnd - trimStart > 15) throw problem('Trim each reference clip to a positive duration of up to 15 seconds.');
    return { name: entry.name, trimStart, trimEnd };
  });
}
// A prompt is prepared before the job when a provider will rewrite it. Krea 2 text-to-image keeps its
// own in-worker Enhance when only the built-in encoder is available.
function promptPreparationNeeded(params, externalPromptAi, localPromptAi) {
  if (!params.enhance && !params.autoMotionPrompt) return false;
  if (externalPromptAi) return true;
  return localPromptAi === true && (params.autoMotionPrompt === true || !(params.engine === 'krea2' && !params.refImages?.length));
}
// localPromptAi: the built-in text encoder can enhance prompts and write Auto Motion prompts.
function generationRequest(body, { externalPromptAi = false, localPromptAi = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('A generation request is required.');
  const engine = body.engine || 'krea2';
  const common = ['engine', 'refImages', 'seed', 'enhance'];
  if (['h3', 'ltx25', 'eros', 'wan', 'scail'].includes(engine)) common.push('autoMotionPrompt', 'preparedMotionPrompt');
  if (['h3', 'ltx25', 'ltx_faceid', 'eros', 'wan', 'scail'].includes(engine)) common.push('videoFinishing');
  if (['krea2', 'qwen', 'klein4', 'qwen21'].includes(engine)) common.push('imageFinishing');
  const fields = { krea2: ['prompt', 'negativePrompt', 'width', 'height', 'steps', 'cfg', 'turbo', 'loras', 'denoise', 'maskImageName', 'maskExpand', 'outpaint', 'regions', 'regionSettings', 'imageGuideMode', 'depthStrength', 'styleStrength', 'identityEdit', 'refBoost', 'remix'],
    qwen: ['prompt', 'negativePrompt', 'width', 'height', 'steps', 'cfg', 'quality', 'loras', 'maskImageName', 'maskExpand', 'denoise', 'outpaint'],
    qwen21: ['prompt', 'negativePrompt', 'width', 'height', 'steps', 'cfg', 'loras', 'editAspectOverride', 'denoise'],
    h3: ['prompt', 'width', 'height', 'steps', 'frames', 'mode', 'turbo', 'turboStrength', 'loras', 'refVideos', 'refAudios', 'refImageSize'],
    ltx_faceid: ['prompt', 'negativePrompt', 'width', 'height', 'frames', 'fps', 'steps', 'cfg', 'loras', 'audioName'],
    ltx25: ['prompt', 'negativePrompt', 'width', 'height', 'frames', 'fps', 'steps', 'loras', 'audioName', 'quality'],
    eros: ['prompt', 'width', 'height', 'frames', 'fps', 'steps', 'loras', 'audioName', 'sigmaPreset', 'imgCompression'],
    wan: ['prompt', 'negativePrompt', 'width', 'height', 'frames', 'fps', 'steps', 'cfg', 'loras', 'mode', 'quality'],
    scail: ['prompt', 'negativePrompt', 'width', 'height', 'frames', 'fps', 'steps', 'cfg', 'loras', 'scailMode', 'driveVideoName', 'driveStartSeconds', 'driveDurSeconds', 'driveAudio'],
    ltx25_alpha: ['videoName', 'width', 'height', 'frames', 'fps', 'steps', 'alphaModelMode'],
    video_interpolate: ['videoName', 'multiplier', 'width', 'height', 'frames', 'fps'],
    video_upscale: ['videoName', 'method', 'scale', 'width', 'height', 'frames', 'fps'],
    video_alpha_export: ['videoName', 'matteName', 'format', 'quality', 'gifSize', 'width', 'height', 'frames', 'fps'],
    klein: ['prompt', 'negativePrompt', 'width', 'height', 'steps', 'cfg', 'loras', 'variant', 'denoise', 'maskImageName', 'maskExpand', 'outpaint'],
    upscale: ['method', 'scale', 'targetShortEdge'], klein4: ['prompt', 'width', 'height'] };
  if (!fields[engine]) throw problem('Choose Krea2, Qwen Edit, Qwen Image 2.1, H3, LTX 2.5, 10Eros, Wan 2.2, SCAIL 2, or an image upscaler.', 'native_unsupported');
  const allowed = new Set([...common, ...fields[engine]]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw problem(`This pipeline does not support ${key}.`, 'native_unsupported');
  const requestedSeed = body.seed === undefined && engine === 'ltx25_alpha' ? 1234 : body.seed;
  const seed = requestedSeed === undefined || requestedSeed === '' || Number(requestedSeed) === -1 ? crypto.randomInt(0, 2 ** 48 - 1) : number(requestedSeed, 0, 0, Number.MAX_SAFE_INTEGER, true);
  const refImages = body.refImages === undefined ? [] : body.refImages;
  const maxRefs = engine === 'klein' ? 3 : engine === 'qwen21' ? 10 : engine === 'klein4' ? 4 : engine === 'qwen' ? 3 : ['ltx25', 'eros'].includes(engine) ? 2 : engine === 'h3' ? (body.mode === 'reference' ? 9 : 2) : engine === 'krea2' && body.remix === true ? 4 : engine === 'krea2' && body.identityEdit === true ? 2 : 1;
  if (!Array.isArray(refImages) || refImages.length > maxRefs || refImages.some((name) => typeof name !== 'string' || !/^[\w.-]+$/.test(name))) throw problem(`Choose up to ${maxRefs} uploaded reference images.`);
  if (body.enhance !== undefined && typeof body.enhance !== 'boolean') throw problem('Enhance must be on or off.');
  if (body.enhance && !((externalPromptAi || localPromptAi) && ['krea2', 'qwen', 'qwen21', 'klein4', 'h3', 'ltx25', 'eros', 'wan', 'scail'].includes(engine)) && !(engine === 'krea2' && !refImages.length)) throw problem('Local Enhance is available for Krea text-to-image.', 'native_unsupported');
  for (const key of ['autoMotionPrompt', 'preparedMotionPrompt']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw problem('Prompt preparation switches must be on or off.');
    if (body[key] && !externalPromptAi && !localPromptAi) throw problem('Configure an external Prompt AI provider first.', 'native_prompt_setup', 409);
  }
  if (body.preparedMotionPrompt && !body.autoMotionPrompt) throw problem('Prepared motion prompts require Auto Motion.');
  if (body.autoMotionPrompt && !refImages.length) throw problem('Auto Motion needs a first image.');
  if (engine === 'video_alpha_export') {
    if (refImages.length || !['videoName', 'matteName'].every((key) => typeof body[key] === 'string' && /^[\w.-]+$/.test(body[key]))
      || !['prores', 'webm', 'gif'].includes(body.format)) throw problem('Choose an original video, its alpha matte, and a supported export format.');
    if (body.format === 'gif' && Number(body.fps) > 50) throw problem('GIF export supports up to 50 fps for reliable playback. Choose WebM or ProRes for this video.');
    const quality = alphaExportQuality(body.format, body.quality);
    const gifSize = alphaGifSize(body.format, body.gifSize);
    return { engine, refImages: [], seed: 0, videoName: body.videoName, matteName: body.matteName, format: body.format,
      ...(quality ? { quality } : {}),
      ...(gifSize ? { gifSize } : {}),
      width: number(body.width, 0, 2, 8192, true), height: number(body.height, 0, 2, 8192, true),
      frames: number(body.frames, 0, 2, 1000000, true), fps: number(body.fps, 0, 1, 120) };
  }
  if (engine === 'ltx25_alpha') {
    const mode = alphaModelMode(body.alphaModelMode);
    if (refImages.length || typeof body.videoName !== 'string' || !/^[\w.-]+$/.test(body.videoName)) throw problem('Choose one owned gallery video for Alpha Gen.');
    if ((body.width === undefined) !== (body.height === undefined)) throw problem('Both source video dimensions are required.');
    if (number(body.steps, 8, 1, 100, true) !== 8) throw problem('Alpha Gen uses eight fixed steps.');
    const dimensions = body.width !== undefined ? { width: Number(body.width), height: Number(body.height) } : {};
    if (body.width !== undefined && (!Number.isInteger(dimensions.width) || !Number.isInteger(dimensions.height)
      || dimensions.width < 32 || dimensions.height < 32 || dimensions.width > ALPHA_MAX_SIDE || dimensions.height > ALPHA_MAX_SIDE
      || dimensions.width * dimensions.height > ALPHA_MAX_PIXELS || dimensions.width % 2 || dimensions.height % 2)) {
      throw problem('Alpha Gen preserves the original video and produces an aligned matte. Choose even source dimensions up to 4096 pixels per side and eight megapixels.');
    }
    if (body.width !== undefined && Math.min(dimensions.width, dimensions.height) * Math.min(1, 1920 / dimensions.width, 1088 / dimensions.height) < 32) {
      throw problem('This video’s aspect ratio is too narrow for Alpha Gen. Crop or resize the video first.');
    }
    return { engine, seed, steps: 8, refImages: [], videoName: body.videoName, ...dimensions, ...(mode ? { alphaModelMode: mode } : {}),
      ...(body.frames > 0 ? { frames: number(body.frames, 0, 2, ALPHA_MAX_FRAMES, true) } : {}), ...(body.fps > 0 ? { fps: number(body.fps, 0, 1, 120) } : {}) };
  }
  if (engine === 'video_interpolate') {
    if (refImages.length || typeof body.videoName !== 'string' || !/^[\w.-]+$/.test(body.videoName)) throw problem('Choose one owned gallery video for Smooth.');
    const value = { engine, seed: 0, refImages: [], videoName: body.videoName, multiplier: body.multiplier ?? 2,
      width: Number(body.width), height: Number(body.height), frames: Number(body.frames), fps: Number(body.fps) };
    validateInterpolationGeometry(value); return value;
  }
  if (engine === 'video_upscale') {
    if (refImages.length || typeof body.videoName !== 'string' || !/^[\w.-]+$/.test(body.videoName)) throw problem('Choose one owned gallery video to restore.');
    if (body.method !== undefined && !['seedvr2', 'rtx'].includes(body.method)) throw problem('Choose SeedVR2 or available RTX video restoration.');
    const scale = number(body.scale, 2, 1, 4);
    const dimensions = body.width !== undefined ? { width: number(body.width, 0, 1, 16384, true), height: number(body.height, 0, 1, 16384, true) } : {};
    if (dimensions.width) {
      const width = Math.round(dimensions.width * scale), height = Math.round(dimensions.height * scale);
      if (width % 2 || height % 2 || Math.max(width, height) > 4096 || width * height > 8388608) throw problem('Video upscale output must have even dimensions, up to 4096 per side and eight megapixels.');
    }
    return { engine, method: body.method || 'seedvr2', seed, refImages: [], videoName: body.videoName, scale, ...dimensions,
      ...(body.frames > 0 ? { frames: number(body.frames, 0, 1, 481, true) } : {}), ...(body.fps > 0 ? { fps: number(body.fps, 0, 1, body.method === 'rtx' ? 120 : 60) } : {}) };
  }
  if (engine === 'upscale') {
    if (refImages.length !== 1) throw problem('Choose one image to upscale.');
    const method = body.method || 'neural';
    if (!['neural', 'lanczos', 'seedvr2'].includes(method)) throw problem('Choose SeedVR2, a neural upscale model, or Lanczos resize.');
    if (body.targetShortEdge !== undefined) {
      if (body.scale !== undefined) throw problem('Choose a target resolution or a multiplier, separately.');
      if (!Number.isSafeInteger(body.targetShortEdge) || body.targetShortEdge < 256 || body.targetShortEdge > 8192) throw problem('Choose a whole target resolution between 256 and 8192 pixels.');
      return { engine, seed: method === 'seedvr2' ? seed : 0, refImages, method, targetShortEdge: body.targetShortEdge };
    }
    return { engine, seed: method === 'seedvr2' ? seed : 0, refImages, method, scale: number(body.scale, 2, 1, 4) };
  }
  const regional = engine === 'krea2' ? validateRegions(body.regions, body.regionSettings) : {};
  if (regional.regions && body.outpaint) throw problem('Expand and regions cannot run together.');
  const prompt = String(body.prompt || (regional.regions ? 'A coherent scene.' : '')).trim()
    || (engine === 'scail' ? 'The subject follows the motion and performance in the driving video.' : '');
  if ((!prompt && !body.autoMotionPrompt) || prompt.length > 8000) throw problem('Enter a prompt of up to 8,000 characters.');
  const maxSide = engine === 'qwen21' ? 4096 : 2048;
  const width = number(body.width, ['h3', 'scail'].includes(engine) ? 768 : ['ltx25', 'eros'].includes(engine) ? 1280 : 1024, 256, maxSide, true), height = number(body.height, ['h3', 'ltx25', 'eros', 'scail'].includes(engine) ? 768 : 1024, 256, maxSide, true);
  const multiple = ['ltx25', 'eros'].includes(engine) ? 64 : ['h3', 'scail', 'qwen21', 'ltx_faceid'].includes(engine) ? 32 : 16;
  const maxPixels = engine === 'ltx_faceid' ? 2359296 : engine === 'scail' ? 1048576 : engine === 'qwen21' ? 4718592 : 2097152;
  if (width % multiple || height % multiple || width * height > maxPixels) throw problem(`Choose dimensions divisible by ${multiple}, up to ${engine === 'scail' ? 'one' : engine === 'qwen21' ? '4.5' : 'two'} megapixels.`);
  if (['qwen', 'qwen21'].includes(engine) && ((body.width === undefined) !== (body.height === undefined))) throw problem('Choose both output width and height.');
  const omitDimensions = engine === 'klein' && (body.maskImageName || (body.width === undefined && body.height === undefined)) || engine === 'krea2' && (body.identityEdit === true || body.remix === true) && body.width === undefined && body.height === undefined || engine === 'qwen' && body.width === undefined || engine === 'qwen21' && refImages.length && !body.editAspectOverride;
  const base = { engine, prompt, ...(omitDimensions ? {} : { width, height }), seed, refImages, ...regional,
    ...(body.imageFinishing !== undefined ? { imageFinishing: normalizeImageFinishing(body.imageFinishing) } : {}),
    ...(body.videoFinishing !== undefined ? { videoFinishing: normalizeVideoFinishing(body.videoFinishing) } : {}), ...(['krea2', 'qwen', 'qwen21', 'klein4', 'h3', 'ltx25', 'eros', 'wan', 'scail'].includes(engine) ? { enhance: body.enhance === true } : {}),
    ...(body.autoMotionPrompt ? { autoMotionPrompt: true, preparedMotionPrompt: body.preparedMotionPrompt === true } : {}) };
  if (engine === 'klein4') return { ...base, steps: 4 };
  if (body.turbo !== undefined && typeof body.turbo !== 'boolean') throw problem('Turbo must be on or off.');
  const turbo = body.turbo ?? engine === 'krea2';
  const loras = body.loras || [];
  if (!Array.isArray(loras) || loras.length > 8) throw problem('Choose up to eight LoRAs.');
  const selected = loras.map((lora) => {
    if (!lora || typeof lora.id !== 'string' || !/^[a-f0-9]{24}$/.test(lora.id) || Object.keys(lora).some((key) => !['id', 'strength'].includes(key))) throw problem('Choose a LoRA from your model library.');
    return { id: lora.id, strength: number(lora.strength, 1, -2, 2) };
  });
  if (engine === 'klein') {
    // FLUX.2 Klein editing from safetensors: one to three references, four steps, no CFG.
    const variant = body.variant ?? 'klein9';
    if (!['klein9', 'klein4'].includes(variant)) throw problem('Choose Klein 9B or Klein 4B.');
    if (!refImages.length) throw problem('Add one to three images to edit with Klein.');
    if (String(body.negativePrompt || '') || body.enhance) throw problem('Klein editing uses your prompt as written, without a negative prompt or Enhance.', 'native_unsupported');
    if ((body.width === undefined) !== (body.height === undefined)) throw problem('Choose both output width and height.');
    if (number(body.steps, 4, 1, 100, true) !== 4 || number(body.cfg, 1, 0, 20) !== 1) throw problem('Klein editing uses four steps without CFG.');
    const kleinMask = {};
    if (body.maskImageName) {
      // A masked Klein edit repaints only the painted area and keeps the source size.
      if (typeof body.maskImageName !== 'string' || !/^[\w.-]+$/.test(body.maskImageName)) throw problem('Choose an uploaded mask and a source image.');
      Object.assign(kleinMask, { maskImageName: body.maskImageName, maskExpand: number(body.maskExpand, 14, 6, 32, true), denoise: number(body.denoise, 0.78, 0.25, 1) });
    } else if (body.maskExpand !== undefined) throw problem('Add a mask before adjusting its expansion.');
    else if (body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Klein edit strength is available when using a mask.');
    let kleinOutpaint;
    if (body.outpaint !== undefined) {
      // Expand pads the source onto a larger canvas and lets Klein fill the new area.
      const opts = body.outpaint;
      if (!opts || typeof opts !== 'object' || Array.isArray(opts) || Object.keys(opts).some((key) => !['position', 'offsetX', 'offsetY', 'scale', 'feather', 'preserve'].includes(key)) || refImages.length !== 1 || body.maskImageName) throw problem('Expand needs one source image and supported canvas controls.');
      if (opts.position !== undefined && !['start', 'center', 'end'].includes(opts.position)) throw problem('Choose a source position.');
      if (opts.preserve !== undefined && typeof opts.preserve !== 'boolean') throw problem('Preserve must be on or off.');
      if (body.width === undefined || body.height === undefined) throw problem('Choose an Expand canvas size.');
      kleinOutpaint = { position: opts.position || 'center', scale: number(opts.scale, 100, 45, 100), feather: number(opts.feather, 12, 0, 25), preserve: opts.preserve ?? true,
        offsetX: opts.offsetX == null ? null : number(opts.offsetX, 0.5, 0, 1), offsetY: opts.offsetY == null ? null : number(opts.offsetY, 0.5, 0, 1) };
    }
    return { ...base, variant, loras: selected, steps: 4, cfg: 1, ...kleinMask, ...(kleinOutpaint ? { outpaint: kleinOutpaint } : {}) };
  }
  if (engine === 'qwen21') {
    if (body.editAspectOverride !== undefined && typeof body.editAspectOverride !== 'boolean') throw problem('Choose whether to override the first reference image aspect ratio.');
    if (body.editAspectOverride && (!refImages.length || body.width === undefined)) throw problem('An aspect override needs a reference image and both output dimensions.');
    if (refImages.length && !body.editAspectOverride && body.width !== undefined) throw problem('Enable the aspect override to change reference image dimensions.');
    if (body.imageFinishing !== undefined) throw problem('Automatic upscale is unavailable for Qwen Image 2.1 because it would discard transparency.', 'native_unsupported');
    if (body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Qwen Image 2.1 uses full denoise for whole-image generation and editing.');
    const steps = number(body.steps, 40, 1, 100, true);
    if (![25, 40].includes(steps)) throw problem('Qwen Image 2.1 uses Balance (25 steps) or Quality (40 steps).');
    const negativePrompt = String(body.negativePrompt || '');
    if (negativePrompt.length > 8000) throw problem('Negative prompt is too long.');
    return { ...base, steps, cfg: number(body.cfg, 2.5, 0, 30), loras: selected, negativePrompt,
      editAspectOverride: body.editAspectOverride === true, denoise: 1 };
  }
  if (engine === 'scail') {
    if ((body.scailMode ?? 'direct') !== 'direct') throw problem('Native SCAIL currently supports Direct mode. Chunked and Infinity modes are unavailable.', 'native_unsupported');
    if (refImages.length !== 1) throw problem('SCAIL needs one reference image.');
    if (typeof body.driveVideoName !== 'string' || !/^[\w.-]+$/.test(body.driveVideoName)) throw problem('Choose an owned driving video.');
    if (body.driveAudio !== undefined && typeof body.driveAudio !== 'boolean') throw problem('Driving audio must be on or off.');
    const fps = number(body.fps, 16, 16, 24, true);
    if (![16, 24].includes(fps)) throw problem('SCAIL supports 16 or 24 fps.');
    if (number(body.steps, 6, 1, 100, true) !== 6 || number(body.cfg, 1, 0, 20) !== 1) throw problem('SCAIL Direct uses six steps and CFG 1.');
    const frames = number(body.frames, fps * 5 + 1, 5, 241, true);
    if ((frames - 1) % 4) throw problem('SCAIL frame counts must follow 4n + 1.');
    const negativePrompt = String(body.negativePrompt || '');
    if (negativePrompt.length > 8000) throw problem('Negative prompt is too long.');
    return { ...base, scailMode: 'direct', frames, fps, steps: 6, cfg: 1, negativePrompt, loras: selected,
      driveVideoName: body.driveVideoName, driveAudio: body.driveAudio === true,
      driveStartSeconds: number(body.driveStartSeconds, 0, 0, 3600),
      ...(body.driveDurSeconds !== undefined ? { driveDurSeconds: number(body.driveDurSeconds, 0, 0.01, 3600) } : {}) };
  }
  if (engine === 'ltx_faceid') {
    if (prompt.length > 4000) throw problem('Face ID prompts can contain up to 4,000 characters.');
    if (refImages.length !== 1) throw problem('Face ID needs one reference face.');
    if (number(body.steps, 8, 1, 100, true) !== 8 || number(body.cfg, 1, 0, 30) !== 1 || number(body.fps, 24, 1, 120) !== 24) throw problem('Face ID uses eight steps, CFG 1 and 24 fps.');
    const frames = number(body.frames, 121, 25, 481, true);
    if ((frames - 1) % 8) throw problem('Face ID frame counts must follow 8n + 1.');
    const negativePrompt = String(body.negativePrompt || '');
    if (negativePrompt.length > 4000) throw problem('Negative prompt is too long.');
    if (body.audioName !== undefined && (typeof body.audioName !== 'string' || !/^[\w.-]+$/.test(body.audioName))) throw problem('Choose an uploaded audio file.');
    return { ...base, steps: 8, cfg: 1, fps: 24, frames, negativePrompt, loras: selected,
      ...(body.audioName ? { audioName: body.audioName } : {}) };
  }
  if (engine === 'eros') {
    if (!refImages.length) throw problem('Add a first image for 10Eros.');
    const sigmaPreset = body.sigmaPreset || 'dmd';
    if (!['dmd', 'card', 'v5'].includes(sigmaPreset)) throw problem('Choose DMD, Model card, or V5 for 10Eros.');
    if (body.fps !== undefined && Number(body.fps) !== 24) throw problem('Native 10Eros uses 24 fps.');
    if (body.steps !== undefined && Number(body.steps) !== 12) throw problem('10Eros uses 12 steps across two stages.');
    const frames = number(body.frames, 121, 25, 481, true);
    if ((frames - 1) % 8) throw problem('10Eros frame counts must follow 8n + 1.');
    if (body.audioName && (typeof body.audioName !== 'string' || !/^[\w.-]+$/.test(body.audioName))) throw problem('Choose an uploaded audio file.');
    return { ...base, sigmaPreset, frames, fps: 24, steps: 12, imgCompression: number(body.imgCompression, 35, 0, 100, true), loras: selected,
      ...(body.audioName ? { audioName: body.audioName } : {}) };
  }
  if (engine === 'ltx25') {
    const quality = body.quality || 'fast', steps = quality === 'quality' ? 33 : 11;
    if (!['fast', 'quality'].includes(quality)) throw problem('Choose Fast or Quality for LTX 2.5.');
    if (body.fps !== undefined && Number(body.fps) !== 24) throw problem('Native LTX 2.5 uses 24 fps.');
    if (body.steps !== undefined && Number(body.steps) !== steps) throw problem(`Native LTX 2.5 ${quality} uses ${steps} steps across two stages.`);
    const frames = number(body.frames, 121, 25, 481, true);
    if ((frames - 1) % 8) throw problem('LTX frame counts must follow 8n + 1.');
    const negativePrompt = String(body.negativePrompt || '');
    if (negativePrompt.length > 8000) throw problem('Negative prompt is too long.');
    if (body.audioName && (typeof body.audioName !== 'string' || !/^[\w.-]+$/.test(body.audioName))) throw problem('Choose an uploaded audio file.');
    return { ...base, quality, frames, fps: 24, steps, negativePrompt, loras: selected, ...(body.audioName ? { audioName: body.audioName } : {}) };
  }
  if (engine === 'wan') {
    const mode = body.mode || (refImages.length ? 'i2v' : 't2v'), quality = body.quality || 'fast';
    if (!['i2v', 't2v'].includes(mode) || refImages.length !== (mode === 'i2v' ? 1 : 0)) throw problem('Wan image-to-video needs one image; text-to-video uses no image.');
    if (!['fast', 'quality'].includes(quality)) throw problem('Choose Fast or Quality for Wan.');
    const steps = quality === 'fast' ? 4 : 20, cfg = quality === 'fast' ? 1 : 3.5;
    if (number(body.steps, steps, 1, 100, true) !== steps || number(body.cfg, cfg, 0, 20) !== cfg) throw problem(`Wan ${quality} uses ${steps} steps and CFG ${cfg}.`);
    if (body.fps !== undefined && Number(body.fps) !== 16) throw problem('Native Wan uses 16 fps.');
    const frames = number(body.frames, 81, 5, 241, true);
    if ((frames - 1) % 4) throw problem('Wan frame counts must follow 4n + 1.');
    const negativePrompt = String(body.negativePrompt || '');
    if (negativePrompt.length > 8000) throw problem('Negative prompt is too long.');
    return { ...base, quality, mode, frames, fps: 16, steps, cfg, negativePrompt, loras: selected };
  }
  if (engine === 'h3') {
    const turboStrength = number(body.turboStrength, 1, 0.8, 1.2);
    if (!turbo && turboStrength !== 1) throw problem('Enable H3 Turbo before adjusting its strength.', 'native_unsupported');
    const mode = body.mode || 'frames';
    if (!['frames', 'reference'].includes(mode)) throw problem('Choose first/last frame or reference video mode.');
    const refVideos = referenceMedia(body.refVideos, 'videos'), refAudios = referenceMedia(body.refAudios, 'audio clips');
    if (mode !== 'reference' && (refVideos.length || refAudios.length)) throw problem('Video and audio references require H3 reference mode.');
    const referenceCount = refImages.length + refVideos.length + refAudios.length;
    if (mode === 'reference' && (!referenceCount || referenceCount > 12)) throw problem('Add one to twelve reference images, videos, or audio clips.');
    if (body.refImageSize !== undefined && !['match', 'max'].includes(body.refImageSize)) throw problem('Choose a supported reference image size.');
    let frames = number(body.frames, 124, 5, 362, true); frames += (5 - frames) % 17 + ((5 - frames) % 17 < 0 ? 17 : 0);
    return { ...base, turbo, ...(turbo ? { turboStrength } : {}), loras: selected, mode, frames, steps: number(body.steps, turbo ? 6 : 20, 1, 100, true),
      ...(refVideos.length ? { refVideos } : {}), ...(refAudios.length ? { refAudios } : {}), refImageSize: body.refImageSize || 'match' };
  }
  const negativePrompt = String(body.negativePrompt || '');
  if (negativePrompt.length > 8000) throw problem('Negative prompt is too long.');
  const mask = {};
  let outpaint;
  if (body.outpaint !== undefined) {
    const opts = body.outpaint;
    if (!opts || typeof opts !== 'object' || Array.isArray(opts) || Object.keys(opts).some((key) => !['position', 'offsetX', 'offsetY', 'scale', 'feather', 'preserve'].includes(key)) || refImages.length !== 1) throw problem('Expand needs one source image and supported canvas controls.');
    if (opts.position !== undefined && !['start', 'center', 'end'].includes(opts.position)) throw problem('Choose a source position.');
    if (opts.preserve !== undefined && typeof opts.preserve !== 'boolean') throw problem('Preserve must be on or off.');
    outpaint = { position: opts.position || 'center', scale: number(opts.scale, 100, 45, 100), feather: number(opts.feather, 12, 0, 25), preserve: opts.preserve ?? true,
      offsetX: opts.offsetX == null ? null : number(opts.offsetX, 0.5, 0, 1), offsetY: opts.offsetY == null ? null : number(opts.offsetY, 0.5, 0, 1) };
    if (body.width === undefined || body.height === undefined) throw problem('Choose an Expand canvas size.');
    if (body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Expand uses full denoise.');
  }
  if (body.maskImageName) {
    if (typeof body.maskImageName !== 'string' || !/^[\w.-]+$/.test(body.maskImageName) || !refImages.length) throw problem('Choose an uploaded mask and a source image.');
    mask.maskImageName = body.maskImageName;
    mask.maskExpand = number(body.maskExpand, 14, 6, 32, true);
  } else if (body.maskExpand !== undefined) throw problem('Add a mask before adjusting its expansion.');
  if (engine === 'qwen') {
    if (!refImages.length) throw problem('Add one to three source images for Qwen Edit.');
    const quality = body.quality || 'fast';
    if (!['fast', 'quality'].includes(quality)) throw problem('Choose Fast or Quality for Qwen Edit.');
    if (!mask.maskImageName && body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Qwen edit strength is available when using a mask.');
    const steps = quality === 'fast' ? 4 : 20, cfg = quality === 'fast' ? 1 : 4;
    if (number(body.steps, steps, 1, 100, true) !== steps || number(body.cfg, cfg, 0, 20) !== cfg) throw problem(`Qwen ${quality === 'fast' ? 'Fast' : 'Quality'} uses ${steps} steps and CFG ${cfg}.`);
    return { ...base, quality, loras: selected, negativePrompt, ...mask, ...(outpaint ? { outpaint, denoise: 1 } : {}),
      ...(mask.maskImageName ? { denoise: number(body.denoise, 0.78, 0.25, 1) } : {}),
      steps, cfg };
  }
  const depth = {};
  if (body.imageGuideMode !== undefined && !['image', 'depth', 'style'].includes(body.imageGuideMode)) throw problem('Choose image, depth or style guidance.', 'native_unsupported');
  if (body.imageGuideMode === 'style') {
    // Style guidance: one style image steers a picture generated from noise.
    if (refImages.length !== 1 || mask.maskImageName || outpaint || base.regions?.length || body.enhance) throw problem('Style guidance needs one style image and cannot be combined with masks, Expand, regions or Enhance.', 'native_unsupported');
    if (body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Style guidance generates from noise with denoise 1.');
    Object.assign(depth, { imageGuideMode: 'style', styleStrength: number(body.styleStrength, 1, 0, 2), denoise: 1 });
  } else if (body.styleStrength !== undefined) throw problem('Style strength requires style guidance.');
  if (body.imageGuideMode === 'depth') {
    if (refImages.length !== 1 || mask.maskImageName || outpaint || base.regions?.length || body.enhance) throw problem('Depth Guide needs one image and cannot be combined with masks, Expand, regions or Enhance.', 'native_unsupported');
    if (base.width * base.height > 1048576) throw problem('Depth Guide supports canvases up to one megapixel.');
    if (body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Depth Guide generates from noise with denoise 1.');
    Object.assign(depth, { imageGuideMode: 'depth', depthStrength: number(body.depthStrength, 1, .05, 2), denoise: 1 });
  } else if (body.depthStrength !== undefined) throw problem('Depth strength requires Depth Guide mode.');
  if (body.identityEdit !== undefined && typeof body.identityEdit !== 'boolean') throw problem('Krea 2 Edit must be on or off.');
  if (body.identityEdit) {
    // Krea 2 Edit: the Identity Edit LoRA keeps one or two references recognisable. It always generates from noise.
    if (!refImages.length || mask.maskImageName || outpaint || base.regions?.length || body.enhance || body.imageGuideMode === 'depth' || String(body.negativePrompt || '')) throw problem('Krea 2 Edit needs one or two reference images and cannot be combined with masks, Expand, regions, Depth Guide, Enhance or a negative prompt.', 'native_unsupported');
    if ((body.width === undefined) !== (body.height === undefined)) throw problem('Choose both output width and height.');
    if (body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Krea 2 Edit generates from noise with denoise 1.');
    return { ...base, turbo: true, loras: selected, negativePrompt: '', identityEdit: true, refBoost: number(body.refBoost, 4, 0, 20),
      steps: number(body.steps, 10, 8, 12, true), cfg: number(body.cfg, 1, 1, 5), denoise: 1 };
  }
  if (body.refBoost !== undefined) throw problem('Reference strength applies to Krea 2 Edit.');
  if (body.remix !== undefined && typeof body.remix !== 'boolean') throw problem('Krea 2 Remix must be on or off.');
  if (body.remix) {
    // Krea 2 Remix: up to four references steer a fresh image. It samples without CFG and needs no extra model.
    if (!refImages.length || mask.maskImageName || outpaint || base.regions?.length || body.enhance || body.imageGuideMode === 'depth' || String(body.negativePrompt || '')) throw problem('Krea 2 Remix needs one to four reference images and cannot be combined with masks, Expand, regions, Depth Guide, Enhance or a negative prompt.', 'native_unsupported');
    if ((body.width === undefined) !== (body.height === undefined)) throw problem('Choose both output width and height.');
    if (body.denoise !== undefined && Number(body.denoise) !== 1) throw problem('Krea 2 Remix generates from noise with denoise 1.');
    if (body.cfg !== undefined && Number(body.cfg) !== 1) throw problem('Krea 2 Remix samples without CFG.');
    return { ...base, turbo: true, loras: selected, negativePrompt: '', remix: true, steps: number(body.steps, 8, 4, 12, true), cfg: 1, denoise: 1 };
  }
  return { ...base, turbo, loras: selected, negativePrompt, steps: number(body.steps, turbo ? 8 : 12, 1, 100, true),
    cfg: number(body.cfg, 1, 0, 20), ...mask, ...(refImages.length ? { denoise: number(body.denoise, mask.maskImageName ? 0.78 : 0.8, mask.maskImageName ? 0.75 : 0.05, 1) } : {}), ...(outpaint ? { outpaint, denoise: 1 } : {}), ...depth };
}
async function verifyOutput(file, expected, type) {
  if (typeof file !== 'string' || await fs.promises.realpath(file) !== await fs.promises.realpath(expected)) throw new Error('The worker returned an unexpected output file.');
  const handle = await fs.promises.open(expected, 'r');
  try {
    const header = Buffer.alloc(24); const { bytesRead } = await handle.read(header, 0, 24, 0);
    if (bytesRead < 24) throw new Error('The worker output is incomplete.');
    if (['video', 'prores', 'webm', 'gif'].includes(type)) {
      const valid = type === 'gif' ? /^GIF8[79]a$/.test(header.toString('ascii', 0, 6))
        : type === 'webm' ? header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) : header.toString('ascii', 4, 8) === 'ftyp';
      if (!valid) throw new Error('The worker output has an unexpected video container.');
      return {};
    }
    if (!header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('The worker output is not a PNG image.');
    const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
    if (!width || !height || width * height > 64 * 1024 * 1024) throw new Error('The worker output has invalid dimensions.');
    return { width, height };
  } finally { await handle.close(); }
}
function createNativeStudio(options) {
  const { engine, library, cacheDir, imagesDir, videosDir = path.join(imagesDir, '..', 'videos'), resolveInput, saveItem, emit = () => {} } = options;
  const recordFile = path.join(cacheDir, 'installed-model.json');
  const jobs = new Map();
  const now = options.now || Date.now;
  const history = (profileId) => options.getHistory?.(profileId) || [];
  let model = null, modelTask = null, modelJobId = null, modelError = '', modelProgress = null;
  let runtimeCapabilities = null;
  function finishingCapabilities() {
    const descriptors = (runtimeCapabilities || engine.status().capabilities)?.engines || [];
    const rtx = descriptors.find((entry) => entry.id === 'video_rtx_upscale');
    const rife = descriptors.find((entry) => entry.id === 'video_interpolate');
    const exp = descriptors.find((entry) => entry.id === 'video_alpha_export');
    const smart = descriptors.find((entry) => entry.id === 'smart_mask');
    const depthReady = descriptors.some((entry) => entry.id === 'krea2' && entry.depthGuide === true);
    const depthPipelines = library?.snapshot()?.pipelines || [];
    return { depthGuide: depthReady && depthPipelines.some((entry) => ['krea2-depth', 'krea2-depth-raw'].includes(entry.id) && entry.ready === true),
      depthPreview: depthReady && depthPipelines.some((entry) => entry.id === 'depth-preview' && entry.ready === true),
      smartSelect: smart?.smartSelect === true && library?.snapshot()?.pipelines?.some((entry) => entry.id === 'smart-mask' && entry.ready === true) === true,
      faceIdentity: descriptors.some((entry) => entry.id === 'ltx_faceid' && entry.available === true && entry.faceIdentity === true),
      videoComposite: descriptors.some((entry) => entry.id === 'video_composite' && entry.available === true),
      videoInterpolation: rife?.available === true, videoInterpolationMultipliers: rife?.available === true ? [2, 4] : [],
      videoRtxUpscale: rtx?.available === true, alphaVideoExport: { prores: exp?.formats?.prores === true, webm: exp?.formats?.webm === true, gif: exp?.formats?.gif === true },
      alphaGifMaxFps: 50 };
  }
  async function refreshCapabilities() {
    if (engine.capabilities) runtimeCapabilities = await engine.capabilities();
    return finishingCapabilities();
  }
  try { model = JSON.parse(fs.readFileSync(recordFile, 'utf8')); } catch { /* optional Klein install */ }
  if (model?.revision !== MODEL.revision || model?.modelId !== MODEL.modelId || !model?.modelPath || !fs.existsSync(path.join(model.modelPath, 'model_index.json'))) model = null;
  function status(profileId) {
    const worker = engine.status();
    return { backend: 'native', engine: 'krea2', label: 'Krea2 · Qwen Image 2.1 · Qwen Edit · MiniMax H3 · LTX 2.5 · Wan 2.2 · SCAIL 2',
      capabilities: { textToImage: true, imageEdit: true, masks: true, outpaint: true, regions: true, video: true, referenceVideo: true, referenceAudio: true, loras: true, upscale: true, videoUpscale: true, alphaMatte: true, alphaModelModes: ['configured', 'int8'], alphaMatteMaxFrames: ALPHA_MAX_FRAMES,
        qwen21: { textToImage: true, imageEdit: true, maxReferenceImages: 10, transparentImages: true, imageFinishing: false, steps: [25, 40] },
        alphaMatteAutoResize: true, alphaMatteMaxWidth: ALPHA_MAX_SIDE, alphaMatteMaxHeight: ALPHA_MAX_SIDE, alphaMatteMaxPixels: ALPHA_MAX_PIXELS, ...finishingCapabilities() },
      promptAi: options.promptAi?.status() || { configured: false, provider: 'local', enhance: false, autoMotion: false, revise: false },
      library: library?.snapshot() || null,
      worker: { phase: worker.phase, ready: worker.ready, busy: worker.busy, error: worker.error,
        memoryMode: worker.memoryMode || 'auto', changingMemory: worker.changingMemory === true, memoryPolicy: worker.capabilities?.memoryPolicy || null },
      model: { installed: !!model, downloading: !!modelTask, progress: modelProgress, error: modelError, revision: model?.revision || null, downloadBytes: MODEL.downloadBytes },
      jobs: [...jobs.values()].filter((job) => job.profileId === profileId).map((job) => ({ id: job.id, phase: job.phase, progress: job.progress, seed: job.seed, engine: job.engine,
        ...(job.timing ? jobTiming(job) : {}) })) };
  }
  const timingPipeline = (pipeline = {}) => ({ ...pipeline, runtimeVersion: options.runtimeVersion || '', memoryMode: engine.status().memoryMode || 'auto' });
  function jobTiming(job) {
    const timing = job.chainTiming || job.timing, at = now();
    return { ...timingSnapshot(timing, at), ...estimateTiming(timing, history(job.profileId), at) };
  }
  function finishingTiming(base, params, videoPlan, imagePlan) {
    const stages = [];
    if (imagePlan) stages.push({ params: { engine: 'upscale', ...params.imageFinishing, ...imagePlan.sourceDimensions }, pipeline: timingPipeline(imagePlan.pipeline) });
    if (params.videoFinishing?.interpolate) stages.push({ params: { engine: 'video_interpolate', multiplier: params.videoFinishing.interpolate }, pipeline: timingPipeline(videoPlan.interpolate) });
    if (params.videoFinishing?.alphaMatte) stages.push({ params: { engine: 'ltx25_alpha', steps: 8, alphaModelMode: params.videoFinishing.alphaModelMode }, pipeline: timingPipeline(videoPlan.alpha) });
    if (params.videoFinishing?.upscale === 'rtx') stages.push({ params: { engine: 'video_rtx_upscale', scale: 2 }, pipeline: timingPipeline() });
    return createChainTiming(base, stages);
  }
  function resolvePipeline(params, original = params) {
    let pipeline;
    if (params.engine === 'klein4') {
      if (!model) throw problem('Select or explicitly install the optional Klein model first.', 'native_model_missing', 409);
      pipeline = { modelPath: model.modelPath };
    } else if ((params.engine === 'upscale' && params.method === 'lanczos') || params.engine === 'video_alpha_export') pipeline = {};
    else if (params.engine === 'video_upscale' && params.method === 'rtx') pipeline = { engine: 'video_rtx_upscale' };
    else if (params.engine === 'video_interpolate') {
      if (!library) throw problem('Add your existing RIFE model first.', 'native_model_missing', 409);
      pipeline = { ...library.resolvePipeline('rife', params), engine: 'video_interpolate' };
    }
    else {
      if (!library) throw problem('Add your existing model folders first.', 'native_model_missing', 409);
      pipeline = params.engine === 'video_upscale' ? { ...library.resolvePipeline('upscale', { method: 'seedvr2' }), engine: params.engine } : library.resolvePipeline(params.engine, params);
    }
    if (params.engine === 'h3' && params.turbo && (original.steps === undefined || original.steps === '')) {
      params.steps = require('./h3-turbo-presets').h3TurboDefaultSteps({ h3TurboLora: pipeline.turboLora?.path, h3RefTurboLora: pipeline.turboLora?.path }, params.mode);
    }
    return pipeline;
  }
  async function preflightFinishing(params) {
    if (params.engine === 'ltx_faceid' && !(await refreshCapabilities()).faceIdentity) throw problem('Native Face ID is not available in this engine version.', 'face_identity_unavailable', 409);
    const finish = validateFinishingGeometry(params);
    const result = {};
    if (finish?.interpolate || params.engine === 'video_interpolate') {
      const caps = await refreshCapabilities();
      if (!caps.videoInterpolation) throw problem('Smooth is unavailable. Update the native engine and select an existing RIFE model in Models & storage.', 'rife_unavailable', 409);
      result.interpolate = resolvePipeline({ engine: 'video_interpolate' });
    }
    if (finish?.alphaMatte) result.alpha = resolvePipeline({ engine: 'ltx25_alpha', ...(finish.alphaModelMode ? { alphaModelMode: finish.alphaModelMode } : {}) });
    if (finish?.upscale === 'rtx' || (params.engine === 'video_upscale' && params.method === 'rtx') || params.engine === 'video_alpha_export') {
      const caps = await refreshCapabilities();
      if ((finish?.upscale === 'rtx' || params.method === 'rtx') && !caps.videoRtxUpscale) throw problem('RTX video upscale is unavailable. Install the supported NVIDIA RTX Video SDK before selecting RTX finishing.', 'rtx_video_unavailable', 409);
      if (params.engine === 'video_alpha_export' && !caps.alphaVideoExport[params.format]) throw problem('This native engine cannot encode the requested transparent video format.', 'alpha_export_unavailable', 409);
    }
    return result;
  }
  async function requestTiming(params, pipeline, profileId, queuedAt, image) {
    let source = {};
    if (params.refImages.length && (!params.width || params.engine === 'upscale' || params.outpaint || params.maskImageName)) {
      const file = image || await resolveInput(params.refImages[0], profileId, 'image');
      const dimensions = await options.inputDimensions?.(file);
      if (dimensions) source = { sourceWidth: dimensions.width, sourceHeight: dimensions.height };
    }
    return createTiming({ ...params, ...source }, timingPipeline(pipeline), queuedAt);
  }
  async function preflightUpscale(params, profileId, image) {
    if (params.engine !== 'upscale') return null;
    const file = image || await resolveInput(params.refImages[0], profileId, 'image');
    const dimensions = await options.inputDimensions?.(file);
    if (!dimensions && params.targetShortEdge === undefined) return null;
    const geometry = require('../public/native-upscale-size').upscaleGeometry(params, dimensions);
    params.scale = geometry.scale;
    return geometry;
  }
  async function preflightImageFinishing(params, profileId, image) {
    if (!params.imageFinishing) return null;
    const pipeline = resolvePipeline({ engine: 'upscale', ...params.imageFinishing });
    let source;
    if (needsSourceDimensions(params)) {
      const file = image || await resolveInput(params.refImages[0], profileId, 'image');
      source = await options.inputDimensions?.(file);
    }
    const sourceDimensions = generationDimensions(params, source);
    const outputDimensions = validateImageFinishingGeometry(params.imageFinishing, sourceDimensions);
    return { pipeline, sourceDimensions, outputDimensions };
  }
  async function estimate(body, profileId) {
    const promptAiStatus = options.promptAi?.status();
    const externalPromptAi = promptAiStatus?.configured === true, localPromptAi = promptAiStatus?.builtIn === true;
    if ((body?.enhance || body?.autoMotionPrompt) && promptAiStatus && promptAiStatus.provider !== 'local' && !externalPromptAi) throw problem('Configure the selected Prompt AI provider in Preferences first.', 'native_prompt_setup', 409);
    const params = generationRequest(body, { externalPromptAi, localPromptAi });
    await options.libraryReady; await options.refreshLibrary?.();
    const pipeline = resolvePipeline(params, body);
    const videoPlan = await preflightFinishing(params);
    const imagePlan = await preflightImageFinishing(params, profileId);
    await preflightUpscale(params, profileId);
    for (const region of params.regions || []) if (region.refImageName) await resolveInput(region.refImageName, profileId, 'image');
    if (params.videoName) await resolveInput(params.videoName, profileId, 'video');
    if (params.engine === 'ltx_faceid') {
      await resolveInput(params.refImages[0], profileId, 'image');
      if (params.audioName) await resolveInput(params.audioName, profileId, 'audio');
    }
    if (params.engine === 'scail') {
      await resolveInput(params.driveVideoName, profileId, 'video');
      await resolveInput(params.refImages[0], profileId, 'image');
    }
    const timing = await requestTiming(params, pipeline, profileId, now());
    return { ok: true, estimate: promptPreparationNeeded(params, externalPromptAi, localPromptAi) ? null : estimateTiming(finishingTiming(timing, params, videoPlan, imagePlan) || timing, history(profileId), now()) };
  }
  function installModel() {
    if (model || modelTask) return; // Existing optional snapshots are reused without any network request.
    if (jobs.size) throw problem('Wait for generation to finish before changing models.', 'native_busy', 409);
    modelError = ''; modelProgress = { stage: 'downloading' };
    const task = engine.downloadModel({ cacheDir: library?.readConfig().downloadDir || cacheDir }, { onProgress(progress) { modelProgress = progress; } }); modelJobId = task.jobId;
    modelTask = task.then((result) => {
      if (result?.revision !== MODEL.revision || result?.modelId !== MODEL.modelId || !result?.modelPath || !fs.existsSync(path.join(result.modelPath, 'model_index.json'))) throw new Error('The model download did not produce a complete snapshot.');
      fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(recordFile + '.new', JSON.stringify(result, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(recordFile + '.new', recordFile); model = result;
    }).catch((error) => { modelError = error.message; }).finally(() => { modelTask = null; modelJobId = null; modelProgress = null; });
  }
  async function runFinishing(item, saved, params, pipelines, job, unsavedFiles) {
    const finish = params.videoFinishing;
    if (!finish?.interpolate && !finish?.alphaMatte && finish?.upscale !== 'rtx') return;
    const original = item.videos[0];
    let source = original, sourcePath = path.join(videosDir, original.file), matteId, interpolatedVideoId;
    job.finishing = 'preparing';
    const update = async (phase, extra = {}) => options.updateFinishing?.(saved.id, job.profileId, { chainId: job.id, sourceVideoId: original.id, phase, requested: finish, ...(interpolatedVideoId ? { interpolatedVideoId } : {}), ...extra });
    try {
      for (const stage of [finish.interpolate && 'interpolate', finish.alphaMatte && 'alpha', finish.upscale === 'rtx' && 'rtx'].filter(Boolean)) {
        if (job.cancelled) throw problem('Video finishing was cancelled. The original video is preserved.', 'cancelled', 409);
        const stageId = crypto.randomUUID().replaceAll('-', '');
        const outputPath = path.join(videosDir, stageId + '.mp4'), previewPath = path.join(imagesDir, stageId + '.png');
        unsavedFiles.add(outputPath); unsavedFiles.add(previewPath);
        job.finishing = stage; job.activeId = stageId; job.phase = 'queued';
        await update(stage, { alphaMatteId: matteId });
        if (job.cancelled) throw problem('Video finishing was cancelled. The original video is preserved.', 'cancelled', 409);
        const stageParams = stage === 'interpolate' ? { engine: 'video_interpolate', seed: 0, multiplier: finish.interpolate, ...pipelines.interpolate } : stage === 'alpha' ? { engine: 'ltx25_alpha', seed: 1234, steps: 8, ...pipelines.alpha,
          ...(finish.alphaModelMode ? { alphaModelMode: finish.alphaModelMode } : {}) }
          : { engine: 'video_rtx_upscale', scale: 2 };
        // Match a standalone Process request while keeping the worker's RTX
        // dispatch name and the existing complete-chain comparison key intact.
        const timingParams = stage === 'interpolate' ? { engine: 'video_interpolate', multiplier: finish.interpolate } : stage === 'alpha' ? { engine: 'ltx25_alpha', steps: 8, alphaModelMode: finish.alphaModelMode }
          : { engine: 'video_upscale', method: 'rtx', scale: 2 };
        let stageTiming = createTiming({ ...timingParams, width: source.info.width, height: source.info.height,
          frames: source.info.frames, fps: source.info.fps }, timingPipeline(stage === 'alpha' ? pipelines.alpha : stage === 'interpolate' ? pipelines.interpolate : {}), now());
        emit('nativeProgress', { profileId: job.profileId, jobId: job.id, engine: params.engine,
          stage: `finishing-${stage}`, finishingStage: stage,
          ...jobTiming(job) });
        const result = await engine.generate({ ...stageParams, videoPath: sourcePath, outputPath, previewPath, jobId: stageId }, {
          onProgress(progress) {
            job.phase = job.cancelled ? 'cancelling' : 'running';
            job.progress = { ...progress, finishingStage: stage };
            stageTiming = recordProgress(stageTiming, progress, now());
            job.chainTiming = recordProgress(job.chainTiming, { ...progress, stage: `finishing-${stage}-${progress.stage || 'working'}` }, now());
            emit('nativeProgress', { profileId: job.profileId, jobId: job.id, engine: params.engine,
              ...progress, finishingStage: stage, ...jobTiming(job) });
          },
        });
        if (job.cancelled) throw problem('Video finishing was cancelled. The original video is preserved.', 'cancelled', 409);
        await verifyOutput(result.path, outputPath, 'video');
        const dimensions = await verifyOutput(result.previewPath, previewPath, 'image');
        if (job.cancelled) throw problem('Video finishing was cancelled. The original video is preserved.', 'cancelled', 409);
        const expected = stage === 'interpolate' ? { ...source.info, frames: source.info.frames * finish.interpolate, fps: source.info.fps * finish.interpolate } : source.info;
        if (!videoOutputMatches(expected, dimensions, result, stage === 'rtx' ? 2 : 1)) {
          if (stage === 'interpolate') throw problem('Smooth returned an unexpected frame count, frame rate, or size. The original video is preserved.', 'invalid_output', 502);
          stageTiming.comparable = false;
          job.chainTiming.comparable = false;
        }
        const timing = completeTiming(stageTiming, now());
        const next = { id: stageId, profileId: job.profileId, file: stageId + '.png', mode: 'video', backend: 'native',
          prompt: item.prompt, seed: stage === 'alpha' ? 1234 : item.seed, ...dimensions, durationMs: timing.durationMs, nativeTiming: timing,
          nativeParams: { engine: stage === 'interpolate' ? 'video_interpolate' : stage === 'alpha' ? 'ltx25_alpha' : 'video_upscale', ...(stage === 'interpolate' ? { multiplier: finish.interpolate } : stage === 'rtx' ? { method: 'rtx', scale: 2 }
            : finish.alphaModelMode ? { alphaModelMode: finish.alphaModelMode } : {}) },
          createdAt: now(), videos: [{ id: stageId, file: stageId + '.mp4', createdAt: now(), info: {
            ...source.info, ...dimensions, nativeTiming: timing, durationMs: timing.durationMs, chainId: job.id,
            memoryPolicy: result.memoryPolicy || null, gpuMemory: result.gpuMemory || null,
            parentVideoId: source.id, videoFinishing: finish, frames: result.frames, fps: result.fps, duration: result.duration,
            generationParams: params, sourceFrames: original.info.frames, sourceFps: original.info.fps,
            hasAudio: result.hasAudio, ...(stage === 'interpolate' ? { processed: 'interpolate', smooth: finish.interpolate, exactFrameCount: true,
              interpolationTailHoldFrames: result.interpolationTailHoldFrames, preservedAudio: result.hasAudio === true } : stage === 'alpha' ? { processed: 'alpha', alphaMatte: true, seed: 1234, steps: 8, ...alphaResultMetadata(result, finish.alphaModelMode),
              alphaSegments: result.alphaSegments, alphaWindowFrames: result.alphaWindowFrames, alphaOverlapFrames: result.alphaOverlapFrames,
              alphaInferenceWidth: result.alphaInferenceWidth, alphaInferenceHeight: result.alphaInferenceHeight, alphaResized: result.alphaResized === true }
              : { processed: 'upscale', upscaleEngine: 'rtx', upscaleScale: 2, alphaMatteId: matteId, preservedAudio: result.hasAudio === true }),
          } }] };
        await saveItem(next, { parentJobId: job.id, kind: 'video', itemId: saved.id, videoId: source.id, originalVideoInfo: source.info });
        unsavedFiles.delete(outputPath); unsavedFiles.delete(previewPath);
        if (stage === 'alpha') matteId = stageId;
        if (stage === 'interpolate') { interpolatedVideoId = stageId; source = next.videos[0]; sourcePath = outputPath; }
      }
      const chainTiming = completeTiming(job.chainTiming, now());
      await update('complete', { alphaMatteId: matteId, durationMs: chainTiming.durationMs, nativeTiming: chainTiming });
    } catch (error) {
      await update(job.cancelled || error.code === 'cancelled' ? 'cancelled' : 'failed', { alphaMatteId: matteId, failedStage: job.finishing,
        message: job.cancelled ? 'Video finishing cancelled. Saved outputs are preserved.' : 'Video finishing failed. Saved outputs are preserved.' }).catch(() => {});
      throw error;
    }
  }
  async function runImageFinishing(item, saved, params, plan, job, unsavedFiles) {
    const finish = params.imageFinishing;
    if (!finish) return;
    job.finishing = 'image-upscale';
    const source = { sourceItemId: saved.id, sourceFile: item.file, sourceWidth: item.width, sourceHeight: item.height };
    const update = async (phase, extra = {}) => {
      const state = { chainId: job.id, ...source, phase, requested: finish, generationDurationMs: item.durationMs, ...extra };
      await options.updateImageFinishing?.(saved.id, job.profileId, state);
      saved.imageFinishing = state;
    };
    const cancelled = () => {
      if (job.cancelled) throw problem('Image finishing was cancelled. The original image is preserved.', 'cancelled', 409);
    };
    let stageId, stageTiming;
    try {
      cancelled();
      const expected = validateImageFinishingGeometry(finish, item);
      stageId = crypto.randomUUID().replaceAll('-', '');
      const outputPath = path.join(imagesDir, stageId + '.png');
      unsavedFiles.add(outputPath);
      job.activeId = stageId; job.phase = 'queued';
      await update('upscale');
      cancelled();
      const stageParams = { engine: 'upscale', method: finish.method, scale: finish.scale, seed: finish.method === 'seedvr2' ? item.seed : 0 };
      stageTiming = createTiming({ ...stageParams, sourceWidth: item.width, sourceHeight: item.height, refImages: [item.file] }, timingPipeline(plan.pipeline), now());
      emit('nativeProgress', { profileId: job.profileId, jobId: job.id, engine: params.engine,
        stage: 'finishing-upscale', finishingStage: 'image-upscale', ...jobTiming(job) });
      const result = await engine.generate({ ...stageParams, ...plan.pipeline, images: [path.join(imagesDir, item.file)], outputPath, jobId: stageId }, {
        onProgress(progress) {
          job.phase = job.cancelled ? 'cancelling' : 'running'; job.progress = { ...progress, finishingStage: 'image-upscale' };
          stageTiming = recordProgress(stageTiming, progress, now());
          job.chainTiming = recordProgress(job.chainTiming, { ...progress, stage: `finishing-upscale-${progress.stage || 'working'}` }, now());
          emit('nativeProgress', { profileId: job.profileId, jobId: job.id, engine: params.engine,
            ...progress, finishingStage: 'image-upscale', ...jobTiming(job) });
        },
      });
      cancelled();
      const dimensions = await verifyOutput(result.path, outputPath, 'image');
      if (dimensions.width !== expected.width || dimensions.height !== expected.height) throw problem('The upscale output dimensions do not match the requested scale.', 'native_output_invalid', 502);
      cancelled();
      const timing = completeTiming(stageTiming, now());
      const next = { id: stageId, profileId: job.profileId, file: stageId + '.png', mode: 'edit', backend: 'native', prompt: item.prompt,
        ...dimensions, seed: stageParams.seed, upscaleEngine: 'native-' + finish.method, upscaleMethod: finish.method, scale: finish.scale,
        ...(plan.pipeline.models?.model ? { upscaleModelName: path.win32.basename(path.basename(plan.pipeline.models.model)) } : {}),
        sourceItemId: saved.id, sourceFile: item.file, createdAt: now(), durationMs: timing.durationMs, nativeTiming: timing,
        ...(result.memoryPolicy ? { memoryPolicy: result.memoryPolicy, gpuMemory: result.gpuMemory } : {}),
        nativeParams: { ...stageParams, refImages: [`native-gallery-${saved.id}.png`] } };
      await saveItem(next, { parentJobId: job.id, kind: 'upscale', itemId: saved.id });
      unsavedFiles.delete(outputPath);
      const chainTiming = completeTiming(job.chainTiming, now());
      await update('complete', { upscaleId: stageId, upscaleFile: next.file, width: dimensions.width, height: dimensions.height,
        upscaleMemoryPolicy: result.memoryPolicy || null, upscaleGpuMemory: result.gpuMemory || null,
        upscaleDurationMs: timing.durationMs, upscaleNativeTiming: timing, durationMs: chainTiming.durationMs, nativeTiming: chainTiming });
    } catch (error) {
      const timing = stageTiming && completeTiming(stageTiming, now());
      await update(job.cancelled || error.code === 'cancelled' ? 'cancelled' : 'failed', {
        failedStage: 'upscale', ...(timing ? { upscaleDurationMs: timing.durationMs } : {}),
        durationMs: completeTiming(job.chainTiming, now()).durationMs,
        message: job.cancelled ? 'Image finishing cancelled. The original image is preserved.' : 'Image finishing failed. The original image is preserved.',
      }).catch(() => {});
      throw error;
    }
  }
  async function generate(body, profileId, hooks = {}) {
    const promptAiStatus = options.promptAi?.status();
    const externalPromptAi = promptAiStatus?.configured === true, localPromptAi = promptAiStatus?.builtIn === true;
    if ((body?.enhance || body?.autoMotionPrompt) && promptAiStatus && promptAiStatus.provider !== 'local' && !externalPromptAi) throw problem('Configure the selected Prompt AI provider in Preferences first.', 'native_prompt_setup', 409);
    const params = generationRequest(body, { externalPromptAi, localPromptAi });
    if (modelTask) throw problem('Wait for the model download to finish.', 'native_busy', 409);
    if (jobs.size >= 8) throw problem('The queue is full. Wait for a generation to finish.', 'native_busy', 409);
    const id = crypto.randomUUID().replaceAll('-', ''), video = ['h3', 'ltx25', 'ltx_faceid', 'eros', 'wan', 'scail', 'video_upscale', 'video_interpolate', 'ltx25_alpha', 'video_alpha_export'].includes(params.engine);
    const extension = params.engine === 'video_alpha_export' ? { prores: '.mov', webm: '.webm', gif: '.gif' }[params.format] : video ? '.mp4' : '.png';
    const outputPath = path.join(video ? videosDir : imagesDir, id + extension);
    const previewPath = path.join(imagesDir, id + '.png');
    const queuedAt = now();
    const job = { id, profileId, phase: 'preparing', seed: params.seed, engine: params.engine, progress: null, activeId: id, controller: new AbortController() }; jobs.set(id, job);
    const unsavedFiles = new Set([outputPath, ...(video ? [previewPath] : [])]);
    try {
      await options.libraryReady;
      await options.refreshLibrary?.();
      const pipeline = resolvePipeline(params, body);
      const finishPipelines = await preflightFinishing(params);
      const images = await Promise.all(params.refImages.map((name) => resolveInput(name, profileId, 'image')));
      const upscalePlan = await preflightUpscale(params, profileId, images[0]);
      const imageFinishPlan = await preflightImageFinishing(params, profileId, images[0]);
      job.timing = await requestTiming(params, pipeline, profileId, queuedAt, images[0]);
      job.chainTiming = finishingTiming(job.timing, params, finishPipelines, imageFinishPlan);
      const maskPath = params.maskImageName ? await resolveInput(params.maskImageName, profileId, 'image') : undefined;
      const audioPath = params.audioName ? await resolveInput(params.audioName, profileId, 'audio') : undefined;
      const videoNameInput = params.videoName || params.driveVideoName;
      const videoPath = videoNameInput ? await resolveInput(videoNameInput, profileId, 'video') : undefined;
      const mattePath = params.matteName ? await resolveInput(params.matteName, profileId, 'video') : undefined;
      const media = {};
      if (params.regions?.length) media.regions = await Promise.all(params.regions.map(async ({ lora, refImageName, color, ...region }) => ({
        ...region, ...(lora ? { lora: { path: library.resolveFile(lora.id, ['lora']), strength: lora.strength } } : {}),
        ...(refImageName ? { refImagePath: await resolveInput(refImageName, profileId, 'image') } : {}),
      })));
      for (const [field, key, kind] of [['refVideos', 'videos', 'video'], ['refAudios', 'audios', 'audio']]) {
        if (params[field]?.length) media[key] = await Promise.all(params[field].map(async ({ name, ...trim }) => ({ path: await resolveInput(name, profileId, kind), ...trim })));
      }
      const selectedLoras = (params.loras || []).map((lora) => ({ path: library.resolveFile(lora.id, ['lora']), strength: lora.strength }));
      const loras = [...(pipeline.loras || []), ...selectedLoras];
      const paths = [...loras.map((lora) => lora.path), ...['turboLora', 'lightningLora', 'distilledLora', 'highLora', 'lowLora', 'lightxLora'].flatMap((key) => pipeline[key] ? [pipeline[key].path] : []),
        ...(pipeline.models?.dmdLora ? [pipeline.models.dmdLora] : []), ...(pipeline.models?.depthLora ? [pipeline.models.depthLora] : []), ...(pipeline.models?.identityLora ? [pipeline.models.identityLora] : []), ...(['distilledLora', 'faceLora', 'gemmaLora'].flatMap(key => params.engine === 'ltx_faceid' && pipeline.models?.[key] ? [pipeline.models[key]] : []))];
      if (new Set(paths).size !== paths.length) throw problem('A LoRA is selected twice. The selected workflow already includes its required acceleration adapter.');
      const loraMetadata = selectedLoras.map((lora) => ({ name: path.basename(lora.path), strength: lora.strength }));
      if (job.cancelled) throw problem('The operation was cancelled.', 'cancelled', 409);
      fs.mkdirSync(imagesDir, { recursive: true }); if (video) fs.mkdirSync(videosDir, { recursive: true }); job.phase = 'queued';
      const { refImages, refVideos, refAudios, maskImageName, audioName, videoName, driveVideoName, driveDurSeconds, matteName, videoFinishing, imageFinishing, autoMotionPrompt, preparedMotionPrompt, turboStrength, regions, targetShortEdge, loras: _loras, ...workerParams } = params;
      if (params.engine === 'video_alpha_export') for (const key of ['seed', 'width', 'height', 'frames', 'fps']) delete workerParams[key];
      if (params.engine === 'video_upscale' && params.method === 'rtx') for (const key of ['method', 'seed']) delete workerParams[key];
      hooks.onQueued?.({ jobId: id, seed: params.seed });
      let promptPreparation = null;
      const onProgress = (progress) => {
        job.progress = progress; job.timing = recordProgress(job.timing, progress, now());
        if (job.chainTiming) job.chainTiming = recordProgress(job.chainTiming, progress, now());
        emit('nativeProgress', { profileId, jobId: id, engine: params.engine, ...progress, ...jobTiming(job) });
      };
      (async () => {
        if (promptPreparationNeeded(params, externalPromptAi, localPromptAi)) {
          job.phase = 'preparing'; job.timing.comparable = false; if (job.chainTiming) job.chainTiming.comparable = false;
          promptPreparation = await options.promptAi.prepare(params, { profileId, signal: job.controller.signal, onProgress });
          if (job.cancelled) throw problem('The operation was cancelled.', 'cancelled', 409);
          workerParams.prompt = promptPreparation.prompt; workerParams.enhance = false;
        }
        if (params.engine !== 'krea2') delete workerParams.enhance;
        job.phase = 'queued';
        return engine.generate({ ...workerParams, ...pipeline, ...(params.loras ? { loras } : {}), ...media, ...(maskPath ? { maskPath } : {}), ...(audioPath ? { audioPath } : {}), ...(videoPath ? params.engine === 'video_alpha_export' ? { sourceVideoPath: videoPath, mattePath } : { videoPath } : {}), jobId: id,
        ...(['video_upscale', 'video_interpolate', 'ltx25_alpha', 'video_alpha_export'].includes(params.engine) ? {} : { images }), outputPath, ...(video ? { previewPath } : {}) }, {
        onProgress(progress) {
          job.phase = job.cancelled ? 'cancelling' : 'running'; job.progress = progress;
          job.timing = recordProgress(job.timing, progress, now());
          if (job.chainTiming) job.chainTiming = recordProgress(job.chainTiming, progress, now());
          emit('nativeProgress', { profileId, jobId: id, engine: params.engine, ...progress, ...jobTiming(job) });
        },
      });
      })().then(async (result) => {
        if (promptPreparation) result = { ...result, refinedPrompt: promptPreparation.prompt };
        if (job.cancelled) throw problem('The operation was cancelled.', 'cancelled', 409);
        const dimensions = await verifyOutput(result.path, outputPath, params.engine === 'video_alpha_export' ? params.format : video ? 'video' : 'image');
        if (upscalePlan && (dimensions.width !== upscalePlan.outputWidth || dimensions.height !== upscalePlan.outputHeight)) {
          throw problem('The upscaler returned a different size from the requested output. The original is preserved.', 'invalid_output', 502);
        }
        if (video) Object.assign(dimensions, await verifyOutput(result.previewPath, previewPath, 'image'));
        if (job.cancelled) throw problem('The operation was cancelled.', 'cancelled', 409);
        const expectedVideo = params.engine === 'video_interpolate' ? { ...params, frames: params.frames * params.multiplier, fps: params.fps * params.multiplier } : params;
        if (video && !videoOutputMatches(expectedVideo, dimensions, result, params.engine === 'video_upscale' ? params.scale : 1)) {
          if (params.engine === 'video_interpolate') throw problem('Smooth returned an unexpected frame count, frame rate, or size. The original video is preserved.', 'invalid_output', 502);
          job.timing.comparable = false;
          if (job.chainTiming) job.chainTiming.comparable = false;
        }
        const nativeTiming = completeTiming(job.timing, now());
        if (imageFinishPlan && (dimensions.width !== imageFinishPlan.sourceDimensions.width || dimensions.height !== imageFinishPlan.sourceDimensions.height)) job.chainTiming.comparable = false;
        const sourceFile = !video && params.engine !== 'upscale' && images[0] ? await require('./native-image-composite').copySourceImage(images[0], imagesDir, id, options.inputDimensions, unsavedFiles, () => job.cancelled) : null;
        if (job.cancelled) throw problem('The operation was cancelled.', 'cancelled', 409);
        const item = { id, file: id + '.png', mode: video ? 'video' : images.length && !['depth', 'style'].includes(params.imageGuideMode) ? 'edit' : 't2i', backend: 'native',
          ...(sourceFile ? { sourceFile, sourceItemId: require('./native-ui-compat').galleryInputId(params.refImages[0]) || undefined } : {}),
          durationMs: nativeTiming.durationMs, nativeTiming,
          ...(result.memoryPolicy ? { memoryPolicy: result.memoryPolicy, gpuMemory: result.gpuMemory } : {}),
          imageEngine: !video ? params.engine : undefined, editEngine: images.length && !video && !['depth', 'style'].includes(params.imageGuideMode) ? (params.identityEdit ? 'krea2ref' : params.remix ? 'krea2remix' : params.engine === 'klein' ? params.variant : params.engine) : undefined,
          ...(params.identityEdit ? { krea2RefBoost: params.refBoost } : {}),
          profileId, prompt: params.prompt || promptPreparation?.prompt || (params.engine === 'ltx25_alpha' ? 'Alpha matte' : video ? 'Restored video' : 'Upscaled image'), ...(typeof result.refinedPrompt === 'string' ? { refinedPrompt: result.refinedPrompt } : {}), ...dimensions, seed: params.seed, steps: params.steps, cfg: params.cfg ?? 1,
          loras: loraMetadata,
          refImages: params.refImages, nativeParams: params.engine === 'upscale' && params.targetShortEdge !== undefined ? { ...params, scale: undefined } : params,
          ...(promptPreparation ? { promptAi: { provider: promptPreparation.provider, model: promptPreparation.model } } : {}), turbo: params.turbo, folder: null, createdAt: Date.now(),
          ...(params.regions?.length ? { regions: reusableRegions(params.regions), regionSettings: params.regionSettings } : {}),
          ...(params.engine === 'qwen' ? { qwenQuality: params.quality } : {}),
          ...(params.outpaint ? { editOutpaint: result.outpaint || { ...params.outpaint, finalWidth: dimensions.width, finalHeight: dimensions.height }, composite: params.outpaint.preserve } : {}),
          ...(params.maskImageName ? { maskImageName: params.maskImageName, editMaskInfluence: Math.round((params.denoise ?? 1) * 100), editMaskExpand: params.maskExpand } : {}),
          ...(params.engine === 'upscale' ? { upscaleEngine: 'native-' + params.method, upscaleMethod: params.method, scale: params.scale } : {}),
          videos: video ? [{ id, file: id + extension, createdAt: Date.now(), info: { engine: params.engine, backend: 'native', prompt: params.prompt,
            ...(promptPreparation ? { promptAi: { provider: promptPreparation.provider, model: promptPreparation.model } } : {}),
            ...(params.videoFinishing ? { videoFinishing: params.videoFinishing, chainId: id } : {}),
            ...(params.engine === 'video_alpha_export' ? { transparent: true, format: params.format, mimeType: { prores: 'video/quicktime', webm: 'video/webm', gif: 'image/gif' }[params.format], audioTranscoded: result.audioTranscoded === true,
              ...(params.quality ? { quality: params.quality, codecCrf: result.codecCrf, alphaQualityRetried: result.alphaQualityRetried === true,
                alphaMaxError: result.alphaMaxError, alphaMeanError: result.alphaMeanError,
                alphaErrorOver16: result.alphaErrorOver16, alphaErrorOver32: result.alphaErrorOver32 } : {}),
              ...(params.format === 'gif' ? { gifSize: params.gifSize, alphaThreshold: 128, transparencyMode: 'binary', timingQuantumMs: 10, sourceFps: result.sourceFps,
                sourceWidth: result.sourceWidth, sourceHeight: result.sourceHeight } : {}) } : {}),
            ...(params.engine === 'ltx_faceid' ? { faceId: true, faceImageName: params.refImages[0], ...(params.audioName ? { audioName: params.audioName } : {}) } : {}),
            ...(params.engine === 'video_interpolate' ? { processed: 'interpolate', smooth: params.multiplier, exactFrameCount: true, sourceFrames: params.frames, sourceFps: params.fps, interpolationTailHoldFrames: result.interpolationTailHoldFrames } : {}),
            ...(params.engine === 'ltx25_alpha' ? { ...alphaResultMetadata(result, params.alphaModelMode), alphaSegments: result.alphaSegments, alphaWindowFrames: result.alphaWindowFrames, alphaOverlapFrames: result.alphaOverlapFrames,
              alphaInferenceWidth: result.alphaInferenceWidth, alphaInferenceHeight: result.alphaInferenceHeight, alphaResized: result.alphaResized === true } : {}),
            ...(typeof result.refinedPrompt === 'string' ? { refinedMotionPrompt: result.refinedPrompt } : {}),
            durationMs: nativeTiming.durationMs, nativeTiming,
            ...(result.memoryPolicy ? { memoryPolicy: result.memoryPolicy, gpuMemory: result.gpuMemory } : {}),
            ...dimensions, seed: params.seed, steps: params.steps, turbo: params.turbo, mode: params.mode,
            frames: result.frames, fps: result.fps, duration: result.duration, hasAudio: result.hasAudio, refImages: params.refImages } }] : [] };
        if (params.imageFinishing) item.imageFinishing = { chainId: id, sourceItemId: item.id, sourceFile: item.file,
          sourceWidth: item.width, sourceHeight: item.height, phase: 'upscale', requested: params.imageFinishing, generationDurationMs: item.durationMs };
        const stored = await saveItem(item);
        const saved = stored && typeof stored === 'object' && stored.id ? stored : item;
        unsavedFiles.delete(outputPath); unsavedFiles.delete(previewPath);
        if (sourceFile) unsavedFiles.delete(path.join(imagesDir, sourceFile));
        if (params.imageFinishing) {
          job.finishing = 'image-upscale';
          emit('nativeItemSaved', { profileId, jobId: id, itemId: saved.id, kind: 'image' });
          await runImageFinishing(item, saved, params, imageFinishPlan, job, unsavedFiles);
        }
        await runFinishing(item, saved, params, finishPipelines, job, unsavedFiles);
        emit('jobDone', { profileId, jobId: id, items: [saved] });
      }).catch(async (error) => {
        for (const file of unsavedFiles) await fs.promises.unlink(file).catch(() => {});
        emit('jobError', { profileId, jobId: id, message: error.message, code: error.code, finishing: job.finishing, originalPreserved: !!job.finishing });
      }).finally(() => jobs.delete(id));
      return { jobId: id, seed: params.seed, ...jobTiming(job) };
    } catch (error) { jobs.delete(id); throw error; }
  }
  const smartMask = createSmartMask({ engine, library, jobs, resolveInput, cacheDir, emit, libraryReady: options.libraryReady, refreshLibrary: options.refreshLibrary });
  const runDepthPreview = createDepthPreview({ engine, library, jobs, resolveInput, cacheDir, emit, libraryReady: options.libraryReady, refreshLibrary: options.refreshLibrary });
  const runSmartPlan = createSmartPlanner({ engine, library, jobs, resolveInput, cacheDir, emit, libraryReady: options.libraryReady, refreshLibrary: options.refreshLibrary });
  async function smartPlan(body, profileId, hooks) {
    if (modelTask) throw problem('Wait for the model download to finish.', 'native_busy', 409);
    return runSmartPlan(body, profileId, hooks);
  }
  async function depthPreview(body, profileId, hooks) {
    if (modelTask) throw problem('Wait for the model download to finish.', 'native_busy', 409);
    return runDepthPreview(body, profileId, hooks);
  }
  async function composite(params, profileId, hooks = {}) {
    if (!Array.isArray(params?.images) || params.images.length < 2 || params.images.length > 16 || !['strip', 'grid'].includes(params.layout)) throw problem('Choose two to sixteen saved images for a comparison.');
    if (jobs.size >= 20) throw problem('The native queue is full. Wait for a job to finish.', 'queue_full', 409);
    const id = crypto.randomUUID().replaceAll('-', ''), outputPath = path.join(imagesDir, id + '.png');
    const job = { id, activeId: id, profileId, engine: 'image_composite', phase: 'queued', cancelled: false,
      timing: createTiming({ engine: 'image_composite', layout: params.layout }, timingPipeline(), now()) };
    jobs.set(id, job);
    try {
      hooks.onQueued?.({ jobId: id });
      fs.mkdirSync(imagesDir, { recursive: true });
      engine.compositeImage({ ...params, outputPath, jobId: id }, { onProgress(progress) {
        job.phase = job.cancelled ? 'cancelling' : 'running'; job.progress = progress;
        job.timing = recordProgress(job.timing, progress, now());
        emit('nativeProgress', { profileId, jobId: id, engine: job.engine, ...progress, ...jobTiming(job) });
      } }).then(async (result) => {
        if (job.cancelled) throw problem('The comparison was cancelled.', 'cancelled', 409);
        const dimensions = await verifyOutput(result.path, outputPath, 'image');
        if (job.cancelled) throw problem('The comparison was cancelled.', 'cancelled', 409);
        const timing = completeTiming(job.timing, now());
        const saved = await hooks.save({ id, file: id + '.png', ...dimensions, createdAt: now(), durationMs: timing.durationMs, nativeTiming: timing });
        emit('jobDone', { profileId, jobId: id, items: [saved] });
      }).catch(async (error) => {
        await fs.promises.unlink(outputPath).catch(() => {});
        emit('jobError', { profileId, jobId: id, message: error.message, code: error.code });
      }).finally(() => jobs.delete(id));
      return { jobId: id, ...jobTiming(job) };
    } catch (error) {
      jobs.delete(id);
      emit('jobError', { profileId, jobId: id, message: error.message, code: error.code });
      throw error;
    }
  }
  async function videoComposite(params, profileId, hooks = {}) {
    if (!finishingCapabilities().videoComposite) throw problem('Video comparison is unavailable. Update the native engine.', 'native_unsupported', 409);
    if (jobs.size >= 20) throw problem('The native queue is full. Wait for a job to finish.', 'queue_full', 409);
    if (!params || Object.keys(params).some((key) => !['sourceVideoPath', 'driveVideoPath', 'driveStartSeconds'].includes(key))
      || !path.isAbsolute(params.sourceVideoPath || '') || !path.isAbsolute(params.driveVideoPath || '')
      || !Number.isFinite(params.driveStartSeconds) || params.driveStartSeconds < 0 || params.driveStartSeconds > 86400) throw problem('Choose valid saved videos and a trim for comparison.');
    const id = crypto.randomUUID().replaceAll('-', ''), outputPath = path.join(videosDir, id + '.mp4'), previewPath = path.join(imagesDir, id + '.png');
    const job = { id, activeId: id, profileId, engine: 'video_composite', phase: 'queued', cancelled: false,
      timing: createTiming({ engine: 'video_composite' }, timingPipeline(), now()) };
    jobs.set(id, job);
    try {
      hooks.onQueued?.({ jobId: id });
      fs.mkdirSync(videosDir, { recursive: true }); fs.mkdirSync(imagesDir, { recursive: true });
      engine.generate({ ...params, engine: 'video_composite', outputPath, previewPath, jobId: id }, { onProgress(progress) {
        job.phase = job.cancelled ? 'cancelling' : 'running'; job.progress = progress;
        job.timing = recordProgress(job.timing, progress, now());
        emit('nativeProgress', { profileId, jobId: id, engine: job.engine, ...progress, ...jobTiming(job) });
      } }).then(async (result) => {
        if (job.cancelled) throw problem('The comparison was cancelled.', 'cancelled', 409);
        await verifyOutput(result.path, outputPath, 'video');
        const dimensions = await verifyOutput(result.previewPath, previewPath, 'image');
        if (result.width !== dimensions.width || result.height !== dimensions.height || !Number.isInteger(result.frames)
          || result.frames < 1 || result.frames > 481 || !Number.isFinite(result.fps) || result.fps < 1 || result.fps > 120) throw problem('The comparison returned invalid media.', 'native_invalid_result');
        // Existing gallery video entries share their parent's poster. This
        // temporary PNG verifies decoded dimensions but is not a new asset.
        await fs.promises.unlink(previewPath);
        if (job.cancelled) throw problem('The comparison was cancelled.', 'cancelled', 409);
        const timing = completeTiming(job.timing, now());
        const saved = await hooks.save({ id, file: id + '.mp4', ...dimensions,
          frames: result.frames, fps: result.fps, duration: result.frames / result.fps, hasAudio: result.hasAudio === true,
          createdAt: now(), durationMs: timing.durationMs, nativeTiming: timing });
        emit('jobDone', { profileId, jobId: id, items: [saved] });
      }).catch(async (error) => {
        await Promise.all([outputPath, previewPath].map((file) => fs.promises.unlink(file).catch(() => {})));
        emit('jobError', { profileId, jobId: id, message: error.message, code: error.code });
      }).finally(() => jobs.delete(id));
      return { jobId: id, ...jobTiming(job) };
    } catch (error) { jobs.delete(id); throw error; }
  }
  return { status, installModel, generate, composite, videoComposite, smartMask, depthPreview, smartPlan, estimate, busy: () => !!modelTask || jobs.size > 0 || !!engine.status().busy,
    async cancel(id, profileId) { if (!jobs.has(id) || jobs.get(id).profileId !== profileId) throw problem('Job not found.', 'not_found', 404);
      const job = jobs.get(id); job.cancelled = true; job.controller?.abort(); if (job.phase === 'preparing') return { cancelled: true }; job.phase = 'cancelling'; return engine.cancel(job.activeId); },
    async cancelModel() { if (modelTask) await engine.cancel(modelJobId); }, start: async () => { const result = await engine.start(); await refreshCapabilities(); return result; }, stop: () => engine.stop() };
}
module.exports = { createNativeStudio, generationRequest };
