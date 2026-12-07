'use strict';

const IMAGE_ENGINES = new Set(['krea2', 'qwen', 'klein4']);
// These are the direct Qwen Edit worker's output buckets, not reference-image sizes.
const QWEN_BUCKETS = [[672, 1568], [688, 1504], [720, 1456], [752, 1392], [800, 1328], [832, 1248],
  [880, 1184], [944, 1104], [1024, 1024], [1104, 944], [1184, 880], [1248, 832],
  [1328, 800], [1392, 752], [1456, 720], [1504, 688], [1568, 672]];

function invalid(message, code = 'image_finishing_invalid') {
  return Object.assign(new Error(message), { code, status: 400 });
}
function normalizeImageFinishing(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['method', 'scale'].includes(key))
    || !['seedvr2', 'neural', 'lanczos'].includes(value.method)
    || typeof value.scale !== 'number' || !Number.isFinite(value.scale) || value.scale < 1 || value.scale > 4) {
    throw invalid('Choose SeedVR2, neural, or Lanczos finishing with a scale from 1× to 4×.');
  }
  return { method: value.method, scale: value.scale };
}
function dimensions(value) {
  if (!value || !Number.isSafeInteger(value.width) || !Number.isSafeInteger(value.height) || value.width <= 0 || value.height <= 0) {
    throw invalid('The source image dimensions could not be read. Choose a supported image before enabling automatic upscale.', 'image_finishing_dimensions');
  }
  return { width: value.width, height: value.height };
}
function needsSourceDimensions(params) {
  return Boolean(params.maskImageName || (params.outpaint?.preserve) || (params.engine === 'qwen' && !params.width));
}
function generationDimensions(params, source) {
  if (!IMAGE_ENGINES.has(params.engine)) throw invalid('Automatic image upscale is available after image generation or editing.');
  let { width, height } = params;
  if (params.outpaint?.preserve) {
    const input = dimensions(source), factor = params.outpaint.scale / 100, ratio = width / height;
    if (ratio >= input.width / input.height) {
      height = Math.max(256, Math.ceil(input.height / factor / 16) * 16);
      width = Math.max(256, Math.ceil(height * ratio / 16) * 16);
    } else {
      width = Math.max(256, Math.ceil(input.width / factor / 16) * 16);
      height = Math.max(256, Math.ceil(width / ratio / 16) * 16);
    }
  } else if (params.maskImageName && !params.outpaint) ({ width, height } = dimensions(source));
  else if (params.engine === 'qwen' && !width) {
    const input = dimensions(source), ratio = input.width / input.height;
    [width, height] = QWEN_BUCKETS.reduce((best, pair) => Math.abs(ratio - pair[0] / pair[1]) < Math.abs(ratio - best[0] / best[1]) ? pair : best);
  }
  dimensions({ width, height });
  if (Math.min(width, height) < 256 || Math.max(width, height) > 2048 || width * height > 2097152) {
    throw invalid('The generated image must be 256–2048 pixels per side and at most two megapixels before automatic upscale.');
  }
  return { width, height };
}
// Python/Pillow uses nearest-even rounding, including for fractional upscale factors.
function roundedPixels(value) {
  const lower = Math.floor(value);
  return value - lower === 0.5 ? lower + (lower % 2) : Math.round(value);
}
function validateImageFinishingGeometry(value, source) {
  const finish = normalizeImageFinishing(value), input = dimensions(source);
  const width = roundedPixels(input.width * finish.scale), height = roundedPixels(input.height * finish.scale);
  const maxEdge = finish.method === 'seedvr2' ? 8192 : 16384;
  const maxPixels = (finish.method === 'seedvr2' ? 16 : 64) * 1024 * 1024;
  if (Math.max(width, height) > maxEdge || width * height > maxPixels) {
    throw invalid(`${finish.method === 'seedvr2' ? 'SeedVR2' : 'Image'} finishing supports up to ${maxEdge} pixels per side and ${maxPixels / (1024 * 1024)} megapixels. Reduce the scale or generation size.`);
  }
  return { width, height };
}

module.exports = { normalizeImageFinishing, needsSourceDimensions, generationDimensions, validateImageFinishingGeometry };
