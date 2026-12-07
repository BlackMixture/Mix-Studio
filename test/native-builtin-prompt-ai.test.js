'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createNativePromptAi, providerStatus } = require('../lib/native-prompt-ai');
const { smartPlanRequest } = require('../lib/native-smart-planner');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');

test('the built-in encoder covers the prompt assistant, image descriptions, Auto Motion and Enhance', () => {
  const off = providerStatus({ provider: 'local' });
  assert.deepEqual([off.configured, off.revise, off.describe, off.builtIn], [false, false, false, false]);
  const on = providerStatus({ provider: 'local' }, true);
  assert.deepEqual([on.configured, on.revise, on.describe, on.builtIn, on.enhance, on.autoMotion], [false, true, true, true, true, true],
    'the built-in encoder covers every prompt feature');
  const external = providerStatus({ provider: 'openai', model: 'gpt', apiKey: 'k', label: 'OpenAI' }, true);
  assert.deepEqual([external.configured, external.builtIn, external.revise], [true, false, true], 'a chosen external provider is used instead');
});

test('prompt requests go to the built-in encoder when no external provider is chosen', async () => {
  const calls = [];
  const ai = createNativePromptAi({
    getProvider: () => ({ provider: 'local', label: 'Local' }), resolveInput: async () => { throw new Error('images are not loaded for the built-in encoder'); },
    request: async () => { throw new Error('the external provider must not be called'); },
    localAvailable: () => true,
    localRequest: async (request) => { calls.push(request); return 'A robot by a lake on a rainy neon night.'; },
  });
  assert.equal(ai.status().builtIn, true);
  const revised = await ai.run('revise', { engine: 'krea2', prompt: 'A robot by a lake.', changeRequest: 'Make it a rainy night.' }, { profileId: 'p1' });
  assert.equal(revised.prompt, 'A robot by a lake on a rainy neon night.');
  assert.equal(revised.model, 'Krea 2 text encoder');
  const described = await ai.run('image', { engine: 'krea2', refImages: ['photo.png'] }, { profileId: 'p1' });
  assert.equal(described.prompt, 'A robot by a lake on a rainy neon night.');
  assert.deepEqual(calls[1].imageNames, ['photo.png']);
  assert.equal(calls[1].profileId, 'p1');
  assert.ok(calls.every((call) => typeof call.instruction === 'string' && call.instruction && call.maxTokens > 0));
  const enhancedVideo = await ai.run('enhance', { engine: 'ltx25', prompt: 'a fox runs' }, { profileId: 'p1' });
  assert.equal(enhancedVideo.model, 'Krea 2 text encoder', 'Enhance uses the built-in encoder');
  await assert.rejects(ai.run('enhance', { engine: 'klein', prompt: 'x' }, { profileId: 'p1' }), /supported native image or video engine/);
  const unavailable = createNativePromptAi({ getProvider: () => ({ provider: 'local' }), resolveInput: async () => '', localAvailable: () => false, localRequest: async () => 'x' });
  await assert.rejects(unavailable.run('revise', { engine: 'krea2', prompt: 'a', changeRequest: 'b' }, { profileId: 'p1' }), { code: 'native_prompt_setup' });
});

test('text requests share the planner job without the plan scaffolding', () => {
  assert.equal(smartPlanRequest({ instruction: 'a', request: 'b', mode: 'text' }).mode, 'text');
  assert.equal(smartPlanRequest({ instruction: 'a', request: 'b' }).mode, 'plan');
  assert.equal(smartPlanRequest({ instruction: 'a', request: 'b', mode: 'text', imageNames: ['1.png', '2.png', '3.png'] }).imageNames.length, 3);
  assert.throws(() => smartPlanRequest({ instruction: 'a', request: 'b', mode: 'plan', imageNames: ['1.png', '2.png', '3.png'] }), { code: 'smart_plan_invalid' });
  assert.throws(() => smartPlanRequest({ instruction: 'a', request: 'b', mode: 'chat' }), { code: 'smart_plan_invalid' });
  const backend = read('native-engine/smart_plan_backend.py');
  assert.match(backend, /\(PLAN_PREFILL if params\["mode"\] == "plan" else ""\)/);
  assert.match(backend, /if text and params\["mode"\] == "plan" and not text\.lstrip\(\)\.startswith\("\{"\):/);
  const server = read('server.js');
  assert.match(server, /localAvailable: \(\) => !!modelLibrary\.snapshot\(\)\.selections\?\.krea2TextEncoder,/);
  assert.match(server, /imageNames: \(imageNames \|\| \[\]\)\.slice\(0, 8\), mode: 'text',/);
  const app = read('public/app.js');
  assert.match(app, /\$\('#createImageToPrompt'\)\.hidden = !NativeAdapter\.promptAvailable\(lastMeta\?\.native, 'describe'\);/);
  assert.match(read('public/native-adapter.js'), /if \(ai\?\.builtIn === true && \['revise', 'describe', 'autoMotion', 'enhance'\]\.includes\(feature\)\) return ai\[feature\] === true;/);
  const { generationRequest } = require('../lib/native-studio');
  const video = { engine: 'ltx25', prompt: '', refImages: ['first.png'], autoMotionPrompt: true, width: 1280, height: 768 };
  assert.throws(() => generationRequest(video), { code: 'native_prompt_setup' });
  assert.equal(generationRequest(video, { localPromptAi: true }).autoMotionPrompt, true, 'Auto Motion can use the built-in encoder');
  const enhanced = { engine: 'ltx25', prompt: 'x', enhance: true, width: 1280, height: 768 };
  assert.throws(() => generationRequest(enhanced), /Enhance/);
  assert.equal(generationRequest(enhanced, { localPromptAi: true }).enhance, true, 'Enhance can use the built-in encoder for video');
  const adapter = read('public/native-adapter.js');
  assert.match(adapter, /if \(state\.builtInEnhanceView !== slowEnhance\) \{ state\.enhance = false; state\.builtInEnhanceView = slowEnhance; \}/, 'built-in Enhance starts off for video and edits');
  assert.match(read('public/app.js'), /\$\('#animEnhance'\)\.classList\.remove\('active'\); \$\('#animEnhance'\)\.dataset\.builtInOff = '1';/);
  const studio = read('lib/native-studio.js');
  assert.match(studio, /return localPromptAi === true && \(params\.autoMotionPrompt === true \|\| !\(params\.engine === 'krea2' && !params\.refImages\?\.length\)\);/, 'Krea 2 text-to-image keeps its in-worker Enhance');
});