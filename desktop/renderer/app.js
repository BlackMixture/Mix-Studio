'use strict';

const bridge = window.mixDesktop;
const $ = (id) => document.getElementById(id);
let state = null, selectedMode = 'native', pending = false, localError = '', userSelectedMode = false, choosingEngine = false;
const activePhases = new Set(['checking', 'preparing', 'downloading', 'verifying', 'extracting', 'validating', 'activating', 'installing']);

function bytes(value) {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) return '';
  const gb = Number(value) / 1e9;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.ceil(Number(value) / 1e6)} MB`;
}

function render(next) {
  if (next) state = next;
  if (!state) return;
  const runtime = state.runtime || {}, server = state.server || {}, update = state.update || {};
  const phase = runtime.phase || runtime.state || 'idle';
  const ready = runtime.ready === true || phase === 'ready';
  const supported = runtime.supported !== false && (state.platform === 'win32' || ready);
  const installing = activePhases.has(phase);
  const starting = state.stage === 'starting' || server.phase === 'starting';
  const busy = pending || installing || starting;
  if (!userSelectedMode && !supported) selectedMode = 'existing';
  else if (!userSelectedMode && runtime.backend === 'comfy') selectedMode = 'managed';
  if (ready && !choosingEngine && runtime.backend === 'native') selectedMode = 'native';
  if (ready && !choosingEngine && runtime.mode === 'external') selectedMode = 'existing';
  $('version').textContent = state.version ? `v${state.version}` : 'Desktop';
  $('eyebrow').textContent = 'DESKTOP SETUP';
  $('title').textContent = ready || server.phase === 'ready' ? 'Mix Studio is ready' : 'Set up Mix Studio';
  $('subtitle').textContent = ready ? '' : 'Generate and edit images and video on your computer.';
  $('subtitle').hidden = ready;
  $('modePicker').hidden = ready && !choosingEngine;
  $('changeEngine').hidden = !ready || choosingEngine;
  $('changeEngine').disabled = busy;
  for (const input of document.querySelectorAll('input[name="mode"]')) {
    input.checked = input.value === selectedMode;
    input.disabled = busy || (input.value !== 'existing' && !supported);
  }
  $('managedContent').hidden = selectedMode === 'existing';
  $('existingContent').hidden = selectedMode !== 'existing' || (ready && !choosingEngine);
  $('runtimeTag').textContent = ready ? 'Ready' : installing ? 'Setting up' : 'Not installed';
  $('runtimeTag').classList.toggle('ready', ready);
  $('updateEngine').hidden = !ready || !runtime.updateAvailable;
  $('updateEngine').disabled = busy;
  $('updateEngine').textContent = runtime.availableVersion ? `Update generation tools to ${runtime.availableVersion}` : 'Update generation tools';
  $('runtimeDescription').textContent = selectedMode === 'native' ? 'Image, video, editing, and upscaling with your models.' : ready ? (runtime.message || 'Manage image and video models inside Studio.') : 'Installs ComfyUI and the tools for compatible workflows.';
  $('runtimeDescription').hidden = ready && !choosingEngine;
  const downloadBytes = runtime.downloadBytes || runtime.totalBytes || runtime.manifest?.downloadBytes;
  $('downloadSize').textContent = ready ? '' : downloadBytes ? `${bytes(downloadBytes)} setup download. Existing models can be reused.` : 'Windows with NVIDIA · Internet required for setup.';
  $('storagePath').textContent = state.storage?.dataDir || 'Default application storage';
  $('storagePath').title = `Library: ${state.storage?.dataDir || ''}\nGeneration tools and models: ${state.storage?.runtimeDir || ''}`;
  $('chooseStorage').disabled = busy || state.storage?.canChange === false;
  $('chooseStorage').hidden = state.storage?.canChange === false;
  $('browseExisting').disabled = busy;
  $('serverUrl').disabled = busy;
  $('remoteForm').querySelector('button').disabled = busy;
  $('progressRegion').hidden = !installing && !starting;
  const rawProgress = runtime.progress;
  const percentage = typeof rawProgress === 'number' ? rawProgress : rawProgress?.percent;
  if (phase === 'downloading' && Number.isFinite(percentage)) {
    $('progress').value = Math.max(0, Math.min(100, percentage));
    $('progressValue').textContent = `${Math.floor(percentage)}%`;
  } else { $('progress').removeAttribute('value'); $('progressValue').textContent = ''; }
  $('progressLabel').textContent = starting ? 'Opening your workspace…' : runtime.message || 'Preparing generation tools…';
  const transferred = runtime.downloadedBytes || rawProgress?.downloadedBytes || rawProgress?.transferred || rawProgress?.downloaded;
  $('progressDetail').textContent = phase === 'downloading' && transferred ? `${bytes(transferred)} downloaded` : starting ? 'The first launch can take a few minutes.' : 'You can resume an interrupted download.';
  $('cancel').hidden = !activePhases.has(phase) || phase === 'activating';
  $('cancel').disabled = false;
  $('cancel').textContent = phase === 'downloading' ? 'Pause download' : 'Cancel setup';
  const error = localError || state.error || runtime.error || (phase === 'error' ? runtime.message : '') || server.error;
  const informational = !supported && !ready ? 'Automatic setup requires Windows with NVIDIA. You can also connect an existing ComfyUI installation or server.' : '';
  $('message').hidden = !error && !informational;
  $('message').textContent = typeof error === 'object' ? error.message : error || informational;
  $('message').classList.toggle('error', !!error);
  $('primary').disabled = busy;
  $('primary').textContent = starting ? 'Opening Studio…' : installing ? 'Setting up…' : (ready && !choosingEngine) || (selectedMode === 'existing' && !choosingEngine) ? 'Open Studio →' : phase === 'error' || phase === 'cancelled' ? 'Resume setup →' : 'Set up Mix Studio →';
  $('actionNote').textContent = installing ? 'Your models and library stay in place.' : '';
  $('actionNote').hidden = !installing;

  renderModelLibrary(state.modelLibrary || {}, busy);

  const mobile = server.mobile;
  $('mobileMessage').textContent = mobile?.message || 'Open Studio to enable access over Tailscale. Keep the app open while using your phone.';
  $('mobileConnection').hidden = !mobile?.url;
  $('mobileUrl').value = mobile?.url || '';
  if ($('mobileQr').dataset.origin !== (mobile?.url || '')) {
    $('mobileQr').dataset.origin = mobile?.url || '';
    renderPhoneQr($('mobileQr'), mobile?.url || '');
  }

  const updatePhase = update.status || update.phase || update.state || 'idle';
  $('checkUpdates').disabled = ['checking', 'downloading', 'installing', 'disabled', 'unavailable'].includes(updatePhase);
  $('checkUpdates').textContent = updatePhase === 'checking' ? 'Checking…' : 'Check for updates';
  $('updateMessage').textContent = update.message || update.reason || update.error?.message || (updatePhase === 'available' ? 'A new version of Mix Studio is available.' : updatePhase === 'downloaded' ? 'Your update is ready. Installation waits until generation has finished.' : '');
  $('updateMessage').hidden = !$('updateMessage').textContent;
  $('updateAction').hidden = !['available', 'downloaded', 'ready'].includes(updatePhase);
  $('updateAction').textContent = updatePhase === 'available' ? 'Download update' : 'Restart and update';
  $('updateAction').disabled = pending || installing;
  $('updateProgress').hidden = updatePhase !== 'downloading';
  const updatePercent = typeof update.progress === 'number' ? update.progress : update.progress?.percent;
  if (Number.isFinite(updatePercent)) $('updateProgress').value = updatePercent;
  else $('updateProgress').removeAttribute('value');
}

let renderedLocations = '';
function renderModelLibrary(library, busy) {
  const unavailable = busy || library.scanning;
  for (const id of ['browseModelFolders', 'browseModelFiles', 'chooseModelDownloadDir', 'rescanModels']) $(id).disabled = unavailable;
  $('rescanModels').textContent = library.scanning ? 'Scanning…' : 'Rescan';
  const count = library.files?.length || 0;
  $('modelSummary').textContent = library.scanning ? 'Finding model files…' : count ? `${count} model file${count === 1 ? '' : 's'} available. Choose models in Studio.` : 'Add folders or individual files from wherever your models are stored.';
  $('modelDownloadPath').textContent = library.downloadDir || 'Default model storage';
  const locations = [...(library.roots || []).map((value) => ({ kind: 'folder', path: value })), ...(library.manualFiles || []).map((value) => ({ kind: 'file', path: value }))];
  const signature = JSON.stringify(locations);
  if (signature !== renderedLocations) {
    renderedLocations = signature; $('modelLocations').replaceChildren();
    for (const location of locations) {
      const row = document.createElement('div'); row.className = 'model-location';
      const label = document.createElement('div'), kind = document.createElement('span'), name = document.createElement('p');
      kind.className = 'small-label'; kind.textContent = location.kind === 'folder' ? 'MODEL FOLDER' : 'MODEL FILE';
      name.className = 'path'; name.textContent = location.path; name.title = location.path; label.append(kind, name);
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'text-button'; remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${location.path} from this library`);
      remove.addEventListener('click', () => act(() => bridge.removeModelLocation(location)));
      row.append(label, remove); $('modelLocations').append(row);
    }
  }
  for (const button of $('modelLocations').querySelectorAll('button')) button.disabled = unavailable;
  const warnings = library.warnings || [];
  $('modelWarnings').hidden = warnings.length === 0;
  $('modelWarningsSummary').textContent = `${warnings.length} scan detail${warnings.length === 1 ? '' : 's'}`;
  $('modelWarningList').replaceChildren(...warnings.slice(0, 25).map((text) => { const item = document.createElement('li'); item.textContent = text; return item; }));
}

async function act(action) {
  if (!bridge || pending) return;
  pending = true; localError = ''; render();
  try { await action(); }
  catch (error) { localError = String(error.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''); }
  finally { pending = false; try { render(await bridge.getState()); } catch { render(); } }
}

for (const input of document.querySelectorAll('input[name="mode"]')) input.addEventListener('change', () => {
  selectedMode = input.value; userSelectedMode = true; localError = ''; render();
});
$('changeEngine').addEventListener('click', () => { choosingEngine = true; userSelectedMode = true; render(); });
$('chooseStorage').addEventListener('click', () => act(() => bridge.chooseStorage()));
$('browseModelFolders').addEventListener('click', () => act(() => bridge.browseModelFolders()));
$('browseModelFiles').addEventListener('click', () => act(() => bridge.browseModelFiles()));
$('chooseModelDownloadDir').addEventListener('click', () => act(() => bridge.chooseModelDownloadDir()));
$('rescanModels').addEventListener('click', () => act(() => bridge.rescanModels()));
$('updateEngine').addEventListener('click', () => act(() => bridge.installRuntime({ backend: selectedMode === 'native' ? 'native' : 'comfy' })));
$('browseExisting').addEventListener('click', () => act(() => bridge.connectExisting()));
$('remoteForm').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('remoteForm').reportValidity()) act(() => bridge.connectExisting({ url: $('serverUrl').value.trim() }));
});
$('primary').addEventListener('click', () => act(async () => {
  const runtime = state.runtime || {};
  if (!choosingEngine && (runtime.ready === true || runtime.phase === 'ready' || selectedMode === 'existing' || state.server?.phase === 'ready')) await bridge.openStudio();
  else if (selectedMode === 'existing') await bridge.connectExisting();
  else { await bridge.installRuntime({ backend: selectedMode === 'native' ? 'native' : 'comfy' }); choosingEngine = false; }
}));
$('cancel').addEventListener('click', async () => {
  // Cancellation must remain available while the installation IPC is pending.
  try { await bridge.cancelRuntime(); } catch (error) { localError = error.message; render(); }
});
$('copyMobile').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('mobileUrl').value); $('copyMobile').textContent = 'Copied'; }
  catch { $('mobileUrl').focus(); $('mobileUrl').select(); }
});
$('checkUpdates').addEventListener('click', () => act(() => bridge.checkForUpdates()));
$('updateAction').addEventListener('click', () => act(() => (state.update?.status || state.update?.phase || state.update?.state) === 'available' ? bridge.downloadUpdate() : bridge.installUpdate()));
if (bridge) {
  bridge.onState((next) => render(next));
  bridge.getState().then(render).catch((error) => { $('message').hidden = false; $('message').textContent = error.message; });
} else {
  $('primary').textContent = 'Open the desktop application';
  for (const button of document.querySelectorAll('button')) button.disabled = true;
  $('message').hidden = false;
  $('message').textContent = 'Launch Mix Studio from its desktop shortcut to finish setup.';
}
