'use strict';

// Completion evidence is the existing download cache, never an idle queue.
// The queue exposes at most 64 visible receipts from the past 24 hours; explicit
// status lookup can recover an older retained download without a new render.
const MAX_COMPLETIONS = 64;
const COMPLETION_WINDOW_MS = 24 * 60 * 60 * 1000;
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
function entries(item) {
  return [...(item.downloads || []), ...(item.videos || [])].filter(entry => entry.info?.processed === 'alpha-export'
    && entry.info.transparent === true && ['prores', 'webm', 'gif'].includes(entry.info.format));
}
function jobId(entry) { return entry.info?.exportJobId || entry.id; }
function visible(item, options) { return item.profileId === options.profileId && options.visibleItemIds.has(item.id); }
async function exportStatus(options) {
  if (!validId(options.jobId)) throw Object.assign(new Error('Choose a valid export job.'), { status: 400 });
  const base = { profileId: options.profileId, jobId: options.jobId };
  for (const item of options.items) {
    if (!visible(item, options)) continue;
    const entry = entries(item).find(value => jobId(value) === options.jobId);
    if (!entry) continue;
    const media = await options.resolveFile(item, entry);
    if (media) return { ...base, state: 'ready', download: options.describe(item, entry, media.bytes) };
  }
  const active = options.jobs.find(job => job.id === options.jobId && job.engine === 'video_alpha_export');
  const context = options.contexts.get(options.jobId);
  if (active && context?.profileId === options.profileId && options.visibleItemIds.has(context.itemId)) {
    return { ...base, state: ['queued', 'preparing'].includes(active.phase) ? 'queued' : 'running' };
  }
  // Deleted, private-locked, foreign, failed and unknown jobs are indistinguishable.
  return { ...base, state: 'unavailable' };
}
async function exportCompletions(options) {
  const now = options.now ?? Date.now(), candidates = [];
  for (const item of options.items) {
    if (!visible(item, options)) continue;
    for (const entry of entries(item)) {
      const id = jobId(entry), completedAt = Number(entry.createdAt);
      if (!validId(id) || !validId(entry.id) || !validId(item.id) || !Number.isFinite(completedAt)
        || completedAt > now || completedAt < now - COMPLETION_WINDOW_MS) continue;
      candidates.push({ item, entry, id, completedAt });
    }
  }
  candidates.sort((a, b) => b.completedAt - a.completedAt);
  const result = [], seen = new Set();
  for (const value of candidates.slice(0, MAX_COMPLETIONS)) {
    if (seen.has(value.id) || !await options.resolveFile(value.item, value.entry)) continue;
    seen.add(value.id);
    result.push({ jobId: value.id, itemId: value.item.id, downloadId: value.entry.id, completedAt: value.completedAt });
  }
  return result;
}
module.exports = { exportStatus, exportCompletions, validId, MAX_COMPLETIONS, COMPLETION_WINDOW_MS };
