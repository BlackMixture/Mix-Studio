'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

function fail(message, code = 'depth_preview_invalid', status = 400) { return Object.assign(new Error(message), { code, status }); }
function depthPreviewRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['imageName', 'width', 'height'].includes(key))
    || typeof body.imageName !== 'string' || !/^[\w.-]{1,255}$/.test(body.imageName)) throw fail('Choose one owned guide image.');
  const width = body.width ?? 1024, height = body.height ?? 1024;
  if (![width, height].every(n => Number.isInteger(n) && n >= 256 && n <= 2048 && n % 16 === 0) || width * height > 1048576) throw fail('Choose a depth canvas up to one megapixel, aligned to 16 pixels.');
  return { imageName: body.imageName, width, height };
}
function createDepthPreview({ engine, library, jobs, resolveInput, cacheDir, emit, libraryReady, refreshLibrary }) {
  return async function depthPreview(body, profileId, { signal } = {}) {
    const params = depthPreviewRequest(body), id = crypto.randomUUID().replaceAll('-', '');
    if (jobs.size >= 8) throw fail('Wait for a queued generation to finish.', 'native_busy', 409);
    const job = { id, activeId: id, profileId, engine: 'depth_preview', phase: 'preparing', cancelled: false };
    jobs.set(id, job);
    let temporary, submitted = false;
    const check = () => { if (job.cancelled || signal?.aborted) throw fail('Depth preview cancelled.', 'cancelled', 409); };
    const abort = () => { job.cancelled = true; if (submitted) { job.phase = 'cancelling'; Promise.resolve(engine.cancel(id)).catch(() => {}); } };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      check(); await libraryReady; await refreshLibrary?.(); check();
      const pipeline = library?.resolvePipeline('depth_preview');
      if (!pipeline?.models?.depth) throw fail('Select an existing DA3-Large model.', 'model_missing', 409);
      const image = await resolveInput(params.imageName, profileId, 'image'); check();
      const folder = path.join(cacheDir, 'depth-previews'); await fs.mkdir(folder, { recursive: true });
      temporary = await fs.mkdtemp(path.join(folder, 'depth-')); check();
      const outputPath = path.join(temporary, 'depth.png');
      job.phase = 'queued'; submitted = true;
      const task = engine.generate({ engine: 'depth_preview', models: pipeline.models, images: [image], width: params.width, height: params.height,
        seed: 0, jobId: id, outputPath }, { onProgress(progress) {
        job.phase = job.cancelled ? 'cancelling' : 'running'; job.progress = progress;
        emit('nativeProgress', { profileId, jobId: id, engine: 'depth_preview', ...progress });
      } });
      if (signal?.aborted || job.cancelled) abort();
      const result = await task; check();
      const stat = await fs.lstat(outputPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 33 || stat.size > 8 * 1024 * 1024 || result.path !== outputPath) throw fail('Depth preview returned an invalid image.', 'depth_preview_output', 502);
      const bytes = await fs.readFile(outputPath); check();
      if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || bytes.toString('ascii', 12, 16) !== 'IHDR'
        || bytes.readUInt32BE(16) !== params.width || bytes.readUInt32BE(20) !== params.height
        || result.width !== params.width || result.height !== params.height) throw fail('Depth preview returned inconsistent dimensions.', 'depth_preview_output', 502);
      return { bytes, jobId: id, width: params.width, height: params.height };
    } catch (error) {
      if ([403, 404].includes(error.status)) throw fail('The source image is not available in this profile.', 'depth_preview_source', error.status);
      if (error.code === 'cancelled') throw fail('Depth preview cancelled.', 'cancelled', 409);
      if (['model_missing', 'model_unsupported', 'unsupported_model'].includes(error.code)) throw fail('Select a compatible existing DA3-Large model.', 'model_missing', 409);
      if (error.code === 'depth_preview_output') throw error;
      console.error('[native-depth-preview]', error);
      throw fail('Depth preview could not complete. Check desktop diagnostics and try again.', 'depth_preview_failed', 500);
    } finally {
      signal?.removeEventListener('abort', abort);
      try { if (temporary) await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch { /* A temporary filesystem lock must not retain the job. */ }
      finally { jobs.delete(id); }
    }
  };
}
module.exports = { depthPreviewRequest, createDepthPreview };
