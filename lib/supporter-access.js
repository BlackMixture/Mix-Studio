'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ID, TIER, verifySupporterToken, parseSupporterKey, problem } = require('./supporter-token');
const { FEATURES, FEATURE_IDS, featureForRoute } = require('./supporter-features');

const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SERVICE_MESSAGES = Object.freeze({
  patreon_pending: 'Finish connecting in your browser, then check again.',
  patreon_denied: 'Patreon did not share your membership. Connect again and allow access.',
  patreon_not_member: 'This Patreon account is not an active Black Mixture member.',
  patreon_tier: 'Your Patreon tier does not include these features.',
  patreon_expired: 'That Patreon sign-in expired. Connect again.',
  supporter_revoked: 'This supporter access is no longer active.',
  supporter_unavailable: 'Patreon connection is not available yet.',
});
const ENDED = ['patreon_not_member', 'patreon_tier', 'supporter_revoked', 'patreon_denied'];

function configError() { return problem('Supporter access is not set up in this build.', 'supporter_configuration'); }

function normalizeSupporterConfig(value) {
  if (!value || value.schemaVersion !== 1 || !['off', 'on'].includes(value.mode)) throw configError();
  let supportUrl = '';
  try {
    const url = new URL(value.supportUrl || 'https://www.patreon.com/BlackMixture');
    if (url.protocol === 'https:' && !url.username && !url.password && ['www.patreon.com', 'patreon.com'].includes(url.hostname)) supportUrl = url.href;
  } catch { /* An unusable link is simply not shown. */ }
  if (value.mode === 'off') return { enabled: false, serviceUrl: '', publicKeys: {}, tiers: [], exclusive: new Map(), revoked: new Set(), supportUrl };
  const keys = value.publicKeys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) throw configError();
  for (const [id, key] of Object.entries(keys)) {
    if (!KEY_ID.test(id) || typeof key !== 'string' || !key.startsWith('-----BEGIN PUBLIC KEY-----') || key.length > 1024) throw configError();
    let parsed; try { parsed = crypto.createPublicKey(key); } catch { throw configError(); }
    if (parsed.asymmetricKeyType !== 'ed25519') throw configError();
  }
  const tiers = value.tiers;
  if (!Array.isArray(tiers) || !tiers.length || tiers.length > 8 || new Set(tiers).size !== tiers.length || !tiers.every(tier => TIER.test(tier))) throw configError();
  const exclusive = new Map();
  if (!value.exclusive || typeof value.exclusive !== 'object' || Array.isArray(value.exclusive)) throw configError();
  for (const [feature, tier] of Object.entries(value.exclusive)) {
    if (!FEATURE_IDS.includes(feature) || !tiers.includes(tier)) throw configError();
    exclusive.set(feature, tier);
  }
  let serviceUrl = '';
  if (value.serviceUrl) {
    let url; try { url = new URL(value.serviceUrl); } catch { throw configError(); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw configError();
    serviceUrl = url.origin;
  }
  const revoked = new Set();
  if (value.revoked !== undefined) {
    if (!Array.isArray(value.revoked) || value.revoked.length > 5000 || !value.revoked.every(id => ID.test(id))) throw configError();
    for (const id of value.revoked) revoked.add(id);
  }
  return { enabled: true, serviceUrl, publicKeys: keys, tiers, exclusive, revoked, supportUrl };
}

// MIX_SUPPORTER_CONFIG points tests and local trials at another configuration file.
function readSupporterConfig(root, env = process.env) {
  const override = String(env.MIX_SUPPORTER_CONFIG || '').trim();
  try { return JSON.parse(fs.readFileSync(override ? path.resolve(override) : path.join(root, 'public', 'supporter-config.json'), 'utf8')); }
  catch { return { mode: 'invalid' }; }
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try { fs.writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600 }); fs.renameSync(temp, file); }
  finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}

function safePatreonUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && url.hostname === 'www.patreon.com' && url.pathname === '/oauth2/authorize' ? url.href : null;
  } catch { return null; }
}
function createSupporterAccess({ config, storageDir, fetchImpl = fetch, now = Date.now, timeoutMs = 10000 } = {}) {
  let policy, configurationError = false;
  // A broken configuration never locks the app. It only removes the ability to unlock extras.
  try { policy = normalizeSupporterConfig(config); }
  catch { policy = { enabled: false, serviceUrl: '', publicKeys: {}, tiers: [], exclusive: new Map(), revoked: new Set(), supportUrl: '' }; configurationError = true; }
  const file = path.join(storageDir, 'supporter-access.json');
  let stored = null, fileError = false, lastMessage = '', flight = null, lastAttempt = 0;
  try {
    if (fs.statSync(file).size > 32768) throw Error('Invalid supporter storage');
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !ID.test(stored.installationId || '')) throw Error('Invalid supporter storage');
  } catch (error) {
    if (error.code !== 'ENOENT') fileError = true;
    stored = null;
  }
  // Nothing is written until the person redeems a key or connects Patreon.
  function installation() { return stored || { installationId: crypto.randomBytes(24).toString('base64url') }; }
  function save(next) { writeAtomic(file, next); stored = next; fileError = false; }
  function rank(tier) { return policy.tiers.indexOf(tier); }
  function claim() {
    if (!policy.enabled || !stored?.token) return null;
    try { return verifySupporterToken(stored.token, { publicKeys: policy.publicKeys, installationId: stored.installationId, revoked: policy.revoked, now: now() }); }
    catch { return null; }
  }
  function activeClaim() {
    const grant = claim();
    return grant && rank(grant.tier) >= 0 && (grant.validUntil === null || grant.validUntil * 1000 > now()) ? grant : null;
  }
  function hasFeature(id) {
    if (!policy.enabled) return true;
    const needed = policy.exclusive.get(id);
    if (!needed) return true;
    const grant = activeClaim();
    return !!grant && rank(grant.tier) >= rank(needed);
  }
  function lockedFeatureForRoute(method, route) {
    const feature = featureForRoute(method, route);
    return feature && !hasFeature(feature.id) ? feature : null;
  }
  function status(owner = false) {
    const grant = claim(), active = activeClaim();
    const state = configurationError ? 'unavailable' : !policy.enabled ? 'off' : active ? 'active'
      : grant ? 'expired' : 'free';
    return { enabled: policy.enabled, owner, state,
      tier: active?.tier || null, source: active?.source || null,
      validUntil: active?.validUntil ? new Date(active.validUntil * 1000).toISOString() : null,
      features: policy.enabled ? FEATURES.filter(feature => policy.exclusive.has(feature.id)).map(feature => ({
        id: feature.id, label: feature.label, description: feature.description,
        tier: policy.exclusive.get(feature.id), unlocked: hasFeature(feature.id) })) : [],
      supportUrl: policy.supportUrl,
      ...(owner ? { canRedeemKey: policy.enabled && !fileError, canConnectPatreon: policy.enabled && !!policy.serviceUrl && !fileError,
        pendingPatreon: !!stored?.pending, connected: !!stored?.token,
        message: lastMessage || (fileError ? 'Your supporter file could not be read. Enter your key or connect Patreon again.' : '') } : {}) };
  }
  async function service(endpoint, body) {
    if (!policy.enabled || !policy.serviceUrl) throw problem(SERVICE_MESSAGES.supporter_unavailable, 'supporter_unavailable');
    let response, text;
    try {
      response = await fetchImpl(policy.serviceUrl + endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      text = await response.text();
      if (Buffer.byteLength(text) > 65536) throw Error('Large response');
    } catch { throw problem('Could not reach the supporter service. Check your connection and try again.', 'supporter_offline'); }
    let data; try { data = JSON.parse(text); } catch { throw problem('The supporter service returned an invalid response.', 'supporter_service'); }
    if (!response.ok) {
      const known = Object.hasOwn(SERVICE_MESSAGES, data?.code);
      throw problem(known ? SERVICE_MESSAGES[data.code] : 'The supporter service could not complete this request.', known ? data.code : 'supporter_service');
    }
    return data;
  }
  function serialize(run) {
    if (flight) return Promise.reject(problem('Wait for the current request to finish.', 'supporter_busy'));
    flight = Promise.resolve().then(run).finally(() => { flight = null; }); return flight;
  }
  function requireEnabled() {
    if (configurationError || !policy.enabled) throw problem('Supporter features are not available in this build.', 'supporter_configuration');
  }
  function acceptPatreon(data, base) {
    let grant;
    try { grant = verifySupporterToken(data?.token, { publicKeys: policy.publicKeys, installationId: base.installationId, revoked: policy.revoked, now: now() }); }
    catch { throw problem('The supporter service returned an invalid response.', 'supporter_service'); }
    if (grant.source !== 'patreon' || rank(grant.tier) < 0) throw problem('The supporter service returned an invalid response.', 'supporter_service');
    const session = data.session ?? base.session;
    if (typeof session !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(session)) throw problem('The supporter service returned an invalid response.', 'supporter_service');
    save({ installationId: base.installationId, token: data.token, session }); lastMessage = ''; return status(true);
  }  return {
    status, hasFeature, lockedFeatureForRoute,
    redeemKey: key => serialize(async () => {
      requireEnabled();
      const token = parseSupporterKey(key), base = installation();
      const grant = verifySupporterToken(token, { publicKeys: policy.publicKeys, installationId: base.installationId, revoked: policy.revoked, now: now() });
      if (grant.source !== 'key') throw problem('Enter a Mix Studio supporter key. It starts with mixs_.');
      if (rank(grant.tier) < 0) throw problem('This key is for a tier this version does not recognize. Update Mix Studio and try again.', 'supporter_tier');
      if (grant.validUntil !== null && grant.validUntil * 1000 <= now()) throw problem('This supporter key has expired. Get the current key from Patreon.', 'supporter_expired');
      save({ installationId: base.installationId, token }); lastMessage = ''; return status(true);
    }),
    startPatreon: () => serialize(async () => {
      requireEnabled();
      const base = installation();
      const pending = base.pending || { claimToken: crypto.randomBytes(32).toString('base64url'), createdAt: now() };
      const data = await service('/v1/patreon/start', { installationId: base.installationId, claimToken: pending.claimToken });
      const url = safePatreonUrl(data.url);
      if (!url) throw problem('Patreon could not be opened safely.', 'supporter_service');
      if (!base.pending) save({ ...base, pending });
      return { url };
    }),
    claimPatreon: () => serialize(async () => {
      requireEnabled();
      if (!stored?.pending) throw problem('Start by choosing Connect Patreon.', 'patreon_pending');
      lastAttempt = now();
      try {
        return acceptPatreon(await service('/v1/patreon/claim', { installationId: stored.installationId, claimToken: stored.pending.claimToken }), stored);
      } catch (error) {
        lastMessage = error.message;
        if (ENDED.includes(error.code) || error.code === 'patreon_expired') { const next = { ...stored }; delete next.pending; save(next); }
        throw error;
      }
    }),
    cancelPatreon: () => serialize(async () => {
      if (stored?.pending) { const next = { ...stored }; delete next.pending; save(next); }
      lastMessage = ''; return status(true);
    }),
    refreshIfDue: async ({ force = false } = {}) => {
      const grant = claim();
      if (!policy.enabled || !policy.serviceUrl || flight || !stored?.session || grant?.source !== 'patreon') return status(true);
      if (!force && (now() - lastAttempt < 60000 || (grant.refreshAfter !== null && grant.refreshAfter * 1000 > now()))) return status(true);
      return serialize(async () => {
        lastAttempt = now();
        try { return acceptPatreon(await service('/v1/patreon/refresh', { installationId: stored.installationId, session: stored.session }), stored); }
        catch (error) {
          // Offline or a service hiccup keeps the cached access until it expires on its own.
          if (ENDED.includes(error.code) || error.code === 'patreon_expired') { lastMessage = error.message; save({ installationId: stored.installationId }); }
          return status(true);
        }
      });
    },
    signOut: () => serialize(async () => {
      if (!stored) return status(true);
      if (stored.session && policy.serviceUrl) {
        try { await service('/v1/patreon/disconnect', { installationId: stored.installationId, session: stored.session }); } catch { /* Local sign-out still succeeds. */ }
      }
      save({ installationId: stored.installationId }); lastMessage = ''; return status(true);
    }),
  };
}

module.exports = { createSupporterAccess, readSupporterConfig, normalizeSupporterConfig, safePatreonUrl };