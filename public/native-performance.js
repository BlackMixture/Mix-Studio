(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.MixNativePerformance = api;
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', () => api.mount(root), { once: true });
    else api.mount(root);
  }
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  const labels = { auto: 'Automatic', low: 'Low VRAM', balanced: 'Balanced', high: 'High VRAM' };
  const number = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  function bytes(value) { return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(2)} GiB` : `${(value / 1024 ** 2).toFixed(1)} MiB`; }
  function duration(value) {
    if (value < 1000) return `${(value / 1000).toFixed(2)}s`;
    const seconds = Math.round(value / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  }
  function describe(snapshot, pending = false) {
    const mode = labels[snapshot?.memoryMode] ? snapshot.memoryMode : null;
    const policy = snapshot?.memoryPolicy?.applied === true ? snapshot.memoryPolicy : null;
    const effective = labels[policy?.effectiveMode];
    const summary = mode ? labels[mode] + (mode === 'auto' && effective ? ` · ${effective}` : '') : 'Unavailable';
    const supported = Array.isArray(snapshot?.supportedModes) ? snapshot.supportedModes.filter((value) => labels[value]) : [];
    const owner = snapshot?.owner === true;
    const canChange = owner && snapshot?.busy === false && !pending && !!mode;
    const status = pending ? 'Applying…' : snapshot?.busy === true ? 'Generation or setup is active. Changes are available when idle.'
      : snapshot && !owner ? 'Only the owner can change this shared setting.' : mode ? 'Applies to the next generation.' : 'Memory settings are unavailable.';
    let device = '';
    if (policy) {
      const parts = [];
      if (typeof policy.deviceName === 'string') parts.push(policy.deviceName);
      if (number(policy.physicalVramGb) !== null) parts.push(`${policy.physicalVramGb.toFixed(1)} GiB VRAM`);
      if (number(policy.reserveVramGb) !== null) parts.push(`${policy.reserveVramGb.toFixed(1)} GiB reserved headroom`);
      if (policy.budgetIsSimulation === true) parts.push('Simulated budget');
      device = parts.join(' · ');
    }
    const low = mode === 'low' || (mode === 'auto' && policy?.effectiveMode === 'low');
    const warning = 'Model, resolution and steps stay unchanged. ' + (low
      ? 'Low VRAM uses system RAM and can encode prompts on the CPU, so large video jobs may be much slower. Workflows can still exceed available RAM or VRAM.'
      : 'Large workflows can still exceed available memory.');
    return { mode, supported, canChange, summary, status, device, owner, warning };
  }
  function details(record, title = 'Performance') {
    if (!record || typeof record !== 'object') return '';
    const policy = record.memoryPolicy?.applied === true ? record.memoryPolicy : null;
    const memory = record.gpuMemory?.scope === 'pytorch-worker-job' ? record.gpuMemory : null;
    const rows = [], phases = new Map();
    const precisionLabels = { int8: 'INT8', bf16: 'BF16', fp16: 'FP16', fp32: 'FP32' };
    const alphaPrecision = record.alphaModelPrecision;
    if (alphaPrecision && typeof alphaPrecision === 'object') {
      const parts = [];
      if (Object.hasOwn(precisionLabels, alphaPrecision.diffusion)) parts.push(`${precisionLabels[alphaPrecision.diffusion]} transformer`);
      if (Object.hasOwn(precisionLabels, alphaPrecision.textEncoder)) parts.push(`${precisionLabels[alphaPrecision.textEncoder]} text encoder`);
      if (parts.length) rows.push(['Alpha model precision', parts.join(' · ')]);
    }
    if (policy && labels[policy.effectiveMode]) {
      const requested = policy.requestedMode === 'auto' ? `Automatic · ${labels[policy.effectiveMode]}` : labels[policy.effectiveMode];
      rows.push(['Memory policy', requested + (policy.budgetIsSimulation === true ? ' · simulated budget' : '')]);
    }
    if (policy && typeof policy.deviceName === 'string') rows.push(['GPU', policy.deviceName]);
    const allocated = number(memory?.peakAllocatedBytes), reserved = number(memory?.peakReservedBytes);
    if (allocated !== null) rows.push(['Peak VRAM allocation', bytes(allocated)]);
    if (reserved !== null) rows.push(['Peak VRAM reserved', bytes(reserved)]);
    for (const phase of Array.isArray(record.nativeTiming?.phases) ? record.nativeTiming.phases.slice(0, 500) : []) {
      if (typeof phase.name !== 'string' || !phase.name || number(phase.durationMs) === null) continue;
      phases.set(phase.name, (phases.get(phase.name) || 0) + phase.durationMs);
    }
    if (!rows.length && !phases.size) return '';
    const stageNames = { 'loading-diffusion': 'Load diffusion model', 'loading-text-encoder': 'Load text encoder', 'loading-vae': 'Load VAE',
      'encoding-prompt': 'Encode prompt', 'encoding-images': 'Encode images', 'generating': 'Sampling', sampling: 'Sampling',
      'sampling_base': 'Base sampling', 'sampling_refine': 'Refinement', refining: 'Refinement', decoding: 'Decode output',
      'memory-policy': 'Apply memory policy', 'loading-rtx': 'Load RTX', 'upscaling-rtx': 'RTX upscale',
      'exporting-alpha': 'Prepare transparent file', 'preserving-audio': 'Preserve audio', 'verifying-alpha': 'Verify transparency' };
    const row = ([label, value]) => `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`;
    const stageRows = [...phases].map(([stage, ms]) => [stageNames[stage] || stage.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase()), duration(ms)]);
    return `<details class="generation-performance"><summary>${escape(title)}</summary>${rows.length ? `<dl>${rows.map(row).join('')}</dl>` : ''}${allocated !== null || reserved !== null ? '<p>PyTorch peaks for this job, excluding other apps and driver allocations. Reserved memory includes allocated memory.</p>' : ''}${stageRows.length ? `<h5>Stage times</h5><dl>${stageRows.map(row).join('')}</dl>` : ''}</details>`;
  }
  function imageDetails(item) {
    const sections = [];
    if (item?.nativeTiming && typeof item.nativeTiming === 'object') sections.push(details(item, 'Original performance'));
    if (item?.upscaleNativeTiming && typeof item.upscaleNativeTiming === 'object') sections.push(details({
      nativeTiming: item.upscaleNativeTiming, memoryPolicy: item.upscaleMemoryPolicy, gpuMemory: item.upscaleGpuMemory,
    }, 'Upscale performance'));
    return sections.filter(Boolean);
  }
  function mount(win) {
    const doc = win.document, el = (id) => doc.getElementById(id);
    const group = el('nativePerformanceSettings'), sheet = el('settingsSheet'), pane = el('settingsPaneSystem');
    if (!group || !sheet || !pane) return null;
    const inputs = [...group.querySelectorAll('input[name="nativeMemoryMode"]')];
    let snapshot = null, snapshotProfile = '', pending = false, releasing = false, releaseNotice = '', loading = false, timer = null, visibleBefore = false, disposed = false, revision = 0, error = '', initialized = false;
    const profile = () => win.localStorage.getItem('ks-profile-id') || '';
    const visible = () => !disposed && !doc.hidden && sheet.classList.contains('show') && !pane.hidden;
    const text = (id, value) => { el(id).textContent = value || ''; };
    function schedule() {
      win.clearTimeout(timer); timer = null;
      if (visible() && snapshot) timer = win.setTimeout(refresh, 2000);
    }
    function render() {
      const view = describe(snapshot, pending);
      text('nativeMemorySummary', view.summary);
      text('nativeMemoryStatus', releasing ? 'Unloading models…' : view.status);
      text('nativeMemoryDevice', view.device); el('nativeMemoryDevice').hidden = !view.device;
      text('nativeMemoryError', error); el('nativeMemoryError').hidden = !error;
      text('nativeMemoryWarning', (typeof snapshot?.warning === 'string' && snapshot.warning ? snapshot.warning.slice(0, 1000) + ' ' : '') + view.warning);
      for (const input of inputs) { input.checked = input.value === view.mode; input.disabled = !view.canChange || !view.supported.includes(input.value); }
      el('nativeMemoryAdvanced').hidden = !view.owner;
      el('nativeMemoryOptions').hidden = !view.owner;
      el('nativeMemoryReleaseGroup').hidden = !view.owner;
      el('nativeMemoryRelease').disabled = !view.canChange;
      text('nativeMemoryRelease', releasing ? 'Unloading…' : 'Unload models');
      text('nativeMemoryReleaseStatus', releaseNotice); el('nativeMemoryReleaseStatus').hidden = !releaseNotice;
      if (!initialized && snapshot) { initialized = true; el('nativeMemoryAdvanced').open = view.mode !== 'auto'; }
      schedule();
    }
    async function refresh() {
      if (!visible() || loading || pending) return;
      const token = revision, identity = profile(); loading = true;
      try {
        const result = await win.api('/api/native/performance');
        if (token !== revision || identity !== profile() || !visible()) return;
        if (snapshotProfile && snapshotProfile !== identity) { initialized = false; error = ''; releaseNotice = ''; }
        snapshot = result; snapshotProfile = identity; group.hidden = false; render();
      } catch (failure) {
        if (token !== revision || identity !== profile() || !visible()) return;
        snapshot = null;
        group.hidden = [401, 403, 404, 409].includes(failure.status);
        if (!group.hidden) { error = 'Could not read GPU memory settings. Reopen System to retry.'; render(); }
      } finally {
        loading = false;
        if (visible() && (token !== revision || identity !== profile())) void refresh();
      }
    }
    async function change(event) {
      const input = event.target, view = describe(snapshot, pending);
      if (snapshotProfile !== profile()) { snapshot = null; group.hidden = true; void refresh(); return; }
      if (!visible() || input.disabled || !view.canChange || !view.supported.includes(input.value) || input.value === view.mode) { render(); return; }
      const identity = profile(), token = ++revision; pending = true; error = ''; releaseNotice = ''; render();
      try {
        const result = await win.api('/api/native/performance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memoryMode: input.value }) });
        if (identity !== profile() || token !== revision) return;
        snapshot = result;
      } catch (failure) {
        if (identity !== profile() || token !== revision) return;
        error = String(failure.message || 'Could not change GPU memory policy.');
      } finally {
        pending = false;
        if (visible()) { if (identity === profile() && token === revision) render(); await refresh(); }
      }
    }
    async function releaseMemory() {
      if (snapshotProfile !== profile()) { snapshot = null; group.hidden = true; void refresh(); return; }
      if (!visible() || !describe(snapshot, pending).canChange) return;
      const identity = profile(), token = ++revision;
      pending = true; releasing = true; error = ''; releaseNotice = ''; render();
      try {
        const result = await win.api('/api/native/release-memory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (identity !== profile() || token !== revision) return;
        snapshot = result;
        releaseNotice = 'Models unloaded. The next generation will load them again.';
      } catch (failure) {
        if (identity !== profile() || token !== revision) return;
        error = String(failure.message || 'Could not unload models.');
      } finally {
        pending = false; releasing = false;
        if (visible()) { if (identity === profile() && token === revision) render(); await refresh(); }
      }
    }
    function visibilityChanged() {
      const current = visible();
      if (current && !visibleBefore) { revision++; snapshot = null; error = ''; releaseNotice = ''; group.hidden = true; void refresh(); }
      if (!current) { revision++; win.clearTimeout(timer); timer = null; }
      visibleBefore = current;
    }
    for (const input of inputs) input.addEventListener('change', change);
    el('nativeMemoryRelease').addEventListener('click', releaseMemory);
    const observer = new win.MutationObserver(visibilityChanged);
    observer.observe(sheet, { attributes: true, attributeFilter: ['class'] });
    observer.observe(pane, { attributes: true, attributeFilter: ['hidden'] });
    doc.addEventListener('visibilitychange', visibilityChanged);
    const dispose = () => { disposed = true; revision++; observer.disconnect(); win.clearTimeout(timer); for (const input of inputs) input.removeEventListener('change', change); el('nativeMemoryRelease').removeEventListener('click', releaseMemory); doc.removeEventListener('visibilitychange', visibilityChanged); win.removeEventListener('pagehide', dispose); };
    win.addEventListener('pagehide', dispose);
    visibilityChanged();
    return { refresh, dispose };
  }
  return { describe, details, imageDetails, mount };
});
