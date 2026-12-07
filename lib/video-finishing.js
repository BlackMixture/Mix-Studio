'use strict';

const ALPHA_MAX_FRAMES = 481;
const ALPHA_MAX_SIDE = 4096;
const ALPHA_MAX_PIXELS = 8388608;

function invalid(message, code = 'video_finishing_invalid', status = 400) {
  return Object.assign(new Error(message), { code, status });
}
function alphaModelMode(value) {
  if (value !== undefined && !['configured', 'int8'].includes(value)) throw invalid('Choose Configured models or INT8 models for Alpha Gen.');
  return value;
}
function normalizeVideoFinishing(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['alphaMatte', 'upscale', 'alphaModelMode', 'interpolate'].includes(key))
    || (value.alphaMatte !== undefined && typeof value.alphaMatte !== 'boolean')
    || (value.upscale !== undefined && !['none', 'rtx'].includes(value.upscale))) {
    throw invalid('Choose Alpha matte and/or RTX video upscale for finishing.');
  }
  if (value.interpolate !== undefined && ![2, 4].includes(value.interpolate)) throw invalid('Choose 2× or 4× Smooth.');
  const mode = alphaModelMode(value.alphaModelMode);
  return { alphaMatte: value.alphaMatte === true, upscale: value.upscale || 'none', ...(mode ? { alphaModelMode: mode } : {}), ...(value.interpolate ? { interpolate: value.interpolate } : {}) };
}
function validateInterpolationGeometry(params) {
  if (![2, 4].includes(params.multiplier) || !Number.isInteger(params.frames) || params.frames < 2 || params.frames > 481
    || !Number.isFinite(params.fps) || params.fps < 1 || params.fps > 60
    || !Number.isInteger(params.width) || !Number.isInteger(params.height)
    || params.width < 32 || params.height < 32 || params.width > 2048 || params.height > 2048
    || params.width % 2 || params.height % 2 || params.width * params.height > 4194304) {
    throw invalid('Smooth requires 2–481 source frames, 1–60 fps, and even dimensions from 32 to 2048 pixels. Choose 2× or 4× interpolation.');
  }
  return { width: params.width, height: params.height, frames: params.frames * params.multiplier, fps: params.fps * params.multiplier };
}
function validateFinishingGeometry(params) {
  const finish = normalizeVideoFinishing(params.videoFinishing);
  if (finish?.interpolate) {
    const output = validateInterpolationGeometry({ ...params, fps: params.fps ?? (params.engine === 'h3' ? 24 : undefined), multiplier: finish.interpolate });
    params = { ...params, ...output };
    if ((finish.alphaMatte || finish.upscale === 'rtx') && (params.frames > ALPHA_MAX_FRAMES || params.fps > 120)) {
      throw invalid('Smooth runs before Alpha and RTX. Their input must stay within 481 frames and 120 fps after interpolation. Shorten the clip or lower Smooth before generating.');
    }
  }
  if (finish?.alphaMatte && (!Number.isInteger(params.frames) || params.frames < 2 || params.frames > ALPHA_MAX_FRAMES
    || !Number.isInteger(params.width) || !Number.isInteger(params.height)
    || params.width < 32 || params.height < 32 || params.width > ALPHA_MAX_SIDE || params.height > ALPHA_MAX_SIDE
    || params.width * params.height > ALPHA_MAX_PIXELS
    || params.width % 2 || params.height % 2)) {
    throw invalid(`Automatic Alpha matte requires 2–${ALPHA_MAX_FRAMES} source frames and even dimensions up to 4096 pixels per side and eight megapixels. Shorten or resize the video before generating.`);
  }
  if (finish?.alphaMatte && Math.min(params.width, params.height) * Math.min(1, 1920 / params.width, 1088 / params.height) < 32) {
    throw invalid('This video’s aspect ratio is too narrow for Alpha Gen. Crop or resize the video first.');
  }
  if (finish?.upscale === 'rtx' && (!params.width || !params.height || Math.max(params.width, params.height) * 2 > 4096 || params.width * params.height * 4 > 8388608)) {
    throw invalid('RTX finishing uses 2× upscale, up to 4096 pixels per side and eight megapixels.');
  }
  return finish;
}
function alphaExportSource(item, matteId, format, sourceVideoId) {
  if (!['prores', 'webm', 'gif'].includes(format)) throw invalid('Choose ProRes 4444, WebM alpha, or transparent GIF export.');
  const matte = item?.videos?.find((video) => video.id === matteId);
  if (!matte?.info?.alphaMatte || !matte.info.parentVideoId) throw invalid('Choose an alpha matte belonging to this video.', 'not_found', 404);
  const original = item.videos.find((video) => video.id === matte.info.parentVideoId && !video.info?.alphaMatte && !video.info?.transparent);
  if (!original) throw invalid('The original video for this matte is no longer available.', 'not_found', 404);
  // Prefer the explicit finishing-chain upscale only, never an unrelated edit.
  const upscaled = item.videos.findLast((video) => video.info?.processed === 'upscale'
    && video.info.upscaleEngine === 'rtx' && video.info.parentVideoId === original.id && video.info.alphaMatteId === matte.id);
  const source = sourceVideoId ? item.videos.find((video) => video.id === sourceVideoId) : upscaled || original;
  if (!source || (source.id !== original.id && !(source.info?.processed === 'upscale' && source.info.upscaleEngine === 'rtx'
    && source.info.parentVideoId === original.id && source.info.alphaMatteId === matte.id
    && (!matte.info.chainId || source.info.chainId === matte.info.chainId)))) {
    throw invalid('Choose this matte’s original video or its linked RTX upscale.', 'not_found', 404);
  }
  return { matte, original, source, format };
}
function alphaExportQuality(format, quality) {
  if (format === 'webm') {
    const value = quality === undefined ? 'share' : quality;
    if (!['share', 'high'].includes(value)) throw invalid('Choose Share or High quality for WebM.');
    return value;
  }
  if (quality !== undefined) throw invalid('GIF and ProRes use their fixed format settings.');
  return undefined;
}
function alphaGifSize(format, size) {
  if (format === 'gif') {
    const value = size === undefined ? 'compact' : size;
    if (!['compact', 'original'].includes(value)) throw invalid('Choose Compact or Original resolution for GIF.');
    return value;
  }
  if (size !== undefined) throw invalid('GIF size choices only apply to GIF downloads.');
  return undefined;
}
module.exports = { ALPHA_MAX_FRAMES, ALPHA_MAX_SIDE, ALPHA_MAX_PIXELS, alphaModelMode, normalizeVideoFinishing, validateInterpolationGeometry, validateFinishingGeometry, alphaExportSource, alphaExportQuality, alphaGifSize };
