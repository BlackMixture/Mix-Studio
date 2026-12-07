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
  assert.match(backend, /def validate_identity_edit\(params\):/);
  assert.match(backend, /if params\.get\("identityEdit"\):\n        return validate_identity_edit\(params\)/);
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