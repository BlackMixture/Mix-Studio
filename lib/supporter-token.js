'use strict';

// Supporter access unlocks optional, supporter-only features. The app itself
// stays free: with no exclusive features configured, nothing here blocks
// anything. Access is proven by an Ed25519-signed token that the app verifies
// offline. A token arrives either as a supporter key the person pastes in, or
// from the supporter service after they connect Patreon.

const crypto = require('node:crypto');

const KEY_PREFIX = 'mixs_';
const SOURCES = Object.freeze(['key', 'patreon']);
const ID = /^[A-Za-z0-9_-]{8,128}$/;
const TIER = /^[a-z0-9-]{1,32}$/;
const MAX_TOKEN_BYTES = 4096;
const CLOCK_SKEW_SECONDS = 300;

function problem(message, code = 'supporter_invalid') { return Object.assign(new Error(message), { code }); }
function decode(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw problem('That supporter key could not be verified.');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw problem('That supporter key could not be verified.');
  return bytes;
}

function verifySupporterToken(token, { publicKeys, installationId = '', revoked, now = Date.now() } = {}) {
  const invalid = () => problem('That supporter key could not be verified.');
  if (typeof token !== 'string' || Buffer.byteLength(token) > MAX_TOKEN_BYTES) throw invalid();
  const parts = token.split('.');
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]{1,64}$/.test(parts[0]) || !Object.hasOwn(publicKeys || {}, parts[0])) throw invalid();
  let key;
  try { key = crypto.createPublicKey(publicKeys[parts[0]]); } catch { throw problem('Supporter access is not set up in this build.', 'supporter_configuration'); }
  if (key.asymmetricKeyType !== 'ed25519') throw problem('Supporter access is not set up in this build.', 'supporter_configuration');
  const payload = decode(parts[1]), signature = decode(parts[2]);
  if (signature.length !== 64 || !crypto.verify(null, Buffer.from(parts[0] + '.' + parts[1]), key, signature)) throw invalid();
  let claim;
  try { claim = JSON.parse(payload.toString('utf8')); } catch { throw invalid(); }
  if (!claim || claim.v !== 1 || claim.iss !== 'mix-studio' || claim.aud !== 'mix-studio-supporter'
    || !ID.test(claim.sub || '') || !SOURCES.includes(claim.source) || !TIER.test(claim.tier || '')
    || !Number.isSafeInteger(claim.issuedAt) || claim.issuedAt < 1
    || claim.issuedAt > Math.floor(now / 1000) + CLOCK_SKEW_SECONDS
    || !(claim.validUntil === null || (Number.isSafeInteger(claim.validUntil) && claim.validUntil > claim.issuedAt))
    || !(claim.refreshAfter === undefined || claim.refreshAfter === null
      || (Number.isSafeInteger(claim.refreshAfter) && claim.refreshAfter >= claim.issuedAt))) throw invalid();
  // Patreon tokens are issued for one installation and refreshed often. Keys are
  // portable so a supporter can paste the same key on a second computer.
  if (claim.source === 'patreon' ? claim.installationId !== installationId || claim.validUntil === null
    : claim.installationId !== undefined && claim.installationId !== null) {
    throw problem('This supporter access belongs to a different installation.', 'supporter_installation');
  }
  if (revoked && (revoked.has?.(claim.sub) || (Array.isArray(revoked) && revoked.includes(claim.sub)))) {
    throw problem('This supporter key is no longer active.', 'supporter_revoked');
  }
  return { v: 1, sub: claim.sub, source: claim.source, tier: claim.tier, issuedAt: claim.issuedAt,
    validUntil: claim.validUntil, refreshAfter: claim.refreshAfter ?? null,
    installationId: claim.source === 'patreon' ? claim.installationId : null };
}

function signSupporterToken(claim, { keyId, privateKey }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(keyId || '')) throw problem('Choose a key id made of letters, digits, hyphens or underscores.', 'supporter_configuration');
  const key = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  if (key.asymmetricKeyType !== 'ed25519') throw problem('Supporter keys are signed with an Ed25519 key.', 'supporter_configuration');
  const body = Buffer.from(JSON.stringify({ v: 1, iss: 'mix-studio', aud: 'mix-studio-supporter', ...claim })).toString('base64url');
  const signature = crypto.sign(null, Buffer.from(keyId + '.' + body), key).toString('base64url');
  return keyId + '.' + body + '.' + signature;
}

function parseSupporterKey(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, '') : '';
  if (!text.startsWith(KEY_PREFIX) || text.length > MAX_TOKEN_BYTES + KEY_PREFIX.length) throw problem('Enter a Mix Studio supporter key. It starts with mixs_.');
  return text.slice(KEY_PREFIX.length);
}

module.exports = { KEY_PREFIX, SOURCES, ID, TIER, MAX_TOKEN_BYTES, verifySupporterToken, signSupporterToken, parseSupporterKey, problem };