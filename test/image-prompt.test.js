'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  IMAGE_RECREATION_INSTRUCTION,
  IMAGE_PROMPT_REVISION_INSTRUCTION,
  imagePromptRevisionParts,
} = require('../lib/image-prompt');

const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

test('image recreation instruction asks for faithful text-to-image detail', () => {
  assert.match(IMAGE_RECREATION_INSTRUCTION, /text-to-image/i);
  assert.match(IMAGE_RECREATION_INSTRUCTION, /faithful/i);
  assert.match(IMAGE_RECREATION_INSTRUCTION, /composition/i);
  assert.match(IMAGE_RECREATION_INSTRUCTION, /100-160 words/i);
  assert.doesNotMatch(IMAGE_RECREATION_INSTRUCTION, /extremely detailed/i);
  assert.match(IMAGE_RECREATION_INSTRUCTION, /single paragraph/i);
});

test('server exposes an image-to-prompt endpoint', () => {
  assert.match(serverJs, /\/api\/imageprompt/);
  assert.match(serverJs, /suggestImagePrompt/);
  assert.match(serverJs, /textGenInputs\(seed, 384\)/);
});

test('prompt revision rewrites one coherent prompt and reconciles dependent details', () => {
  assert.match(IMAGE_PROMPT_REVISION_INSTRUCTION, /change request as authoritative/i);
  assert.match(IMAGE_PROMPT_REVISION_INSTRUCTION, /Reconcile dependent details/i);
  assert.match(IMAGE_PROMPT_REVISION_INSTRUCTION, /Preserve every useful detail/i);
  assert.match(IMAGE_PROMPT_REVISION_INSTRUCTION, /80-160 words/i);
  assert.match(IMAGE_PROMPT_REVISION_INSTRUCTION, /never append/i);
  const parts = imagePromptRevisionParts(
    'A woman in a crimson gown beneath theater lights.',
    'Change the character to a man in a navy suit.',
    { hasImage: true },
  );
  assert.match(parts.instruction, /source image is attached/i);
  assert.match(parts.userInput, /<current_prompt>[\s\S]*crimson gown[\s\S]*<\/current_prompt>/);
  assert.match(parts.userInput, /<change_request>[\s\S]*navy suit[\s\S]*<\/change_request>/);
});

test('local prompt assistant exposes iterative revision with optional source context', () => {
  assert.match(serverJs, /route === '\/api\/prompt\/revise'/);
  assert.match(serverJs, /reviseImagePrompt\(/);
  assert.match(serverJs, /imagePromptRevisionParts\(currentPrompt, changeRequest/);
  assert.match(serverJs, /parts\.userInput \+= ENHANCE_TAIL/);
  assert.match(indexHtml, /id="promptAssistantBtn"/);
  assert.match(indexHtml, /id="promptAssistantSheet"/);
  assert.match(indexHtml, /data-prompt-revision="Change the main subject to /);
  assert.match(indexHtml, /id="promptAssistantSourceToggle"/);
  assert.match(indexHtml, /id="promptAssistantUndo"/);
  assert.match(indexHtml, /id="promptAssistantProgress"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(appJs, /api\('\/api\/prompt\/revise'/);
  assert.match(appJs, /currentPrompt: before,[\s\S]*changeRequest,[\s\S]*imageName:/);
  assert.match(appJs, /const requestId = newPromptAssistantRequestId\(\)/);
  assert.match(appJs, /fetch\('\/api\/prompt\/revise\/cancel'/);
  assert.match(appJs, /\/api\/prompt\/revise\/status\?requestId=/);
  assert.match(appJs, /signal: requestController\.signal/);
  assert.match(appJs, /function renderPromptAssistantProgress\(overrides = \{\}\)/);
  assert.match(appJs, /rewrit\(e\|ing\)\.\*prompt/);
  assert.match(styleCss, /\.prompt-assistant-progress \{[\s\S]*\.prompt-assistant-progress-track/);
  assert.match(appJs, /state\.enhance = false;[\s\S]*renderEnhance\(\)/);
  assert.match(appJs, /state\.promptRevisionUndo = \{ before, after: revised, view: revisionView \}/);
});

test('H3 prompt revision is cancellable, observable, and treats guide structure as advisory', () => {
  assert.match(serverJs, /route === '\/api\/prompt\/revise\/status'/);
  assert.match(serverJs, /route === '\/api\/prompt\/revise\/cancel'/);
  assert.match(serverJs, /broadcastStatus: false/);
  assert.match(serverJs, /advisoryStructure: true/);
  assert.match(serverJs, /useFallbackOnEmpty: false/);
  assert.match(serverJs, /stopComfyPrompt\(record\.jobId\)/);
  assert.match(serverJs, /error\.code = 'prompt_timeout'/);
});

test('image to prompt requests approval before sending an image outside ComfyUI', async () => {
  const vm = require('node:vm');
  const source = appJs.slice(appJs.indexOf('async function createPromptFromImageName('), appJs.indexOf('function h3PromptGuideActive('));
  const asset = { name: 'reference.png' };
  const destination = { provider: 'ollama', label: 'Ollama', model: 'test', baseUrl: 'http://127.0.0.1:11434' };
  let consent = false;
  let sent;
  const generate = vm.runInNewContext(source + '\ncreatePromptFromImageName', {
    state: { createRef: asset },
    askConfirm: async (dialog) => {
      assert.match(dialog.title, /Ollama/);
      assert.ok(dialog.message.includes(destination.baseUrl));
      return consent;
    },
    checkpointDesktopInputSetup() {},
    api: async (path, options) => {
      assert.equal(path, '/api/imageprompt');
      if (options.method !== 'POST') return destination;
      sent = JSON.parse(options.body);
      throw new Error('fixture stops before updating UI');
    },
  });
  assert.equal(await generate(asset), false);
  assert.equal(sent, undefined);
  consent = true;
  await assert.rejects(generate(asset), /fixture stops/);
  assert.deepEqual(sent, { imageName: asset.name, destination });
});

test('image to prompt rejects unconfirmed or changed destinations before reading the image', () => {
  const route = serverJs.slice(serverJs.indexOf("route === '/api/imageprompt' && req.method === 'POST'"), serverJs.indexOf("route === '/api/prompt/revise/status'"));
  assert.match(route, /!destination && !local/);
  assert.match(route, /destination\.provider !== target\.provider[\s\S]*destination\.model !== target\.model[\s\S]*destination\.baseUrl !==/);
  assert.ok(route.indexOf('return json(res, 409') < route.indexOf('fsp.readFile'));
  assert.match(route, /galleryView\(db, isPrivateUnlocked\(req\)\)\.items\.find/);
  assert.match(route, /local\s*\? await suggestImagePrompt[\s\S]*: await externalLlmRequest\(\{\s*\.\.\.target,/);
  assert.match(route, /externalPromptImage\(imageName, req.profile.id\)/);
});
