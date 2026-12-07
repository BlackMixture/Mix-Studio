'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// No generic IPC, filesystem or Node primitives cross into the renderer.
contextBridge.exposeInMainWorld('mixDesktop', Object.freeze({
  getState: () => ipcRenderer.invoke('mix-desktop:get-state'),
  chooseStorage: () => ipcRenderer.invoke('mix-desktop:choose-storage'),
  browseModelFolders: () => ipcRenderer.invoke('mix-desktop:browse-model-folders'),
  browseModelFiles: () => ipcRenderer.invoke('mix-desktop:browse-model-files'),
  chooseModelDownloadDir: () => ipcRenderer.invoke('mix-desktop:choose-model-download-dir'),
  rescanModels: () => ipcRenderer.invoke('mix-desktop:rescan-models'),
  removeModelLocation: (selection) => ipcRenderer.invoke('mix-desktop:remove-model-location', selection),
  installRuntime: (selection) => ipcRenderer.invoke('mix-desktop:install-runtime', selection),
  repairRuntime: () => ipcRenderer.invoke('mix-desktop:repair-runtime'),
  cancelRuntime: () => ipcRenderer.invoke('mix-desktop:cancel-runtime'),
  connectExisting: (connection) => ipcRenderer.invoke('mix-desktop:connect-existing', connection),
  openStudio: () => ipcRenderer.invoke('mix-desktop:open-studio'),
  checkForUpdates: () => ipcRenderer.invoke('mix-desktop:check-updates'),
  downloadUpdate: () => ipcRenderer.invoke('mix-desktop:download-update'),
  installUpdate: () => ipcRenderer.invoke('mix-desktop:install-update'),
  onState: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('A state callback is required.');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('mix-desktop:state', listener);
    return () => ipcRenderer.removeListener('mix-desktop:state', listener);
  },
}));

if (typeof process !== 'undefined' && process.argv?.includes('--mix-integrated-window-controls')) {
  window.addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement;
    root.dataset.desktopChrome = 'windows';
    const overlay = navigator.windowControlsOverlay;
    const update = () => { root.dataset.desktopOverlay = overlay?.visible === false ? 'hidden' : 'visible'; };
    update(); overlay?.addEventListener('geometrychange', update);
  }, { once: true });
}
