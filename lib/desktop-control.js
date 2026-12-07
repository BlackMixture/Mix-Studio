'use strict';

// The desktop launcher talks over the private parent/child IPC pipe. These
// operations deliberately have no HTTP endpoint and carry no profile secrets.
function desktopError(message, code = 'desktop_busy') {
  return Object.assign(new Error(message), { code });
}

async function stopOwnedRuntime(lifecycle, options = {}) {
  if (!lifecycle.status().owned) return;
  await lifecycle.stop();
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (options.timeoutMs || 8000);
  while (lifecycle.status().owned && now() < deadline) await sleep(100);
  if (lifecycle.status().owned) throw desktopError('The generation engine is still stopping. Try again shortly.', 'desktop_stop_timeout');
}

async function inspectDesktopQueue(url, options = {}) {
  if (!String(url || '').trim()) return { idle: true, offline: true, unconfigured: true, running: 0, pending: 0 };
  let target;
  try { target = new URL(url); }
  catch { throw desktopError('The generation engine address is invalid. Choose its connection before continuing.', 'desktop_queue_unknown'); }
  try {
    const response = await (options.fetch || fetch)(new URL('/queue', target), {
      signal: AbortSignal.timeout(options.timeoutMs || 4000),
    });
    if (!response.ok) throw new Error(`Queue returned HTTP ${response.status}`);
    const queue = await response.json();
    if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending)) {
      throw new Error('The generation queue response is incomplete.');
    }
    const running = queue.queue_running.length, pending = queue.queue_pending.length;
    return { idle: running === 0 && pending === 0, running, pending, offline: false };
  } catch (error) {
    // Only a refused local connection proves that no backend is listening.
    // A timeout, malformed response, or unreachable remote machine is unknown.
    const codes = [error?.code, error?.cause?.code, ...(error?.cause?.errors || []).map((e) => e.code)];
    if (['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && codes.includes('ECONNREFUSED')) {
      return { idle: true, offline: true, running: 0, pending: 0 };
    }
    throw desktopError('Could not verify the generation queue. Try again when the connection is available.', 'desktop_queue_unknown');
  }
}

function createDesktopControl(options) {
  let locked = false, mutations = 0, sequence = Promise.resolve();
  const inspect = async () => {
    if (mutations) return { idle: false, reason: 'An application request is still running.' };
    const state = await options.inspect();
    return mutations ? { idle: false, reason: 'An application request started during the check.' } : state;
  };
  const requireIdle = async () => {
    const status = await inspect();
    if (!status.idle) throw desktopError(status.reason || 'Wait for generation and installation to finish.');
    return status;
  };
  async function perform(action) {
    if (action === 'status') return { ...await inspect(), maintenance: locked };
    if (action === 'resume') { locked = false; return { maintenance: false }; }
    if (action === 'ensure-backend') {
      if (locked) throw desktopError('The app is preparing to restart.', 'app_updating');
      return options.ensure ? options.ensure() : {};
    }
    const previous = locked;
    locked = true; // Block new submissions before any asynchronous queue check.
    try {
      const result = await requireIdle();
      if (action === 'shutdown') await options.shutdown();
      return { ...result, maintenance: true };
    } catch (error) { locked = previous; throw error; }
  }
  return {
    isLocked: () => locked,
    enterMutation() {
      if (locked) throw desktopError('Mix Studio is preparing to restart. Please wait.', 'app_updating');
      mutations++;
      let released = false;
      return () => { if (!released) { released = true; mutations--; } };
    },
    async handle(message) {
      if (message?.type !== 'desktop:request' || typeof message.id !== 'string' || message.id.length > 128
        || !['status', 'prepare-update', 'resume', 'shutdown', 'ensure-backend'].includes(message.action)) return null;
      const run = sequence.then(() => perform(message.action));
      sequence = run.catch(() => {});
      try { return { type: 'desktop:response', id: message.id, ok: true, result: await run }; }
      catch (error) {
        return { type: 'desktop:response', id: message.id, ok: false,
          error: { message: String(error.message || error), code: error.code || 'desktop_control_failed' } };
      }
    },
  };
}

module.exports = { createDesktopControl, inspectDesktopQueue, stopOwnedRuntime };
