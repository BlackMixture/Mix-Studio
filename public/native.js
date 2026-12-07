'use strict';
const $ = (id) => document.getElementById(id);
const selected = (name) => document.querySelector(`input[name="${name}"]:checked`)?.value;
const roleLabels = { krea2Diffusion: 'Krea2 Turbo', krea2RawDiffusion: 'Krea2 Raw', krea2TextEncoder: 'Krea2 text encoder', krea2Vae: 'Krea2 VAE', krea2TurboLora: 'Krea2 Turbo LoRA', h3Diffusion: 'H3 first / last frame', h3ReferenceDiffusion: 'H3 reference model', h3TextEncoder: 'H3 text encoder', h3VideoVae: 'H3 video VAE', h3AudioVae: 'H3 audio VAE', h3TurboLora: 'H3 frames Turbo LoRA', h3ReferenceTurboLora: 'H3 reference Turbo LoRA', upscaleModel: 'Neural upscale model', seedvr2Model: 'SeedVR2 model', upscaleVae: 'SeedVR2 VAE' };
let state, refs = [], loras = [], uploading = false, submitting = false, events, timer, galleryItems = [], currentProfile, pickerRole, pickerReturn, activeItem, galleryLimit = 60, downloadPlan = null;
async function api(url, body, method) {
  const request = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  if (method) request.method = method;
  const response = await fetch(url, request);
  const result = await response.json();
  if (!response.ok) { if (response.status === 401 && result.code === 'auth') await showProfiles(); throw new Error(result.error || 'The request could not be completed.'); }
  return result;
}
function message(error = '') { $('message').hidden = !error; $('message').textContent = error.message || error; }
function maxRefs() { return selected('engine') === 'h3' ? selected('videoMode') === 'reference' ? 9 : 2 : 1; }
function readiness() {
  if (selected('engine') === 'upscale' && selected('method') === 'lanczos') return { ready: true };
  const id = selected('engine') === 'upscale' && selected('method') === 'seedvr2' ? 'seedvr2' : selected('engine') === 'h3' && selected('videoMode') === 'reference' ? 'h3-reference' : selected('engine') === 'krea2' && !$('turbo').checked ? 'krea2-raw' : selected('engine');
  const pipeline = state?.library?.pipelines.find((entry) => entry.id === id) || { ready: false, missing: [] };
  const turboRole = selected('videoMode') === 'reference' ? 'h3ReferenceTurboLora' : 'h3TurboLora';
  if (id.startsWith('h3') && $('turbo').checked && !state?.library?.selections[turboRole]) return { ready: false, missing: [turboRole] };
  return pipeline;
}
function h3TurboFileName() {
  const role = selected('videoMode') === 'reference' ? 'h3ReferenceTurboLora' : 'h3TurboLora';
  return state?.library?.files.find((file) => file.id === state.library.selections[role])?.name || '';
}
function h3DefaultSteps() {
  const name = h3TurboFileName();
  return name.includes('8step_v1.0') ? 8 : name.includes('4step_v1.0_768p') || (selected('videoMode') !== 'reference' && name.includes('4step_ema_ckpt850')) ? 4 : 6;
}
function h3FixedCanvas() { return selected('engine') === 'h3' && $('turbo').checked && h3TurboFileName().includes('4step_v1.0_768p') ? [1344, 768] : null; }
function render() {
  const engine = selected('engine'), video = engine === 'h3', upscale = engine === 'upscale', seedOnly = upscale && selected('method') === 'seedvr2';
  $('modelName').textContent = video ? 'MiniMax H3' : upscale ? selected('method') === 'lanczos' ? 'Lanczos' : selected('method') === 'seedvr2' ? 'SeedVR2' : 'AI upscale' : 'Krea2';
  $('prompt').hidden = upscale; $('prompt').required = !upscale;
  $('sizeControls').hidden = upscale || !!h3FixedCanvas(); $('videoControls').hidden = !video; $('upscaleControls').hidden = !upscale;
  $('turboControl').hidden = upscale; $('lorasButton').hidden = upscale; $('loraList').hidden = upscale; $('loraCount').hidden = upscale;
  $('width').step = $('height').step = video ? '32' : '16'; $('width').disabled = $('height').disabled = !!h3FixedCanvas(); $('customDimensions').hidden = !!h3FixedCanvas();
  $('generationDetails').hidden = upscale && !seedOnly; $('imageDetails').hidden = video || upscale; $('videoDetails').hidden = !video;
  $('steps').hidden = $('stepsLabel').hidden = upscale; $('customDimensions').hidden = upscale || !!h3FixedCanvas();
  // Hidden controls must not keep another mode's form from submitting.
  for (const [id, disabled] of [['generationDetails', upscale], ['imageDetails', upscale || video], ['videoDetails', !video], ['videoControls', !video], ['upscaleControls', !upscale], ['loraList', upscale]]) {
    for (const input of $(id).querySelectorAll('input,textarea')) input.disabled = disabled;
  }
  $('width').disabled = $('height').disabled = upscale || !!h3FixedCanvas();
  $('prompt').disabled = upscale; $('seed').disabled = upscale && !seedOnly;
  $('refHint').textContent = upscale ? 'One image to upscale' : video ? selected('videoMode') === 'reference' ? 'Up to 9 reference images' : 'Optional first and last frame' : 'One optional source image';
  $('detailsHint').textContent = video ? `${$('turbo').checked ? `Turbo defaults to ${h3DefaultSteps()} steps` : 'Standard defaults to 20 steps'}. 24 fps with generated audio. Length rounds to the next supported frame count.` : `${$('turbo').checked ? 'Turbo defaults to 8 steps' : 'Raw defaults to 12 steps'}. Whole-image editing accepts one source image.`;
  if (seedOnly) $('detailsHint').textContent = 'Reuse the same seed and source image to repeat a restoration. Leave blank for a new variation.';
  if (h3FixedCanvas()) $('detailsHint').textContent += ' This Turbo preset uses a 1344 × 768 landscape canvas.';
  $('upscaleHint').textContent = selected('method') === 'lanczos' ? 'A fast image resize. No AI model is used.' : selected('method') === 'seedvr2' ? 'Uses your existing SeedVR2 model and VAE to restore image detail.' : 'Use an existing Spandrel model such as RealESRGAN, Remacri, or UltraSharp.';
  $('loraCount').textContent = loras.length ? `${loras.length} selected` : '';
  if (!state) return;
  const ready = readiness();
  $('modelSetup').hidden = ready.ready; $('reviewDownloads').hidden = !state.owner || state.downloads?.busy;
  const download = state.downloads; $('downloadStatus').hidden = !download?.busy && !download?.error;
  $('pauseDownloads').hidden = !download?.busy || !state.owner;
  const progress = download?.progress;
  $('downloadProgressLabel').textContent = download?.error?.message || (progress?.name ? `${download.phase === 'verifying' ? 'Verifying' : download.phase === 'finalizing' ? 'Saving' : 'Downloading'} ${progress.name}` : 'Preparing model setup…');
  if (progress?.totalBytes && download.phase !== 'verifying') $('downloadProgress').value = 100 * ((progress.completedBytes || 0) + (progress.downloadedBytes || 0)) / progress.totalBytes; else $('downloadProgress').removeAttribute('value');
  $('modelMessage').textContent = ready.reason || (ready.missing?.length ? 'Choose: ' + ready.missing.map((role) => roleLabels[role] || role).join(', ') + '.' : 'Choose existing model folders or individual files. Your models stay where they are.');
  $('generate').disabled = !!download?.busy || !ready.ready || uploading || submitting || refs.length > maxRefs() || (upscale && refs.length !== 1);
  $('generate').textContent = uploading ? 'Uploading…' : submitting ? 'Queueing…' : video ? 'Create video →' : upscale ? 'Upscale image →' : refs.length ? 'Edit image →' : 'Create image →';
  $('queue').replaceChildren();
  for (const job of state.jobs) {
    const row = document.createElement('div'); row.className = 'job';
    const label = document.createElement('span');
    label.textContent = job.phase === 'cancelling' ? 'Cancelling · releasing GPU memory…' : job.progress?.step !== undefined && job.progress?.totalSteps ? `Generating · ${job.progress.step} / ${job.progress.totalSteps}` : job.progress?.stage ? job.progress.stage.replaceAll('-', ' ') + '…' : job.phase === 'queued' ? 'Waiting in queue…' : 'Preparing…';
    const cancel = document.createElement('button'); cancel.className = 'quiet'; cancel.textContent = 'Cancel'; cancel.disabled = job.phase === 'cancelling';
    cancel.onclick = () => action(async () => { cancel.disabled = true; await api('/api/native/cancel', { jobId: job.id }); });
    row.append(label, cancel); $('queue').append(row);
  }
}
async function refreshState() { state = await api('/api/native/state'); render(); }
async function refreshGallery() {
  const result = await api('/api/gallery'); currentProfile = result.profile; $('profileButton').textContent = result.profile.name;
  galleryItems = result.items.filter((item) => item.file); renderGallery();
}
function renderGallery() {
  const filter = selected('galleryFilter'), query = $('gallerySearch').value.trim().toLowerCase();
  const matches = galleryItems.filter((item) => (!query || [item.name, item.prompt].some((value) => String(value || '').toLowerCase().includes(query)))
    && (filter === 'all' || (filter === 'liked' ? item.liked : filter === 'videos' ? item.videos?.length : !item.videos?.length)));
  $('empty').hidden = matches.length > 0; $('empty').textContent = galleryItems.length ? 'No creations match this view.' : 'Images and videos you create will appear here.';
  $('loadMore').hidden = matches.length <= galleryLimit; $('gallery').replaceChildren();
  for (const item of matches.slice(0, galleryLimit)) {
    const card = document.createElement('figure'); card.className = 'image-card';
    const video = item.videos?.at(-1), imageUrl = '/images/' + encodeURIComponent(item.file);
    const link = document.createElement('a'); link.href = video ? '/videos/' + encodeURIComponent(video.file) : imageUrl; link.title = video ? 'Play video' : 'Open full image';
    link.onclick = (event) => { event.preventDefault(); activeItem = item; $('previewPrompt').textContent = item.prompt || ''; $('likeItem').setAttribute('aria-pressed', String(item.liked === true)); $('likeItem').textContent = item.liked ? 'Liked' : 'Like'; $('reuseSettings').disabled = !item.nativeParams; $('previewImage').hidden = !!video; $('previewVideo').hidden = !video;
      if (video) { $('previewVideo').src = link.href; $('previewVideo').poster = imageUrl; } else { $('previewImage').src = imageUrl; $('previewImage').alt = item.prompt || 'Generated image'; }
      $('downloadImage').href = link.href; $('downloadImage').download = video?.file || item.file; $('downloadImage').textContent = video ? 'Download video' : 'Download image'; $('imageDialog').showModal(); };
    const image = document.createElement('img'); image.src = imageUrl; image.alt = item.prompt || 'Generated image'; image.loading = 'lazy'; link.append(image);
    if (video) { const badge = document.createElement('span'); badge.className = 'video-badge'; badge.textContent = '▶ Video'; link.append(badge); }
    const caption = document.createElement('figcaption'); caption.className = 'image-caption';
    const prompt = document.createElement('p'); prompt.textContent = item.prompt || 'Untitled'; prompt.title = prompt.textContent;
    const use = document.createElement('button'); use.className = 'quiet'; use.textContent = 'Use'; use.onclick = () => action(async () => {
      if (refs.length >= maxRefs()) throw new Error('Remove a reference before adding another.');
      const response = await fetch(imageUrl); if (!response.ok) throw new Error('Image is no longer available.');
      await addFiles([new File([await response.blob()], item.file, { type: 'image/png' })]); $('prompt').focus(); $('createForm').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
    });
    caption.append(prompt, use); card.append(link, caption); $('gallery').append(card);
  }
}
function renderRefs() {
  $('referenceList').replaceChildren();
  refs.forEach((ref, i) => { const wrap = document.createElement('div'); wrap.className = 'reference';
    const image = document.createElement('img'); image.src = ref.preview; image.alt = `Reference ${i + 1}`;
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', `Remove reference ${i + 1}`);
    remove.onclick = () => { URL.revokeObjectURL(ref.preview); refs.splice(i, 1); renderRefs(); saveDraft(); };
    wrap.append(image, remove); $('referenceList').append(wrap);
  }); render();
}
async function addFiles(files) {
  if (uploading) throw new Error('Wait for the current upload to finish.');
  if (files.length + refs.length > maxRefs()) throw new Error(`This mode accepts up to ${maxRefs()} images.`);
  if (files.some((file) => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 32 * 1024 * 1024)) throw new Error('Use PNG, JPEG, or WebP images under 32 MB each.');
  uploading = true; render();
  try { for (const file of files) {
    const response = await fetch('/api/upload', { method: 'POST', headers: { 'Content-Type': file.type, 'X-Filename': encodeURIComponent(file.name), 'X-Asset-Catalog': '1' }, body: file });
    const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Upload failed.');
    refs.push({ name: result.name, preview: URL.createObjectURL(file) }); renderRefs(); saveDraft();
  } } finally { uploading = false; render(); }
}
function renderLoras() {
  $('loraList').replaceChildren();
  for (const [index, lora] of loras.entries()) {
    const row = document.createElement('div'); row.className = 'lora-entry';
    const label = document.createElement('label'); label.textContent = state.library.files.find((file) => file.id === lora.id)?.name || 'Unavailable LoRA';
    const strength = document.createElement('input'); strength.type = 'number'; strength.min = '-2'; strength.max = '2'; strength.step = '0.05'; strength.value = lora.strength; strength.setAttribute('aria-label', label.textContent + ' strength');
    strength.onchange = () => { lora.strength = Number(strength.value); saveDraft(); };
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'quiet'; remove.textContent = 'Remove'; remove.onclick = () => { loras.splice(index, 1); renderLoras(); saveDraft(); };
    row.append(label, strength, remove); $('loraList').append(row);
  } render();
}
async function libraryAction(body) {
  $('modelsError').textContent = ''; $('scanModels').disabled = true; $('scanSummary').textContent = 'Scanning…';
  try { await api('/api/native/library', body); await refreshState(); renderModels(); }
  catch (error) { $('modelsError').textContent = error.message; }
  finally { $('scanModels').disabled = false; }
}
function renderModels() {
  const library = state.library; $('scanSummary').textContent = `${library.files.length} files available`;
  $('browseComputer').hidden = !window.mixDesktop?.openModelSettings; $('scanModels').hidden = !state.owner; $('locationControls').hidden = !state.owner; $('modelLocations').replaceChildren();
  if (state.owner) {
    for (const location of library.roots || []) { const row = document.createElement('div'); row.className = 'location-row'; const name = document.createElement('span'); name.textContent = location;
      const remove = document.createElement('button'); remove.className = 'quiet'; remove.textContent = 'Forget'; remove.onclick = () => libraryAction({ action: 'removeRoot', path: location }); row.append(name, remove); $('modelLocations').append(row); }
    for (const file of library.manualFiles || []) { const row = document.createElement('div'); row.className = 'location-row'; const name = document.createElement('span'); name.textContent = file;
      const remove = document.createElement('button'); remove.className = 'quiet'; remove.textContent = 'Forget'; remove.onclick = () => libraryAction({ action: 'removeFile', path: file }); row.append(name, remove); $('modelLocations').append(row); }
    const download = document.createElement('p'); download.className = 'hint location-row'; download.textContent = 'Future downloads: ' + library.downloadDir; $('modelLocations').append(download);
  }
  $('modelRoles').replaceChildren();
  for (const [family, title] of [['krea2', 'Krea2 images'], ['h3', 'MiniMax H3 video'], ['upscale', 'Image upscaling']]) {
    const group = document.createElement('details'); group.className = 'role-group'; group.open = selected('engine') === family;
    const heading = document.createElement('summary'); heading.textContent = title; group.append(heading);
    for (const [role, name] of Object.entries(roleLabels).filter(([role]) => role.startsWith(family) || (family === 'upscale' && role === 'seedvr2Model'))) {
      const row = document.createElement('div'); row.className = 'role-row'; const label = document.createElement('span'); label.textContent = name;
      const choice = document.createElement('button'); choice.className = 'model-choice'; choice.textContent = library.files.find((file) => file.id === library.selections[role])?.name || 'Choose file'; choice.disabled = !state.owner;
      choice.onclick = () => openPicker(role, choice); row.append(label, choice); group.append(row);
    }
    $('modelRoles').append(group);
  }
  $('modelWarnings').replaceChildren(); for (const warning of library.warnings || []) { const p = document.createElement('p'); p.textContent = warning; $('modelWarnings').append(p); }
}
async function reviewDownloads() {
  $('downloadSummary').textContent = 'Scanning existing models before planning downloads…'; $('downloadPlanFiles').replaceChildren(); $('downloadPlanBlocks').replaceChildren(); $('downloadPlanError').textContent = ''; $('downloadLocation').textContent = ''; $('startDownloads').disabled = true; downloadPlan = null; $('downloadDialog').showModal();
  try {
    const request = { engine: selected('engine'), ...(selected('engine') === 'upscale' ? { method: selected('method') } : { turbo: $('turbo').checked }), ...(selected('engine') === 'h3' ? { mode: selected('videoMode') } : {}) };
    const plan = await api('/api/native/downloads/plan', request); downloadPlan = plan;
    $('downloadSummary').textContent = plan.ready ? 'Everything needed is already available. No download is needed.' : `${plan.reuse.length} existing files reused. ${plan.downloads.length} missing files · ${(plan.totalBytes / 1e9).toFixed(1)} GB.`;
    $('downloadLocation').textContent = 'Save new files to: ' + plan.downloadDir;
    for (const file of plan.downloads) { const row = document.createElement('p'); row.className = 'download-file'; const label = document.createElement('a'); label.href = file.source; label.target = '_blank'; label.rel = 'noopener noreferrer'; label.textContent = file.name; const size = document.createElement('span'); size.textContent = `${(file.bytes / 1e9).toFixed(2)} GB`; row.append(label, size); $('downloadPlanFiles').append(row); }
    for (const block of plan.blocked) { const p = document.createElement('p'); p.textContent = Object.entries(roleLabels).reduce((text, [role, label]) => text.replaceAll(role, label), block.message); $('downloadPlanBlocks').append(p); }
    $('startDownloads').disabled = !plan.canStart; $('startDownloads').textContent = plan.canStart ? `Download missing models · ${(plan.totalBytes / 1e9).toFixed(1)} GB` : plan.ready ? 'Already available' : 'Resolve existing model locations first';
    await refreshState();
  } catch (error) { $('downloadPlanError').textContent = error.message; }
}
async function showModels() { await refreshState(); renderModels(); $('modelsError').textContent = ''; if (!$('modelsDialog').open) $('modelsDialog').showModal(); }
function openPicker(role, source) { pickerRole = role; pickerReturn = source; $('pickerTitle').textContent = role === 'lora' ? 'Add a LoRA' : roleLabels[role]; $('modelSearch').value = ''; renderChoices(); $('pickerDialog').showModal(); $('modelSearch').focus(); }
function closePicker() { $('pickerDialog').close(); if (pickerReturn?.isConnected) pickerReturn.focus(); }
function renderChoices() {
  const query = $('modelSearch').value.toLowerCase(); $('modelChoices').replaceChildren();
  if (pickerRole !== 'lora') { const automatic = document.createElement('button'); automatic.className = 'picker-choice'; automatic.textContent = 'Choose automatically from scanned models'; automatic.onclick = () => { const role = pickerRole; closePicker(); libraryAction({ action: 'select', role, id: null }); }; $('modelChoices').append(automatic); }
  const candidates = state.library.files.filter((file) => file.name.toLowerCase().includes(query) && (pickerRole !== 'lora' || file.roles.includes('lora'))).sort((a, b) => Number(b.roles.includes(pickerRole)) - Number(a.roles.includes(pickerRole)) || a.name.localeCompare(b.name));
  if (!candidates.length) { const p = document.createElement('p'); p.className = 'hint'; p.textContent = 'No matching files. Add your model folders, then rescan.'; $('modelChoices').append(p); }
  for (const file of candidates) { const button = document.createElement('button'); button.className = 'picker-choice';
    const label = document.createElement('span'); label.textContent = file.name; const detail = document.createElement('small'); detail.textContent = `${(file.size / 1e9).toFixed(2)} GB${file.roles.includes(pickerRole) ? ' · Recognized' : ''}`; button.append(label, detail);
    button.onclick = () => { if (pickerRole === 'lora') { if (loras.length >= 8) { message('Choose up to eight LoRAs.'); return; } if (!loras.some((lora) => lora.id === file.id)) loras.push({ id: file.id, strength: 1 }); closePicker(); renderLoras(); saveDraft(); }
      else { const role = pickerRole; closePicker(); libraryAction({ action: 'select', role, id: file.id }); } };
    $('modelChoices').append(button);
  }
}
const draftInputs = ['prompt', 'seed', 'steps', 'cfg', 'denoise', 'negativePrompt', 'seconds', 'scale', 'width', 'height', 'frames'];
function saveDraft() {
  if (!currentProfile) return;
  try {
    localStorage.setItem('mix-native-form:' + currentProfile.id, JSON.stringify({ version: 1,
      fields: Object.fromEntries(draftInputs.map((id) => [id, $(id).value])),
      engine: selected('engine'), size: selected('size'), videoMode: selected('videoMode'), method: selected('method'),
      turbo: $('turbo').checked, refs: refs.map(({ name }) => name), loras }));
  } catch { /* Storage may be disabled or full. Generation still works. */ }
}
function restoreDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem('mix-native-form:' + currentProfile.id) || 'null');
    if (!draft || draft.version !== 1) return;
    for (const [name, values] of Object.entries({ engine: ['krea2','h3','upscale'], size: ['square','portrait','landscape'], videoMode: ['frames','reference'], method: ['neural','lanczos','seedvr2'] })) {
      if (values.includes(draft[name])) { const input = document.querySelector(`input[name="${name}"][value="${draft[name]}"]`); if (input) input.checked = true; }
    }
    for (const id of draftInputs) if (typeof draft.fields?.[id] === 'string') $(id).value = draft.fields[id].slice(0, 8000);
    $('turbo').checked = draft.turbo === true;
    refs = (Array.isArray(draft.refs) ? draft.refs : []).filter((name) => typeof name === 'string' && /^[\w.-]+$/.test(name)).slice(0, 9).map((name) => ({ name, preview: '/api/input?name=' + encodeURIComponent(name) }));
    loras = (Array.isArray(draft.loras) ? draft.loras : []).filter((lora) => typeof lora.id === 'string' && /^[a-f0-9]{24}$/.test(lora.id) && Number.isFinite(lora.strength) && Math.abs(lora.strength) <= 2).slice(0, 8);
    renderRefs(); renderLoras();
  } catch { /* An obsolete draft never prevents opening the studio. */ }
}
function reuseSettings() {
  const params = activeItem?.nativeParams; if (!params) return;
  const fields = Object.fromEntries(draftInputs.map((id) => [id, params[id] === undefined ? '' : String(params[id])]));
  fields.cfg = String(params.cfg ?? 1); fields.denoise = String(params.denoise ?? 0.8); fields.scale = String(params.scale ?? 2); fields.seconds = String(Math.max(1, Math.round((params.frames || 124) / 24)));
  const draft = { version: 1, fields, engine: params.engine, size: params.width > params.height ? 'landscape' : params.width < params.height ? 'portrait' : 'square',
    videoMode: params.mode || 'frames', method: params.method || 'seedvr2', turbo: params.turbo === true, refs: params.refImages || [], loras: params.loras || [] };
  refs.forEach((ref) => URL.revokeObjectURL(ref.preview));
  try { localStorage.setItem('mix-native-form:' + currentProfile.id, JSON.stringify(draft)); } catch { message('Browser storage is unavailable. Settings could not be restored.'); return; }
  restoreDraft(); $('imageDialog').close(); $('createForm').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}
async function action(fn) { message(); try { await fn(); await refreshState(); } catch (error) { message(error); } }
async function showProfiles() {
  const result = await api('/api/profiles'); $('profiles').replaceChildren();
  for (const [i, profile] of result.profiles.entries()) { const label = document.createElement('label'), input = document.createElement('input'); input.type = 'radio'; input.name = 'profile'; input.value = profile.id; input.checked = currentProfile ? currentProfile.id === profile.id : i === 0; label.append(input, document.createTextNode(profile.name)); $('profiles').append(label); }
  if (!$('profileDialog').open) $('profileDialog').showModal();
}
function connectEvents() {
  events?.close(); events = new EventSource('/api/events');
  events.addEventListener('nativeModels', () => { refreshState().catch(message); });
  events.addEventListener('nativeProgress', () => { refreshState().catch(message); });
  events.addEventListener('jobDone', () => { Promise.all([refreshState(), refreshGallery()]).catch(message); });
  events.addEventListener('jobError', (event) => { message(JSON.parse(event.data).message); refreshState().catch(message); });
}
$('createForm').onsubmit = (event) => {
  event.preventDefault(); if (submitting || uploading || !readiness().ready) return;
  action(async () => { submitting = true; render();
    try {
      const engine = selected('engine'), request = { engine, seed: $('seed').value, refImages: refs.map((ref) => ref.name) };
      if (engine === 'upscale') Object.assign(request, { method: selected('method'), scale: Number($('scale').value) });
      else {
        const dimensions = engine === 'h3' ? { square: [768, 768], portrait: [576, 1024], landscape: [1024, 576] } : { square: [1024, 1024], portrait: [768, 1024], landscape: [1024, 768] };
        const preset = dimensions[selected('size')]; const [width, height] = h3FixedCanvas() || [Number($('width').value) || preset[0], Number($('height').value) || preset[1]]; Object.assign(request, { prompt: $('prompt').value, width, height, turbo: $('turbo').checked, loras });
        if ($('steps').value) request.steps = Number($('steps').value);
        if (engine === 'h3') Object.assign(request, { frames: $('frames').value ? Number($('frames').value) : Number($('seconds').value) * 24, mode: selected('videoMode') });
        else Object.assign(request, { cfg: Number($('cfg').value), negativePrompt: $('negativePrompt').value, ...(refs.length ? { denoise: Number($('denoise').value) } : {}) });
      }
      await api('/api/native/generate', request);
    } finally { submitting = false; render(); }
  });
};
for (const input of document.querySelectorAll('input[name="engine"]')) input.onchange = () => { $('turbo').checked = selected('engine') === 'krea2'; $('steps').value = ''; $('frames').value = ''; loras = []; renderLoras(); saveDraft(); if (refs.length > maxRefs()) message(`Remove extra references: this mode accepts ${maxRefs()}.`); };
for (const input of document.querySelectorAll('input[name="size"]')) input.onchange = () => { $('width').value = ''; $('height').value = ''; saveDraft(); };
for (const input of document.querySelectorAll('input[name="method"],input[name="videoMode"],#turbo')) input.onchange = render;
$('seconds').oninput = () => { $('frames').value = ''; };
$('createForm').addEventListener('input', saveDraft);
$('createForm').addEventListener('change', saveDraft);
$('references').onchange = () => action(async () => { const files = [...$('references').files]; $('references').value = ''; await addFiles(files); });
$('lorasButton').onclick = () => openPicker('lora', $('lorasButton'));
$('reviewDownloads').onclick = () => reviewDownloads().catch(message);
$('closeDownloads').onclick = () => $('downloadDialog').close();
$('startDownloads').onclick = async () => { if (!downloadPlan?.canStart) return; $('startDownloads').disabled = true; try { await api('/api/native/downloads/start', { planId: downloadPlan.id }); $('downloadDialog').close(); await refreshState(); } catch (error) { $('downloadPlanError').textContent = error.message; } };
$('pauseDownloads').onclick = () => action(() => api('/api/native/downloads/cancel', {}));
$('modelsButton').onclick = $('setupModels').onclick = () => showModels().catch(message);
$('closeModels').onclick = () => $('modelsDialog').close(); $('closePicker').onclick = closePicker; $('modelSearch').oninput = renderChoices;
$('browseComputer').onclick = () => window.mixDesktop?.openModelSettings().catch((error) => { $('modelsError').textContent = error.message; });
$('scanModels').onclick = () => libraryAction({ action: 'scan' });
$('addFolder').onclick = () => libraryAction({ action: 'addRoots', paths: [$('modelPath').value.trim()] });
$('addFile').onclick = () => libraryAction({ action: 'addFiles', paths: [$('modelPath').value.trim()] });
$('downloadFolder').onclick = () => libraryAction({ action: 'downloadDir', path: $('modelPath').value.trim() });
$('reuseSettings').onclick = reuseSettings;
$('likeItem').onclick = () => action(async () => { if (!activeItem) return; const item = await api('/api/item/' + activeItem.id + '/like', { liked: !activeItem.liked }); activeItem.liked = item.liked; $('likeItem').textContent = item.liked ? 'Liked' : 'Like'; $('likeItem').setAttribute('aria-pressed', String(item.liked)); renderGallery(); });
$('trashItem').onclick = () => { $('trashError').textContent = ''; $('trashDialog').showModal(); };
$('cancelTrash').onclick = () => $('trashDialog').close();
$('confirmTrash').onclick = async () => { if (!activeItem) return; $('confirmTrash').disabled = true;
  try { await api('/api/item/' + activeItem.id, undefined, 'DELETE'); $('trashDialog').close(); $('imageDialog').close(); activeItem = null; await refreshGallery(); }
  catch (error) { $('trashError').textContent = error.message; } finally { $('confirmTrash').disabled = false; }
};
for (const input of document.querySelectorAll('input[name="galleryFilter"]')) input.onchange = () => { galleryLimit = 60; renderGallery(); };
$('gallerySearch').oninput = () => { galleryLimit = 60; renderGallery(); }; $('loadMore').onclick = () => { galleryLimit += 60; renderGallery(); };
$('closeImage').onclick = () => $('imageDialog').close(); $('imageDialog').onclose = () => { $('previewVideo').pause(); $('previewVideo').removeAttribute('src'); $('previewVideo').load(); };
$('imageDialog').addEventListener('click', (event) => { if (event.target === $('imageDialog')) $('imageDialog').close(); });
$('refresh').onclick = () => action(refreshGallery); $('profileButton').onclick = () => showProfiles().catch(message); $('closeProfiles').onclick = () => $('profileDialog').close();
$('loginForm').onsubmit = async (event) => { event.preventDefault(); const id = selected('profile'); if (!id) return;
  try { await api('/api/profiles/' + id + '/login', { pin: $('pin').value }); $('pin').value = ''; $('loginError').textContent = ''; $('profileDialog').close();
    refs.forEach((ref) => URL.revokeObjectURL(ref.preview)); refs = []; loras = []; $('createForm').reset(); document.querySelector('input[name=engine][value=krea2]').checked = true; renderRefs(); await refreshState(); renderLoras(); await refreshGallery(); restoreDraft(); connectEvents();
  } catch (error) { $('loginError').textContent = error.message; }
};
async function poll() { try { if (!$('profileDialog').open) await refreshState(); } catch (error) { message(error); } timer = setTimeout(poll, state?.jobs.length || state?.downloads?.busy ? 2000 : 8000); }
window.addEventListener('pagehide', () => { clearTimeout(timer); events?.close(); refs.forEach((ref) => URL.revokeObjectURL(ref.preview)); });
render();
(async () => { try { await api('/api/me'); await refreshState(); await refreshGallery(); restoreDraft(); connectEvents(); } catch (error) { message(error); } finally { timer = setTimeout(poll, 2000); } })();
