'use strict';

function sameDocument(candidate, expected) {
  try {
    const url = new URL(candidate);
    const target = new URL(expected);
    url.hash = ''; target.hash = '';
    return url.href === target.href;
  } catch { return false; }
}

function sameStudioOrigin(candidate, expected) {
  try {
    const url = new URL(candidate), target = new URL(expected);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1'
      && !url.username && !url.password && url.origin === target.origin;
  } catch { return false; }
}

function safeExternalUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function trustedShellEvent(event, window, shellUrl) {
  return Boolean(window && !window.isDestroyed() && event.sender === window.webContents
    && event.senderFrame === window.webContents.mainFrame
    && sameDocument(event.senderFrame?.url, shellUrl));
}

function trustedStudioEvent(event, window, studioUrl) {
  return Boolean(window && !window.isDestroyed() && event.sender === window.webContents
    && event.senderFrame === window.webContents.mainFrame
    && sameStudioOrigin(event.senderFrame?.url, studioUrl));
}

function secureWebPreferences(preload, partition) {
  return {
    ...(preload ? { preload } : {}), partition,
    contextIsolation: true, sandbox: true, nodeIntegration: false,
    nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
    webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
    navigateOnDragDrop: false,
  };
}

module.exports = { sameDocument, sameStudioOrigin, safeExternalUrl, trustedShellEvent, trustedStudioEvent, secureWebPreferences };
