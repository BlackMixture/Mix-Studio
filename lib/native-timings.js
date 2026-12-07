'use strict';

const { createHash } = require('node:crypto');
const VERSION = 1;
const MIN_HISTORY = 2;
const MAX_HISTORY = 40;
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2) : null;
};

function modelIdentity(value) {
  if (typeof value === 'string') return value.replaceAll('\\', '/');
  if (value && typeof value === 'object') return modelIdentity(value.id || value.path || value.name);
  return null;
}

// Seeds, prompt text and private input filenames do not affect the comparison key.
// Resolution and model identity must be known; missing dimensions never borrow a
// differently sized run. Callers can supply source dimensions for upscalers.
function timingKey(params = {}, pipeline = {}) {
  const models = Object.entries(pipeline.modelIds || pipeline.models || {}).sort(([a], [b]) => a.localeCompare(b))
    .map(([role, value]) => [role, modelIdentity(value)]);
  const adapters = [...(pipeline.loras || []), ...(params.loras || []),
    ...[pipeline.turboLora, pipeline.lightningLora, pipeline.distilledLora, pipeline.highLora, pipeline.lowLora, pipeline.lightxLora].filter(Boolean)]
    .map((entry) => [modelIdentity(entry), Number(entry.strength ?? 1)]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const shape = {
    engine: params.engine, width: params.width ?? null, height: params.height ?? null,
    // These engines now decode in bounded temporal tiles. Their previous
    // memory-heavy decoder timings are not representative of the new workload.
    ...(['ltx25', 'eros'].includes(params.engine) ? { decodeRevision: 'temporal-8-overlap-1' } : {}),
    sourceWidth: params.sourceWidth ?? null, sourceHeight: params.sourceHeight ?? null,
    steps: params.steps ?? null, cfg: params.cfg ?? null, frames: params.frames ?? null,
    ...(params.engine === 'video_interpolate' ? { multiplier: params.multiplier ?? 2 } : {}),
    fps: params.fps ?? null, mode: params.mode ?? null, quality: params.quality ?? null,
    ...(params.engine === 'eros' ? { sigmaPreset: params.sigmaPreset ?? 'dmd', imgCompression: params.imgCompression ?? 35 } : {}),
    ...(params.engine === 'scail' ? { scailMode: params.scailMode ?? 'direct', driveAudio: params.driveAudio === true } : {}),
    ...(params.regions?.length ? { regions: params.regions.map((region) => ({ x: region.x, y: region.y, w: region.w, h: region.h,
      lora: region.lora ? [modelIdentity(region.lora), region.lora.strength] : null, reference: Boolean(region.refImageName || region.refImagePath) })),
      regionSettings: params.regionSettings } : {}),
    ...(params.imageGuideMode === 'depth' ? { imageGuideMode: 'depth', depthStrength: params.depthStrength ?? 1 } : {}),
    turbo: params.turbo ?? null, method: params.method ?? null, scale: params.scale ?? null, enhance: params.enhance === true,
    denoise: params.denoise ?? null, masked: Boolean(params.maskImageName || params.maskPath), outpaint: params.outpaint || null,
    refImages: params.refImages?.length ?? params.images?.length ?? 0,
    refVideos: (params.refVideos || params.videos || []).map((clip) => Number(clip.trimEnd) - Number(clip.trimStart || 0)),
    refAudios: (params.refAudios || params.audios || []).map((clip) => Number(clip.trimEnd) - Number(clip.trimStart || 0)),
    refImageSize: params.refImageSize ?? null, modelPath: modelIdentity(pipeline.modelPath), models, adapters,
    audioConditioned: Boolean(params.audioName),
    runtimeVersion: pipeline.runtimeVersion ?? null,
    ...(pipeline.memoryMode ? { memoryMode: pipeline.memoryMode, memoryRevision: 'memory-policy-1' } : {}),
  };
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

function createTiming(params = {}, pipeline = {}, queuedAt = Date.now()) {
  if (!finite(queuedAt)) throw new TypeError('queuedAt must be a finite timestamp.');
  const dimensionsKnown = (finite(params.width) && params.width > 0 && finite(params.height) && params.height > 0)
    || (finite(params.sourceWidth) && params.sourceWidth > 0 && finite(params.sourceHeight) && params.sourceHeight > 0);
  const clipKnown = !['video_upscale', 'video_interpolate', 'ltx25_alpha'].includes(params.engine)
    || (finite(params.frames) && params.frames > 0 && finite(params.fps) && params.fps > 0);
  // RTX ships its model with the pinned runtime rather than a library file.
  // Its runtime identity must therefore be known before comparing jobs.
  const modelsKnown = params.engine === 'video_upscale' && params.method === 'rtx'
    ? typeof pipeline.runtimeVersion === 'string' && pipeline.runtimeVersion.trim().length > 0
    : Object.keys(pipeline.modelIds || pipeline.models || {}).length > 0 || Boolean(pipeline.modelPath)
      || (params.engine === 'upscale' && params.method === 'lanczos');
  return { version: VERSION, key: timingKey(params, pipeline), comparable: Boolean(params.engine && dimensionsKnown && modelsKnown && clipKnown), queuedAt, startedAt: null, completedAt: null,
    durationMs: null, queueMs: null, status: 'queued', phases: [], progress: null, samples: [] };
}

// A complete generation + finishing run has its own history. Individual
// generation/upscale records must never stand in for the user's whole wait.
function createChainTiming(base, stages = []) {
  if (!stages.length) return null;
  const keys = stages.map(({ params = {}, pipeline = {} }) => timingKey(params, pipeline));
  const known = stages.every(({ params = {}, pipeline = {} }) =>
    Object.keys(pipeline.modelIds || pipeline.models || {}).length > 0 || Boolean(pipeline.modelPath)
    || (params.engine === 'upscale' && params.method === 'lanczos')
    || (params.engine === 'video_rtx_upscale' && Boolean(pipeline.runtimeVersion)));
  return { ...base, key: createHash('sha256').update(JSON.stringify({ chain: 1, generation: base.key, stages: keys })).digest('hex'),
    comparable: base.comparable && known, phases: [], samples: [], progress: null };
}

function stageName(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) ? value : 'working';
}
function clock(timing, now) {
  if (!finite(now)) throw new TypeError('now must be a finite timestamp.');
  return Math.max(now, timing.queuedAt, timing.startedAt ?? timing.queuedAt, timing.progress?.at ?? timing.queuedAt);
}

function recordProgress(timing, progress = {}, now = Date.now()) {
  if (timing.status === 'complete') return timing;
  const at = clock(timing, now), stage = stageName(progress.stage);
  let step = Number(progress.step), totalSteps = Number(progress.totalSteps);
  const segment = progress.segment, segments = progress.segments;
  // The worker/UI reports overall sampling progress across Alpha windows.
  // Timing rates describe only the current sampling phase; history already
  // supplies all later windows in its tail, so counting them here doubles it.
  const segmented = Number.isInteger(segment) && Number.isInteger(segments) && segments >= 2 && segments <= 5
    && segment >= 1 && segment <= segments && Number.isInteger(totalSteps) && totalSteps > 0 && totalSteps % segments === 0
    && finite(step) && step >= (segment - 1) * totalSteps / segments && step <= segment * totalSteps / segments;
  if (segmented) { totalSteps /= segments; step -= (segment - 1) * totalSteps; }
  const phases = timing.phases.map((phase) => ({ ...phase }));
  if (!phases.length || phases.at(-1).name !== stage || phases.at(-1).segment !== (segmented ? segment : undefined)) {
    if (phases.length) Object.assign(phases.at(-1), { completedAt: at, durationMs: at - phases.at(-1).startedAt });
    phases.push({ name: stage, ...(segmented ? { segment } : {}), startedAt: at, completedAt: null, durationMs: null });
  }
  const valid = finite(step) && finite(totalSteps) && totalSteps > 0 && step >= 0 && step <= totalSteps;
  let samples = timing.samples;
  if (timing.progress?.stage !== stage || timing.progress?.totalSteps !== totalSteps
      || timing.progress?.segment !== (segmented ? segment : undefined)
      || (valid && step < timing.progress?.step)) samples = [];
  if (valid && (!samples.length || step > samples.at(-1).step)) samples = [...samples, { step, at }].slice(-10);
  const startedAt = timing.startedAt ?? at;
  return { ...timing, status: 'running', startedAt, queueMs: startedAt - timing.queuedAt,
    phases, samples, progress: { stage, step: valid ? step : null, totalSteps: valid ? totalSteps : null,
      ...(segmented ? { segment, segments } : {}), at } };
}

function completeTiming(timing, now = Date.now()) {
  if (timing.status === 'complete') return timing;
  const at = clock(timing, now);
  const phases = timing.phases.map((phase) => phase.completedAt === null
    ? { ...phase, completedAt: at, durationMs: at - phase.startedAt } : { ...phase });
  // An old or failed worker that never emitted progress cannot provide a known
  // generation duration. In particular, never count its queue wait as compute.
  const { samples, progress, ...record } = timing;
  return { ...record, status: 'complete', completedAt: at,
    durationMs: timing.startedAt === null ? null : at - timing.startedAt, phases };
}

function timingSnapshot(timing, now = Date.now()) {
  const at = timing.completedAt ?? clock(timing, now);
  return { queuedAt: timing.queuedAt, startedAt: timing.startedAt, completedAt: timing.completedAt,
    queueMs: timing.startedAt === null ? at - timing.queuedAt : timing.queueMs,
    elapsedMs: timing.startedAt === null ? 0 : at - timing.startedAt,
    durationMs: timing.durationMs };
}

function historicalRecords(history) {
  const records = [], seen = new Set();
  function add(record) {
    if (!record || record.version !== VERSION || record.comparable !== true || record.status !== 'complete' || !finite(record.durationMs)
        || record.durationMs <= 0 || !finite(record.startedAt) || !finite(record.completedAt)
        || record.completedAt < record.startedAt || record.durationMs !== record.completedAt - record.startedAt) return;
    const id = [record.key, record.queuedAt, record.startedAt, record.completedAt].join(':');
    if (!seen.has(id)) { seen.add(id); records.push(record); }
  }
  for (const item of Array.isArray(history) ? history : []) {
    add(item); add(item?.nativeTiming); add(item?.nativeParams?.timing); add(item?.upscaleNativeTiming);
    if (item?.imageFinishing?.phase === 'complete') add(item.imageFinishing.nativeTiming);
    for (const video of item?.videos || []) {
      add(video?.info?.nativeTiming); add(video?.info?.nativeParams?.timing);
      if (video?.info?.finishing?.phase === 'complete') add(video.info.finishing.nativeTiming);
    }
  }
  return records;
}

function comparableRecords(timing, history, now) {
  if (!timing.comparable) return [];
  const records = historicalRecords(history).filter((entry) => entry.key === timing.key && entry.completedAt <= now)
    .sort((a, b) => b.completedAt - a.completedAt).slice(0, MAX_HISTORY);
  if (records.length < MIN_HISTORY) return [];
  const center = median(records.map((entry) => entry.durationMs));
  // Two agreeing runs provide a cautious first estimate. A cold/warm pair with
  // substantially different durations cannot yet identify the representative run.
  if (records.length === 2) return records.every((entry) => Math.abs(entry.durationMs - center) <= center * 0.25) ? records : [];
  const deviation = median(records.map((entry) => Math.abs(entry.durationMs - center)));
  const limit = Math.max(center * 0.25, 3 * deviation);
  const kept = records.filter((entry) => Math.abs(entry.durationMs - center) <= limit);
  // Two agreeing observations plus one excluded outlier are enough to retain
  // their median. Fewer observations cannot distinguish a slow outlier.
  if (kept.length < 2) return [];
  const keptCenter = median(kept.map((entry) => entry.durationMs));
  const keptDeviation = median(kept.map((entry) => Math.abs(entry.durationMs - keptCenter)));
  // Equally common cold and warm runs form two clusters. Their midpoint is
  // not a representative duration, even though neither cluster is an outlier.
  return keptDeviation <= keptCenter * 0.25 ? kept : [];
}

function liveStageRemaining(timing) {
  const progress = timing.progress;
  if (!progress || !/sampling|generating|upscaling|denoising|refining/i.test(progress.stage) || !finite(progress.step)
      || !finite(progress.totalSteps) || progress.step >= progress.totalSteps) return null;
  const intervals = [];
  for (let i = 1; i < timing.samples.length; i++) {
    const prior = timing.samples[i - 1], current = timing.samples[i];
    const ms = current.at - prior.at, steps = current.step - prior.step;
    if (ms >= 250 && steps > 0) intervals.push(ms / steps);
  }
  if (intervals.length < 2) return null;
  const center = median(intervals);
  if (intervals.length === 2 && intervals.some((rate) => Math.abs(rate - center) > center * 0.25)) return null;
  const deviation = median(intervals.map((rate) => Math.abs(rate - center)));
  const stable = intervals.filter((rate) => Math.abs(rate - center) <= Math.max(center * 0.25, 3 * deviation));
  if (stable.length < 2) return null;
  return Math.round(median(stable) * (progress.totalSteps - progress.step));
}

function estimateTiming(timing, history = [], now = Date.now()) {
  const snapshot = timingSnapshot(timing, now), records = comparableRecords(timing, history, now);
  const estimatedDurationMs = records.length ? Math.round(median(records.map((entry) => entry.durationMs))) : null;
  const relativeDeviation = records.length ? median(records.map((entry) => Math.abs(entry.durationMs - estimatedDurationMs))) / estimatedDurationMs : null;
  const base = { estimatedDurationMs, remainingMs: null, stageRemainingMs: null,
    estimateSamples: records.length, estimateSource: records.length ? 'history' : null, estimateScope: 'job',
    estimateConfidence: records.length < 2 ? null : records.length < 3 ? 'low' : records.length >= 8 && relativeDeviation <= 0.15 ? 'high' : 'medium' };
  if (timing.status === 'complete' || timing.startedAt === null) return base;
  const live = liveStageRemaining(timing);
  const lastSampleAt = timing.samples?.at(-1)?.at ?? timing.progress?.at;
  const elapsedSinceProgress = finite(lastSampleAt) ? Math.max(0, clock(timing, now) - lastSampleAt) : 0;
  const stageRemainingMs = live !== null && live > elapsedSinceProgress ? live - elapsedSinceProgress : null;
  if (stageRemainingMs !== null) {
    // Estimate subsequent decode/save passes only when the same phase was
    // observed in comparable completed jobs; otherwise label this stage only.
    const phaseIndex = timing.phases.filter((phase) => phase.name === timing.progress.stage).length - 1;
    const tails = records.map((entry) => {
      const phase = entry.phases?.filter((part) => part.name === timing.progress.stage)[phaseIndex];
      return finite(phase?.completedAt) ? entry.completedAt - phase.completedAt : null;
    }).filter((value) => finite(value) && value >= 0);
    const hasTail = records.length >= 2 && tails.length === records.length;
    return { ...base, stageRemainingMs, remainingMs: stageRemainingMs + (hasTail ? Math.round(median(tails)) : 0),
      estimateSource: hasTail ? 'progress+history' : 'progress', estimateScope: hasTail ? 'job' : 'stage',
      estimateConfidence: hasTail ? base.estimateConfidence : 'low' };
  }
  const remaining = estimatedDurationMs === null ? null : estimatedDurationMs - snapshot.elapsedMs;
  return { ...base, remainingMs: remaining !== null && remaining > 0 ? remaining : null };
}

module.exports = { createTiming, createChainTiming, recordProgress, completeTiming, timingSnapshot, estimateTiming, timingKey };
