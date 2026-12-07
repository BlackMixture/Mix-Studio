'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { issueKeys } = require('../scripts/supporter-keys');

const root = path.join(__dirname, '..');

async function availablePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function withServer(env, run) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mix-supporter-route-'));
  const port = await availablePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), MIXBOX_DATA_DIR: dataDirectory, MIXBOX_COMFY_URL: 'http://127.0.0.1:9', ...env } });
  let output = '';
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 20_000);
      const onData = chunk => { output += chunk.toString(); if (output.includes('Mix Studio running')) { clearTimeout(timer); resolve(); } };
      child.stdout.on('data', onData); child.stderr.on('data', onData);
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited with ${code}:\n${output}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    const call = async (route, body) => {
      const response = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json().catch(() => ({})) };
    };
    await run({ call, dataDirectory, base });
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve).exitCode !== null && resolve());
    fs.rmSync(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('the shipped build exposes supporter status and blocks nothing', async () => {
  await withServer({ MIX_SUPPORTER_CONFIG: '' }, async ({ call, dataDirectory }) => {
    const status = await call('/api/supporter');
    assert.equal(status.status, 200);
    assert.equal(status.data.state, 'off'); assert.equal(status.data.enabled, false); assert.deepEqual(status.data.features, []);
    assert.notEqual((await call('/api/smart/plan', {})).data.code, 'supporter_required');
    const refused = await call('/api/supporter/key', { key: 'mixs_anything' });
    assert.equal(refused.status, 400); assert.equal(refused.data.code, 'supporter_configuration');
    assert.equal(fs.existsSync(path.join(dataDirectory, 'supporter-access.json')), false);
  });
});

test('an exclusive feature is refused until a supporter key is redeemed, and core generation stays open', async () => {
  const pair = crypto.generateKeyPairSync('ed25519');
  const configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mix-supporter-config-')), 'supporter-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, mode: 'on', serviceUrl: '', tiers: ['supporter'],
    publicKeys: { k1: pair.publicKey.export({ type: 'spki', format: 'pem' }) }, exclusive: { 'smart-mode': 'supporter' } }));
  await withServer({ MIX_SUPPORTER_CONFIG: configFile }, async ({ call, base }) => {
    const before = await call('/api/supporter');
    assert.equal(before.data.state, 'free');
    assert.deepEqual(before.data.features.map(feature => [feature.id, feature.unlocked]), [['smart-mode', false]]);
    assert.equal(before.data.canConnectPatreon, false, 'Patreon needs a configured service');
    const locked = await call('/api/smart/plan', {});
    assert.equal(locked.status, 403); assert.equal(locked.data.code, 'supporter_required'); assert.equal(locked.data.feature, 'smart-mode');
    assert.match(locked.data.error, /Smart mode is a supporter feature/);
    assert.notEqual((await call('/api/generate', {})).data.code, 'supporter_required');
    assert.notEqual((await call('/api/director/generate', {})).data.code, 'supporter_required');
    const wrong = await call('/api/supporter/key', { key: 'mixs_k1.e30.AAAA' });
    assert.equal(wrong.status, 400); assert.equal(wrong.data.code, 'supporter_invalid');
    const [{ key }] = issueKeys({ privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), days: 35 });
    const redeemed = await call('/api/supporter/key', { key });
    assert.equal(redeemed.status, 200); assert.equal(redeemed.data.state, 'active'); assert.equal(redeemed.data.features[0].unlocked, true);
    assert.notEqual((await call('/api/smart/plan', {})).data.code, 'supporter_required');
    assert.equal((await call('/api/supporter/sign-out', {})).data.state, 'free');
    assert.equal((await call('/api/smart/plan', {})).data.code, 'supporter_required');
    const crossSite = await fetch(base + '/api/supporter/key', { method: 'POST', body: JSON.stringify({ key }),
      headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' } });
    assert.equal(crossSite.status, 403, 'another website cannot redeem or probe supporter access');
    assert.equal((await call('/api/supporter')).data.state, 'free');
  });
});