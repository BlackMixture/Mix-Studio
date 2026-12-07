'use strict';

const crypto = require('node:crypto');
const PLANS = Object.freeze(['weekly', 'monthly', 'lifetime']);
const ID = /^[a-zA-Z0-9_-]{16,128}$/;
const MAX_TOKEN_BYTES = 8192;
const CLOCK_SKEW_SECONDS = 300;

function problem(message, code = 'license_invalid') { return Object.assign(new Error(message), { code }); }
function decode(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw problem('The license could not be verified.');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw problem('The license could not be verified.');
  return bytes;
}
function verifyLicenseToken(token, { publicKeys, installationId, now = Date.now() } = {}) {
  if (typeof token !== 'string' || Buffer.byteLength(token) > MAX_TOKEN_BYTES) throw problem('The license could not be verified.');
  const parts = token.split('.');
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]{1,64}$/.test(parts[0]) || !Object.hasOwn(publicKeys || {}, parts[0])) throw problem('The license could not be verified.');
  let key;
  try { key = crypto.createPublicKey(publicKeys[parts[0]]); } catch { throw problem('The license verification key is unavailable.'); }
  if (key.asymmetricKeyType !== 'ed25519') throw problem('The license verification key is unavailable.');
  const payload = decode(parts[1]), signature = decode(parts[2]);
  if (signature.length !== 64 || !crypto.verify(null, Buffer.from(parts[0] + '.' + parts[1]), key, signature)) throw problem('The license could not be verified.');
  let claim;
  try { claim = JSON.parse(payload.toString('utf8')); } catch { throw problem('The license could not be verified.'); }
  if (!claim || claim.v !== 1 || claim.iss !== 'mix-studio' || claim.aud !== 'mix-studio-desktop'
    || !ID.test(claim.licenseId || '') || !ID.test(claim.installationId || '') || claim.installationId !== installationId
    || !PLANS.includes(claim.plan) || !Number.isSafeInteger(claim.issuedAt) || claim.issuedAt < 1
    || !Number.isSafeInteger(claim.refreshAfter) || claim.refreshAfter < claim.issuedAt
    || claim.issuedAt > Math.floor(now / 1000) + CLOCK_SKEW_SECONDS
    || (claim.plan === 'lifetime' ? claim.validUntil !== null
      : !Number.isSafeInteger(claim.validUntil) || claim.validUntil <= claim.issuedAt)) throw problem('This license does not match this installation.');
  return { v: 1, licenseId: claim.licenseId, installationId: claim.installationId, plan: claim.plan,
    issuedAt: claim.issuedAt, refreshAfter: claim.refreshAfter, validUntil: claim.validUntil };
}

// Exporting existing work, organizing a library and cancelling active work are
// deliberately outside the purchase gate. Jobs already accepted can finish.
const PAID_ROUTES = new Set([
  '/api/generate', '/api/animate', '/api/upscale', '/api/native/generate',
  '/api/director/generate', '/api/video/upscale', '/api/video/interpolate', '/api/video/alpha',
  '/api/edit-mask/sam3', '/api/depth-preview', '/api/motionprompt', '/api/imageprompt',
  '/api/prompt/revise', '/api/smart/plan', '/api/smart/transcribe', '/api/smart/runs',
  '/api/splats/photo', '/api/splats/create', '/api/splats/video',
]);
function requiresLicense(method, route) {
  return method === 'POST' && (PAID_ROUTES.has(route)
    || /^\/api\/smart\/runs\/[a-f0-9]+\/(?:resume|retry|references\/[a-f0-9-]+\/reroll)$/.test(route)
    || /^\/api\/splats\/[\w-]+\/refine$/.test(route));
}
module.exports = { PLANS, ID, MAX_TOKEN_BYTES, verifyLicenseToken, requiresLicense, problem };
