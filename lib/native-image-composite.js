'use strict';
const fs = require('node:fs/promises');
const constants = require('node:fs').constants;
const path = require('node:path');

function problem(message, status = 400) { return Object.assign(new Error(message), { status, code: 'native_composite' }); }
function planComposite(body, visibleItems) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => !['id', 'ids', 'type'].includes(key))) throw problem('Choose saved images for a comparison.');
  const type = body.type || 'angles';
  if (!['selection', 'angles', 'before-after', 'reference-generation'].includes(type)) {
    throw problem(type === 'depth-map' ? 'Depth-map comparisons are not available in the native engine yet.' : 'Choose a supported image comparison.', 409);
  }
  const byId = new Map(visibleItems.map((item) => [item.id, item]));
  let root, items;
  if (type === 'selection') {
    if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== 'string')) throw problem('Choose two to sixteen saved images.');
    const ids = [...new Set(body.ids)];
    if (ids.length < 2 || ids.length > 16) throw problem('Choose two to sixteen saved images.');
    items = ids.map((id) => byId.get(id));
    if (items.some((item) => !item)) throw problem('One or more selected images are unavailable.', 404);
    root = items[0];
  } else {
    root = byId.get(body.id);
    if (!root) throw problem('Image not found in this profile.', 404);
    items = [root];
    if (type === 'angles') {
      if (!root.angleGroupId) throw problem('This image is not part of a multi-angle set.');
      items = visibleItems.filter((item) => item.angleGroupId === root.angleGroupId).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      if (items.length < 2 || items.length > 16) throw problem('An angle comparison needs two to sixteen available views.');
    } else if (!root.sourceFile || root.mode !== (type === 'before-after' ? 'edit' : 't2i')) {
      throw problem('This generation no longer has its saved source image.');
    }
  }
  const paired = ['before-after', 'reference-generation'].includes(type);
  if (items.some((item) => item.profileId !== root.profileId)) throw problem('One or more selected images are unavailable.', 404);
  const sources = paired ? [root.sourceFile, root.upscaled || root.file] : items.map((item) => item.upscaled || item.file);
  const label = type === 'selection' ? `${items.length} generation contact sheet`
    : type === 'angles' ? `${items.length} camera angles` : type === 'before-after' ? 'Before + after' : 'Reference + generation';
  return { type, paired, layout: type === 'selection' ? 'grid' : 'strip', rootId: root.id,
    sourceItemIds: items.map((item) => item.id), sources, label, profileId: root.profileId,
    prompt: root.prompt || '', folder: root.folder || null };
}

async function localImage(imagesDir, name) {
  if (typeof name !== 'string' || !name || name.includes('\0') || path.basename(name) !== name || /[\\/]/.test(name)) throw problem('A saved source image is unavailable.', 404);
  const file = path.join(imagesDir, name);
  try {
    const [stat, real, root] = await Promise.all([fs.lstat(file), fs.realpath(file), fs.realpath(imagesDir)]);
    if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > 256 * 1024 * 1024 || path.dirname(real) !== root) throw new Error('invalid');
    return file;
  } catch { throw problem('A saved source image is unavailable.', 404); }
}

async function prepareComposite(plan, imagesDir, items) {
  const images = await Promise.all(plan.sources.map((file) => localImage(imagesDir, file)));
  const root = items.find((item) => item.id === plan.rootId && item.profileId === plan.profileId);
  if (!root) throw problem('The source image is no longer available.', 404);
  if (plan.paired) {
    const existing = (root.composites || []).find((entry) => entry.type === plan.type && (Array.isArray(entry.sourceFiles)
      ? entry.sourceFiles.length === plan.sources.length && entry.sourceFiles.every((file, index) => file === plan.sources[index]) : !root.upscaled));
    if (existing) {
      try { await localImage(imagesDir, existing.file); return { existing, root }; } catch { /* Rebuild missing attachments. */ }
    }
  }
  return { images, layout: plan.layout };
}

function attachComposite(db, plan, result) {
  const items = plan.sourceItemIds.map((id) => db.items.find((item) => item.id === id && item.profileId === plan.profileId));
  if (items.some((item) => !item) || !db.profiles.some((profile) => profile.id === plan.profileId)) throw problem('A source image was removed before the comparison finished.', 404);
  const root = db.items.find((item) => item.id === plan.rootId && item.profileId === plan.profileId);
  const actual = plan.paired ? [root.sourceFile, root.upscaled || root.file] : items.map((item) => item.upscaled || item.file);
  if (actual.some((file, index) => file !== plan.sources[index])) throw problem('A source image changed. Build the comparison again.', 409);
  if (plan.paired) {
    const composite = { ...result, type: plan.type, label: plan.label, sourceFiles: plan.sources };
    root.composites = [...(root.composites || []), composite];
    return { item: root, composite };
  }
  // A contact sheet must not expose a selected private image through a public
  // destination, including a folder moved/locked while the job was queued.
  const privateFolder = items.map((item) => db.folders.find((folder) => folder.id === item.folder && folder.profileId === plan.profileId && folder.locked)).find(Boolean);
  const item = { ...result, mode: 'composite', backend: 'native', profileId: plan.profileId, prompt: plan.prompt,
    folder: privateFolder?.id || root.folder || null, loras: [], refImages: [], seed: null, steps: null, cfg: null,
    compositeInfo: { type: plan.type, label: plan.label, sourceFiles: plan.sources, sourceItemIds: plan.sourceItemIds } };
  db.items.unshift(item);
  return { item };
}

async function copySourceImage(file, imagesDir, id, inspect, ownedFiles, cancelled = () => false) {
  const info = await inspect?.(file);
  const extension = { PNG: '.png', JPEG: '.jpg', WEBP: '.webp', GIF: '.gif', BMP: '.bmp', TIFF: '.tiff', AVIF: '.avif', ICO: '.ico' }[info?.format]
    || (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff', '.avif', '.ico'].includes(path.extname(file).toLowerCase()) ? path.extname(file).toLowerCase() : null);
  if (!extension) throw problem('The source image has an unsupported format.');
  const input = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  let output;
  const name = id + '_src' + extension, destination = path.join(imagesDir, name);
  try {
    const before = await input.stat();
    if (!before.isFile() || !before.size || before.size > 256 * 1024 * 1024) throw problem('The source image is missing or exceeds 256 MiB.');
    output = await fs.open(destination, 'wx');
    ownedFiles.add(destination); // Only a successfully created exclusive file is ours to clean up.
    const buffer = Buffer.alloc(1024 * 1024);
    let offset = 0;
    while (offset < before.size) {
      if (cancelled()) throw Object.assign(problem('The operation was cancelled.', 409), { code: 'cancelled' });
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, before.size - offset), offset);
      if (!bytesRead) throw problem('The source image changed while it was being saved.');
      let written = 0;
      while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written, offset + written)).bytesWritten;
      offset += bytesRead;
    }
    const after = await input.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw problem('The source image changed while it was being saved.');
    return name;
  } finally { await output?.close(); await input.close(); }
}

module.exports = { planComposite, prepareComposite, attachComposite, localImage, copySourceImage };
