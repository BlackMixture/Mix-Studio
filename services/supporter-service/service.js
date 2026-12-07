'use strict';

// Reference supporter service. It lets a person connect Patreon in their
// browser and hands the desktop app a short-lived signed token that says which
// supporter tier they have. The Patreon client secret and the signing key live
// only here, never in the app.
//
// The handler is transport-agnostic so it can run behind any HTTPS host:
//   handle({ method, path, query, body }) -> { status, json } or { status, html }
// "store" is any key-value store with get(key), set(key, value, ttlSeconds) and delete(key).

const crypto = require('node:crypto');
const { signSupporterToken, ID, TIER } = require('../../lib/supporter-token');

const AUTHORIZE_URL = 'https://www.patreon.com/oauth2/authorize';
const TOKEN_URL = 'https://www.patreon.com/api/oauth2/token';
const IDENTITY_URL = 'https://www.patreon.com/api/oauth2/v2/identity';
const CLAIM = /^[A-Za-z0-9_-]{43}$/;
const SESSION = /^[A-Za-z0-9_-]{43}$/;
const PENDING_SECONDS = 15 * 60;
const SESSION_SECONDS = 400 * 24 * 60 * 60;

const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const fail = (status, code) => ({ status, json: { code } });
const page = (status, title, text) => ({ status, html: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
  + `<title>${title}</title><body style="font:16px system-ui;margin:15vh auto;max-width:28rem;padding:0 1.5rem;text-align:center"><h1 style="font-size:1.4rem">${title}</h1><p>${text}</p></body>` });

function validateConfig(config) {
  const text = key => typeof config?.[key] === 'string' && config[key].length > 0;
  if (!['clientId', 'clientSecret', 'redirectUri', 'campaignId', 'keyId', 'privateKey'].every(text)) throw new Error('Supporter service configuration is incomplete.');
  if (!Array.isArray(config.tiers) || !config.tiers.length || !config.tiers.every(tier => TIER.test(tier))) throw new Error('List the supporter tiers from lowest to highest.');
  const tierMap = config.tierMap || {};
  if (!Object.values(tierMap).every(tier => config.tiers.includes(tier))) throw new Error('Every mapped Patreon tier must name a listed supporter tier.');
  if (config.anyActivePatronTier && !config.tiers.includes(config.anyActivePatronTier)) throw new Error('anyActivePatronTier must name a listed supporter tier.');
  return { tokenDays: 7, refreshHours: 24, ...config, tierMap, anyActivePatronTier: config.anyActivePatronTier || null };
}

// Reads the supporter tier out of a Patreon v2 identity response (JSON:API).
function supporterTier(identity, config) {
  let best = null;
  for (const item of Array.isArray(identity?.included) ? identity.included : []) {
    if (item?.type !== 'member' || item.attributes?.patron_status !== 'active_patron') continue;
    if (String(item.relationships?.campaign?.data?.id || '') !== String(config.campaignId)) continue;
    const entitled = item.relationships?.currently_entitled_tiers?.data;
    const tiers = (Array.isArray(entitled) ? entitled : []).map(tier => config.tierMap[String(tier.id)]).filter(Boolean);
    if (config.anyActivePatronTier) tiers.push(config.anyActivePatronTier);
    for (const tier of tiers) if (best === null || config.tiers.indexOf(tier) > config.tiers.indexOf(best)) best = tier;
  }
  return best;
}

function createSupporterService({ config: rawConfig, store, fetchImpl = fetch, now = Date.now }) {
  const config = validateConfig(rawConfig);

  async function patreonToken(params) {
    const response = await fetchImpl(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: config.clientId, client_secret: config.clientSecret }).toString() });
    if (!response.ok) return null;
    const data = await response.json();
    return typeof data?.access_token === 'string' && typeof data?.refresh_token === 'string' ? data : null;
  }
  async function membership(accessToken) {
    const url = IDENTITY_URL + '?' + new URLSearchParams({ include: 'memberships.currently_entitled_tiers,memberships.campaign', 'fields[member]': 'patron_status' });
    const response = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!response.ok) return null;
    const identity = await response.json();
    const userId = identity?.data?.id;
    return userId ? { userId: String(userId), tier: supporterTier(identity, config) } : null;
  }
  function issue(record) {
    const issuedAt = Math.floor(now() / 1000);
    return signSupporterToken({ sub: 'p_' + hash(record.userId).slice(0, 32), source: 'patreon', tier: record.tier,
      installationId: record.installationId, issuedAt, validUntil: issuedAt + config.tokenDays * 86400,
      refreshAfter: issuedAt + config.refreshHours * 3600 }, { keyId: config.keyId, privateKey: config.privateKey });
  }
  const valid = body => body && typeof body === 'object' && ID.test(body.installationId || '');

  const routes = {
    'POST /v1/patreon/start': async ({ body }) => {
      if (!valid(body) || !CLAIM.test(body.claimToken || '')) return fail(400, 'supporter_request');
      const state = crypto.randomBytes(32).toString('base64url'), claimKey = 'claim:' + hash(body.claimToken);
      await store.set(claimKey, { status: 'pending', installationId: body.installationId }, PENDING_SECONDS);
      await store.set('state:' + hash(state), { claimKey, installationId: body.installationId }, PENDING_SECONDS);
      const url = AUTHORIZE_URL + '?' + new URLSearchParams({ response_type: 'code', client_id: config.clientId,
        redirect_uri: config.redirectUri, scope: 'identity identity.memberships', state });
      return { status: 200, json: { url } };
    },
    'GET /v1/patreon/callback': async ({ query }) => {
      const stateKey = 'state:' + hash(query?.state || ''), pending = await store.get(stateKey);
      if (!pending) return page(400, 'This link has expired', 'Go back to Mix Studio and choose Connect Patreon again.');
      await store.delete(stateKey);
      const finish = async record => { await store.set(pending.claimKey, { installationId: pending.installationId, ...record }, PENDING_SECONDS); };
      if (!query.code) { await finish({ status: 'denied' }); return page(200, 'Patreon was not connected', 'You can close this tab and try again from Mix Studio.'); }
      const tokens = await patreonToken({ grant_type: 'authorization_code', code: query.code, redirect_uri: config.redirectUri });
      const member = tokens && await membership(tokens.access_token);
      if (!member) { await finish({ status: 'denied' }); return page(502, 'Patreon could not be reached', 'Go back to Mix Studio and try again in a moment.'); }
      if (!member.tier) { await finish({ status: 'not_member' }); return page(200, 'No active membership found', 'This Patreon account is not an active Black Mixture member. Join on Patreon, then connect again.'); }
      await finish({ status: 'ready', userId: member.userId, tier: member.tier, refreshToken: tokens.refresh_token });
      return page(200, 'Patreon connected', 'You can close this tab and return to Mix Studio.');
    },
    'POST /v1/patreon/claim': async ({ body }) => {
      if (!valid(body) || !CLAIM.test(body.claimToken || '')) return fail(400, 'supporter_request');
      const claimKey = 'claim:' + hash(body.claimToken), claim = await store.get(claimKey);
      if (!claim || claim.installationId !== body.installationId) return fail(410, 'patreon_expired');
      if (claim.status === 'pending') return fail(409, 'patreon_pending');
      await store.delete(claimKey);
      if (claim.status === 'not_member') return fail(403, 'patreon_not_member');
      if (claim.status !== 'ready') return fail(403, 'patreon_denied');
      const session = crypto.randomBytes(32).toString('base64url');
      const record = { installationId: claim.installationId, userId: claim.userId, tier: claim.tier, refreshToken: claim.refreshToken };
      await store.set('session:' + hash(session), record, SESSION_SECONDS);
      return { status: 200, json: { token: issue(record), session } };
    },
    'POST /v1/patreon/refresh': async ({ body }) => {
      if (!valid(body) || !SESSION.test(body.session || '')) return fail(400, 'supporter_request');
      const key = 'session:' + hash(body.session), record = await store.get(key);
      if (!record || record.installationId !== body.installationId) return fail(410, 'patreon_expired');
      const tokens = await patreonToken({ grant_type: 'refresh_token', refresh_token: record.refreshToken });
      if (!tokens) { await store.delete(key); return fail(410, 'patreon_expired'); }
      const member = await membership(tokens.access_token);
      if (!member) return fail(503, 'supporter_unavailable');
      if (member.userId !== record.userId || !member.tier) { await store.delete(key); return fail(403, 'patreon_not_member'); }
      const next = { ...record, tier: member.tier, refreshToken: tokens.refresh_token };
      await store.set(key, next, SESSION_SECONDS);
      return { status: 200, json: { token: issue(next) } };
    },
    'POST /v1/patreon/disconnect': async ({ body }) => {
      if (!valid(body) || !SESSION.test(body.session || '')) return fail(400, 'supporter_request');
      const key = 'session:' + hash(body.session), record = await store.get(key);
      if (record && record.installationId === body.installationId) await store.delete(key);
      return { status: 200, json: { ok: true } };
    },
  };

  return {
    async handle(request) {
      const route = routes[`${request.method} ${request.path}`];
      if (!route) return fail(404, 'not_found');
      try { return await route(request); } catch { return fail(503, 'supporter_unavailable'); }
    },
  };
}

function createMemoryStore(now = Date.now) {
  const items = new Map();
  return {
    async get(key) { const item = items.get(key); if (!item) return null; if (item.expires <= now()) { items.delete(key); return null; } return structuredClone(item.value); },
    async set(key, value, ttlSeconds) { items.set(key, { value: structuredClone(value), expires: now() + ttlSeconds * 1000 }); },
    async delete(key) { items.delete(key); },
  };
}

module.exports = { createSupporterService, createMemoryStore, supporterTier, validateConfig, AUTHORIZE_URL, TOKEN_URL, IDENTITY_URL };