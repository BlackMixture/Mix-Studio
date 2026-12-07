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
  const masked = legacyRequest('/api/generate', { ...form, maskImageName: 'm.png', maskInfluence: 90, maskExpand: 20, editAspectOverride: true, width: 1344, height: 768 }, { files: [] }, null, {});
  assert.deepEqual([masked.maskImageName, masked.maskExpand, masked.denoise, 'width' in masked], ['m.png', 20, 0.9, false], 'a masked Klein edit keeps its source shape');
  const expanded = legacyRequest('/api/generate', { ...form, editOutpaint: true, editOutpaintPosition: 'center', editOutpaintScale: 100, editOutpaintFeather: 12, prompt: '', width: 1344, height: 768 }, { files: [] }, null, {});
  assert.deepEqual([expanded.engine, expanded.width, expanded.height, expanded.outpaint.preserve, expanded.prompt], ['klein', 1344, 768, true, 'Extend the surrounding scene naturally.'], 'Klein expands the canvas in the built-in engine');
  assert.throws(() => legacyRequest('/api/generate', { ...form, editOutpaint: true, maskImageName: 'm.png' }, { files: [] }, null, {}), /Expand needs one source image and no painted mask/);
  assert.throws(() => legacyRequest('/api/generate', { ...form, editOutpaint: true, refImages: ['a.png', 'b.png'] }, { files: [] }, null, {}), /Expand needs one source image/);
  const backend = read('native-engine/klein_backend.py');
  assert.match(backend, /noise_mask=noise_mask, callback=callback/);
  assert.match(backend, /image = composite_masked\(image, source, edit_mask\)/, 'pixels outside the mask come from the source');
  assert.match(backend, /canvas, canvas_mask = prepare\(params, cancel\)/, 'Expand pads the source onto the new canvas');
  assert.match(backend, /image = composite_masked\(image, canvas, canvas_mask\)/, 'Preserve keeps the source pixels');
  assert.match(read('native-engine/outpaint.py'), /params\["engine"\] in \("qwen", "klein"\)/);
  const app = read('public/app.js');
  assert.match(app, /if \(nativeBackend\(\)\) return state\.view === 'edit' && \['krea2', 'qwen', 'klein9', 'klein4'\]\.includes\(state\.editEngine\);/, 'the mask tools show for Klein');
  assert.match(app, /const activeEngine = !nativeBackend\(\) && state\.view === 'edit' && state\.editOutpaint/, 'no managed LoRA in the built-in engine');
  for (const editEngine of ['krea2ref', 'krea2remix']) {
    const shared = legacyRequest('/api/generate', { ...form, editEngine, steps: 30 }, { files: [] }, null, {});
    assert.equal(shared.steps, 12, 'form steps are brought into the range the workflow supports');
  }
});

test('the model library pairs each Klein model with its encoder', () => {
  const library = read('lib/model-library.js');
  assert.match(library, /'klein9Diffusion', 'klein9TextEncoder', 'klein4Diffusion', 'klein4TextEncoder', 'kleinVae',/);
  assert.match(library, /roles\.push\(kleinModel\[1\] === '9b' \? 'klein9Diffusion' : 'klein4Diffusion'\);/);
  assert.match(library, /roles\.push\(kleinEncoder\[1\] === '8b' \? 'klein9TextEncoder' : 'klein4TextEncoder'\);/);
  assert.match(library, /need\(variant \+ 'Diffusion', 'diffusion'\); need\(variant \+ 'TextEncoder', 'textEncoder'\); need\('kleinVae', 'vae'\);/);
  assert.match(library, /\['klein9', 'klein', \{ variant: 'klein9' \}\], \['klein4', 'klein', \{ variant: 'klein4' \}\]/);
  const adapter = read('public/native-adapter.js');
  assert.match(adapter, /return \{ engine: 'klein', variant: state\.editEngine \};/);
  assert.match(adapter, /choice\.engine === 'klein' \? \(choice\.variant === 'klein4' \? 'klein4' : 'klein9'\) : choice\.identityEdit \? 'krea2-identity' :/, 'readiness follows the models each editor needs');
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
test('the model setup offers downloads for the new editors', () => {
  const { modelSetupRequest } = require('../lib/native-model-setup');
  assert.deepEqual(modelSetupRequest({ engine: 'klein', variant: 'klein4' }), { engine: 'klein', options: { variant: 'klein4' } });
  assert.deepEqual(modelSetupRequest({ engine: 'krea2', identityEdit: true }), { engine: 'krea2', options: { identityEdit: true } });
  assert.throws(() => modelSetupRequest({ engine: 'klein', variant: 'klein12' }), { code: 'model_setup_invalid' });
  const catalog = JSON.parse(read('native-engine/download-catalog.json'));
  const byRole = Object.fromEntries(catalog.assets.map((asset) => [asset.role, asset]));
  for (const role of ['krea2IdentityLora', 'klein9Diffusion', 'klein9TextEncoder', 'klein4Diffusion', 'klein4TextEncoder', 'kleinVae']) {
    assert.ok(byRole[role], role + ' is in the download catalog');
    assert.match(byRole[role].revision, /^[a-f0-9]{40}$/);
  }
  assert.equal(byRole.klein9Diffusion.access, 'gated', 'Klein 9B needs accepted terms and a token');
  assert.equal(byRole.kleinVae.name, 'flux2-vae.safetensors');
  const downloads = read('lib/native-model-downloads.js');
  assert.match(downloads, /return \[variant \+ 'Diffusion', variant \+ 'TextEncoder', 'kleinVae'\];/);
  const access = read('lib/native-model-access.js');
  for (const repo of ['conradlocke/krea2-identity-edit', 'black-forest-labs/FLUX.2-klein-9b-fp8', 'Comfy-Org/flux2-dev']) assert.ok(access.includes(`'${repo}'`), repo);
  const sheet = read('public/native-models.js');
  assert.match(sheet, /klein: \[\['Klein 9B', \{ engine: 'klein', variant: 'klein9' \}\], \['Klein 4B', \{ engine: 'klein', variant: 'klein4' \}\]\],/);
  assert.match(sheet, /\['Krea 2 Edit', \{ engine: 'krea2', identityEdit: true \}\]/);
});
test('the Edit screen keeps the built-in editors selected and Create offers style guidance', () => {
  const app = read('public/app.js');
  assert.match(app, /if \(!\['krea2', 'krea2ref', 'krea2remix', 'klein9', 'klein4', 'qwen', 'qwen21'\]\.includes\(state\.editEngine\)\) switchEditEngine\('krea2'\);/,
    'choosing Klein, Krea 2 Edit or Remix is not reverted to Krea 2');
  assert.doesNotMatch(app, /button\.hidden = button\.dataset\.guideMode === 'style'/, 'the style guide button is no longer hidden in the built-in engine');
  assert.match(app, /if \(nativeBackend\(\) && button\.dataset\.guideMode === 'depth' && !NativeAdapter\.depthAvailable\(lastMeta\?\.native\)\) return;/, 'choosing the style guide is not ignored');
});
test('the camera angle tool rewrites the prompt for Klein in the built-in engine', () => {
  const form = { mode: 'edit', editEngine: 'klein9', refImages: ['a.png'], prompt: '', qwenAngle: { view: 'back', elevation: 'low-angle' }, batch: 1, loras: [] };
  const request = legacyRequest('/api/generate', form, { files: [] }, null, {});
  assert.match(request.prompt, /^Re-render the same subject from a back view, using a low-angle shot\./);
  assert.match(legacyRequest('/api/generate', { ...form, prompt: 'at night' }, { files: [] }, null, {}).prompt, /at night$/);
  assert.throws(() => legacyRequest('/api/generate', { ...form, qwenAngle: { view: 'sideways' } }, { files: [] }, null, {}), /valid camera angle/);
  assert.throws(() => legacyRequest('/api/generate', { ...form, editEngine: 'qwen', prompt: 'x' }, { files: [] }, null, {}), /available with Klein/);
  const app = read('public/app.js');
  assert.match(app, /ANGLE_EDIT_ENGINES\.has\(state\.editEngine\) && \(!nativeBackend\(\) \|\| state\.editEngine !== 'qwen'\)/);
});
test('sequential edits chain on the built-in engine, one step at a time', () => {
  const server = read('server.js');
  assert.match(server, /const editSequence = route === '\/api\/generate' && body\.mode === 'edit' \? normalizeEditSequence\(body\.editSequence, body\.editEngine\) : null;/);
  assert.match(server, /if \(editSequence\) body\.prompt = editSequence\.prompts\[editSequence\.index\];/);
  assert.match(server, /if \(event === 'jobDone' && context\?\.editSequence && context\.editSequence\.index < context\.editSequence\.prompts\.length - 1\) \{/);
  assert.match(server, /refImages\[0\] = nativeUiCompat\.galleryInputName\(produced\.id\);/, 'the next step edits the image the last step produced');
  assert.match(server, /editSequence: \{ id: sequence\.id, prompts: sequence\.prompts, index: sequence\.index \+ 1 \} \}\)/);
  assert.doesNotMatch(read('public/native-adapter.js'), /state\.editSequential = false;/, 'the sequence toggle is no longer switched off in the built-in engine');
});

test('camera move chips survive in the built-in Studio and the custom clip is hidden', () => {
  assert.doesNotMatch(read('public/native-adapter.js'), /state\.videoCameraMotions = \[\]/);
  assert.match(read('public/native-adapter.js'), /state\.videoCameraGuide = null;/);
  assert.match(read('public/app.js'), /if \(customSection\) customSection\.hidden = nativeBackend\(\);/);
});

test('the camera angle tool can be used from the Edit screen in the built-in engine', () => {
  const form = { mode: 'edit', editEngine: 'klein9', refImages: ['a.png'], prompt: 'Keep the scene', batch: 1, loras: [], qwenAngle: { view: 'front-left' }, angleGroupId: null };
  const request = legacyRequest('/api/generate', form, { files: [] }, null, {});
  assert.equal(request.engine, 'klein');
  assert.match(request.prompt, /front-left/);
  assert.equal(legacyRequest('/api/generate', { ...form, angleGroupId: 'abcd1234efgh' }, { files: [] }, null, {}).engine, 'klein');
  assert.match(read('public/native-adapter.js'), /if \(!\(state\.view === 'edit' && \['klein9', 'klein4'\]\.includes\(state\.editEngine\)\)\) state\.qwenAnglesMode = false;/);
});
