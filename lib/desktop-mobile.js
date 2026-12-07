'use strict';

const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const { runTailscale } = require('./mobile-access');

function mobileError(message, code) { return Object.assign(new Error(message), { code }); }

function verifiedTailscaleAddress(status, interfaces) {
  if (!status || status.BackendState !== 'Running') {
    throw mobileError('Connect Tailscale on this computer to use Mix Studio from your phone.', 'tailscale_not_running');
  }
  const claimed = new Set(Array.isArray(status.Self?.TailscaleIPs) ? status.Self.TailscaleIPs : []);
  for (const addresses of Object.values(interfaces || {})) {
    for (const value of addresses || []) {
      const address = value.address;
      if (value.internal || !['IPv4', 4].includes(value.family) || net.isIP(address) !== 4 || !claimed.has(address)) continue;
      const octets = address.split('.').map(Number);
      if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) return address;
    }
  }
  throw mobileError('Tailscale has no verified local IPv4 address yet. Check its connection and try again.', 'tailscale_address_unavailable');
}

// A second socket uses the same application handler directly. Requests retain
// the actual tailnet peer address, so remote clients never gain loopback auth.
function createDesktopMobileServer(options = {}) {
  if (typeof options.handler !== 'function') throw new Error('A direct application request handler is required.');
  const port = Number(options.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Mobile access requires the actual local application port.');
  const enabled = options.enabled !== false;
  const query = options.runTailscale || runTailscale;
  const interfaces = options.networkInterfaces || os.networkInterfaces;
  const makeServer = options.createServer || http.createServer;
  let listener = null, listenerAddress = '', generation = 0, wanted = false;
  let inFlight = null, stopPromise = null, pollTimer = null;
  let value = { enabled, phase: enabled ? 'stopped' : 'disabled', address: '', url: '', port,
    message: enabled ? 'Mobile access starts when Studio opens.' : 'Mobile access is disabled.', error: '' };
  const status = () => ({ ...value });
  function publish(next) {
    const updated = { ...value, ...next };
    if (JSON.stringify(updated) === JSON.stringify(value)) return status();
    value = updated;
    try { options.onState?.(status()); } catch { /* A display callback cannot change socket ownership. */ }
    return status();
  }
  async function closeListener() {
    const current = listener;
    if (!current) return;
    listener = null; listenerAddress = '';
    await new Promise((resolve) => {
      try { current.close(() => resolve()); } catch { resolve(); }
      // Event streams and keep-alive requests must not hold an update open.
      current.closeAllConnections?.();
      for (const socket of current.mixMobileSockets || []) socket.destroy();
    });
  }
  function schedule(epoch) {
    clearTimeout(pollTimer); pollTimer = null;
    if (!wanted || epoch !== generation || options.pollIntervalMs === 0) return;
    pollTimer = setTimeout(() => { pollTimer = null; void start(); }, options.pollIntervalMs ?? 30000);
    pollTimer.unref?.();
  }
  async function bind(address, epoch) {
    const target = makeServer(options.handler);
    target.mixMobileSockets = new Set();
    target.on('connection', (socket) => {
      target.mixMobileSockets.add(socket);
      socket.once('close', () => target.mixMobileSockets.delete(socket));
    });
    let bound = false;
    target.on('error', (error) => {
      if (!bound || listener !== target) return;
      void closeListener().then(() => {
        if (wanted && epoch === generation) publish({ phase: 'error', address: '', url: '',
          message: 'Mobile access lost its Tailscale listener. It will retry automatically.', error: error.message });
      });
    });
    listener = target;
    await new Promise((resolve, reject) => {
      const failed = (error) => { target.off('listening', listening); reject(error); };
      const listening = () => { target.off('error', failed); bound = true; resolve(); };
      target.once('error', failed); target.once('listening', listening);
      try { target.listen({ host: address, port, exclusive: true }); }
      catch (error) { target.off('error', failed); target.off('listening', listening); reject(error); }
    });
    listenerAddress = address;
  }
  async function refresh(epoch) {
    if (!listener) publish({ phase: 'checking', address: '', url: '', message: 'Checking this computer’s Tailscale connection.', error: '' });
    try {
      const response = await query(['status', '--json'], { timeout: 5000 });
      let parsed;
      try { parsed = JSON.parse(response.output); }
      catch { throw mobileError('Tailscale returned an unreadable status. Check its connection and try again.', 'tailscale_status_invalid'); }
      const address = verifiedTailscaleAddress(parsed, interfaces());
      if (!wanted || epoch !== generation) return status();
      if (listener && listenerAddress !== address) await closeListener();
      if (!wanted || epoch !== generation) return status();
      if (!listener) await bind(address, epoch);
      if (!wanted || epoch !== generation) { await closeListener(); return status(); }
      return publish({ phase: 'ready', address, url: `http://${address}:${port}`, error: '',
        message: 'Open this address on a phone connected to the same Tailscale network.' });
    } catch (error) {
      if (!wanted || epoch !== generation) return status();
      await closeListener();
      if (!wanted || epoch !== generation) return status();
      const unavailable = String(error.code || '').startsWith('tailscale_');
      return publish({ phase: unavailable ? 'unavailable' : 'error', address: '', url: '', error: String(error.code || 'mobile_listener_error'),
        message: error.code === 'tailscale_unavailable'
          ? 'Install and connect Tailscale on this computer and your phone to enable mobile access.'
          : error.code === 'EADDRINUSE' ? 'This Tailscale address and port are already in use. Mobile access will retry automatically.'
            : String(error.message || 'Mobile access could not start. It will retry automatically.') });
    } finally { schedule(epoch); }
  }
  function start() {
    if (!enabled) return Promise.resolve(status());
    if (stopPromise) return stopPromise.then(start);
    wanted = true;
    clearTimeout(pollTimer); pollTimer = null;
    if (inFlight) return inFlight;
    inFlight = refresh(generation).finally(() => { inFlight = null; });
    return inFlight;
  }
  function stop() {
    if (stopPromise) return stopPromise;
    wanted = false; generation++;
    clearTimeout(pollTimer); pollTimer = null;
    stopPromise = (async () => {
      // Wait for any in-flight bind to settle, then close its owned socket.
      if (inFlight) await inFlight;
      await closeListener();
      return publish({ phase: enabled ? 'stopped' : 'disabled', address: '', url: '', error: '',
        message: enabled ? 'Mobile access is stopped.' : 'Mobile access is disabled.' });
    })().finally(() => { stopPromise = null; });
    return stopPromise;
  }
  return { start, status, stop };
}

module.exports = { createDesktopMobileServer, verifiedTailscaleAddress };
