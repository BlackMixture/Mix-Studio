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

test('the Krea 2 depth guide models can be downloaded', () => {
  const catalog = JSON.parse(read('native-engine/download-catalog.json'));
  const model = catalog.assets.find((entry) => entry.role === 'krea2DepthModel');
  const lora = catalog.assets.find((entry) => entry.role === 'krea2DepthLora');
  assert.deepEqual([model.repo, model.file, model.name, model.renamed], ['depth-anything/DA3-LARGE-1.1', 'model.safetensors', 'da3_large.safetensors', true]);
  assert.deepEqual([lora.repo, lora.name], ['Patil/Krea-2-depth-controlnet', 'depth-control-lora.safetensors']);
  assert.ok(catalog.assets.every((entry) => entry.renamed === true || entry.file.split('/').pop() === entry.name), 'only a marked asset is saved under another name');
  const { modelSetupRequest } = require('../lib/native-model-setup');
  assert.deepEqual(modelSetupRequest({ engine: 'krea2', turbo: true, imageGuideMode: 'depth' }), { engine: 'krea2', options: { turbo: true, imageGuideMode: 'depth' } });
  assert.throws(() => modelSetupRequest({ engine: 'krea2', imageGuideMode: 'style' }), { code: 'model_setup_invalid' });
  assert.match(read('lib/native-model-downloads.js'), /opts\.imageGuideMode === 'depth' \? \['krea2DepthModel', 'krea2DepthLora'\] : \[\]/);
});

test('the LTX Face ID models can be downloaded', () => {
  const catalog = JSON.parse(read('native-engine/download-catalog.json'));
  const roles = ['ltxFaceIdCheckpoint', 'ltxFaceIdTextEncoder', 'ltxFaceIdDistilledLora', 'ltxFaceIdLora', 'ltxFaceIdGemmaLora'];
  const { classifyModel } = require('../lib/model-library');
  for (const role of roles) {
    const asset = catalog.assets.find((entry) => entry.role === role);
    assert.ok(asset, role);
    assert.match(asset.revision, /^[a-f0-9]{40}$/);
  }
  const { modelSetupRequest } = require('../lib/native-model-setup');
  assert.deepEqual(modelSetupRequest({ engine: 'ltx_faceid' }), { engine: 'ltx_faceid', options: {} });
  assert.match(read('lib/native-model-downloads.js'), /if \(engine === 'ltx_faceid'\) return \['ltxFaceIdCheckpoint', 'ltxFaceIdTextEncoder', 'ltxFaceIdDistilledLora', 'ltxFaceIdLora', 'ltxFaceIdGemmaLora'\];/);
  assert.equal(typeof classifyModel, 'function');
  assert.doesNotMatch(read('public/native-models.js'), /existing Face ID/);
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