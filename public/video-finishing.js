(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixVideoFinishing = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  function normalize(value) { return { alphaMatte: value?.alphaMatte === true, upscale: value?.upscale === 'rtx' ? 'rtx' : 'none',
    ...(value?.alphaModelMode === 'int8' ? { alphaModelMode: 'int8' } : {}),
    ...(value?.interpolate !== undefined ? { interpolate: value.interpolate } : {}) }; }
  function alphaMaxFrames(capabilities = {}) { return capabilities.alphaMatteMaxFrames === 481 ? 481 : 145; }
  function alphaDetail(capabilities = {}) { return `LTX 2.5 Beta · up to ${alphaMaxFrames(capabilities)} frames`; }
  function dimensions(request) {
    const step = ['ltx25', 'eros'].includes(request.engine) ? 64 : request.engine === 'wan' ? 16 : 32;
    const width = Number(request.width || 0), height = Number(request.height || 0);
    const scale = request.fromGallery && ['ltx25', 'eros'].includes(request.engine) ? Math.min(1, 1280 / Math.max(1, width, height)) : 1;
    return { width: Math.max(256, Math.round(width * scale / step) * step),
      height: Math.max(256, Math.round(height * scale / step) * step) };
  }
  function frames(request) {
    if (Number.isFinite(Number(request.frames)) && Number(request.frames) > 0) return Number(request.frames);
    if (request.engine === 'scail') {
      const fps = Number(request.scailFps ?? request.fps) === 24 ? 24 : 16;
      const seconds = Math.min(Number(request.seconds) || 5, Number(request.driveDurSeconds) > 0 ? Number(request.driveDurSeconds) : Infinity);
      const budget = Math.floor(seconds * fps + 1e-7);
      return Math.max(5, Math.floor((budget - 1) / 4) * 4 + 1);
    }
    const seconds = Math.max(1, Number(request.seconds) || 5);
    if (request.engine === 'wan') return Math.max(5, Math.round(seconds * 16 / 4) * 4 + 1);
    if (request.engine === 'h3') { const raw = Math.round(Math.max(5, seconds) * 24); return raw + ((5 - raw % 17 + 17) % 17); }
    return Math.max(25, Math.round(seconds * 24 / 8) * 8 + 1);
  }
  function preflight(request, capabilities = {}) {
    const selected = normalize(request.videoFinishing), errors = [];
    const multiplier = selected.interpolate ?? (request.smooth !== undefined ? Number(request.smooth) : 1);
    const sourceFrames = frames(request), fps = request.engine === 'wan' ? 16 : request.engine === 'scail' ? (Number(request.scailFps ?? request.fps) === 24 ? 24 : 16) : Number(request.fps) || 24;
    const finishedFrames = sourceFrames * multiplier, finishedFps = fps * multiplier;
    if (multiplier !== 1 && (request.native === true || selected.interpolate !== undefined)) {
      selected.interpolate = multiplier;
      if (![2, 4].includes(multiplier)) errors.push('Choose 2× or 4× Smooth.');
      else if (capabilities.videoInterpolation !== true) errors.push('Update Mix Studio to use RIFE Smooth.');
      const size = dimensions(request);
      if (sourceFrames < 2 || sourceFrames > 481 || fps > 60 || size.width > 2048 || size.height > 2048 || size.width * size.height > 4194304) errors.push('Smooth supports 2–481 source frames, up to 60 fps and 2048 × 2048. Shorten or resize this clip.');
      if ((selected.alphaMatte || selected.upscale === 'rtx') && (finishedFrames > alphaMaxFrames(capabilities) || finishedFps > 120)) errors.push('Smooth runs before Alpha and RTX. Shorten the clip or lower Smooth to stay within 481 frames and 120 fps afterward.');
    }
    if (selected.alphaMatte) {
      if (selected.alphaModelMode === 'int8' && !capabilities.alphaModelModes?.includes('int8')) errors.push('INT8 Alpha is unavailable in this setup. Update Mix Studio or use your configured Alpha models.');
      if (capabilities.alphaMatte !== true) errors.push('Automatic alpha mattes are unavailable in this setup.');
      else {
        const size = dimensions(request), scale = request.fourK ? 2 : 1;
        if (finishedFrames > alphaMaxFrames(capabilities)) errors.push(`Alpha matte supports up to ${alphaMaxFrames(capabilities)} frames. Shorten this clip before generating.`);
        if (capabilities.alphaMatteAutoResize === true) {
          const maxWidth = Math.min(4096, Number(capabilities.alphaMatteMaxWidth) || 4096);
          const maxHeight = Math.min(4096, Number(capabilities.alphaMatteMaxHeight) || 4096);
          const maxPixels = Math.min(8388608, Number(capabilities.alphaMatteMaxPixels) || 8388608);
          if (size.width * scale > maxWidth || size.height * scale > maxHeight || size.width * size.height * scale * scale > maxPixels) errors.push(`Alpha matte supports up to ${maxWidth} × ${maxHeight} and eight megapixels. Reduce the generation resolution.`);
        } else if (size.width * scale > 1920 || size.height * scale > 1088) errors.push('Alpha matte supports up to 1920 × 1088. Reduce the generation resolution.');
      }
    }
    if (selected.upscale === 'rtx' && capabilities.videoRtxUpscale !== true) errors.push('RTX video upscaling is unavailable on this computer.');
    return { ready: errors.length === 0, errors, selected, frames: finishedFrames, sourceFrames, fps: finishedFps };
  }
  function statusForVideo(item, video) {
    const recorded = video?.info?.finishing;
    if (!recorded) return null;
    // Derived clips retain the source metadata from when their stage started.
    // The original owns the current status and measured total for the chain.
    const source = item?.videos?.find((entry) => entry.id === recorded.sourceVideoId);
    const current = source?.info?.finishing;
    return current?.chainId && current.chainId === recorded.chainId ? current : recorded;
  }
  function existingAlphaExport(item, pair, format, quality, gifSize) {
    if (!pair?.source?.id || !pair?.matte?.id || !['prores', 'webm', 'gif'].includes(format)) return null;
    const extension = { prores: '.mov', webm: '.webm', gif: '.gif' }[format];
    return [...(item?.alphaExports || []), ...(item?.videos || [])].findLast((video) => video.info?.transparent === true && video.info.processed === 'alpha-export'
      && video.info.sourceVideoId === pair.source.id && video.info.alphaMatteId === pair.matte.id
      && String(video.file || '').toLowerCase().endsWith(extension)
      && (video.info.format || video.info.nativeParams?.format) === format
      && (format !== 'webm' || !quality || (video.info.quality || video.info.nativeParams?.quality) === quality)
      && (format !== 'gif' || !gifSize || (video.info.gifSize || video.info.nativeParams?.gifSize || 'original') === gifSize)) || null;
  }
  function gifExportError(pair, capabilities = {}) {
    const limit = Math.min(50, Number(capabilities.alphaGifMaxFps) || 50);
    return Number(pair?.source?.info?.fps) > limit ? `GIF supports up to ${limit} fps. Save a transparent video to keep this frame rate.` : '';
  }
  function galleryItem(item) {
    const exports = (item?.videos || []).filter(video => video.info?.processed === 'alpha-export');
    return exports.length ? { ...item, videos: item.videos.filter(video => video.info?.processed !== 'alpha-export'),
      alphaExports: [...(item.alphaExports || []), ...exports] } : item;
  }
  return { normalize, dimensions, frames, preflight, statusForVideo, alphaMaxFrames, alphaDetail, existingAlphaExport, gifExportError, galleryItem };
});
