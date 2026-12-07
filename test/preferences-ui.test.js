'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('Preferences exposes profile defaults and contextual suggestions', () => {
  assert.match(html, /class="app-drawer-label">Preferences<\/span>/);
  assert.match(html, /class="settings-title-copy">Preferences/);
  assert.match(html, /data-settings-tab="defaults"/);
  assert.match(html, /data-settings-tab="suggestions"/);
  assert.match(html, /id="defaultSeedMode"/);
  assert.match(html, /id="defaultCreateCfg"/);
  assert.match(html, /id="defaultEditDenoise"/);
  assert.match(html, /id="defaultKrea2EditSteps"[^>]*min="8"[^>]*max="12"/);
  assert.match(html, /id="defaultKrea2EditCfg"[^>]*min="1"[^>]*max="5"/);
  assert.match(html, /id="defaultVideoMotion"/);
  assert.match(html, /id="defaultVideoDuration"[^>]*step="0\.1"/);
  assert.match(html, /id="assetPickerRecentLimit"[^>]*min="5"[^>]*max="20"[^>]*value="10"/);
  assert.match(html, /id="contextPreferenceList"/);
});

test('contextual suggestion cards stay within the mobile settings pane', () => {
  assert.match(css, /\.settings-content \{[\s\S]*?overflow-x: hidden;/);
  assert.match(css, /\.context-preference-card \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;[\s\S]*?overflow: hidden;/);
  assert.match(css, /\.context-preference-card input \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;/);
  assert.match(css, /\.context-preference-title strong \{[\s\S]*?text-overflow: ellipsis;/);
});

test('profile preferences save separately from machine model settings', () => {
  assert.match(server, /route === '\/api\/preferences'/);
  assert.match(server, /db\.userPreferences/);
  assert.match(server, /mergeContextOverrides\(learned/);
  assert.match(server, /assetPicker: normalizeAssetPickerPreferences/);
  assert.match(app, /rememberRecentlyUsedAssets\(chosen\)/);
  assert.match(app, /async function loadUserPreferences\(options = \{\}\)/);
  assert.match(app, /async function saveUserPreferences\(options = \{\}\)/);
  assert.match(app, /await saveUserPreferences\(\{ refreshContext: false \}\)/);
});

test('saved defaults are applied to image, edit, and video controls', () => {
  assert.match(app, /function applyGenerationDefaults\(\)/);
  assert.match(app, /function defaultGenerationTuning\(mode\)/);
  assert.match(app, /function restoreGenerationTuning\(mode/);
  assert.match(app, /#stepsInput'\)\.value = tuning\.steps/);
  assert.match(app, /#seedInput'\)\.value = tuning\.seed/);
  assert.match(app, /#vidDur'\)\.value = d\.video\.duration/);
  assert.match(app, /#vidFree'\)\.value = d\.video\.motionFreedom/);
  assert.match(app, /function applyKrea2IdentityEditSamplingPreset\(\)/);
  assert.match(app, /krea2Edit: \{ steps: Number\(\$\('#defaultKrea2EditSteps'\)\.value\), cfg: Number\(\$\('#defaultKrea2EditCfg'\)\.value\) \}/);
});

test('image sampling values persist by mode and expose quick default controls', () => {
  assert.match(html, /id="advDefaultsBtn"/);
  assert.match(html, /id="advDefaultsSettingsBtn"[^>]+aria-label="Configure generation defaults"/);
  assert.match(html, /class="adv-defaults-actions"[^>]+role="group"/);
  assert.match(html, /Double-tap any value to reset it/);
  assert.match(app, /generationTuning: \{ create: null, edit: null, video: null \}/);
  assert.match(app, /generationTuning: state\.generationTuning/);
  assert.match(app, /function captureGenerationTuning/);
  assert.match(app, /function resetGenerationControl/);
  assert.match(app, /function applyCurrentGenerationDefaults\(\)/);
  assert.match(app, /state\.generationTuning\[mode\] = defaultGenerationTuning\(mode\)/);
  assert.match(app, /#advDefaultsBtn'\)\.addEventListener\('click', applyCurrentGenerationDefaults\)/);
  assert.match(app, /#advDefaultsSettingsBtn'\)\.addEventListener\('click',[\s\S]*?setSettingsTab\('defaults'\)/);
  assert.match(app, /control\.addEventListener\('dblclick'/);
  assert.match(css, /\.adv-defaults-actions \{[\s\S]*?display: inline-flex;/);
  assert.match(css, /#advDefaultsSettingsBtn \{[\s\S]*?width: 32px;/);
  assert.match(app, /turboPanel\.after\(control\)/);
});
