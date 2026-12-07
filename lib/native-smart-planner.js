'use strict';
// Smart mode planning in the built-in engine. The selected Krea 2 text encoder
// writes the plan, so planning needs neither ComfyUI nor a cloud provider.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_TEXT = 60000;
const MAX_PLAN_BYTES = 1024 * 1024;

function fail(message, code = 'smart_plan_invalid', status = 400) { return Object.assign(new Error(message), { code, status }); }

function smartPlanRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => !['instruction', 'request', 'maxTokens', 'seed', 'imageNames', 'mode'].includes(key))) throw fail('Smart planning needs an instruction and a brief.');
  const text = (value) => typeof value === 'string' && value.trim() && value.length <= MAX_TEXT && !value.includes('\0')
    && !value.includes('<|im_start|>') && !value.includes('<|im_end|>');
  if (!text(body.instruction) || !text(body.request)) throw fail('Smart planning needs an instruction and a brief.');
  const maxTokens = body.maxTokens ?? 8192, seed = body.seed ?? 0;
  if (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 8192) throw fail('Choose a plan length between 256 and 8192 tokens.');
  if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 31 - 1) throw fail('Choose a valid planning seed.');
  const mode = body.mode ?? 'plan';
  if (!['plan', 'text'].includes(mode)) throw fail('Choose plan or text generation.');
  const imageNames = body.imageNames ?? [];
  if (!Array.isArray(imageNames) || imageNames.length > (mode === 'text' ? 8 : 2) || imageNames.some((name) => typeof name !== 'string' || !/^[\w.-]{1,255}$/.test(name))) throw fail('Smart planning reads up to two reference images.');
  return { instruction: body.instruction, request: body.request, maxTokens, seed, imageNames, mode };
}

function createSmartPlanner({ engine, library, jobs, resolveInput, cacheDir, emit, libraryReady, refreshLibrary }) {
  return async function smartPlan(body, profileId, { signal, onProgress } = {}) {
    const params = smartPlanRequest(body), id = crypto.randomUUID().replaceAll('-', '');
    if (jobs.size >= 8) throw fail('Wait for a queued generation to finish.', 'native_busy', 409);
    const job = { id, activeId: id, profileId, engine: 'smart_plan', phase: 'preparing', cancelled: false };
    jobs.set(id, job);
    let temporary, submitted = false;
    const check = () => { if (job.cancelled || signal?.aborted) throw fail('Smart planning cancelled.', 'cancelled', 409); };
    const abort = () => { job.cancelled = true; if (submitted) { job.phase = 'cancelling'; Promise.resolve(engine.cancel(id)).catch(() => {}); } };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      check(); await libraryReady; await refreshLibrary?.(); check();
      let pipeline;
      try { pipeline = library?.resolvePipeline('krea2', {}); } catch { pipeline = null; }
      if (!pipeline?.models?.textEncoder) throw fail('Select the Krea 2 text encoder to plan with Smart mode.', 'model_missing', 409);
      const images = [];
      for (const name of params.imageNames) { images.push(await resolveInput(name, profileId, 'image')); check(); }
      const folder = path.join(cacheDir, 'smart-plans'); await fs.mkdir(folder, { recursive: true });
      temporary = await fs.mkdtemp(path.join(folder, 'plan-')); check();
      const outputPath = path.join(temporary, 'plan.txt');
      job.phase = 'queued'; submitted = true;
      const task = engine.generate({ engine: 'smart_plan', models: { textEncoder: pipeline.models.textEncoder },
        instruction: params.instruction, request: params.request, maxTokens: params.maxTokens, seed: params.seed, images, mode: params.mode, jobId: id, outputPath }, {
        onProgress(progress) {
          job.phase = job.cancelled ? 'cancelling' : 'running'; job.progress = progress;
          emit('nativeProgress', { profileId, jobId: id, engine: 'smart_plan', ...progress });
          try { onProgress?.(progress); } catch { /* Progress listeners never fail the plan. */ }
        },
      });
      if (signal?.aborted || job.cancelled) abort();
      const result = await task; check();
      const stat = await fs.lstat(outputPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 2 || stat.size > MAX_PLAN_BYTES || result.path !== outputPath) {
        throw fail('Smart planning returned an invalid plan.', 'smart_plan_output', 502);
      }
      const text = (await fs.readFile(outputPath, 'utf8')).trim(); check();
      if (!text) throw fail('Smart planning returned an empty plan.', 'smart_plan_output', 502);
      return { text, jobId: id };
    } catch (error) {
      if ([403, 404].includes(error.status)) throw fail('A reference image is not available in this profile.', 'smart_plan_reference', error.status);
      if (error.code === 'cancelled') throw fail('Smart planning cancelled.', 'cancelled', 409);
      if (['model_missing', 'model_unsupported', 'unsupported_model'].includes(error.code)) throw fail('Select the Krea 2 text encoder to plan with Smart mode.', 'model_missing', 409);
      if (['smart_plan_invalid', 'smart_plan_output', 'smart_plan_reference', 'native_busy'].includes(error.code)) throw error;
      if (['planner_unavailable', 'planner_incomplete', 'planner_failed'].includes(error.code)) throw fail(error.message, error.code, 502);
      console.error('[native-smart-planner]', error);
      throw fail('Smart planning could not complete. Check desktop diagnostics and try again.', 'smart_plan_failed', 500);
    } finally {
      signal?.removeEventListener('abort', abort);
      try { if (temporary) await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch { /* A temporary filesystem lock must not retain the job. */ }
      finally { jobs.delete(id); }
    }
  };
}

module.exports = { smartPlanRequest, createSmartPlanner };