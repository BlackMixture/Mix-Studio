'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

function problem(message, status = 400) { return Object.assign(new Error(message), { status, code: 'native_video_composite' }); }
function planVideoComposite(body, visibleItems) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['id', 'videoId'].includes(key))
    || typeof body.id !== 'string' || typeof body.videoId !== 'string') throw problem('Choose a saved SCAIL result for comparison.');
  const root = visibleItems.find((item) => item.id === body.id);
  const source = root?.videos?.find((video) => video.id === body.videoId);
  if (!source) throw problem('Video not found in this profile.', 404);
  const info = source.info || {};
  if (info.engine !== 'scail' || !info.driveVideoName || info.composite || info.processed || info.transparent || info.alphaMatte) {
    throw problem('Choose an original SCAIL result with a saved driving video.');
  }
  const start = info.driveStartSeconds ?? 0;
  if (typeof info.driveVideoName !== 'string' || !Number.isFinite(start) || start < 0 || start > 86400) throw problem('The saved driving video trim is invalid.');
  const identity = { version: 1, itemId: root.id, profileId: root.profileId, sourceVideoId: source.id, sourceFile: source.file,
    driveVideoName: info.driveVideoName, driveStartSeconds: start };
  return { ...identity, comparisonKey: crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    label: 'Side-by-side comparison', sourceInfo: { engine: 'scail', seed: info.seed, motionPrompt: info.motionPrompt || '', enhance: false } };
}

async function localVideo(videosDir, name) {
  if (typeof name !== 'string' || !name || /[\\/\0]/.test(name) || path.basename(name) !== name) throw problem('The saved video is unavailable.', 404);
  const file = path.join(videosDir, name);
  try {
    const [stat, real, root] = await Promise.all([fs.lstat(file), fs.realpath(file), fs.realpath(videosDir)]);
    if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > 16 * 1024 ** 3 || path.dirname(real) !== root) throw new Error('invalid');
    return file;
  } catch { throw problem('The saved video is unavailable.', 404); }
}

async function prepareVideoComposite(plan, { videosDir, resolveInput, visibleItems }) {
  const current = planVideoComposite({ id: plan.itemId, videoId: plan.sourceVideoId }, visibleItems);
  if (current.comparisonKey !== plan.comparisonKey) throw problem('The source video changed. Build the comparison again.', 409);
  const sourceVideoPath = await localVideo(videosDir, plan.sourceFile);
  // The route's request-scoped resolver enforces current profile and private
  // folder visibility for uploaded inputs and gallery-backed references.
  const driveVideoPath = await resolveInput(plan.driveVideoName, plan.profileId, 'video');
  const root = visibleItems.find((item) => item.id === plan.itemId);
  const existing = root.videos.find((entry) => entry.info?.composite === true && entry.info?.comparisonKey === plan.comparisonKey);
  if (existing) {
    try { await localVideo(videosDir, existing.file); return { existing: true, itemId: root.id, videoId: existing.id }; } catch { /* Rebuild a missing comparison. */ }
  }
  return { sourceVideoPath, driveVideoPath, driveStartSeconds: plan.driveStartSeconds };
}

function attachVideoComposite(db, plan, result) {
  if (!db.profiles.some((profile) => profile.id === plan.profileId)) throw problem('The profile was removed before the comparison finished.', 404);
  const item = db.items.find((entry) => entry.id === plan.itemId && entry.profileId === plan.profileId);
  const current = planVideoComposite({ id: plan.itemId, videoId: plan.sourceVideoId }, item ? [item] : []);
  if (current.comparisonKey !== plan.comparisonKey) throw problem('The source video changed. Build the comparison again.', 409);
  const video = { id: result.id, file: result.file, createdAt: result.createdAt,
    info: { ...plan.sourceInfo, composite: true, comparisonKey: plan.comparisonKey, sourceVideoId: plan.sourceVideoId,
      driveVideoName: plan.driveVideoName, driveStartSeconds: plan.driveStartSeconds,
      width: result.width, height: result.height, frames: result.frames, fps: result.fps, duration: result.duration,
      hasAudio: result.hasAudio, preservedAudio: result.hasAudio, spacing: 8, durationMs: result.durationMs, nativeTiming: result.nativeTiming } };
  // Same-item attachment naturally retains its current folder, even if moved
  // into a private folder while queued. Completion events must stay sparse.
  item.videos = [...(item.videos || []), video];
  return { item, video };
}

module.exports = { planVideoComposite, prepareVideoComposite, attachVideoComposite, localVideo };
