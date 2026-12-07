'use strict';

const CHROME_ARGUMENT = '--mix-integrated-window-controls';

function overlayColors(kind, dark) {
  return kind === 'studio' ? { color: '#000000', symbolColor: '#f6f8ff' }
    : dark ? { color: '#080a0f', symbolColor: '#f1f4fc' }
      : { color: '#f5f7fb', symbolColor: '#18202f' };
}

function windowChromeOptions(platform, kind = 'studio', dark = true) {
  if (platform !== 'win32') return {};
  return { titleBarStyle: 'hidden', titleBarOverlay: { ...overlayColors(kind, dark), height: 58 }, autoHideMenuBar: true };
}

// Window-local shortcuts replace the removed Windows menu. Native editing,
// caption buttons, Alt+F4 and Windows Snap remain handled by Chromium/Windows.
function installWindowChrome(window, { platform = process.platform, kind = 'studio', nativeTheme, openSettings, openStudio } = {}) {
  if (platform !== 'win32') return;
  const contents = window.webContents;
  window.removeMenu();
  const updateTheme = () => {
    if (!window.isDestroyed()) window.setTitleBarOverlay({ ...overlayColors(kind, nativeTheme?.shouldUseDarkColors), height: 58 });
  };
  if (kind === 'launcher') nativeTheme?.on('updated', updateTheme);
  const handleKey = (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt || input.meta) return;
    const key = input.key.toLowerCase();
    if (key === 'f11' && !input.control && !input.shift) {
      event.preventDefault(); window.setFullScreen(!window.isFullScreen());
    } else if (input.control && key === ',' && !input.shift) {
      event.preventDefault(); openSettings?.();
    } else if (input.control && input.shift && key === 'o') {
      event.preventDefault(); openStudio?.();
    } else if (input.control && !input.shift && key === 'r') {
      event.preventDefault(); contents.reload();
    } else if (input.control && !input.shift && key === '0') {
      event.preventDefault(); contents.setZoomLevel(0);
    } else if (input.control && ['+', '=', '-', '_'].includes(key)) {
      event.preventDefault();
      const delta = ['+', '='].includes(key) ? 1 : -1;
      contents.setZoomLevel(Math.max(-3, Math.min(3, contents.getZoomLevel() + delta)));
    }
  };
  contents.on('before-input-event', handleKey);
  window.once('closed', () => {
    nativeTheme?.removeListener('updated', updateTheme);
    contents.removeListener('before-input-event', handleKey);
  });
}

module.exports = { CHROME_ARGUMENT, windowChromeOptions, installWindowChrome };
