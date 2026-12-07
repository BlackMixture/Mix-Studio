'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Narrow desktop actions only. Each privileged Studio IPC verifies this main
// frame and the active owner profile before returning state or applying changes.
contextBridge.exposeInMainWorld('mixDesktop', Object.freeze({
  openModelSettings: () => ipcRenderer.invoke('mix-desktop:open-model-settings'),
  openDesktopSettings: () => ipcRenderer.invoke('mix-desktop:open-settings'),
  getState: () => ipcRenderer.invoke('mix-desktop:studio-get-state'),
  browseModelFolders: () => ipcRenderer.invoke('mix-desktop:studio-browse-model-folders'),
  browseModelFiles: () => ipcRenderer.invoke('mix-desktop:studio-browse-model-files'),
  chooseModelDownloadDir: () => ipcRenderer.invoke('mix-desktop:studio-choose-model-download-dir'),
  rescanModels: () => ipcRenderer.invoke('mix-desktop:studio-rescan-models'),
  installRuntime: (selection) => ipcRenderer.invoke('mix-desktop:studio-install-runtime', selection),
  repairRuntime: () => ipcRenderer.invoke('mix-desktop:studio-repair-runtime'),
  cancelRuntime: () => ipcRenderer.invoke('mix-desktop:studio-cancel-runtime'),
  connectExisting: (connection) => ipcRenderer.invoke('mix-desktop:studio-connect-existing', connection),
  checkForUpdates: () => ipcRenderer.invoke('mix-desktop:studio-check-updates'),
  downloadUpdate: () => ipcRenderer.invoke('mix-desktop:studio-download-update'),
  installUpdate: () => ipcRenderer.invoke('mix-desktop:studio-install-update'),
  setUpdateChannel: (channel) => ipcRenderer.invoke('mix-desktop:studio-set-update-channel', channel),
  onState: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('A state callback is required.');
    let active = true;
    const listener = () => ipcRenderer.invoke('mix-desktop:studio-get-state')
      .then((value) => { if (active) callback(value); }).catch(() => {});
    ipcRenderer.on('mix-desktop:state-changed', listener);
    return () => { active = false; ipcRenderer.removeListener('mix-desktop:state-changed', listener); };
  },
}));

if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    if (typeof process !== 'undefined' && process.argv?.includes('--mix-integrated-window-controls')) {
      const root = document.documentElement;
      root.dataset.desktopChrome = 'windows';
      const overlay = navigator.windowControlsOverlay;
      const update = () => { root.dataset.desktopOverlay = overlay?.visible === false ? 'hidden' : 'visible'; };
      update(); overlay?.addEventListener('geometrychange', update);
    }
    ipcRenderer.on('mix-desktop:open-settings-view', () => window.dispatchEvent(new Event('mix-desktop-open-settings')));
    ipcRenderer.on('mix-desktop:open-models-view', () => window.dispatchEvent(new Event('mix-desktop-open-models')));
    const settings = document.getElementById('desktopSettingsBtn');
    if (settings) {
      settings.hidden = false;
      settings.addEventListener('click', async () => {
        settings.disabled = true;
        try { await ipcRenderer.invoke('mix-desktop:open-settings'); document.getElementById('appDrawerClose')?.click(); }
        catch { settings.title = 'Could not open desktop settings. Try again.'; }
        finally { settings.disabled = false; }
      });
    }
  }, { once: true });
}
