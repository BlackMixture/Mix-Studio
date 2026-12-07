'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, patreonAuthorizeLink } = require('../public/supporter-access.js');

const read = file => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
const feature = (unlocked = false) => ({ id: 'smart-mode', label: 'Smart mode', description: 'Plan productions.', tier: 'supporter', unlocked });

test('the Settings entry stays hidden unless a build has supporter extras', () => {
  assert.equal(describe({ enabled: false, state: 'off', features: [] }).visible, false);
  assert.equal(describe({ enabled: true, state: 'free', features: [] }).visible, false);
  assert.equal(describe({ enabled: true, state: 'free', features: [feature()] }).visible, true);
  assert.match(read('index.html'), /id="settingsSupporter"[^>]*\shidden>/);
});

test('each state says what is unlocked and what to do next', () => {
  const free = describe({ enabled: true, owner: true, state: 'free', features: [feature()], canRedeemKey: true, canConnectPatreon: true, supportUrl: 'https://www.patreon.com/BlackMixture' });
  assert.equal(free.label, 'Supporter extras are locked');
  assert.equal(free.canRedeemKey, true); assert.equal(free.canConnectPatreon, true);
  assert.equal(free.supportUrl, 'https://www.patreon.com/BlackMixture');
  assert.equal(free.features[0].tier, 'Supporter');
  const key = describe({ enabled: true, owner: true, state: 'active', tier: 'supporter', source: 'key', validUntil: '2027-01-10T00:00:00.000Z', connected: true, features: [feature(true)] });
  assert.equal(key.label, 'Supporter access is active'); assert.match(key.detail, /^Supporter key · Valid until /); assert.equal(key.canSignOut, true);
  const patreon = describe({ enabled: true, owner: true, state: 'active', tier: 'studio', source: 'patreon', connected: true, canConnectPatreon: true, features: [feature(true)] });
  assert.equal(patreon.detail, 'Patreon · Checked with Patreon daily'); assert.equal(patreon.canConnectPatreon, false);
  assert.match(describe({ enabled: true, state: 'expired', source: 'key', features: [feature()] }).detail, /current key from Patreon/);
});

test('people who are not the owner can see status but cannot manage access', () => {
  const guest = describe({ enabled: true, owner: false, state: 'free', features: [feature()], canRedeemKey: true, canConnectPatreon: true, connected: true });
  assert.equal(guest.canRedeemKey, false); assert.equal(guest.canConnectPatreon, false); assert.equal(guest.canSignOut, false);
  assert.match(guest.message, /Ask the owner/);
});

test('untrusted values cannot inject links or states', () => {
  assert.equal(describe({ state: 'pwned' }).state, 'unavailable');
  assert.equal(describe({ enabled: true, owner: true, state: 'free', supportUrl: 'https://patreon.com.evil.test/x' }).supportUrl, '');
  assert.equal(describe({ enabled: true, owner: true, state: 'free', supportUrl: 'javascript:alert(1)' }).supportUrl, '');
  assert.equal(patreonAuthorizeLink('https://www.patreon.com/oauth2/authorize?client_id=a'), 'https://www.patreon.com/oauth2/authorize?client_id=a');
  assert.equal(patreonAuthorizeLink('https://www.patreon.com/other'), '');
  assert.equal(patreonAuthorizeLink('https://evil.test/oauth2/authorize'), '');
  const source = read('supporter-access.js');
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML/, 'server text is only ever written as text');
});

test('the panel is wired into the app shell and a locked feature opens it', () => {
  const html = read('index.html');
  for (const id of ['supporterSheet', 'supporterPanel', 'supporterKeyForm', 'supporterKey', 'supporterPatreon', 'supporterCheck', 'supporterCancel', 'supporterSignOut', 'supporterJoin', 'supporterDone', 'supporterClose']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /<link rel="stylesheet" href="\/supporter-access\.css" \/>/);
  assert.match(html, /<script src="\/supporter-access\.js"><\/script>/);
  assert.match(html, /id="supporterKey" type="password" autocomplete="off"/, 'keys are not shown or remembered by the browser');
  assert.match(read('app.js'), /res\.status === 403 && data\.code === 'supporter_required'\) void window\.MixSupporter\?\.open\(\)/);
  assert.match(read('supporter-access.css'), /min-height: 44px/, 'controls keep a comfortable touch size');
});
test('free builds do not show a License entry', () => {
  const html = read('index.html'), license = read('app-license.js');
  assert.match(html, /id="settingsLicense"[^>]*\shidden>/);
  assert.match(license, /entry\.hidden = !\(snapshot && view\.enabled\)/);
  const { describe: describeLicense } = require('../public/app-license.js');
  assert.equal(describeLicense({ enabled: false, state: 'preview', owner: true }).enabled, false);
  assert.equal(describeLicense({ enabled: true, state: 'needs_license', owner: true }).enabled, true);
  assert.equal(JSON.parse(read('app-license-config.json')).mode, 'preview', 'the shipped build does not require a license');
});