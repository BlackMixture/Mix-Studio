/* Model discovery for the standalone engine, inside Mix Studio's shared UI. */
(function () {
  'use strict';
  const el = (id) => document.getElementById(id);
  const sheet = el('nativeModelsSheet'), picker = el('nativeModelPickerSheet');
  if (!sheet || !picker) return;
  const roles = {
    krea2Diffusion: 'Krea 2 Turbo', krea2RawDiffusion: 'Krea 2 Raw', krea2TextEncoder: 'Text encoder', krea2Vae: 'VAE', krea2TurboLora: 'Turbo LoRA',
    krea2DepthModel: 'DA3 Large depth model', krea2DepthLora: 'Depth Control LoRA', krea2IdentityLora: 'Identity Edit LoRA · Krea 2 Edit',
    klein9Diffusion: 'Klein 9B model', klein9TextEncoder: 'Qwen3 8B text encoder · Klein 9B', klein4Diffusion: 'Klein 4B model', klein4TextEncoder: 'Qwen3 4B text encoder · Klein 4B', kleinVae: 'FLUX.2 VAE',
    h3Diffusion: 'First / last frame', h3ReferenceDiffusion: 'Reference model', h3TextEncoder: 'Text encoder', h3VideoVae: 'Video VAE', h3AudioVae: 'Audio VAE', h3TurboLora: 'Frames Turbo LoRA', h3ReferenceTurboLora: 'Reference Turbo LoRA',
    qwen21Diffusion: 'Qwen Image 2.1 transformer', qwen21TextEncoder: 'Qwen Image 2.1 text encoder', qwen21Vae: 'Qwen Image 2.1 VAE',
    qwenDiffusion: 'Qwen Image Edit 2511', qwenTextEncoder: 'Text encoder', qwenVae: 'VAE', qwenLightningLora: 'Lightning LoRA · Fast mode',
    ltx25Diffusion: 'Distilled diffusion model', ltx25TextEncoder: 'Gemma 4 text encoder', ltx25VideoVae: 'Video VAE', ltx25AudioVae: 'Audio VAE', ltx25Upscaler: 'Spatial x2 latent upscaler',
    ltx25AlphaDiffusion: 'Distilled BF16 · Alpha Gen', ltx25AlphaTextEncoder: 'Gemma 4 BF16 · Alpha Gen', ltx25AlphaLora: 'Alpha Gen LoRA',
    ltx25AlphaInt8Diffusion: 'Alpha INT8 transformer', ltx25AlphaInt8TextEncoder: 'Alpha INT8 text encoder',
    ltx25QualityDiffusion: 'Dev diffusion model · Quality', ltx25QualityTextEncoder: 'Gemma 4 BF16 · Quality', ltx25DistilledLora: 'Distilled refinement LoRA · Quality',
    erosCheckpoint: '10Eros checkpoint', erosTextEncoder: 'Gemma 3 text encoder', erosDmdLora: 'DMD LoRA', erosUpscaler: 'LTX 2.3 spatial upscaler',
    wanI2vHigh: 'Image-to-video · high noise', wanI2vLow: 'Image-to-video · low noise', wanT2vHigh: 'Text-to-video · high noise', wanT2vLow: 'Text-to-video · low noise',
    wanTextEncoder: 'UMT5 text encoder', wanVae: 'Video VAE', wanI2vHighLora: 'Image-to-video Fast · high-noise LoRA', wanI2vLowLora: 'Image-to-video Fast · low-noise LoRA',
    wanT2vHighLora: 'Text-to-video Fast · high-noise LoRA', wanT2vLowLora: 'Text-to-video Fast · low-noise LoRA',
    ltxFaceIdCheckpoint: 'LTX Face ID checkpoint', ltxFaceIdTextEncoder: 'Gemma 3 text encoder', ltxFaceIdDistilledLora: 'LTX distilled LoRA', ltxFaceIdLora: 'Face ID LoRA', ltxFaceIdGemmaLora: 'Face ID Gemma LoRA',
    rifeModel: 'RIFE 4.9 interpolation model',
    scailDiffusion: 'SCAIL 2 diffusion model', scailSam: 'SAM 3.1 Multiplex', scailClipVision: 'CLIP Vision H', scailLightxLora: 'LightX2V distillation LoRA', smartMaskSam: 'Smart Select model (SAM 3.1)',
    upscaleModel: 'Neural upscale model', seedvr2Model: 'SeedVR2 model', upscaleVae: 'SeedVR2 VAE',
  };
  const setups = {
    krea2: [['Turbo', { engine: 'krea2', turbo: true }], ['Raw', { engine: 'krea2', turbo: false }], ['Depth guide', { engine: 'krea2', imageGuideMode: 'depth' }], ['Krea 2 Edit', { engine: 'krea2', identityEdit: true }]],
    klein: [['Klein 9B', { engine: 'klein', variant: 'klein9' }], ['Klein 4B', { engine: 'klein', variant: 'klein4' }]],
    qwen21: [['Qwen Image 2.1', { engine: 'qwen21' }]],
    qwen: [['Fast', { engine: 'qwen', quality: 'fast' }], ['Quality', { engine: 'qwen', quality: 'quality' }]],
    h3: [['Frames · Turbo', { engine: 'h3', mode: 'frames', turbo: true }], ['Reference · Turbo', { engine: 'h3', mode: 'reference', turbo: true }]],
    ltx25: [['Fast', { engine: 'ltx25', quality: 'fast' }], ['Quality', { engine: 'ltx25', quality: 'quality' }], ['Alpha Gen', { engine: 'ltx25_alpha' }], ['Alpha INT8 · Preview', { engine: 'ltx25_alpha', alphaModelMode: 'int8' }]],
    eros: [['10Eros', { engine: 'eros' }]],
    ltx_faceid: [['Face ID · existing files', { engine: 'ltx_faceid' }]],
    rife: [['Smooth · existing model', { engine: 'rife' }]],
    scail: [['Direct motion transfer', { engine: 'scail' }]],
    wan: [['Image to video · Fast', { engine: 'wan', mode: 'i2v', quality: 'fast' }], ['Image to video · Quality', { engine: 'wan', mode: 'i2v', quality: 'quality' }],
      ['Text to video · Fast', { engine: 'wan', mode: 't2v', quality: 'fast' }], ['Text to video · Quality', { engine: 'wan', mode: 't2v', quality: 'quality' }]],
    smartMask: [['Smart Select', { engine: 'smart_mask' }]],
    upscale: [['SeedVR2', { engine: 'upscale', method: 'seedvr2' }], ['Neural model', { engine: 'upscale', method: 'neural' }]],
  };
  const families = [['krea2', 'Krea 2'], ['klein', 'Flux Klein'], ['qwen', 'Qwen Edit'], ['qwen21', 'Qwen Image 2.1'], ['h3', 'MiniMax H3'], ['ltx25', 'LTX 2.5'], ['eros', '10Eros'], ['wan', 'Wan 2.2'], ['scail', 'SCAIL 2'], ['ltx_faceid', 'LTX Face ID'], ['rife', 'RIFE Smooth'], ['smartMask', 'Smart Select'], ['upscale', 'Upscaling']];
  let snapshot, plan, chosenRole, returnFocus, pickerFocus, timer, busy = '', renderedLibrary, lastDownloadError;
  let viewRevision = 0, stateRevision = 0, reviewRevision = 0, reviewOptions = null, cancelling = false;
  const gigabytes = (bytes) => `${(Math.max(0, Number(bytes) || 0) / 1e9).toFixed(2)} GB`;
  const familyOf = (options) => options?.engine === 'ltx25_alpha' ? 'ltx25' : options?.engine === 'depth_preview' ? 'krea2' : options?.engine === 'smart_mask' ? 'smartMask' : options?.engine;
  const setupTitle = (options = {}) => {
    const family = familyOf(options), label = families.find(([id]) => id === family)?.[1] || 'Model setup';
    if (options.engine === 'ltx_faceid') return 'LTX Face ID · existing files';
    if (options.engine === 'rife') return 'RIFE Smooth · existing model';
    if (options.engine === 'depth_preview') return 'Depth preview · existing files';
    if (options.imageGuideMode === 'depth') return `Krea 2 · Depth guide${options.turbo === false ? ' · Raw' : ''} · existing files`;
    if (options.engine === 'ltx25_alpha') return options.alphaModelMode === 'int8' ? 'LTX 2.5 · Alpha INT8 · Preview' : 'LTX 2.5 · Alpha Gen';
    if (options.engine === 'wan') return `Wan 2.2 · ${options.mode === 'i2v' ? 'Image to video' : 'Text to video'} · ${options.quality === 'quality' ? 'Quality' : 'Fast'}`;
    if (options.engine === 'qwen' || options.engine === 'ltx25') return `${label} · ${options.quality === 'quality' ? 'Quality' : 'Fast'}`;
    if (options.engine === 'h3') return `${label} · ${options.mode === 'reference' ? 'Reference' : 'Frames'}${options.turbo ? ' · Turbo' : ''}`;
    if (options.engine === 'klein') return `${label} · ${options.variant === 'klein4' ? '4B' : '9B'}`;
    if (options.engine === 'krea2' && options.identityEdit) return `${label} · Edit`;
    if (options.engine === 'krea2') return `${label} · ${options.turbo === false ? 'Raw' : 'Turbo'}`;
    if (options.engine === 'upscale') return options.method === 'seedvr2' ? 'SeedVR2' : options.method === 'lanczos' ? 'Resize' : 'Neural upscale';
    return label;
  };
  function modelBusy() { return !!(busy || snapshot?.downloads?.busy || snapshot?.worker?.busy || snapshot?.jobs?.length); }
  function canChange() { return snapshot?.owner === true && !modelBusy(); }
  function notice(error = '') { el('nativeModelsError').textContent = error?.message || String(error || ''); }
  function syncScroll() { window.syncSheetScrollLock?.(); }
  function clearReview() {
    reviewRevision++; plan = null;
    el('nativeModelPlan').hidden = true;
    for (const id of ['nativeModelPlanSummary', 'nativeModelPlanLicenses', 'nativeModelPlanCache', 'nativeModelPlanLocation', 'nativeModelPlanFiles', 'nativeModelPlanReuse', 'nativeModelPlanBlocks']) el(id).replaceChildren();
    el('nativeModelPlanCache').hidden = true;
    el('nativeModelDownloadStart').disabled = true;
    el('nativeModelUnknownReview').hidden = true;
    el('nativeModelUnknownFiles').replaceChildren(); el('nativeModelUnknownRoles').replaceChildren();
    el('nativeModelAccessToken').value = '';
  }
  function clearPrivateView() {
    viewRevision++; stateRevision++; clearReview(); reviewOptions = null; renderedLibrary = null; lastDownloadError = null;
    snapshot = null; busy = ''; cancelling = false;
    for (const id of ['nativeModelRoots', 'nativeModelFiles', 'nativeModelRoleRows', 'nativeModelWarnings', 'nativeModelChoices']) el(id).replaceChildren();
    el('nativeModelDownloadDir').textContent = ''; el('nativeModelPath').value = '';
    el('nativeModelLocations').hidden = true; el('nativeModelDownloadProgress').hidden = true; el('nativeModelRescan').hidden = true;
    el('nativeModelAccess').hidden = true; el('nativeModelAccessStatus').textContent = ''; el('nativeModelAccessSources').replaceChildren();
    picker.classList.remove('show'); notice(); syncScroll();
  }
  async function request(path, body) {
    const epoch = viewRevision;
    const response = await fetch(path, { credentials: 'same-origin', redirect: 'error', ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const value = await response.json();
    if (!response.ok) {
      if (epoch === viewRevision && (response.status === 401 || response.status === 403)) { clearPrivateView(); el('nativeModelStatus').textContent = 'Sign in as the owner to change model setup.'; notice(value.error?.message || value.error); }
      throw Object.assign(new Error(value.error?.message || value.error || 'The model library could not be updated.'), { code: value.code, status: response.status });
    }
    return value;
  }
  function close(target) {
    if (!target.classList.contains('show')) return;
    if (target === sheet) { close(picker); viewRevision++; clearReview(); clearTimeout(timer); }
    target.classList.remove('show'); syncScroll();
    (target === picker ? pickerFocus : returnFocus)?.focus?.({ preventScroll: true });
  }
  function button(text, run, className = 'action-btn') {
    const node = document.createElement('button'); node.type = 'button'; node.className = className; node.textContent = text; node.onclick = run; return node;
  }
  function sourceLink(source, text) {
    try {
      const url = new URL(source);
      if (url.protocol !== 'https:' || url.username || url.password) return null;
      const link = document.createElement('a'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = text;
      return link;
    } catch { return null; }
  }
  function renderLocations(id, entries, action) {
    const list = el(id); list.replaceChildren();
    for (const path of entries || []) {
      const row = document.createElement('div'); row.className = 'native-model-location';
      const label = document.createElement('span'); label.textContent = path;
      const forget = button('Forget', () => mutate({ action, path })); forget.setAttribute('aria-label', `Forget ${path}`);
      row.append(label, forget); list.append(row);
    }
  }
  function renderProgress() {
    const downloads = snapshot?.downloads || {}, progress = downloads.progress || {}, phase = downloads.phase;
    const terminal = ['cancelled', 'error', 'complete'].includes(phase);
    el('nativeModelDownloadProgress').hidden = !downloads.busy && !terminal;
    el('nativeModelDownloadCancel').hidden = !snapshot?.owner || !downloads.busy || terminal;
    el('nativeModelDownloadCancel').disabled = cancelling;
    el('nativeModelDownloadCancel').textContent = cancelling ? 'Pausing…' : 'Pause download';
    const resumable = snapshot?.owner && ['cancelled', 'error'].includes(phase) && downloads.plan?.engine;
    el('nativeModelDownloadResume').hidden = !resumable;
    el('nativeModelDownloadResume').disabled = modelBusy();
    el('nativeModelDownloadResume').textContent = phase === 'error' ? 'Review & retry' : 'Review & resume';
    const errorText = downloads.error?.message || (typeof downloads.error === 'string' ? downloads.error : '');
    if (errorText && errorText !== lastDownloadError && snapshot?.owner) notice(errorText);
    lastDownloadError = errorText;
    const labels = { preparing: 'Preparing model downloads…', downloading: 'Downloading models', verifying: 'Verifying model', finalizing: 'Saving verified model…',
      cancelled: 'Download paused', error: 'Download needs attention', complete: 'Model downloads complete' };
    el('nativeModelDownloadLabel').textContent = downloads.message || `${terminal && downloads.plan?.engine ? setupTitle({ engine: downloads.plan.engine, ...downloads.plan.options }) + ' · ' : ''}${labels[phase] || 'Model setup'}${progress.name && ['downloading', 'verifying'].includes(phase) ? ` · ${progress.name}` : ''}`;
    let percent = null, detail = '';
    if (phase === 'verifying' && progress.assetBytes > 0) {
      percent = 100 * (progress.downloadedBytes || 0) / progress.assetBytes;
      detail = `Checking file integrity · ${gigabytes(progress.downloadedBytes)} of ${gigabytes(progress.assetBytes)}`;
    } else if (phase === 'downloading' && progress.totalBytes > 0) {
      const received = (progress.completedBytes || 0) + (progress.downloadedBytes || 0);
      percent = 100 * received / progress.totalBytes;
      detail = `${gigabytes(received)} of ${gigabytes(progress.totalBytes)} · ${Math.min(100, Math.max(0, percent)).toFixed(1)}%`;
    } else if (phase === 'complete') { percent = 100; detail = 'Files are verified and available in your model library.'; }
    else if (phase === 'cancelled' || phase === 'error') detail = 'Completed files and partial downloads stay in the chosen folder. Review the remaining files before continuing.';
    else if (phase === 'finalizing') detail = 'Publishing the verified file in your chosen download folder.';
    el('nativeModelDownloadDetail').textContent = detail;
    el('nativeModelProgress').hidden = terminal && phase !== 'complete';
    el('nativeModelProgress').setAttribute('aria-label', phase === 'verifying' ? 'Model verification progress' : 'Model download progress');
    if (Number.isFinite(percent)) {
      el('nativeModelProgress').value = Math.max(0, Math.min(100, percent));
      el('nativeModelProgress').setAttribute('aria-valuetext', `${Math.round(percent)}%`);
    } else { el('nativeModelProgress').removeAttribute('value'); el('nativeModelProgress').removeAttribute('aria-valuetext'); }
  }
  function renderAccess() {
    const configured = snapshot?.downloads?.access?.tokenConfigured === true;
    const gated = plan?.downloads?.some((file) => file.access === 'gated') || snapshot?.downloads?.plan?.downloads?.some((file) => file.access === 'gated') || plan?.blocked?.some((block) => block.code === 'source_access_required')
      || snapshot?.downloads?.error?.code === 'model_download_access';
    el('nativeModelAccess').hidden = !snapshot?.owner || !(configured || gated);
    el('nativeModelAccessStatus').textContent = configured ? 'Session token set. Model access is checked when downloading.' : 'No session token is set.';
    const pages = new Set([...(plan?.downloads || []), ...(snapshot?.downloads?.plan?.downloads || [])]
      .filter((file) => file.access === 'gated').map((file) => file.accessUrl || file.source));
    for (const block of plan?.blocked || []) if (block.source && block.code === 'source_access_required') pages.add(block.source);
    if (snapshot?.downloads?.error?.code === 'model_download_access') pages.add(snapshot.downloads.error.source);
    el('nativeModelAccessSources').replaceChildren();
    for (const page of pages) {
      const link = sourceLink(page, 'Open model provider page');
      if (link) { const repo = new URL(link.href).pathname.split('/').filter(Boolean).slice(0, 2).join('/'); link.textContent = `Provider access: ${repo}`; el('nativeModelAccessSources').append(link); }
    }
    el('nativeModelAccessClear').hidden = !configured;
    for (const id of ['nativeModelAccessToken', 'nativeModelAccessSave', 'nativeModelAccessClear']) el(id).disabled = !canChange();
  }
  function render() {
    if (!snapshot?.library) return;
    const library = snapshot.library, blocked = modelBusy();
    el('nativeModelsBtn').hidden = false;
    el('nativeModelStatus').textContent = busy || `${library.files.length} model file${library.files.length === 1 ? '' : 's'} available${snapshot.owner ? '' : ' · Ask the owner to change model setup'}`;
    el('nativeModelLocations').hidden = !snapshot.owner;
    el('nativeModelBrowse').hidden = true;
    el('nativeModelRescan').hidden = !snapshot.owner;
    for (const id of ['nativeModelBrowse', 'nativeModelRescan', 'nativeModelAddFolder', 'nativeModelAddFile', 'nativeModelDownloadFolder',
      'nativeModelManualAddFolder', 'nativeModelManualAddFile', 'nativeModelManualDownloadFolder']) el(id).disabled = blocked || !snapshot.owner;
    const signature = JSON.stringify([library, snapshot.owner, snapshot.capabilities?.alphaModelModes, snapshot.capabilities?.qwen21]);
    // Preserve expanded groups, focus and scrolling while progress polls update.
    if (signature !== renderedLibrary) {
      const expanded = new Set([...el('nativeModelRoleRows').querySelectorAll('details[open]')].map((node) => node.dataset.family));
      renderedLibrary = signature;
      renderLocations('nativeModelRoots', snapshot.owner ? library.roots : [], 'removeRoot');
      renderLocations('nativeModelFiles', snapshot.owner ? library.manualFiles : [], 'removeFile');
      el('nativeModelDownloadDir').textContent = snapshot.owner ? `Future downloads: ${library.downloadDir}` : '';
      el('nativeModelRoleRows').replaceChildren();
      for (const [family, label] of families) {
        if (family === 'qwen21' && !snapshot.capabilities?.qwen21) continue;
        const group = document.createElement('details'); group.className = 'settings-group'; group.dataset.family = family; group.open = expanded.has(family);
        const title = document.createElement('summary'); title.textContent = label; group.append(title);
        if (snapshot.owner) {
          const actions = document.createElement('div'); actions.className = 'native-model-review-actions';
          for (const [label, options] of setups[family]) {
            if (options.alphaModelMode === 'int8' && !snapshot.capabilities?.alphaModelModes?.includes('int8')) continue;
            const review = button(options.engine === 'ltx_faceid' ? 'Choose existing Face ID files' : options.engine === 'rife' ? 'Choose existing RIFE model' : options.imageGuideMode === 'depth' ? 'Choose existing Depth guide files' : `Review ${label} models`, () => reviewDownloads(options));
            review.dataset.modelMutation = '1'; actions.append(review);
          }
          group.append(actions);
        }
        for (const [role, name] of Object.entries(roles).filter(([role]) => (role.startsWith(family) && !(family === 'qwen' && role.startsWith('qwen21')))
          || (family === 'ltx_faceid' && role.startsWith('ltxFaceId'))
          || (family === 'scail' && ['wanTextEncoder', 'wanVae'].includes(role)) || (family === 'upscale' && role === 'seedvr2Model'))) {
          if (role.startsWith('ltx25AlphaInt8') && !snapshot.capabilities?.alphaModelModes?.includes('int8')) continue;
          const row = document.createElement('div'); row.className = 'native-model-role';
          const labelNode = document.createElement('span'); labelNode.textContent = name;
          const selected = library.files.find((file) => file.id === library.selections[role]);
          const choice = button(selected?.name || 'Choose a file', () => openPicker(role, choice), 'native-model-choice');
          choice.disabled = !snapshot.owner; choice.dataset.modelMutation = '1'; choice.setAttribute('aria-label', `${name}: ${selected?.name || 'choose a file'}`);
          row.append(labelNode, choice); group.append(row);
        }
        el('nativeModelRoleRows').append(group);
      }
      el('nativeModelWarnings').replaceChildren();
      for (const warning of library.warnings || []) { const text = document.createElement('p'); text.textContent = warning; el('nativeModelWarnings').append(text); }
    }
    for (const node of sheet.querySelectorAll('[data-model-mutation],.native-model-location button')) node.disabled = blocked || !snapshot.owner;
    renderProgress(); renderAccess();
    const existingFilesOnly = reviewOptions?.imageGuideMode === 'depth' || reviewOptions?.engine === 'depth_preview' || ['rife', 'ltx_faceid'].includes(reviewOptions?.engine);
    el('nativeModelPlan').setAttribute('aria-label', existingFilesOnly ? (reviewOptions?.engine === 'ltx_faceid' ? 'Choose existing Face ID model files' : reviewOptions?.engine === 'rife' ? 'Choose existing RIFE model file' : 'Choose existing depth model files') : 'Review missing model downloads');
    el('nativeModelDownloadStart').disabled = blocked || !plan?.canStart || !snapshot.owner;
    el('nativeModelDownloadStart').hidden = existingFilesOnly;
    el('nativeModelPlanRefresh').disabled = blocked || !reviewOptions || !snapshot.owner;
    el('nativeModelPlanFolder').disabled = blocked || !snapshot.owner;
    el('nativeModelPlanFolder').hidden = existingFilesOnly || plan?.ready === true;
    el('nativeModelUnknownConfirm').disabled = blocked || !snapshot.owner;
  }
  function update(value) {
    if (snapshot && ((snapshot.profileId && value?.profileId && snapshot.profileId !== value.profileId) || (snapshot.owner && !value?.owner))) clearPrivateView();
    snapshot = value;
    if (sheet.classList.contains('show')) render();
    if (snapshot?.library) el('nativeModelsBtn').hidden = false;
  }
  async function refresh() {
    const epoch = viewRevision, revision = ++stateRevision;
    const value = await request('/api/native/state');
    if (epoch !== viewRevision || revision !== stateRevision) return null;
    update(value); return snapshot;
  }
  async function rescan() { await request('/api/native/library', { action: 'scan' }); return refresh(); }
  async function poll() {
    clearTimeout(timer);
    if (!sheet.classList.contains('show')) return;
    const epoch = viewRevision;
    try { await refresh(); } catch (error) { if (epoch === viewRevision) notice(error); }
    if (epoch === viewRevision && sheet.classList.contains('show')) timer = setTimeout(poll, snapshot?.downloads?.busy ? 1500 : 5000);
  }
  async function open(options) {
    returnFocus = el('appDrawer')?.contains(document.activeElement) ? el('appMenuBtn') : document.activeElement;
    window.closeAppDrawer?.(); clearPrivateView(); sheet.classList.add('show'); syncScroll();
    sheet.querySelector('[data-native-close]').focus(); el('nativeModelStatus').textContent = 'Checking model setup…';
    const epoch = viewRevision;
    try {
      await refresh();
      if (epoch !== viewRevision || !snapshot) return;
      if (options?.engine) {
        const group = el('nativeModelRoleRows').querySelector(`[data-family="${familyOf(options)}"]`); if (group) group.open = true;
        if (snapshot.owner && !modelBusy()) await reviewDownloads(options);
      }
    } catch (error) { if (epoch === viewRevision) notice(error); }
    if (epoch === viewRevision) { clearTimeout(timer); if (sheet.classList.contains('show')) timer = setTimeout(poll, 2000); }
  }
  async function mutate(body) {
    if (!canChange()) return;
    const epoch = viewRevision, previousReview = reviewOptions; let changed = false; busy = 'Updating model library…'; clearReview(); notice(); render();
    try {
      await request('/api/native/library', body); changed = true;
      if (epoch !== viewRevision) return;
      await refresh();
      if (epoch === viewRevision) window.dispatchEvent(new CustomEvent('mix-native-models-changed', { detail: snapshot }));
    } catch (error) { if (epoch === viewRevision) notice(error); }
    finally { if (epoch === viewRevision) { busy = ''; render(); } }
    if (changed && epoch === viewRevision && previousReview && canChange()) await reviewDownloads(previousReview);
  }
  function openPicker(role, source) {
    if (!canChange()) return;
    chosenRole = role; pickerFocus = source; el('nativeModelPickerTitle').textContent = roles[role]; el('nativeModelSearch').value = '';
    renderChoices(); picker.classList.add('show'); syncScroll(); el('nativeModelSearch').focus();
  }
  function renderChoices() {
    const container = el('nativeModelChoices'), search = el('nativeModelSearch').value.toLowerCase(); container.replaceChildren();
    container.append(button('Choose automatically from scanned models', () => { const role = chosenRole; close(picker); mutate({ action: 'select', role, id: null }); }, 'native-model-choice'));
    const files = (snapshot?.library?.files || []).filter((file) => file.name.toLowerCase().includes(search))
      .sort((a, b) => Number(b.roles.includes(chosenRole)) - Number(a.roles.includes(chosenRole)) || a.name.localeCompare(b.name));
    for (const file of files) {
      const choice = button(file.name, () => { const role = chosenRole; close(picker); mutate({ action: 'select', role, id: file.id }); }, 'native-model-choice');
      const hint = document.createElement('small'); hint.textContent = `${gigabytes(file.size)}${file.roles.includes(chosenRole) ? ' · Recognized' : ''}`; choice.append(hint); container.append(choice);
    }
    if (!files.length) { const text = document.createElement('p'); text.className = 'settings-note'; text.textContent = 'No matching files. Add a model folder or individual file, then rescan.'; container.append(text); }
  }
  function renderPlan() {
    if (!plan || !snapshot?.owner) return;
    el('nativeModelPlan').hidden = false; el('nativeModelPlanTitle').textContent = setupTitle({ engine: plan.engine, ...plan.options });
    const reuse = plan.reuse || [], downloads = plan.downloads || [], blocked = plan.blocked || [];
    const cachedBytes = Math.max(0, Number(plan.cachedBytes) || 0), remainingBytes = Math.max(0, Number(plan.remainingBytes ?? plan.totalBytes) || 0);
    el('nativeModelPlanSummary').textContent = plan.ready ? 'All models are already available. No download needed.'
      : `${reuse.length} existing file${reuse.length === 1 ? '' : 's'} reused. ${downloads.length} missing file${downloads.length === 1 ? '' : 's'} · ${gigabytes(remainingBytes)} to download${cachedBytes ? ` · ${gigabytes(cachedBytes)} already on disk` : ''}${blocked.length ? ' · Review required' : ''}.`;
    const licenseNotes = el('nativeModelPlanLicenses');
    licenseNotes.replaceChildren();
    for (const license of plan.licenseNotices || []) {
      const note = document.createElement('p'); note.textContent = license.message;
      const link = sourceLink(license.url, license.name || 'License details');
      if (link) { note.append(document.createTextNode(' '), link); }
      licenseNotes.append(note);
    }
    licenseNotes.hidden = !licenseNotes.children.length;
    el('nativeModelPlanCache').hidden = !cachedBytes;
    el('nativeModelPlanCache').textContent = cachedBytes ? 'Saved partial files will be resumed and must pass integrity verification before use. A provider that cannot resume may restart the affected transfer.' : '';
    el('nativeModelPlanLocation').textContent = plan.ready ? 'Your existing files stay where they are.' : `New files will be saved to: ${plan.downloadDir}`;
    el('nativeModelReuse').hidden = !reuse.length; el('nativeModelReuseTitle').textContent = `${reuse.length} existing file${reuse.length === 1 ? '' : 's'} · no download`;
    el('nativeModelPlanReuse').replaceChildren();
    for (const file of reuse) {
      const row = document.createElement('div'); row.className = 'native-model-download-file';
      const name = document.createElement('span'); name.textContent = file.name;
      const role = document.createElement('small'); role.textContent = roles[file.role] || file.role; row.append(name, role); el('nativeModelPlanReuse').append(row);
    }
    el('nativeModelPlanFiles').replaceChildren();
    for (const file of downloads) {
      const row = document.createElement('div'); row.className = 'native-model-download-file';
      const name = sourceLink(file.source, file.name) || document.createElement('span'); name.textContent = file.name;
      const size = document.createElement('small'); size.textContent = file.cachedBytes > 0
        ? `${gigabytes(file.remainingBytes)} remaining · ${gigabytes(file.cachedBytes)} saved` : gigabytes(file.bytes);
      row.append(name, size); el('nativeModelPlanFiles').append(row);
    }
    el('nativeModelPlanBlocks').replaceChildren();
    for (const block of blocked) {
      const row = document.createElement('div'); row.className = 'native-model-block';
      const text = document.createElement('p'); text.textContent = block.message; row.append(text);
      if (block.role && roles[block.role]) {
        const choice = button(`Choose ${roles[block.role]}`, () => openPicker(block.role, el('nativeModelPlanTitle')));
        choice.dataset.modelMutation = '1'; row.append(choice);
      }
      const source = sourceLink(block.source, 'Open model provider page'); if (source) row.append(source);
      el('nativeModelPlanBlocks').append(row);
    }
    const unknown = plan.unclassifiedReview;
    el('nativeModelUnknownReview').hidden = !unknown?.files?.length;
    el('nativeModelUnknownFiles').replaceChildren(); el('nativeModelUnknownRoles').replaceChildren();
    if (unknown?.files?.length) {
      el('nativeModelUnknownTitle').textContent = unknown.acknowledged ? 'Unrecognized files reviewed' : 'Check your unrecognized files';
      el('nativeModelUnknownNote').textContent = unknown.acknowledged
        ? 'You confirmed these files are unrelated to this setup. The download still requires your approval below.'
        : `If one of these files is a required ${setupTitle({ engine: plan.engine, ...plan.options })} model, select it below. Otherwise, confirm they are unrelated. This applies only to this model review.`;
      el('nativeModelUnknownCount').textContent = `${unknown.files.length} unrecognized file${unknown.files.length === 1 ? '' : 's'}`;
      el('nativeModelUnknownDetails').open = !unknown.acknowledged;
      for (const file of unknown.files) {
        const row = document.createElement('div'); row.className = 'native-model-download-file';
        const name = document.createElement('span'); name.textContent = file.name;
        const size = document.createElement('small'); size.textContent = gigabytes(file.size); row.append(name, size); el('nativeModelUnknownFiles').append(row);
      }
      if (!unknown.acknowledged) for (const file of downloads) {
        if (!roles[file.role]) continue;
        const choice = button(`Use an existing file for ${roles[file.role]}`, () => openPicker(file.role, el('nativeModelUnknownTitle')));
        choice.dataset.modelMutation = '1'; el('nativeModelUnknownRoles').append(choice);
      }
      el('nativeModelUnknownConfirm').hidden = unknown.acknowledged;
    }
    el('nativeModelDownloadStart').textContent = plan.canStart
      ? cachedBytes && !remainingBytes ? 'Verify saved models' : `Download ${cachedBytes ? 'remaining' : 'missing'} models · ${gigabytes(remainingBytes)}`
      : plan.ready ? 'Already available' : 'Resolve model requirements first';
    render();
  }
  async function reviewDownloads(options, review = {}) {
    if (!canChange()) return;
    clearReview(); reviewOptions = { ...options }; notice();
    if (options.engine === 'ltx_faceid') {
      const pipeline = snapshot.library?.pipelines?.find(entry => entry.id === 'ltx-faceid');
      el('nativeModelPlan').hidden = false; el('nativeModelPlanTitle').textContent = setupTitle(options);
      el('nativeModelPlanSummary').textContent = pipeline?.ready ? 'Your existing Face ID models are ready. No downloads are needed.'
        : 'Choose the existing checkpoint, text encoder and three adapters. This setup does not download models.';
      for (const role of ['ltxFaceIdCheckpoint', 'ltxFaceIdTextEncoder', 'ltxFaceIdDistilledLora', 'ltxFaceIdLora', 'ltxFaceIdGemmaLora']) {
        const file = snapshot.library?.files?.find(file => file.id === snapshot.library?.selections?.[role]);
        const row = document.createElement('div'); row.className = 'native-model-role';
        const label = document.createElement('span'); label.textContent = roles[role];
        const choice = button(file?.name || 'Choose an existing file', () => openPicker(role, choice), 'native-model-choice');
        choice.dataset.modelMutation = '1'; row.append(label, choice); el('nativeModelPlanFiles').append(row);
      }
      el('nativeModelDownloadStart').textContent = 'Existing files only'; render();
      el('nativeModelPlanTitle').focus({ preventScroll: true }); el('nativeModelPlan').scrollIntoView?.({ block: 'nearest', behavior: 'instant' }); return;
    }
    if (options.engine === 'rife') {
      const pipeline = snapshot.library?.pipelines?.find(entry => entry.id === 'rife');
      el('nativeModelPlan').hidden = false; el('nativeModelPlanTitle').textContent = setupTitle(options);
      el('nativeModelPlanSummary').textContent = pipeline?.ready ? 'Your existing RIFE model is ready. No download is needed.'
        : 'Choose your existing rife49.pth file, or add its folder above. This setup does not download models.';
      const selected = snapshot.library?.files?.find(file => file.id === snapshot.library?.selections?.rifeModel);
      const choice = button(selected?.name || 'Choose an existing file', () => openPicker('rifeModel', choice), 'native-model-choice');
      choice.dataset.modelMutation = '1'; el('nativeModelPlanFiles').append(choice);
      render(); el('nativeModelPlanTitle').focus({ preventScroll: true });
      el('nativeModelPlan').scrollIntoView?.({ block: 'nearest', behavior: 'instant' }); return;
    }
    if (options.imageGuideMode === 'depth' || options.engine === 'depth_preview') {
      const id = options.engine === 'depth_preview' ? 'depth-preview' : options.turbo === false ? 'krea2-depth-raw' : 'krea2-depth';
      const pipeline = snapshot.library?.pipelines?.find(entry => entry.id === id);
      el('nativeModelPlan').hidden = false; el('nativeModelPlanTitle').textContent = setupTitle(options);
      el('nativeModelPlanSummary').textContent = pipeline?.ready ? 'The required depth files are available. No downloads are needed.'
        : 'Choose the existing files required for depth guidance. This setup does not download models.';
      const required = [...new Set([...(pipeline?.missing || []), 'krea2DepthModel', ...(options.engine === 'depth_preview' ? [] : ['krea2DepthLora'])])];
      for (const role of required) {
        const file = snapshot.library.files.find(file => file.id === snapshot.library.selections[role]);
        const row = document.createElement('div'); row.className = 'native-model-role';
        const label = document.createElement('span'); label.textContent = roles[role] || role;
        const choice = button(file?.name || 'Choose an existing file', () => openPicker(role, choice), 'native-model-choice');
        choice.dataset.modelMutation = '1'; row.append(label, choice); el('nativeModelPlanFiles').append(row);
      }
      el('nativeModelDownloadStart').textContent = 'Existing files only'; render();
      el('nativeModelPlanTitle').focus({ preventScroll: true });
      el('nativeModelPlan').scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
      return;
    }
    const epoch = viewRevision, revision = reviewRevision, profileId = snapshot.profileId;
    busy = 'Checking model requirements…'; el('nativeModelPlan').hidden = false;
    el('nativeModelPlanTitle').textContent = setupTitle(options); el('nativeModelPlanSummary').textContent = 'Checking your existing files…'; render();
    try {
      const result = await request('/api/native/downloads/plan', { ...options, ...review });
      if (epoch !== viewRevision || revision !== reviewRevision || !snapshot?.owner || (result.profileId && profileId && result.profileId !== profileId)) return;
      await refresh();
      if (epoch !== viewRevision || revision !== reviewRevision || !snapshot?.owner || snapshot.profileId !== profileId) return;
      plan = result; renderPlan();
      el('nativeModelPlanTitle').focus({ preventScroll: true }); el('nativeModelPlan').scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    } catch (error) { if (epoch === viewRevision) notice(error); }
    finally { if (epoch === viewRevision) { busy = ''; render(); } }
  }
  el('nativeModelsBtn').onclick = () => open();
  el('nativeModelRescan').onclick = () => mutate({ action: 'scan' });
  async function chooseNative(method) {
    if (!canChange()) return;
    if (!window.mixDesktop?.[method]) { el('nativeModelManualPath').open = true; el('nativeModelPath').focus(); return; }
    const epoch = viewRevision, previousReview = reviewOptions; let changed = false; busy = 'Choosing model storage…'; clearReview(); notice(); render();
    try {
      await window.mixDesktop[method](); changed = true;
      if (epoch !== viewRevision) return;
      await refresh();
      if (epoch === viewRevision) window.dispatchEvent(new CustomEvent('mix-native-models-changed', { detail: snapshot }));
    } catch (error) { if (epoch === viewRevision) notice(error); }
    finally { if (epoch === viewRevision) { busy = ''; render(); } }
    if (changed && epoch === viewRevision && previousReview && canChange()) await reviewDownloads(previousReview);
  }
  for (const [id, method] of [['nativeModelAddFolder', 'browseModelFolders'], ['nativeModelAddFile', 'browseModelFiles'], ['nativeModelDownloadFolder', 'chooseModelDownloadDir'], ['nativeModelPlanFolder', 'chooseModelDownloadDir']]) el(id).onclick = () => chooseNative(method);
  for (const [id, action] of [['nativeModelManualAddFolder', 'addRoots'], ['nativeModelManualAddFile', 'addFiles'], ['nativeModelManualDownloadFolder', 'downloadDir']]) {
    el(id).onclick = () => { const path = el('nativeModelPath').value.trim(); if (!path) return notice('Enter a path on the generation computer.'); mutate({ action, ...(action === 'downloadDir' ? { path } : { paths: [path] }) }); };
  }
  async function configureAccess(clear) {
    const input = el('nativeModelAccessToken'), token = input.value.trim(); input.value = '';
    if (!canChange()) return;
    if (!clear && !/^hf_[A-Za-z0-9]{9,253}$/.test(token)) return notice('Enter a Hugging Face token with read access.');
    const epoch = viewRevision, options = reviewOptions || (snapshot.downloads?.plan && { engine: snapshot.downloads.plan.engine, ...snapshot.downloads.plan.options });
    busy = clear ? 'Clearing session access…' : 'Setting session access…'; clearReview(); notice(); render();
    let changed = false;
    try { await request('/api/native/downloads/access', clear ? { clear: true } : { token }); changed = true; if (epoch === viewRevision) await refresh(); }
    catch (error) { if (epoch === viewRevision) notice(error); }
    finally { input.value = ''; if (epoch === viewRevision) { busy = ''; render(); } }
    if (changed && epoch === viewRevision && options && canChange()) await reviewDownloads(options);
  }
  el('nativeModelAccessForm').onsubmit = (event) => { event.preventDefault(); return configureAccess(false); };
  el('nativeModelAccessClear').onclick = () => configureAccess(true);
  el('nativeModelSearch').oninput = renderChoices;
  el('nativeModelPlanRefresh').onclick = () => reviewOptions && reviewDownloads(reviewOptions);
  el('nativeModelUnknownConfirm').onclick = () => {
    if (!canChange() || !reviewOptions || !plan?.unclassifiedReview?.token || plan.unclassifiedReview.acknowledged) return;
    return reviewDownloads(reviewOptions, { unclassifiedReviewToken: plan.unclassifiedReview.token });
  };
  el('nativeModelDownloadResume').onclick = () => {
    const saved = snapshot?.downloads?.plan;
    if (saved?.engine) return reviewDownloads({ engine: saved.engine, ...saved.options });
  };
  el('nativeModelDownloadStart').onclick = async () => {
    if (!plan?.canStart || !canChange()) return;
    const epoch = viewRevision, id = plan.id; busy = 'Starting model downloads…'; notice(); render();
    try { await request('/api/native/downloads/start', { planId: id }); if (epoch !== viewRevision) return; clearReview(); await refresh(); }
    catch (error) { if (epoch === viewRevision) notice(error); }
    finally { if (epoch === viewRevision) { busy = ''; render(); } }
  };
  el('nativeModelDownloadCancel').onclick = async () => {
    if (!snapshot?.owner || !snapshot.downloads?.busy || cancelling) return;
    const epoch = viewRevision; cancelling = true; render();
    try { await request('/api/native/downloads/cancel', {}); if (epoch === viewRevision) await refresh(); }
    catch (error) { if (epoch === viewRevision) notice(error); }
    finally { if (epoch === viewRevision) { cancelling = false; render(); } }
  };
  for (const target of [sheet, picker]) target.addEventListener('click', (event) => { if (event.target === target || event.target.closest('[data-native-close]')) close(target); });
  document.addEventListener('keydown', (event) => {
    const active = picker.classList.contains('show') ? picker : sheet.classList.contains('show') ? sheet : null;
    if (!active) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(active); }
    if (event.key === 'Tab') {
      const nodes = [...active.querySelectorAll('button:not(:disabled),input:not(:disabled),a[href],summary,[tabindex="0"]')].filter((node) => node.getClientRects().length);
      const first = nodes[0], last = nodes.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    if (active === picker && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && document.activeElement !== el('nativeModelSearch')) {
      const choices = [...el('nativeModelChoices').querySelectorAll('button')]; const i = choices.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : (i + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
      event.preventDefault(); choices[next]?.focus();
    }
  }, true);
  window.addEventListener('pagehide', () => { clearTimeout(timer); viewRevision++; el('nativeModelAccessToken').value = ''; });
  window.addEventListener('storage', (event) => { if (event.key === 'ks-profile-id') { clearPrivateView(); close(sheet); } });
  window.addEventListener('mix-desktop-open-models', () => open());
  window.MixNativeModels = { open, update, refresh, rescan };
})();
