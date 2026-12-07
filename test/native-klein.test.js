'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generationRequest } = require('../lib/native-studio');
const { legacyRequest } = require('../lib/native-ui-compat');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

test('Klein edit requests use four steps without CFG and follow the first reference', () => {
  const request = generationRequest({ engine: 'klein', prompt: 'Make it snow', refImages: ['a.png', 'b.png', 'c.png'] });
  assert.deepEqual([request.engine, request.variant, request.steps, request.cfg, request.refImages.length], ['klein', 'klein9', 4, 1, 3]);
  assert.equal('width' in request, false);
  assert.equal(generationRequest({ engine: 'klein', variant: 'klein4', prompt: 'x', refImages: ['a.png'], width: 1024, height: 768 }).variant, 'klein4');
  const base = { engine: 'klein', prompt: 'x', refImages: ['a.png'] };
  assert.throws(() => generationRequest({ ...base, refImages: [] }), /one to three images/);
  assert.throws(() => generationRequest({ ...base, refImages: ['1.png', '2.png', '3.png', '4.png'] }), /up to 3/);
  assert.throws(() => generationRequest({ ...base, variant: 'klein12' }), /9B or Klein 4B/);
  assert.throws(() => generationRequest({ ...base, steps: 20 }), /four steps/);
  assert.throws(() => generationRequest({ ...base, negativePrompt: 'blurry' }), /as written/);
  assert.throws(() => generationRequest({ ...base, width: 1024 }), /both output width and height/);
});

test('the Studio form maps both Klein models onto the built-in engine and tolerates shared form values', () => {
  const form = { mode: 'edit', editEngine: 'klein9', refImages: ['a.png'], prompt: 'Make it sunset', negativePrompt: 'blurry', composite: true,
    steps: 12, cfg: 1, denoise: 0.8, width: 1024, height: 1024, editAspectOverride: false, batch: 1, loras: [] };
  const request = legacyRequest('/api/generate', form, { files: [] }, null, {});
  assert.deepEqual([request.engine, request.variant, request.steps], ['klein', 'klein9', 4]);
  assert.equal('width' in request, false, 'the output follows the reference unless the aspect override is on');
  assert.equal(legacyRequest('/api/generate', { ...form, editEngine: 'klein4' }, { files: [] }, null, {}).variant, 'klein4');
  const sized = legacyRequest('/api/generate', { ...form, editAspectOverride: true, width: 1344, height: 768 }, { files: [] }, null, {});
  assert.deepEqual([sized.width, sized.height], [1344, 768]);
  assert.throws(() => legacyRequest('/api/generate', { ...form, maskImageName: 'm.png' }, { files: [] }, null, {}), /whole image/);
  for (const editEngine of ['krea2ref', 'krea2remix']) {
    const shared = legacyRequest('/api/generate', { ...form, editEngine, steps: 30 }, { files: [] }, null, {});
    assert.equal(shared.steps, 12, 'form steps are brought into the range the workflow supports');
  }
});

test('the model library pairs each Klein model with its encoder', () => {
  const library = read('lib/model-library.js');
  assert.match(library, /'kleinDiffusion', 'kleinTextEncoder', 'kleinVae',/);
  assert.match(library, /roles\.push\('kleinDiffusion'\);/);
  assert.match(library, /const variant = opts\.variant === 'klein4' \? \[\/4b\/i, \/4b\/i\] : \[\/9b\/i, \/8b\/i\];/);
  const compat = read('lib/native-ui-compat.js');
  assert.match(compat, /features\['edit\.klein9'\] = kleinFile\('kleinDiffusion', \/9b\/i\) && kleinFile\('kleinTextEncoder', \/8b\/i\) && kleinFile\('kleinVae', \/\.\/\);/);
  assert.match(read('public/native-adapter.js'), /if \(key === 'edit\.klein9' \|\| key === 'edit\.klein4'\) \{/);
});

test('the worker runs Klein from safetensors on the FLUX.2 schedule', () => {
  const backend = fs.readFileSync(path.join(root, 'native-engine/klein_backend.py'), 'utf8');
  assert.doesNotMatch(backend, /\r/);
  assert.match(backend, /clip_type=comfy\.sd\.CLIPType\.FLUX2/);
  assert.match(backend, /conditioning_set_values\(positive, \{"reference_latents": \[latent\]\}, append=True\)/);
  assert.match(backend, /def flux2_sigmas\(steps, width, height\):/);
  assert.match(backend, /comfy\.sample\.sample_custom\(model, noise, 1\.0, comfy\.samplers\.sampler_object\("euler"\), sigmas,/);
  const worker = read('native-engine/worker.py');
  assert.match(worker, /"klein": "klein_backend"/);
  assert.match(worker, /"klein": \("klein_backend", "KleinBackend"\)/);
});
test('camera moves are written into the prompt for the built-in video engines that follow them', () => {
  const base = { prompt: 'A boat sails', cameraMotions: ['dolly-in'], seconds: 5, width: 768, height: 768 };
  for (const engine of ['wan', 'ltx25', 'eros']) {
    const request = legacyRequest('/api/animate', { ...base, engine, ...(engine === 'wan' ? {} : { width: 1280, height: 768 }), ...(engine === 'eros' ? { imageName: 'first.png' } : {}) }, { files: [] }, null, {});
    assert.match(request.prompt, /^A boat sails\. Camera motion: dolly forward toward the subject\.$/, engine);
  }
  const h3 = legacyRequest('/api/animate', { ...base, engine: 'h3' }, { files: [] }, null, {});
  assert.equal(h3.prompt, 'A boat sails', 'H3 takes motion from its references, so the chips are ignored');
});