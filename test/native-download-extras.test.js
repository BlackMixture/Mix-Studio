'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('a neural upscaler can be downloaded from the pinned catalog', () => {
  const catalog = JSON.parse(read('native-engine/download-catalog.json'));
  const asset = catalog.assets.find((entry) => entry.role === 'upscaleModel');
  assert.equal(asset.repo, 'Comfy-Org/Real-ESRGAN_repackaged');
  assert.match(asset.name, /\.safetensors$/);
  assert.match(asset.sha256, /^[a-f0-9]{64}$/);
  assert.match(read('lib/native-model-access.js'), /'Comfy-Org\/Real-ESRGAN_repackaged'/);
  assert.ok(catalog.assets.every((entry) => entry.name.endsWith('.safetensors')), 'downloads stay safetensors only');
});

test('Smart Select has its own model setup and reuses the SAM 3.1 Multiplex download', () => {
  const { modelSetupRequest } = require('../lib/native-model-setup');
  assert.deepEqual(modelSetupRequest({ engine: 'smart_mask' }), { engine: 'smart_mask', options: {} });
  const downloads = read('lib/native-model-downloads.js');
  assert.match(downloads, /if \(engine === 'smart_mask'\) return \['smartMaskSam'\];/);
  assert.match(downloads, /role === 'smartMaskSam' && assets\.has\('scailSam'\) \? \{ \.\.\.assets\.get\('scailSam'\), role \}/);
  const ui = read('public/native-models.js');
  assert.match(ui, /smartMask: \[\['Smart Select', \{ engine: 'smart_mask' \}\]\]/);
  assert.match(ui, /options\?\.engine === 'smart_mask' \? 'smartMask'/);
});