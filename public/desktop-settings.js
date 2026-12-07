/* Desktop controls share the existing Preferences sheet. No desktop bridge is
   available to ordinary browsers, including phones connected over Tailscale. */
(function (root, factory) {
  'use strict';
  const helpers = factory();
  if (typeof module === 'object' && module.exports) module.exports = helpers;
  else helpers.mount(root);
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  const runtimePhases = new Set(['checking', 'preparing', 'downloading', 'verifying', 'extracting', 'validating', 'activating', 'installing']);
  const updatePhases = new Set(['checking', 'downloading', 'installing']);
  function describe(snapshot = {}, pending = false) {
    const runtime = snapshot.runtime || {}, update = snapshot.update || {};
    const runtimePhase = runtime.phase || runtime.state || 'idle';
    const updatePhase = update.phase || update.status || update.state || 'unavailable';
    const runtimeBusy = runtimePhases.has(runtimePhase);
    const serverBusy = snapshot.stage === 'starting' || snapshot.server?.phase === 'starting';
    const serverReady = snapshot.server?.phase === 'ready';
    const activityBusy = serverReady && snapshot.activity?.idle !== true;
    const owner = snapshot.owner === true;
    const ready = runtime.ready === true || runtimePhase === 'ready';
    const busy = pending || runtimeBusy || serverBusy;
    const maintenanceBusy = busy || activityBusy || updatePhases.has(updatePhase);
    const idleReason = activityBusy ? (snapshot.activity?.reason || 'Could not confirm that generation is idle. Try again shortly.') : '';
    const updateEnabled = update.enabled !== false && !['disabled', 'unavailable'].includes(updatePhase);
    const repairAvailable = runtime.backend === 'native' && typeof runtime.version === 'string' && runtime.version.trim().length > 0;
    return { owner, ready, runtimePhase, updatePhase, runtimeBusy, busy, maintenanceBusy, idleReason,
      repairAvailable,
      canRepair: owner && repairAvailable && !maintenanceBusy && runtime.supported !== false,
      supported: runtime.supported !== false && (snapshot.platform === 'win32' || ready),
      poll: owner && (serverReady || busy || updatePhases.has(updatePhase) || snapshot.modelLibrary?.scanning === true),
      canCancel: owner && runtimeBusy && runtimePhase !== 'activating',
      canCheck: owner && !busy && updateEnabled && !updatePhases.has(updatePhase),
      canDownload: owner && !busy && updateEnabled && updatePhase === 'available',
      canInstall: owner && !maintenanceBusy && updateEnabled && ['downloaded', 'ready'].includes(updatePhase),
      canChangeChannel: owner && !busy && updateEnabled && !updatePhases.has(updatePhase),
    };
  }
  function errorText(error) {
    return String(error?.message || error || '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }
  function percent(value) {
    const raw = typeof value === 'number' ? value : value?.percent;
    return Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : null;
  }
  function mount(win) {
    const doc = win.document, el = (id) => doc.getElementById(id);
    const section = el('desktopSettingsSection'), sheet = el('settingsSheet');
    const bridge = win.mixDesktop;
    if (!section || !sheet || typeof bridge?.getState !== 'function') return null;
    section.hidden = false;
    let snapshot = null, pending = false, refreshing = false, mode = null, timer = null, openTimer = null;
    let localError = '', opening = false, wasVisible = false, disposed = false, unsubscribe = null, phoneQrUrl = '';
    const visible = () => !disposed && !doc.hidden && sheet.classList.contains('show');
    const text = (id, value) => { el(id).textContent = value || ''; };
    const progress = (id, value) => { const number = percent(value); if (number === null) el(id).removeAttribute('value'); else el(id).value = number; };
    function schedule() {
      win.clearTimeout(timer); timer = null;
      if (visible() && describe(snapshot || {}, pending).poll) timer = win.setTimeout(refresh, 1200);
    }
    function render() {
      const view = describe(snapshot || {}, pending), runtime = snapshot?.runtime || {}, update = snapshot?.update || {};
      const library = snapshot?.modelLibrary || {}, mobile = snapshot?.server?.mobile;
      el('desktopSettingsOwner').hidden = !view.owner;
      text('desktopSettingsError', localError); el('desktopSettingsError').hidden = !localError;
      if (!view.owner) {
        phoneQrUrl = ''; el('desktopPhoneQr').hidden = true; el('desktopPhoneQrCanvas').hidden = true;
        el('desktopPhoneConnection').hidden = true; el('desktopPhoneUrl').value = '';
        schedule(); return;
      }
      if (!mode) mode = runtime.mode === 'external' ? 'existing' : runtime.backend === 'comfy' ? 'comfy' : 'native';
      const engineName = runtime.mode === 'external' ? 'Existing ComfyUI' : runtime.backend === 'comfy' ? 'ComfyUI compatibility' : 'Mix Studio';
      text('desktopEngineSummary', engineName);
      // People on the built-in engine cannot see the workflows it lacks, so say where they are.
      el('desktopEngineMoreWorkflows').hidden = engineName !== 'Mix Studio' || !view.ready;
      text('desktopEngineState', view.ready ? 'Ready' : view.runtimeBusy ? 'Setting up' : 'Setup needed');
      el('desktopEngineState').className = `settings-preference-state ${view.ready ? 'ready' : view.runtimeBusy ? 'working' : 'attention'}`;
      const setupMessage = errorText(runtime.error) || (!view.ready && !view.runtimeBusy
        ? runtime.message || 'Set up Mix Studio to create on this computer.' : '');
      text('desktopEngineMessage', setupMessage); el('desktopEngineMessage').hidden = !setupMessage;
      text('desktopEngineIdleReason', view.idleReason);
      el('desktopEngineIdleReason').hidden = !view.idleReason;
      el('desktopEngineProgressRegion').hidden = !view.runtimeBusy;
      progress('desktopEngineProgress', runtime.progress);
      text('desktopEngineProgressLabel', runtime.message || 'Preparing generation tools…');
      el('desktopEngineCancel').hidden = !view.canCancel;
      el('desktopEngineCancel').disabled = false;
      text('desktopEngineCancel', view.runtimePhase === 'downloading' ? 'Pause download' : 'Cancel setup');
      el('desktopEngineUpdate').hidden = !view.ready || !runtime.updateAvailable;
      el('desktopEngineUpdate').disabled = view.maintenanceBusy;
      text('desktopEngineUpdate', 'Update generation tools');
      const repairVisible = view.repairAvailable && typeof bridge.repairRuntime === 'function';
      el('desktopEngineRepair').hidden = !repairVisible;
      el('desktopEngineRepair').disabled = !view.canRepair;
      el('desktopEngineRepairNote').hidden = !repairVisible;
      for (const input of section.querySelectorAll('input[name="desktopEngineMode"]')) {
        input.checked = input.value === mode;
        input.disabled = view.maintenanceBusy || (input.value !== 'existing' && !view.supported);
      }
      el('desktopExistingEngine').hidden = mode !== 'existing';
      el('desktopEngineInstall').hidden = mode === 'existing';
      el('desktopEngineInstall').disabled = view.maintenanceBusy || !view.supported;
      text('desktopEngineInstall', mode === 'comfy' ? 'Set up ComfyUI' : 'Set up Mix Studio');
      for (const id of ['desktopConnectUrl', 'desktopConnectLocal', 'desktopServerUrl']) el(id).disabled = view.maintenanceBusy;
      text('desktopModelSummary', library.scanning ? 'Scanning model files…' : `${library.files?.length || 0} model files available`);
      text('desktopLibraryPath', snapshot.storage?.dataDir || 'Default library storage');
      text('desktopRuntimePath', snapshot.storage?.runtimeDir || 'Default tools location');
      text('desktopDownloadPath', library.downloadDir || 'Default model storage');
      for (const id of ['desktopBrowseFolders', 'desktopBrowseFiles', 'desktopChooseDownloads', 'desktopRescanModels']) el(id).disabled = view.maintenanceBusy || !!library.scanning;
      text('desktopRescanModels', library.scanning ? 'Scanning…' : 'Rescan');
      el('desktopOpenModels').hidden = runtime.backend !== 'native';
      el('desktopOpenModels').disabled = view.maintenanceBusy;
      text('desktopPhoneMessage', mobile?.message || 'Private phone access is available while Studio is running.');
      const phoneUrl = win.MixNativeAdapter?.phoneAccess(mobile).url || '';
      el('desktopPhoneConnection').hidden = !phoneUrl;
      if (el('desktopPhoneUrl').value !== phoneUrl) { el('desktopPhoneUrl').value = phoneUrl; text('desktopCopyPhone', 'Copy'); }
      const phoneQr = el('desktopPhoneQrCanvas');
      if (!phoneUrl) { phoneQr.hidden = true; phoneQrUrl = ''; }
      else if (phoneQrUrl !== phoneUrl || phoneQr.hidden) {
        phoneQr.hidden = true;
        win.renderPhoneQr?.(phoneQr, phoneUrl);
        phoneQrUrl = phoneUrl;
      }
      el('desktopPhoneQr').hidden = !phoneUrl || phoneQr.hidden;
      text('desktopAppVersion', snapshot.version ? `Mix Studio ${snapshot.version}` : 'Mix Studio Desktop');
      text('desktopUpdateMessage', errorText(update.error) || update.message || update.reason || (view.updatePhase === 'unavailable' ? 'Automatic updates are unavailable for this build.' : 'Application updates keep your models and gallery in place.'));
      el('desktopCheckUpdates').disabled = !view.canCheck;
      text('desktopCheckUpdates', view.updatePhase === 'checking' ? 'Checking…' : 'Check for updates');
      el('desktopDownloadUpdate').hidden = view.updatePhase !== 'available';
      el('desktopDownloadUpdate').disabled = !view.canDownload;
      el('desktopInstallUpdate').hidden = !['downloaded', 'ready'].includes(view.updatePhase);
      el('desktopInstallUpdate').disabled = !view.canInstall;
      el('desktopUpdateProgress').hidden = view.updatePhase !== 'downloading';
      progress('desktopUpdateProgress', update.progress);
      for (const input of section.querySelectorAll('input[name="desktopUpdateChannel"]')) {
        input.checked = input.value === (update.channel || 'stable'); input.disabled = !view.canChangeChannel;
      }
      schedule();
    }
    async function refresh() {
      if (!visible() || refreshing) return;
      refreshing = true;
      try { snapshot = await bridge.getState(); }
      catch (error) { snapshot = null; localError = errorText(error); }
      finally { refreshing = false; if (!disposed) render(); }
    }
    async function act(action) {
      if (pending || !snapshot?.owner) return;
      pending = true; localError = ''; render();
      try { await action(); }
      catch (error) { localError = errorText(error); }
      finally { pending = false; if (!disposed) { await refresh(); render(); } }
    }
    const handlers = [];
    function on(target, type, listener) { target.addEventListener(type, listener); handlers.push(() => target.removeEventListener(type, listener)); }
    for (const input of section.querySelectorAll('input[name="desktopEngineMode"]')) on(input, 'change', () => { if (input.disabled) return; mode = input.value; localError = ''; render(); });
    for (const input of section.querySelectorAll('input[name="desktopUpdateChannel"]')) on(input, 'change', () => { if (!describe(snapshot || {}, pending).canChangeChannel) return; return act(() => bridge.setUpdateChannel(input.value)); });
    async function updateModels(method) {
      // A rescan must refresh both indexes even when the saved paths have not
      // changed (for example, after copying a model into an existing folder).
      if (method === 'rescanModels' && snapshot.runtime?.backend === 'native') await win.MixNativeModels?.rescan();
      await bridge[method]();
      await win.MixNativeModels?.refresh();
      win.dispatchEvent(new win.Event('mix-native-models-changed'));
    }
    const actions = {
      desktopEngineInstall: () => bridge.installRuntime({ backend: mode }),
      desktopEngineUpdate: () => bridge.installRuntime({ backend: snapshot.runtime?.backend || 'native' }),
      desktopEngineRepair: () => {
        // Recheck the displayed snapshot as well as relying on main-process
        // owner/idle authorization; a queued click must not bypass busy state.
        if (describe(snapshot || {}).canRepair && typeof bridge.repairRuntime === 'function') return bridge.repairRuntime();
      },
      desktopConnectLocal: () => bridge.connectExisting(),
      desktopConnectUrl: () => {
        const input = el('desktopServerUrl');
        if (!input.value.trim()) throw new Error('Enter the URL of your running ComfyUI server.');
        if (!input.reportValidity()) return;
        return bridge.connectExisting({ url: input.value.trim() });
      },
      desktopOpenModels: () => win.MixNativeModels?.open(),
      desktopBrowseFolders: () => updateModels('browseModelFolders'),
      desktopBrowseFiles: () => updateModels('browseModelFiles'),
      desktopChooseDownloads: () => updateModels('chooseModelDownloadDir'),
      desktopRescanModels: () => updateModels('rescanModels'),
      desktopCheckUpdates: () => bridge.checkForUpdates(),
      desktopDownloadUpdate: () => bridge.downloadUpdate(),
      desktopInstallUpdate: () => bridge.installUpdate(),
    };
    for (const [id, action] of Object.entries(actions)) on(el(id), 'click', () => {
      // Also reject queued/programmatic clicks after a busy-state update.
      if (el(id).disabled) return;
      return act(action);
    });
    on(el('desktopEngineCancel'), 'click', async () => {
      if (!snapshot?.owner) return;
      try { await bridge.cancelRuntime(); } catch (error) { localError = errorText(error); }
      await refresh();
    });
    on(el('desktopCopyPhone'), 'click', async () => {
      if (!snapshot?.owner || !el('desktopPhoneUrl').value) return;
      try { await win.navigator.clipboard.writeText(el('desktopPhoneUrl').value); text('desktopCopyPhone', 'Copied'); }
      catch { el('desktopPhoneUrl').focus(); el('desktopPhoneUrl').select(); }
    });
    function openSystem() {
      if (opening) return;
      opening = true;
      const selectSystem = () => {
        if (!sheet.classList.contains('show')) return false;
        opening = false; win.clearTimeout(openTimer); openTimer = null;
        el('settingsTabSystem').click(); el('desktopEngineGroup').open = true;
        el('desktopEngineGroup').querySelector('summary')?.focus({ preventScroll: true });
        void refresh(); return true;
      };
      if (!selectSystem()) {
        el('settingsBtn').click();
        openTimer = win.setTimeout(() => { opening = false; }, 15000);
      }
    }
    function visibilityChanged() {
      const current = visible();
      if (current && opening) {
        opening = false; win.clearTimeout(openTimer); openTimer = null;
        el('settingsTabSystem').click(); el('desktopEngineGroup').open = true;
        el('desktopEngineGroup').querySelector('summary')?.focus({ preventScroll: true });
      }
      if (current && !wasVisible) { snapshot = null; el('desktopSettingsOwner').hidden = true; localError = ''; void refresh(); }
      if (current && !unsubscribe && typeof bridge.onState === 'function') unsubscribe = bridge.onState((value) => {
        if (visible()) { snapshot = value; render(); }
      });
      if (!current) { win.clearTimeout(timer); timer = null; if (typeof unsubscribe === 'function') unsubscribe(); unsubscribe = null; }
      wasVisible = current;
    }
    const observer = new win.MutationObserver(visibilityChanged);
    observer.observe(sheet, { attributes: true, attributeFilter: ['class'] });
    on(win, 'mix-desktop-open-settings', openSystem);
    on(doc, 'visibilitychange', visibilityChanged);
    const dispose = () => {
      disposed = true; observer.disconnect(); win.clearTimeout(timer); win.clearTimeout(openTimer);
      if (typeof unsubscribe === 'function') unsubscribe();
      for (const remove of handlers) remove();
    };
    on(win, 'pagehide', dispose);
    visibilityChanged();
    return { refresh, dispose };
  }
  return { describe, percent, errorText, mount };
});
