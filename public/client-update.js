(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixClientUpdate = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function identity(release) {
    const version = String(release?.version || '').trim().slice(0, 100);
    const revision = String(release?.revision || '').trim().slice(0, 100);
    return version || revision ? { version, revision } : null;
  }
  function same(a, b) { return a?.version === b?.version && a?.revision === b?.revision; }

  function createController(options = {}) {
    let loaded = null, pending = null, operations = 0, reloading = false, message = '';
    const state = () => ({ loaded: loaded && { ...loaded }, pending: pending && { ...pending }, operations, reloading, message });
    const notify = () => options.onChange?.(state());
    function observe(release) {
      const next = identity(release);
      if (!next) return state();
      if (!loaded) loaded = next;
      pending = same(loaded, next) ? null : next;
      if (!pending) message = '';
      notify();
      return state();
    }
    function beginOperation() {
      operations++; notify();
      let ended = false;
      return () => { if (!ended) { ended = true; operations--; notify(); } };
    }
    function blocked(safety) {
      if (operations) return 'Wait for the current upload or request to finish, then reload.';
      return safety?.blocked || '';
    }
    async function requestReload() {
      if (!pending || reloading) return false;
      reloading = true; message = ''; notify();
      let completed = false;
      try {
        const before = options.getSafety();
        message = blocked(before);
        if (message) return false;
        const profile = before.profile;
        if (!profile) { message = 'Sign in before reloading your workspace.'; return false; }
        if (before.discardMessage && !await options.confirm(before.discardMessage)) return false;
        const after = options.getSafety();
        if (after.profile !== profile) { message = 'The profile changed. Review the current workspace before reloading.'; return false; }
        message = blocked(after);
        if (message) return false;
        // Save synchronously, immediately before navigation. Never clear storage.
        if (options.save() !== true) { message = 'Could not save this draft. Free some browser storage and try again.'; return false; }
        if (options.getSafety().profile !== profile) { message = 'The profile changed. Reload from the current workspace.'; return false; }
        options.reload();
        completed = true;
        return true;
      } catch {
        message = 'Could not reload safely. Your workspace is still open; try again.';
        return false;
      } finally {
        if (!completed) reloading = false;
        notify();
      }
    }
    return { state, observe, beginOperation, requestReload };
  }
  return { createController, identity };
});
