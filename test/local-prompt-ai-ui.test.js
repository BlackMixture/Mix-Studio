'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const videoWorkflows = fs.readFileSync(path.join(root, 'lib', 'video-workflows.js'), 'utf8');

test('Preferences exposes the installed-model picker when Local ComfyUI is selected', () => {
  assert.match(html, /id="localPromptAiSettings"[\s\S]*id="setLocalPromptAiClip"[\s\S]*id="setLocalPromptAiClipType"/);
  assert.match(html, /id="smartPlannerModelOverride"[^>]*role="switch"[\s\S]*id="setSmartPlannerClip"[\s\S]*id="setSmartPlannerClipType"/);
  assert.match(html, /Dedicated Smart planner model/);
  assert.match(html, /Generation models remain unchanged/);
  assert.match(html, /id="refreshLocalPromptAiModels"[\s\S]*id="localPromptAiStatus"/);
  assert.match(app, /api\(`\/api\/prompt\/local-models\$\{force \? '\?refresh=1' : ''\}`\)/);
  assert.match(app, /api\('\/api\/prompt\/provider\/test', \{ method: 'POST' \}\)/);
  assert.match(app, /localPromptAiClip: \$\('#setLocalPromptAiClip'\)\.value/);
  assert.match(app, /localPromptAiClipType: \$\('#setLocalPromptAiClipType'\)\.value/);
  assert.match(app, /smartPlannerModelOverride: \$\('#smartPlannerModelOverride'\)\.getAttribute\('aria-checked'\) === 'true'/);
  assert.match(app, /smartPlannerClip: \$\('#setSmartPlannerClip'\)\.value/);
});

test('local prompt model settings drive only prompt TextGenerate loaders', () => {
  assert.match(server, /function localPromptAiLoaderInputs\(override = null\)/);
  assert.ok((server.match(/inputs: localPromptAiLoaderInputs\(\)/g) || []).length >= 3);
  assert.match(server, /queueTextEnhancement[\s\S]*localPromptAiLoaderInputs\(options\.clipConfig\)/);
  assert.match(server, /function baseLoaders\([\s\S]{0,300}clip_name: settings\.clip/);
  assert.match(videoWorkflows, /clip_name: settings\.h3Clip, type: 'minimax'/);
  assert.match(server, /route === '\/api\/prompt\/local-models'/);
  assert.match(server, /route === '\/api\/prompt\/local-model\/test'/);
});

test('local Prompt AI requirements are checked before enhanced generations are submitted', () => {
  assert.match(server, /enhance: \['promptai'\]/);
  assert.match(server, /promptAi: \['promptai'\]/);
  assert.match(server, /label: 'Local Prompt AI',[\s\S]{0,120}textEncoder: modelStatus/);
  assert.match(app, /state\.enhance[\s\S]{0,180}setExternalLlmProvider[\s\S]{0,120}components\.add\('promptai'\)/);
  assert.match(app, /label: 'Prompt AI'[\s\S]{0,140}components: \['promptai'\]/);
});

test('Smart can select ComfyUI, Ollama, or LM Studio as its local prompt source', () => {
  assert.match(html, /id="setExternalLlmLocalProvider"[\s\S]*value="local">ComfyUI[\s\S]*value="ollama">Ollama[\s\S]*value="lmstudio">LM Studio/);
  assert.match(app, /\['local', 'openai', 'gemini', 'ollama', 'lmstudio', 'openai-compatible'\]\.includes\(settings\.externalLlmProvider\)/);
  assert.match(server, /function requestSmartPlan\([\s\S]*Building Smart plan with the local model/);
  assert.match(server, /imageNames: references\.map\(\(reference\) => reference\.name\)/);
  assert.match(server, /provider\.provider === 'local'[\s\S]*queueTextEnhancement\(/);
  assert.match(server, /configuredSmartPlannerLlm\(\)/);
  assert.match(server, /clipConfig: \{ model: provider\.model, type: provider\.type \}/);
});

test('the dedicated Smart model toggle leaves general prompt enhancement routing unchanged', () => {
  assert.match(app, /smartPlannerModelOverride[\s\S]*syncSmartPlannerModelControls\(\)[\s\S]*scheduleSettingsAutosave\('server', 0\)/);
  assert.match(server, /smartPlannerModelOverride: false[\s\S]*smartPlannerClip: ''[\s\S]*smartPlannerClipType: 'krea2'/);
  assert.match(server, /const provider = configuredSmartPlannerLlm\(\)/);
  assert.match(server, /executeSmartPlanRequest\(request, provider, prompt, references\)/);
  assert.match(server, /function enhancePrompt\([\s\S]*runConfiguredPromptAi/);
});

test('Prompt AI uses one Local or External switch with contextual provider dropdowns', () => {
  assert.match(html, /id="promptAiModeSwitch"[^>]*role="switch"[^>]*aria-checked="false"/);
  assert.match(html, /data-prompt-ai-mode-panel="local"[\s\S]*id="setExternalLlmLocalProvider"/);
  assert.match(html, /data-prompt-ai-mode-panel="external"[^>]*hidden[\s\S]*id="setExternalLlmExternalProvider"/);
  assert.match(app, /function setPromptAiProvider\(provider\)/);
  assert.match(app, /promptAiModeSwitch[\s\S]{0,500}setExternalLlmLocalProvider[\s\S]{0,200}setExternalLlmExternalProvider/);
});

test('startup loads the active provider without opening Preferences and skips unused Edit enhancement', () => {
  assert.match(server, /profile: publicProfile\(profile, db\), externalLlmProvider: settings\.externalLlmProvider/);
  assert.match(app, /await api\('\/api\/me'\)[\s\S]{0,180}\$\('#setExternalLlmProvider'\)\.value = me\.externalLlmProvider/);
  const setup = app.slice(app.indexOf('function generationSetupComponents()'), app.indexOf('function missingSetupComponents('));
  const edit = setup.slice(setup.indexOf("if (state.view === 'edit')"), setup.indexOf('if (usingQwen21())'));
  assert.match(edit, /state.editEngine/);
  assert.doesNotMatch(edit, /promptai/);
});

test('OpenAI-compatible prompt controls bind to owner settings and keep voice separate', () => {
  assert.match(html, /value="openai-compatible">OpenAI-compatible/);
  for (const field of ['Url', 'Model', 'ApiKey']) {
    const control = 'setExternalLlmOpenAiCompatible' + field;
    assert.ok(html.includes('id="' + control + '"'));
    assert.ok(app.includes("$('#" + control + "').value"));
  }
  assert.match(html, /id="setExternalLlmOpenAiCompatibleApiKey" type="password"/);
  assert.match(app, /'setExternalLlmOpenAiCompatibleApiKey',[\s\S]{0,100}disabled = readonly/);
  assert.match(server, /delete response\.externalLlmOpenAiCompatibleApiKey;/);
  assert.match(server, /delete response\.externalLlmOpenAiCompatibleApiKeyUrl;/);
  assert.match(server, /if \(isAdmin\(\)\) \{\s*try \{\s*const auth = compatibleKeyUpdate\(settings, body\)/);
  const voice = server.slice(server.indexOf('async function transcribeSmartAudio'), server.indexOf('function externalPromptStatus'));
  assert.match(voice, /api\.openai\.com\/v1\/audio\/transcriptions/);
  assert.doesNotMatch(voice, /CompatibleApiKey|openai-compatible/);
});
