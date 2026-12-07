(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixNativeUpscaleSize = api;
})(typeof globalThis === 'object' ? globalThis : this, function() {
'use strict';

function invalid(message) { return Object.assign(new Error(message), { status: 400, code: 'invalid_params' }); }
function upscaleGeometry(params, source) {
  const width = source?.width, height = source?.height;
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw invalid('Could not read the source image dimensions.');
  const target = params.targetShortEdge;
  if (target !== undefined && (!Number.isSafeInteger(target) || target < 256 || target > 8192)) throw invalid('Choose a whole target resolution between 256 and 8192 pixels.');
  const scale = target === undefined ? params.scale : target / Math.min(width, height);
  if (!Number.isFinite(scale) || scale < 1 || scale > 4) throw invalid('Choose a target between the original size and 4× its short side.');
  const outputWidth = Math.round(width * scale), outputHeight = Math.round(height * scale);
  const maxSide = params.method === 'seedvr2' ? 8192 : 16384;
  const maxPixels = (params.method === 'seedvr2' ? 16 : 64) * 1024 * 1024;
  if (Math.max(outputWidth, outputHeight) > maxSide || outputWidth * outputHeight > maxPixels) {
    throw invalid(`${params.method === 'seedvr2' ? 'SeedVR2' : 'This upscale'} supports up to ${maxSide} pixels per side and ${maxPixels / 1024 / 1024} megapixels. Choose a smaller output.`);
  }
  return { scale, sourceWidth: width, sourceHeight: height, outputWidth, outputHeight };
}
return Object.freeze({ upscaleGeometry });
});
