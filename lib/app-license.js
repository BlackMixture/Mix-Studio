'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PLANS, ID, verifyLicenseToken, problem } = require('./app-license-token');
const LICENSE_KEY = /^mix_[A-Za-z0-9_-]{43}$/;
const LABELS = { weekly: 'Weekly', monthly: 'Monthly', lifetime: 'Lifetime' };

function normalizeLicenseConfig(value) {
  if (!value || value.schemaVersion !== 1 || !['preview', 'enforced'].includes(value.mode)) throw problem('License setup is incomplete.', 'license_configuration');
  if (value.mode === 'preview') return { mode: 'preview', serviceUrl: '', publicKeys: {} };
  let url;
  try { url = new URL(value.serviceUrl); } catch { throw problem('License setup is incomplete.', 'license_configuration'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw problem('License setup is incomplete.', 'license_configuration');
  const keys = value.publicKeys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) throw problem('License setup is incomplete.', 'license_configuration');
  for (const [id, key] of Object.entries(keys)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof key !== 'string' || !key.startsWith('-----BEGIN PUBLIC KEY-----') || key.length > 1024
      || crypto.createPublicKey(key).asymmetricKeyType !== 'ed25519') throw problem('License setup is incomplete.', 'license_configuration');
  }
  return { mode: 'enforced', serviceUrl: url.origin, publicKeys: keys };
}
function readLicenseConfig(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'public', 'app-license-config.json'), 'utf8')); }
  catch { return { mode: 'invalid' }; }
}
function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try { fs.writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600 }); fs.renameSync(temp, file); }
  finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
function safeBillingUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && ['checkout.stripe.com', 'billing.stripe.com'].includes(url.hostname) ? url.href : null;
  } catch { return null; }
}

function createAppLicensing({ config, storageDir, fetchImpl = fetch, now = Date.now, timeoutMs = 10000 } = {}) {
  let policy, configurationError = false;
  try { policy = normalizeLicenseConfig(config); } catch { policy = { mode: 'enforced', publicKeys: {}, serviceUrl: '' }; configurationError = true; }
  const file = path.join(storageDir, 'app-license.json');
  let stored = {}, fileError = false, lastMessage = '', catalog = [], flight = null, lastAttempt = 0;
  try {
    if (fs.statSync(file).size > 32768) throw Error('Invalid license storage');
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !ID.test(stored.installationId || '')) throw Error('Invalid license storage');
  } catch (error) {
    if (error.code !== 'ENOENT') fileError = true;
    stored = { installationId: crypto.randomBytes(24).toString('base64url') };
  }
  // Preview builds do not create activation files or contact a billing server.
  if (policy.mode === 'enforced' && !configurationError && !fileError && !fs.existsSync(file)) writeAtomic(file, stored);
  function save(next) { writeAtomic(file, next); stored = next; }
  function claim() {
    if (configurationError || fileError || !stored.token) return null;
    try { return verifyLicenseToken(stored.token, { ...policy, installationId: stored.installationId, now: now() }); }
    catch { return null; }
  }
  function status(owner = false) {
    const grant = claim(), enabled = policy.mode === 'enforced';
    const plan = grant?.plan || (PLANS.includes(stored.plan) ? stored.plan : null);
    const hasKey = LICENSE_KEY.test(stored.licenseKey || '') && !configurationError && !fileError;
    const active = !!grant && (grant.validUntil === null || grant.validUntil * 1000 > now());
    const state = !enabled ? 'preview' : configurationError || fileError ? 'unavailable' : active ? 'active'
      : grant ? 'expired' : 'needs_license';
    return { enabled, owner, state, canGenerate: !enabled || active, plan,
      validUntil: grant?.validUntil ? new Date(grant.validUntil * 1000).toISOString() : null,
      ...(owner ? { canPurchase: enabled && !active && !configurationError && !fileError && catalog.some(p => p.available),
        hasKey, canManage: hasKey && plan !== 'lifetime',
        pendingCheckout: !!stored.pending, message: lastMessage || (fileError ? 'Your license file could not be read. Restore its backup or contact support.' : configurationError ? 'Purchases are not available in this build.' : ''),
        plans: PLANS.map(id => catalog.find(p => p.id === id) || { id, label: LABELS[id], available: false, priceText: '' }) } : {}) };
  }
  async function service(endpoint, body) {
    if (configurationError || fileError || policy.mode !== 'enforced') throw problem('Purchases are not available in this build.', 'license_configuration');
    let response, text;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      response = await fetchImpl(policy.serviceUrl + endpoint, { method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (Number(response.headers?.get?.('content-length') || 0) > 65536) throw Error('Large response');
      const reader = response.body?.getReader?.();
      if (reader) {
        const chunks = []; let total = 0;
        try { for (;;) { const { done, value } = await reader.read(); if (done) break; total += value.length; if (total > 65536) throw Error('Large response'); chunks.push(Buffer.from(value)); } }
        finally { await reader.cancel().catch(() => {}); }
        text = Buffer.concat(chunks).toString('utf8');
      } else { text = await response.text(); if (Buffer.byteLength(text) > 65536) throw Error('Large response'); }
    } catch { throw problem('Could not reach the license service. Check your connection and try again.', 'license_offline'); }
    let data; try { data = JSON.parse(text); } catch { throw problem('The license service returned an invalid response.', 'license_service'); }
    if (!response.ok) {
      const messages = { license_revoked: 'This license is no longer active. Contact support if you think this is a mistake.',
        license_expired: 'Your subscription has expired. Renew it to keep generating.', license_invalid: 'Check your license key and try again.',
        license_device_limit: 'This license is already active on another computer. Deactivate it there first.',
        checkout_pending: 'Payment is still being confirmed. Check again shortly.', billing_unavailable: 'Purchases are not available yet.' };
      throw problem(messages[data.code] || 'The license service could not complete this request.', Object.hasOwn(messages, data.code) ? data.code : 'license_service');
    }
    return data;
  }
  function accept(data, licenseKey = stored.licenseKey, claimed = false) {
    const grant = verifyLicenseToken(data.token, { ...policy, installationId: stored.installationId, now: now() });
    if (!LICENSE_KEY.test(licenseKey || '')) throw problem('The activation response is incomplete.', 'license_service');
    const next = { ...stored, licenseKey, token: data.token, plan: grant.plan };
    if (claimed) delete next.pending;
    save(next); lastMessage = ''; return status(true);
  }
  function serialize(run) {
    if (flight) return Promise.reject(problem('Wait for the current license request to finish.', 'license_busy'));
    flight = Promise.resolve().then(run).finally(() => { flight = null; }); return flight;
  }
  async function loadCatalog() {
    if (policy.mode !== 'enforced' || configurationError || fileError) return status(true);
    try {
      const data = await service('/v1/plans', {});
      if (!Array.isArray(data.plans)) throw Error('Invalid plans');
      catalog = PLANS.map(id => {
        const plan = data.plans.find(p => p.id === id);
        const available = plan?.available === true && Number.isSafeInteger(plan.amount) && plan.amount > 0 && /^[a-z]{3}$/.test(plan.currency || '')
          && plan.interval === (id === 'weekly' ? 'week' : id === 'monthly' ? 'month' : null);
        let priceText = '';
        if (available) {
          const format = new Intl.NumberFormat('en', { style: 'currency', currency: plan.currency.toUpperCase() });
          priceText = format.format(plan.amount / (10 ** format.resolvedOptions().maximumFractionDigits));
        }
        return { id, label: LABELS[id], available, priceText };
      });
    } catch { lastMessage = 'Prices could not be loaded. Check your connection and try again.'; }
    return status(true);
  }
  function refresh({ claimPending = true } = {}) {
    return serialize(async () => {
      lastAttempt = now();
      const refreshingKey = !claimPending || !stored.pending;
      try {
        if (!refreshingKey) {
          const data = await service('/v1/checkout/claim', { claimToken: stored.pending.claimToken, installationId: stored.installationId });
          return accept(data, data.licenseKey, true);
        }
        if (!stored.licenseKey) return status(true);
        return accept(await service('/v1/activate', { licenseKey: stored.licenseKey, installationId: stored.installationId }));
      } catch (error) {
        lastMessage = error.message;
        if (refreshingKey && ['license_revoked', 'license_expired', 'license_invalid', 'license_device_limit'].includes(error.code)) { const next = { ...stored }; delete next.token; save(next); }
        throw error;
      }
    });
  }
  async function checkAccess() {
    const current = status(false);
    if (current.canGenerate) return true;
    if (!flight && stored.licenseKey && now() - lastAttempt > 30000) { try { await refresh({ claimPending: false }); } catch { /* cached entitlement is the only offline authority */ } }
    return status(false).canGenerate;
  }
  return {
    status, loadCatalog, checkAccess, refresh,
    refreshIfDue: async () => {
      const grant = claim();
      if (policy.mode === 'enforced' && !flight && stored.licenseKey && now() - lastAttempt > 60000 && (!grant || grant.refreshAfter * 1000 <= now())) {
        try { await refresh({ claimPending: false }); } catch { /* preserve a still-valid cached license when offline */ }
      }
    },
    activate: key => serialize(async () => {
      if (typeof key !== 'string' || !LICENSE_KEY.test(key.trim())) throw problem('Enter a valid Mix Studio license key.');
      const licenseKey = key.trim(); return accept(await service('/v1/activate', { licenseKey, installationId: stored.installationId }), licenseKey);
    }),
    checkout: plan => serialize(async () => {
      if (policy.mode !== 'enforced' || configurationError || fileError) throw problem('Purchases are not available in this build.', 'license_configuration');
      if (!PLANS.includes(plan)) throw problem('Choose Weekly, Monthly or Lifetime.');
      if (status(false).state === 'active') throw problem('You already have an active license.', 'license_active');
      if (stored.pending && stored.pending.plan !== plan) throw problem('A checkout is already open. Check its payment status or cancel it before choosing another plan.', 'checkout_pending');
      if (!stored.pending) save({ ...stored, pending: { plan, claimToken: crypto.randomBytes(32).toString('base64url'), createdAt: now() } });
      const data = await service('/v1/checkout', { plan, installationId: stored.installationId, claimToken: stored.pending.claimToken });
      const url = safeBillingUrl(data.url);
      if (!url) throw problem('Checkout could not be opened safely.', 'license_service');
      return { url };
    }),
    clearCheckout: () => serialize(async () => {
      if (policy.mode !== 'enforced' || configurationError || fileError) throw problem('Purchases are not available in this build.', 'license_configuration');
      if (stored.pending) await service('/v1/checkout/cancel', { claimToken: stored.pending.claimToken, installationId: stored.installationId });
      const next = { ...stored }; delete next.pending; save(next); return status(true);
    }),
    manage: () => serialize(async () => {
      if (!LICENSE_KEY.test(stored.licenseKey || '')) throw problem('Activate your license first.');
      const data = await service('/v1/portal', { licenseKey: stored.licenseKey }); const url = safeBillingUrl(data.url);
      if (!url) throw problem('Billing could not be opened safely.', 'license_service'); return { url };
    }),
    copyKey: () => { if (!LICENSE_KEY.test(stored.licenseKey || '')) throw problem('Activate your license first.'); return { licenseKey: stored.licenseKey }; },
    deactivate: () => serialize(async () => {
      if (!LICENSE_KEY.test(stored.licenseKey || '')) throw problem('There is no active license to deactivate.');
      await service('/v1/deactivate', { licenseKey: stored.licenseKey, installationId: stored.installationId });
      save({ installationId: stored.installationId, ...(stored.pending ? { pending: stored.pending } : {}) }); lastMessage = ''; return status(true);
    }),
  };
}
module.exports = { createAppLicensing, readLicenseConfig, normalizeLicenseConfig, safeBillingUrl, LICENSE_KEY };
