'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createSupporterService } = require('../services/supporter-service/service');
const { createFileStore, configFromEnv, createHttpHandler } = require('../services/supporter-service/server');

const privateKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });

test('the HTTP host serves JSON and HTML with safe headers and rejects oversized bodies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mix-supporter-http-'));
  const service = createSupporterService({ store: createFileStore(path.join(dir, 'store.json')), fetchImpl: async () => new Response('{}', { status: 500 }),
    config: { clientId: 'client', clientSecret: 'secret', redirectUri: 'https://supporters.example.com/v1/patreon/callback', campaignId: 'camp-1',
      keyId: 'k1', privateKey, tiers: ['supporter'], anyActivePatronTier: 'supporter' } });
  const server = http.createServer(createHttpHandler(service));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const body = { installationId: crypto.randomBytes(24).toString('base64url'), claimToken: crypto.randomBytes(32).toString('base64url') };
    const start = await fetch(base + '/v1/patreon/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(start.status, 200);
    assert.equal(start.headers.get('cache-control'), 'no-store');
    const { url } = await start.json();
    assert.match(url, /^https:\/\/www\.patreon\.com\/oauth2\/authorize\?/);
    assert.equal((await fetch(base + '/v1/patreon/claim', { method: 'POST', body: JSON.stringify(body) })).status, 409);
    const expired = await fetch(base + '/v1/patreon/callback?state=unknown');
    assert.equal(expired.status, 400);
    assert.match(expired.headers.get('content-type'), /^text\/html/);
    assert.match(expired.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal((await fetch(base + '/v1/patreon/start', { method: 'POST', body: 'not json' })).status, 400);
    assert.equal((await fetch(base + '/v1/patreon/start', { method: 'POST', body: 'x'.repeat(9000) })).status, 413);
    assert.equal((await fetch(base + '/anything')).status, 404);
    assert.match(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'), /"status":"pending"/, 'pending sign-ins survive a restart');
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'), new RegExp(body.claimToken), 'claim tokens are stored only as hashes');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('the file store expires entries and the environment must be complete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mix-supporter-store-'));
  let now = 1000;
  const store = createFileStore(path.join(dir, 'store.json'), () => now);
  await store.set('a', { ok: true }, 10);
  assert.deepEqual(await store.get('a'), { ok: true });
  now += 11000;
  assert.equal(await store.get('a'), null);
  assert.throws(() => configFromEnv({}), /Set PATREON_CLIENT_ID/);
});