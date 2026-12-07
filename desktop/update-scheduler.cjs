'use strict';

// Signed builds check quietly and retry if startup or setup delayed the first check.
// Installing a downloaded update remains an explicit user action.
function scheduleDesktopUpdates({ updater, isBusy = () => false, isClosing = () => false, onError = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout, initialDelayMs = 10000, busyDelayMs = 60000,
  intervalMs = 6 * 60 * 60 * 1000, errorDelayMs = 15 * 60 * 1000 }) {
  let timer = null, stopped = false, failures = 0;
  function schedule(delay) {
    if (stopped || isClosing() || !updater.getState().enabled) return;
    timer = setTimer(tick, delay); timer?.unref?.();
  }
  async function tick() {
    timer = null;
    if (stopped || isClosing()) return;
    const current = updater.getState();
    if (!current.enabled) return;
    if (isBusy() || ['checking', 'downloading', 'installing'].includes(current.status)) { schedule(busyDelayMs); return; }
    if (current.status === 'downloaded') { schedule(intervalMs); return; }
    try {
      const checked = await updater.check();
      if (stopped || isClosing()) return;
      if (checked.status === 'available') {
        if (isBusy()) { schedule(busyDelayMs); return; }
        await updater.download();
      }
      failures = 0; schedule(intervalMs);
    } catch (error) {
      if (stopped || isClosing()) return;
      if (error.code === 'desktop_update_busy') { schedule(busyDelayMs); return; }
      failures++;
      try { onError(error); } catch { /* Logging must not disable future update checks. */ }
      schedule(Math.min(intervalMs, errorDelayMs * 2 ** Math.min(failures - 1, 5)));
    }
  }
  schedule(initialDelayMs);
  return { stop() { stopped = true; if (timer !== null) clearTimer(timer); timer = null; } };
}

module.exports = { scheduleDesktopUpdates };
