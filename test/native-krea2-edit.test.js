'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generationRequest } = require('../lib/native-studio');
const { legacyRequest } = require('../lib/native-ui-compat');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

test('Krea 2 Edit requests keep one or two references and generate from noise', () => {
  const request = generationRequest({ engine: 'krea2', identityEdit: true, prompt: 'The same robot in a garden', refImages: ['a.png', 'b.png'], seed: 5 });
  assert.equal(request.identityEdit, true);
  assert.equal(request.refBoost, 4);
  assert.equal(request.steps, 10);
  assert.equal(request.cfg, 1);
  assert.equal(request.denoise, 1);
  assert.equal(request.turbo, true);
  assert.deepEqual(request.refImages, ['a.png', 'b.png']);
  assert.equal('width' in request, false, 'the output takes the shape of the first reference unless a size is chosen');
  const sized = generationRequest({ engine: 'krea2', identityEdit: true, prompt: 'x', refImages: ['a.png'], width: 1344, height: 768, refBoost: 7, steps: 12 });
  assert.deepEqual([sized.width, sized.height, sized.refBoost, sized.steps], [1344, 768, 7, 12]);
});

test('Krea 2 Edit rejects settings it cannot honour', () => {
  const base = { engine: 'krea2', identityEdit: true, prompt: 'x', refImages: ['a.png'] };
  assert.throws(() => generationRequest({ ...base, refImages: [] }), /one or two reference images/);
  assert.throws(() => generationRequest({ ...base, refImages: ['a.png', 'b.png', 'c.png'] }), /up to 2/);
  assert.throws(() => generationRequest({ ...base, maskImageName: 'm.png' }), /cannot be combined/);
  assert.throws(() => generationRequest({ ...base, negativePrompt: 'blurry' }), /cannot be combined/);
  assert.throws(() => generationRequest({ ...base, width: 1024 }), /both output width and height/);
  assert.throws(() => generationRequest({ ...base, denoise: 0.5 }), /denoise 1/);
  assert.throws(() => generationRequest({ ...base, steps: 30 }));
  assert.throws(() => generationRequest({ engine: 'krea2', prompt: 'x', refBoost: 4 }), /applies to Krea 2 Edit/);
  assert.throws(() => generationRequest({ engine: 'krea2', prompt: 'x', refImages: ['a.png', 'b.png'] }), /up to 1/, 'plain Krea 2 still takes one source image');
});

test('the Studio form maps Krea 2 Edit onto the built-in engine', () => {
  const library = { files: [] };
  const request = legacyRequest('/api/generate', { mode: 'edit', editEngine: 'krea2ref', refImages: ['a.png'], prompt: 'Same subject, new place',
    krea2RefBoost: 6, width: 1024, height: 1024, batch: 1, loras: [] }, library, null, {});
  assert.equal(request.engine, 'krea2');
  assert.equal(request.identityEdit, true);
  assert.equal(request.refBoost, 6);
  assert.equal('width' in request, false, 'the form size is ignored unless the aspect override is on');
  const override = legacyRequest('/api/generate', { mode: 'edit', editEngine: 'krea2ref', refImages: ['a.png', 'b.png'], prompt: 'x',
    editAspectOverride: true, width: 1344, height: 768, batch: 1, loras: [] }, library, null, {});
  assert.deepEqual([override.width, override.height, override.refImages.length], [1344, 768, 2]);
  assert.throws(() => legacyRequest('/api/generate', { mode: 'edit', editEngine: 'krea2ref', refImages: ['a.png'], prompt: 'x', maskImageName: 'm.png' }, library, null, {}), /whole image/);
  assert.throws(() => legacyRequest('/api/generate', { mode: 'edit', editEngine: 'krea2ref', refImages: ['a.png'], prompt: 'x', editOutpaint: true }, library, null, {}), /Choose Krea 2 to expand/);
});

test('Krea 2 Edit is offered only when the Identity Edit LoRA is in the model library', () => {
  const library = read('lib/model-library.js');
  assert.match(library, /'krea2DepthLora', 'krea2IdentityLora',/);
  assert.match(library, /\/\^krea\[_-\]\?2\[_-\]identity\[_-\]edit\/\.test\(lower\)\) roles\.push\('krea2IdentityLora'\)/);
  assert.match(library, /if \(opts\.identityEdit\) need\('krea2IdentityLora', 'identityLora'\);/);
  assert.match(read('lib/native-ui-compat.js'), /features\['edit\.krea2ref'\] = \(library\?\.files \|\| \[\]\)\.some\(\(file\) => file\.roles\.includes\('krea2IdentityLora'\)\);/);
  assert.match(read('public/native-adapter.js'), /if \(key === 'edit\.krea2ref'\) return snapshot\?\.library\?\.files\?\.some\(\(file\) => file\.roles\?\.includes\('krea2IdentityLora'\)\) === true;/);
});

test('the engine runs Krea 2 Edit with the vendored nodes and credits them', () => {
  const backend = read('native-engine/krea2_backend.py');
  assert.match(backend, /def validate_identity_edit\(params, remix=False\):/);
  assert.match(backend, /if params\.get\("identityEdit"\):\n        return validate_identity_edit\(params\)\n/);
  assert.match(backend, /from krea2edit_nodes import Krea2EditGroundedEncode, Krea2EditModelPatch/);
  assert.match(backend, /"euler", "simple", positive, negative, latent/);
  assert.match(backend, /fit_mode="fit"/);
  const nodes = fs.readFileSync(path.join(root, 'native-engine/krea2edit_nodes.py'), 'utf8');
  assert.match(nodes, /^# Vendored from https:\/\/github\.com\/lbouaraba\/comfyui-krea2edit \(v1\.2\.2, commit 7e68e90\), Apache License 2\.0\./);
  assert.doesNotMatch(nodes, /\r/);
  assert.match(nodes, /class Krea2EditModelPatch:/);
  assert.match(fs.readFileSync(path.join(root, 'third-party/krea2edit/LICENSE'), 'utf8'), /Apache License/);
  assert.match(read('third-party/krea2edit/NOTICE.md'), /lbouaraba\/comfyui-krea2edit/);
});
test('Krea 2 Remix takes up to four references, samples without CFG and needs no extra model', () => {
  const request = generationRequest({ engine: 'krea2', remix: true, prompt: 'Blend these into one poster', refImages: ['a.png', 'b.png', 'c.png', 'd.png'] });
  assert.deepEqual([request.remix, request.steps, request.cfg, request.denoise, request.refImages.length], [true, 8, 1, 1, 4]);
  assert.equal('width' in request, false);
  const base = { engine: 'krea2', remix: true, prompt: 'x', refImages: ['a.png'] };
  assert.throws(() => generationRequest({ ...base, refImages: ['1.png', '2.png', '3.png', '4.png', '5.png'] }), /up to 4/);
  assert.throws(() => generationRequest({ ...base, cfg: 3 }), /without CFG/);
  assert.throws(() => generationRequest({ ...base, maskImageName: 'm.png' }), /cannot be combined/);
  assert.throws(() => generationRequest({ ...base, refBoost: 4 }), /applies to Krea 2 Edit/);
  const mapped = legacyRequest('/api/generate', { mode: 'edit', editEngine: 'krea2remix', refImages: ['a.png', 'b.png'], prompt: 'x', batch: 1, loras: [] }, { files: [] }, null, {});
  assert.deepEqual([mapped.engine, mapped.remix, mapped.refImages.length], ['krea2', true, 2]);
  assert.throws(() => legacyRequest('/api/generate', { mode: 'edit', editEngine: 'krea2remix', refImages: ['a.png'], prompt: 'x', editOutpaint: true }, { files: [] }, null, {}), /whole image/);
  const backend = read('native-engine/krea2_backend.py');
  assert.match(backend, /from krea2_rebalance\.krea2 import Krea2EditRebalance/);
  assert.match(backend, /refocus_strength=0\.8, guidance_strength=0\.5/);
  assert.match(backend, /if params\.get\("identityEdit"\) and params\.get\("remix"\):/);
  for (const file of ['conditioning_rebalance.py', 'krea2.py']) {
    const source = fs.readFileSync(path.join(root, 'native-engine/krea2_rebalance', file), 'utf8');
    assert.match(source, /^# Vendored from https:\/\/github\.com\/nova452\/ComfyUI-Conditioning-Rebalance \(commit e0a9bf0\), Apache License 2\.0\./);
    assert.doesNotMatch(source, /\r/);
  }
  assert.match(fs.readFileSync(path.join(root, 'third-party/conditioning-rebalance/LICENSE'), 'utf8'), /Apache License/);
  assert.match(read('lib/native-ui-compat.js'), /'edit\.krea2remix': true/);
  assert.match(read('public/native-adapter.js'), /'edit\.krea2', 'edit\.krea2remix', 'edit\.qwen'/);
});
test('Krea 2 style guidance generates from noise with one style image', () => {
  const request = generationRequest({ engine: 'krea2', prompt: 'A lighthouse at dawn', refImages: ['style.png'], imageGuideMode: 'style', styleStrength: 1.4, width: 1344, height: 768 });
  assert.deepEqual([request.imageGuideMode, request.styleStrength, request.denoise], ['style', 1.4, 1]);
  const base = { engine: 'krea2', prompt: 'x', refImages: ['style.png'], imageGuideMode: 'style' };
  assert.equal(generationRequest(base).styleStrength, 1);
  assert.throws(() => generationRequest({ ...base, refImages: [] }), /one style image/);
  assert.throws(() => generationRequest({ ...base, denoise: 0.5 }), /denoise 1/);
  assert.throws(() => generationRequest({ engine: 'krea2', prompt: 'x', styleStrength: 1 }), /requires style guidance/);
  const mapped = legacyRequest('/api/generate', { mode: 't2i', imageEngine: 'krea2', prompt: 'x', imageName: 'style.png', imageGuideMode: 'style', styleStrength: 0.8,
    width: 1024, height: 1024, steps: 8, cfg: 1, batch: 1, denoise: 0.6, loras: [] }, { files: [] }, null, {});
  assert.deepEqual([mapped.engine, mapped.imageGuideMode, mapped.styleStrength, mapped.denoise, mapped.refImages.length], ['krea2', 'style', 0.8, 1, 1]);
  assert.throws(() => legacyRequest('/api/generate', { mode: 'edit', editEngine: 'krea2', refImages: ['a.png'], prompt: 'x', imageGuideMode: 'style' }, { files: [] }, null, {}), /available in Create/);
  const backend = read('native-engine/krea2_backend.py');
  assert.match(backend, /from krea2_style_nodes import Krea2StyleReference, Krea2StyleTransfer/);
  assert.match(backend, /sampler_name, scheduler = "euler_ancestral", "simple"/);
  assert.match(backend, /"flowturbo_pc", 0\.5, 2\.5, 1\.04, 0\.0, 1\.0, 1\.1, 0\.85, "7-27"/);
  const nodes = fs.readFileSync(path.join(root, 'native-engine/krea2_style_nodes.py'), 'utf8');
  assert.match(nodes, /^# Vendored from https:\/\/github\.com\/jieg9341-lab\/ComfyUI-Krea2-StyleTransfer \(v1\.0\.2, commit 20c0c44\), MIT License\./);
  assert.match(nodes, /transformer_options=transformer_options, \*\*kwargs\)/, 'the block patch passes on keywords newer cores send');
  assert.doesNotMatch(nodes, /\r/);
  assert.match(fs.readFileSync(path.join(root, 'third-party/krea2-style-transfer/LICENSE'), 'utf8'), /MIT License/);
  assert.match(read('public/native-adapter.js'), /if \(!\['depth', 'style'\]\.includes\(state\.createGuideMode\)\) state\.createGuideMode = 'image';/);
});