'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

function fail(message, code = 'smart_mask_invalid', status = 400) { return Object.assign(new Error(message), { code, status }); }
function request(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['imageName', 'prompt', 'points'].includes(key))
    || typeof body.imageName !== 'string' || !/^[\w.-]+$/.test(body.imageName) || body.imageName.length > 255) throw fail('Choose one owned source image.');
  const prompt = body.prompt ?? '', points = body.points ?? [];
  if (typeof prompt !== 'string' || prompt.length > 240 || prompt.includes('\0') || !Array.isArray(points) || points.length > 10) throw fail('Describe an object or choose up to ten selection points.');
  const normalized = points.map((p) => {
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join(',') !== 'foreground,x,y'
      || typeof p.foreground !== 'boolean' || !['x', 'y'].every((key) => typeof p[key] === 'number' && Number.isFinite(p[key]) && p[key] >= 0 && p[key] <= 1)) throw fail('Selection points must lie inside the image.');
    return { x: p.x, y: p.y, foreground: p.foreground };
  });
  if (!!prompt.trim() === !!normalized.length || (normalized.length && !normalized.some((p) => p.foreground))) throw fail('Describe an object or add a positive selection point, separately.');
  return { imageName: body.imageName, prompt: prompt.trim(), points: normalized };
}

function createSmartMask({ engine, library, jobs, resolveInput, cacheDir, emit, libraryReady, refreshLibrary }) {
  return async function smartMask(body, profileId, { signal } = {}) {
    const params = request(body);
    if (signal?.aborted) throw fail('Selection cancelled.', 'cancelled', 409);
    if (jobs.size >= 20) throw fail('The native queue is full.', 'queue_full', 409);
    const id = crypto.randomUUID().replaceAll('-', '');
    const job = { id, activeId: id, profileId, engine: 'smart_mask', phase: 'preparing', cancelled: false };
    jobs.set(id, job);
    let temporary, submitted = false;
    const check = () => { if (job.cancelled || signal?.aborted) throw fail('Selection cancelled.', 'cancelled', 409); };
    const abort = () => {
      job.cancelled = true;
      if (submitted) { job.phase = 'cancelling'; Promise.resolve(engine.cancel(id)).catch(() => {}); }
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await libraryReady; await refreshLibrary?.(); check();
      const pipeline = library?.resolvePipeline('smart_mask');
      if (!pipeline?.models?.sam) throw fail('Select an existing SAM checkpoint in Models & storage.', 'model_missing', 409);
      const image = await resolveInput(params.imageName, profileId, 'image'); check();
      const folder = path.join(cacheDir, 'selections');
      await fs.mkdir(folder, { recursive: true });
      temporary = await fs.mkdtemp(path.join(folder, 'mask-')); check();
      const outputPath = path.join(temporary, 'mask.png');
      job.phase = 'queued'; submitted = true;
      const task = engine.generate({ engine: 'smart_mask', models: pipeline.models, images: [image], prompt: params.prompt, points: params.points, seed: 0, outputPath, jobId: id }, {
        onProgress(progress) {
          job.phase = job.cancelled ? 'cancelling' : 'running'; job.progress = progress;
          emit('nativeProgress', { profileId, jobId: id, engine: 'smart_mask', ...progress });
        },
      });
      // An abort between enqueue and this check still cancels that exact job.
      if (signal?.aborted || job.cancelled) abort();
      const result = await task; check();
      const stat = await fs.lstat(outputPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 33 || stat.size > 8 * 1024 * 1024
        || result.path !== outputPath) throw fail('Smart Select returned an invalid mask.', 'smart_mask_output', 502);
      const bytes = await fs.readFile(outputPath); check();
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.toString('ascii', 12, 16) !== 'IHDR') throw fail('Smart Select returned an invalid image.', 'smart_mask_output', 502);
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      if (!width || !height || width * height > 16 * 1024 * 1024 || width !== result.width || height !== result.height || typeof result.empty !== 'boolean') throw fail('Smart Select returned inconsistent dimensions.', 'smart_mask_output', 502);
      return { jobId: id, width, height, empty: result.empty, dataUrl: 'data:image/png;base64,' + bytes.toString('base64') };
    } catch (error) {
      if (error.code !== 'cancelled' && error.status !== 404 && error.status !== 403) console.error('[native-smart-mask]', error);
      // Worker and filesystem errors may contain local model or input paths.
      // The HTTP response exposes only fixed, actionable selection messages.
      const messages = { cancelled: 'Selection cancelled.', model_missing: 'Select an available SAM checkpoint in Models & storage.',
        model_unsupported: 'Choose a complete SAM3 or SAM3.1 checkpoint.', unsupported_model: 'Choose a complete SAM3 or SAM3.1 checkpoint.',
        invalid_image: 'Choose a readable source image up to 16 megapixels.', invalid_params: 'Check the selection text or points.',
        out_of_memory: 'Smart Select ran out of GPU memory (VRAM). Unload unused models or choose Low VRAM mode if enough system RAM is available.',
        host_out_of_memory: 'Smart Select ran out of system memory (RAM or the page file). Close memory-heavy apps or use a smaller source image. Low VRAM offloading can increase RAM use.',
        memory_exhausted: 'Smart Select could not allocate memory; the engine did not identify GPU memory or system RAM. Close memory-heavy apps or use a smaller source image. Check desktop diagnostics for details.',
        cuda_unavailable: 'Smart Select requires an NVIDIA CUDA GPU.', smart_mask_output: 'Smart Select returned an invalid mask. Try again.' };
      const code = typeof error.code === 'string' && Object.hasOwn(messages, error.code) ? error.code : 'smart_mask_failed';
      const status = [400, 403, 404, 409].includes(error.status) ? error.status : code === 'cancelled' ? 409 : 500;
      const message = status === 404 || status === 403 ? 'The source image is not available in this profile.'
        : messages[code] || 'Smart Select could not complete. Check desktop diagnostics and try again.';
      throw fail(message, code, status);
    } finally {
      signal?.removeEventListener('abort', abort);
      try { if (temporary) await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch { /* An antivirus lock must not retain a busy job or mask the original result. */ }
      finally { jobs.delete(id); }
    }
  };
}
module.exports = { smartMaskRequest: request, createSmartMask };
