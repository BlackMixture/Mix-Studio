'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createSupporterAccess, normalizeSupporterConfig, readSupporterConfig, safePatreonUrl } = require('../lib/supporter-access');
const { verifySupporterToken, signSupporterToken, parseSupporterKey, KEY_PREFIX } = require('../lib/supporter-token');
const { FEATURES, featureForRoute } = require('../lib/supporter-features');
const { requiresLicense } = require('../lib/app-license-token');
const { issueKeys } = require('../scripts/supporter-keys');
const { createSupporterService, createMemoryStore, supporterTier } = require('../services/supporter-service/service');

const ROOT = path.join(__dirname, '..');
const pair = crypto.generateKeyPairSync('ed25519');
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' });
const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mix-supporter-'));
const config = (extra = {}) => ({ schemaVersion: 1, mode: 'on', serviceUrl: '', publicKeys: { k1: publicPem },
  tiers: ['supporter', 'studio'], exclusive: { 'smart-mode': 'supporter', 'photo-to-3d': 'studio' }, ...extra });
const T0 = Date.UTC(2027, 0, 1);

test('the shipped configuration keeps every feature free', () => {
  const access = createSupporterAccess({ config: readSupporterConfig(ROOT), storageDir: tempDir() });
  assert.equal(access.status(true).state, 'off');
  for (const feature of FEATURES) assert.equal(access.hasFeature(feature.id), true);
  assert.equal(access.lockedFeatureForRoute('POST', '/api/smart/plan'), null);
});

test('a broken configuration never locks features', () => {
  const dir = tempDir();
  const access = createSupporterAccess({ config: { schemaVersion: 1, mode: 'on', publicKeys: {} }, storageDir: dir });
  assert.equal(access.status().state, 'unavailable');
  assert.equal(access.hasFeature('smart-mode'), true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('configuration rejects unknown features, unknown tiers and insecure services', () => {
  assert.throws(() => normalizeSupporterConfig(config({ exclusive: { 'not-a-feature': 'supporter' } })));
  assert.throws(() => normalizeSupporterConfig(config({ exclusive: { 'smart-mode': 'gold' } })));
  assert.throws(() => normalizeSupporterConfig(config({ serviceUrl: 'http://supporters.example.com' })));
  assert.throws(() => normalizeSupporterConfig(config({ serviceUrl: 'https://supporters.example.com/path' })));
  assert.throws(() => normalizeSupporterConfig(config({ publicKeys: { k1: 'not a key' } })));
  assert.equal(normalizeSupporterConfig(config({ serviceUrl: 'https://supporters.example.com' })).serviceUrl, 'https://supporters.example.com');
});

test('every gated route belongs to a catalog feature and gating only covers starting work', () => {
  assert.equal(featureForRoute('POST', '/api/smart/plan').id, 'smart-mode');
  assert.equal(featureForRoute('POST', '/api/smart/runs/abc123/retry').id, 'smart-mode');
  assert.equal(featureForRoute('POST', '/api/splats/scene-1/refine').id, 'photo-to-3d');
  assert.equal(featureForRoute('GET', '/api/smart/runs'), null);
  assert.equal(featureForRoute('POST', '/api/generate'), null, 'core generation is never supporter-only');
  for (const feature of FEATURES) for (const route of feature.routes) assert.equal(requiresLicense('POST', route), true, route + ' is a known generation route');
});

test('a supporter key unlocks its tier, survives a restart and writes nothing before it is redeemed', async () => {
  const dir = tempDir(), now = () => T0;
  let access = createSupporterAccess({ config: config(), storageDir: dir, now });
  assert.equal(access.hasFeature('smart-mode'), false);
  assert.equal(access.lockedFeatureForRoute('POST', '/api/smart/plan').id, 'smart-mode');
  assert.equal(access.hasFeature('director'), true, 'features not listed as exclusive stay free');
  assert.deepEqual(fs.readdirSync(dir), []);
  const [{ key }] = issueKeys({ privateKey: privatePem, tier: 'supporter', days: 35, now: T0 });
  assert.ok(key.startsWith(KEY_PREFIX));
  const status = await access.redeemKey('  ' + key.slice(0, 40) + '\n' + key.slice(40) + ' ');
  assert.equal(status.state, 'active'); assert.equal(status.tier, 'supporter'); assert.equal(status.source, 'key');
  assert.equal(access.hasFeature('smart-mode'), true);
  assert.equal(access.hasFeature('photo-to-3d'), false, 'a lower tier does not unlock a higher tier');
  access = createSupporterAccess({ config: config(), storageDir: dir, now });
  assert.equal(access.hasFeature('smart-mode'), true);
  const later = createSupporterAccess({ config: config(), storageDir: dir, now: () => T0 + 36 * 86400000 });
  assert.equal(later.status().state, 'expired'); assert.equal(later.hasFeature('smart-mode'), false);
});

test('a higher tier unlocks everything below it and a key works on a second computer', async () => {
  const [{ key }] = issueKeys({ privateKey: privatePem, tier: 'studio', forever: true, now: T0 });
  for (const dir of [tempDir(), tempDir()]) {
    const access = createSupporterAccess({ config: config(), storageDir: dir, now: () => T0 });
    const status = await access.redeemKey(key);
    assert.equal(status.validUntil, null);
    assert.equal(access.hasFeature('smart-mode'), true); assert.equal(access.hasFeature('photo-to-3d'), true);
  }
});

test('forged, expired, revoked and wrong-audience keys are refused', async () => {
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  const access = createSupporterAccess({ config: config({ revoked: ['k_revoked0001'] }), storageDir: tempDir(), now: () => T0 });
  const issuedAt = Math.floor(T0 / 1000);
  const sign = (claim, privateKey = privatePem) => KEY_PREFIX + signSupporterToken({ sub: 'k_abcdefgh', source: 'key', tier: 'supporter', issuedAt, validUntil: null, ...claim }, { keyId: 'k1', privateKey });
  await assert.rejects(access.redeemKey(sign({}, other)), { code: 'supporter_invalid' });
  await assert.rejects(access.redeemKey(sign({ validUntil: issuedAt - 5 })), { code: 'supporter_invalid' }, 'expiry before issue is malformed');
  const old = KEY_PREFIX + signSupporterToken({ sub: 'k_abcdefgh', source: 'key', tier: 'supporter', issuedAt: issuedAt - 1000, validUntil: issuedAt - 10 }, { keyId: 'k1', privateKey: privatePem });
  await assert.rejects(access.redeemKey(old), { code: 'supporter_expired' });
  await assert.rejects(access.redeemKey(sign({ sub: 'k_revoked0001' })), { code: 'supporter_revoked' });
  await assert.rejects(access.redeemKey(sign({ aud: 'mix-studio-desktop' })), { code: 'supporter_invalid' });
  await assert.rejects(access.redeemKey(sign({ tier: 'gold' })), { code: 'supporter_tier' });
  await assert.rejects(access.redeemKey(sign({ source: 'patreon', installationId: 'x'.repeat(32), validUntil: issuedAt + 10 })), { code: 'supporter_installation' });
  await assert.rejects(access.redeemKey('mix_notasupporterkey'), { code: 'supporter_invalid' });
  assert.throws(() => parseSupporterKey(''), { code: 'supporter_invalid' });
  assert.equal(access.status().state, 'free');
  assert.throws(() => verifySupporterToken('k1.e30.AAAA', { publicKeys: { k1: publicPem } }));
});

test('only the Patreon authorize page can be opened', () => {
  assert.ok(safePatreonUrl('https://www.patreon.com/oauth2/authorize?client_id=a'));
  for (const bad of ['http://www.patreon.com/oauth2/authorize', 'https://patreon.com.evil.test/oauth2/authorize',
    'https://www.patreon.com/login', 'https://user@www.patreon.com/oauth2/authorize', 'javascript:alert(1)', '']) assert.equal(safePatreonUrl(bad), null, bad);
});
// ---- Patreon connection, end to end against the reference service and a fake Patreon ----

function fakePatreon({ member = true, tierId = 'tier-supporter', campaignId = 'camp-1' } = {}) {
  const state = { member, tierId, tokenCalls: 0 };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  async function fetchImpl(url, options = {}) {
    const target = new URL(url);
    if (target.pathname === '/api/oauth2/token') {
      state.tokenCalls += 1;
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('client_secret'), 'secret');
      if (form.get('grant_type') === 'authorization_code' && form.get('code') !== 'good-code') return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: 'access-' + state.tokenCalls, refresh_token: 'refresh-' + state.tokenCalls });
    }
    if (target.pathname === '/api/oauth2/v2/identity') {
      assert.match(options.headers.Authorization, /^Bearer access-/);
      return json(200, { data: { id: 'patreon-user-9', type: 'user' }, included: state.member ? [{ type: 'member', id: 'm1',
        attributes: { patron_status: 'active_patron' },
        relationships: { campaign: { data: { id: campaignId, type: 'campaign' } }, currently_entitled_tiers: { data: [{ id: state.tierId, type: 'tier' }] } } }] : [] });
    }
    return json(404, {});
  }
  return { state, fetchImpl };
}

function connected({ patreon = fakePatreon(), clock = { now: T0 } } = {}) {
  const service = createSupporterService({ store: createMemoryStore(() => clock.now), fetchImpl: patreon.fetchImpl, now: () => clock.now,
    config: { clientId: 'client', clientSecret: 'secret', redirectUri: 'https://supporters.example.com/v1/patreon/callback', campaignId: 'camp-1',
      keyId: 'k1', privateKey: privatePem, tiers: ['supporter', 'studio'], tierMap: { 'tier-supporter': 'supporter', 'tier-studio': 'studio' } } });
  // The app talks to the service over HTTPS. Here its requests go straight to the handler.
  const fetchImpl = async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://supporters.example.com');
    const result = await service.handle({ method: options.method, path: target.pathname, query: {}, body: JSON.parse(options.body) });
    return new Response(JSON.stringify(result.json), { status: result.status });
  };
  const dir = tempDir();
  const open = () => createSupporterAccess({ config: config({ serviceUrl: 'https://supporters.example.com' }), storageDir: dir, fetchImpl, now: () => clock.now });
  const browser = async (url, { code = 'good-code' } = {}) => service.handle({ method: 'GET', path: '/v1/patreon/callback',
    query: { state: new URL(url).searchParams.get('state'), ...(code ? { code } : {}) } });
  return { service, access: open(), open, browser, patreon, clock, dir };
}

test('connecting Patreon unlocks the member tier and keeps the secret on the service', async () => {
  const { access, browser, dir, open } = connected();
  const { url } = await access.startPatreon();
  const authorize = new URL(url);
  assert.equal(authorize.origin + authorize.pathname, 'https://www.patreon.com/oauth2/authorize');
  assert.equal(authorize.searchParams.get('scope'), 'identity identity.memberships');
  assert.equal(authorize.searchParams.has('client_secret'), false);
  await assert.rejects(access.claimPatreon(), { code: 'patreon_pending' });
  assert.equal(access.status(true).pendingPatreon, true);
  assert.match((await browser(url)).html, /Patreon connected/);
  const status = await access.claimPatreon();
  assert.equal(status.state, 'active'); assert.equal(status.source, 'patreon'); assert.equal(status.tier, 'supporter');
  assert.equal(status.pendingPatreon, false);
  const saved = fs.readFileSync(path.join(dir, 'supporter-access.json'), 'utf8');
  assert.doesNotMatch(saved, /refresh-|access-|secret|patreon-user-9/, 'no Patreon credentials or account id reach the computer');
  assert.equal(open().hasFeature('smart-mode'), true);
});

test('a Patreon token cannot be moved to another installation', async () => {
  const { access, browser, dir } = connected();
  await browser((await access.startPatreon()).url); await access.claimPatreon();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'supporter-access.json'), 'utf8'));
  const elsewhere = tempDir();
  fs.writeFileSync(path.join(elsewhere, 'supporter-access.json'), JSON.stringify({ ...saved, installationId: crypto.randomBytes(24).toString('base64url') }));
  const copy = createSupporterAccess({ config: config(), storageDir: elsewhere, now: () => T0 });
  assert.equal(copy.hasFeature('smart-mode'), false);
});

test('non-members and declined sign-ins are told why and stay on the free features', async () => {
  const none = connected({ patreon: fakePatreon({ member: false }) });
  assert.match((await none.browser((await none.access.startPatreon()).url)).html, /No active membership/);
  await assert.rejects(none.access.claimPatreon(), { code: 'patreon_not_member' });
  assert.equal(none.access.status(true).pendingPatreon, false);
  assert.equal(none.access.hasFeature('smart-mode'), false);
  const declined = connected();
  await declined.browser((await declined.access.startPatreon()).url, { code: '' });
  await assert.rejects(declined.access.claimPatreon(), { code: 'patreon_denied' });
  const other = connected({ patreon: fakePatreon({ campaignId: 'someone-else' }) });
  await other.browser((await other.access.startPatreon()).url);
  await assert.rejects(other.access.claimPatreon(), { code: 'patreon_not_member' });
});

test('membership is rechecked on refresh: upgrades apply and cancelled members lose access', async () => {
  const { access, browser, patreon, clock } = connected();
  await browser((await access.startPatreon()).url); await access.claimPatreon();
  assert.equal(access.hasFeature('photo-to-3d'), false);
  assert.equal((await access.refreshIfDue()).tier, 'supporter', 'not due yet');
  const callsBefore = patreon.state.tokenCalls;
  clock.now += 25 * 3600 * 1000; patreon.state.tierId = 'tier-studio';
  const upgraded = await access.refreshIfDue();
  assert.equal(patreon.state.tokenCalls, callsBefore + 1);
  assert.equal(upgraded.tier, 'studio'); assert.equal(access.hasFeature('photo-to-3d'), true);
  clock.now += 25 * 3600 * 1000; patreon.state.member = false;
  const ended = await access.refreshIfDue();
  assert.equal(ended.state, 'free'); assert.equal(access.hasFeature('smart-mode'), false);
});

test('offline refreshes keep cached access until the token expires on its own', async () => {
  const { browser, clock, dir, access } = connected();
  await browser((await access.startPatreon()).url); await access.claimPatreon();
  const offline = createSupporterAccess({ config: config({ serviceUrl: 'https://supporters.example.com' }), storageDir: dir,
    fetchImpl: async () => { throw new Error('offline'); }, now: () => clock.now });
  clock.now += 3 * 86400000;
  assert.equal((await offline.refreshIfDue()).state, 'active');
  clock.now += 5 * 86400000;
  assert.equal(offline.status().state, 'expired'); assert.equal(offline.hasFeature('smart-mode'), false);
});

test('signing out forgets the session on the service and on the computer', async () => {
  const { access, browser, service, dir } = connected();
  await browser((await access.startPatreon()).url); await access.claimPatreon();
  const { session, installationId } = JSON.parse(fs.readFileSync(path.join(dir, 'supporter-access.json'), 'utf8'));
  assert.equal((await access.signOut()).state, 'free');
  assert.equal((await service.handle({ method: 'POST', path: '/v1/patreon/refresh', body: { installationId, session } })).json.code, 'patreon_expired');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'supporter-access.json'), 'utf8'))), ['installationId']);
});

test('the service rejects replayed states, foreign claims and malformed requests', async () => {
  const { access, browser, service } = connected();
  const { url } = await access.startPatreon();
  await browser(url);
  assert.equal((await browser(url)).status, 400, 'a callback state works once');
  const body = { installationId: crypto.randomBytes(24).toString('base64url'), claimToken: crypto.randomBytes(32).toString('base64url') };
  assert.equal((await service.handle({ method: 'POST', path: '/v1/patreon/claim', body })).json.code, 'patreon_expired');
  assert.equal((await service.handle({ method: 'POST', path: '/v1/patreon/start', body: { installationId: 'short' } })).status, 400);
  assert.equal((await service.handle({ method: 'GET', path: '/v1/unknown' })).status, 404);
  assert.equal(supporterTier({ included: [{ type: 'member', attributes: { patron_status: 'former_patron' },
    relationships: { campaign: { data: { id: 'camp-1' } }, currently_entitled_tiers: { data: [{ id: 'tier-studio' }] } } }] },
  { campaignId: 'camp-1', tiers: ['supporter', 'studio'], tierMap: { 'tier-studio': 'studio' } }), null);
});