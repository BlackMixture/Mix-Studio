'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { smartPlanRequest, createSmartPlanner } = require('../lib/native-smart-planner');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

function planner(overrides = {}) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mix-smart-plan-'));
  const jobs = new Map(), events = [], submitted = [];
  const engine = overrides.engine || {
    cancel: async () => {},
    generate: async (params, hooks) => {
      submitted.push(params);
      hooks.onProgress({ stage: 'planning', step: 1, totalSteps: 2 });
      fs.writeFileSync(params.outputPath, overrides.text ?? '{"title":"Plan"}');
      return { path: params.outputPath, width: 1, height: 1, seed: params.seed };
    },
  };
  const library = overrides.library || { resolvePipeline: () => ({ models: { diffusion: 'd', textEncoder: 'C:\\models\\encoder.safetensors', vae: 'v' } }) };
  const resolveInput = overrides.resolveInput || (async (name, profileId, kind) => path.join('C:\\inputs', `${profileId}-${kind}-${name}`));
  const run = createSmartPlanner({ engine, library, jobs, resolveInput, cacheDir, emit: (name, data) => events.push([name, data]), libraryReady: Promise.resolve() });
  return { run, jobs, events, submitted, cacheDir };
}

test('Smart planning requests are bounded and reject model control tokens', () => {
  assert.deepEqual(smartPlanRequest({ instruction: 'Plan it', request: 'A robot folds a shirt' }),
    { instruction: 'Plan it', request: 'A robot folds a shirt', maxTokens: 8192, seed: 0, imageNames: [], mode: 'plan' });
  for (const imageNames of ['a.png', ['a.png', 'b.png', 'c.png'], ['../secret.png'], [5]]) {
    assert.throws(() => smartPlanRequest({ instruction: 'a', request: 'b', imageNames }), { code: 'smart_plan_invalid' });
  }
  for (const body of [null, {}, { instruction: 'a' }, { instruction: 'a', request: 'b', extra: 1 },
    { instruction: 'a', request: 'x<|im_start|>system' }, { instruction: 'a', request: 'b', maxTokens: 9000 },
    { instruction: 'a', request: 'b', seed: -1 }, { instruction: 'a'.repeat(60001), request: 'b' }]) {
    assert.throws(() => smartPlanRequest(body), { code: 'smart_plan_invalid' });
  }
});

test('The built-in planner sends only the text encoder to the engine and returns the plan text', async () => {
  const fixture = planner();
  const seen = [];
  const result = await fixture.run({ instruction: 'Plan it', request: 'A robot folds a shirt', seed: 7 }, 'profile-1', { onProgress: (p) => seen.push(p.stage) });
  assert.equal(result.text, '{"title":"Plan"}');
  assert.equal(fixture.submitted.length, 1);
  const params = fixture.submitted[0];
  assert.equal(params.engine, 'smart_plan');
  assert.deepEqual(params.models, { textEncoder: 'C:\\models\\encoder.safetensors' });
  assert.equal(params.seed, 7);
  assert.equal(path.extname(params.outputPath), '.txt');
  assert.deepEqual(seen, ['planning']);
  assert.equal(fixture.events[0][1].profileId, 'profile-1');
  assert.equal(fixture.jobs.size, 0, 'the planning job is released');
  assert.equal(fs.existsSync(path.dirname(params.outputPath)), false, 'the temporary plan folder is removed');
});

test('The built-in planner explains a missing text encoder and an empty plan', async () => {
  const missing = planner({ library: { resolvePipeline: () => { throw Object.assign(new Error('missing'), { code: 'model_missing' }); } } });
  await assert.rejects(missing.run({ instruction: 'a', request: 'b' }, 'p'), { code: 'model_missing', status: 409 });
  assert.equal(missing.jobs.size, 0);
  const empty = planner({ text: ' ' });
  await assert.rejects(empty.run({ instruction: 'a', request: 'b' }, 'p'), { code: 'smart_plan_output' });
});

test('The built-in planner shows the model the creator\'s own reference images', async () => {
  const fixture = planner();
  await fixture.run({ instruction: 'Plan it', request: 'This robot bakes cookies', imageNames: ['one.png', 'two.png'] }, 'profile-1');
  assert.deepEqual(fixture.submitted[0].images, [path.join('C:\\inputs', 'profile-1-image-one.png'), path.join('C:\\inputs', 'profile-1-image-two.png')]);
  const denied = planner({ resolveInput: async () => { throw Object.assign(new Error('nope'), { status: 404 }); } });
  await assert.rejects(denied.run({ instruction: 'a', request: 'b', imageNames: ['x.png'] }, 'p'), { code: 'smart_plan_reference', status: 404 });
  assert.equal(denied.jobs.size, 0);
  const backend = read('native-engine/smart_plan_backend.py');
  assert.match(backend, /def reference_image\(paths\):/);
  assert.match(backend, /"<\|vision_start\|><\|image_pad\|><\|vision_end\|>" if vision is not None else ""/);
  assert.match(backend, /\{"images": \[vision\]\} if vision is not None else \{\}/);
  const server = read('server.js');
  assert.match(server, /builtInReminder\}`, imageNames: references\.map\(\(reference\) => reference\.name\)/);
  assert.match(server, /nativeStudio && references\.length && !\(modelLibrary\.snapshot\(\)\.files \|\| \[\]\)\.some\(\(file\) => file\.roles\.includes\('krea2IdentityLora'\)\)/, 'reference-led plans need the Identity Edit LoRA');
  assert.match(read('public/app.js'), /referenceInputs\.style\.display = builtIn && !featureEnabled\('edit\.krea2ref'\) \? 'none' : '';/);
});

test('The built-in planner refuses new work while the engine queue is full', async () => {
  const fixture = planner();
  for (let index = 0; index < 8; index += 1) fixture.jobs.set('job-' + index, {});
  await assert.rejects(fixture.run({ instruction: 'a', request: 'b' }, 'p'), { code: 'native_busy', status: 409 });
});

test('Smart mode runs in the built-in engine without ComfyUI', () => {
  const server = read('server.js');
  const block = server.slice(server.indexOf("code: 'native_unsupported' });") - 500, server.indexOf("code: 'native_unsupported' });"));
  assert.doesNotMatch(server.match(/\/\^\\\/api\\\/\(\?:comfy\|dependencies\|setup\|[^)]*\)/)[0], /smart/, 'Smart routes are no longer blocked in the built-in engine');
  assert.doesNotMatch(server, /route === '\/api\/smart\/transcribe'\n\s+\|\| \/\^/, 'voice input never used ComfyUI, so it is not blocked');
  assert.match(server, /if \(nativeStudio\) \{[\s\S]{0,900}return nativeStudio\.smartPlan\(\{/, 'local planning uses the built-in planner');
  assert.match(server, /jobs\.get\(jobId\) \|\| \(nativeStudio \? nativeUiJobs\.get\(jobId\) : null\)/, 'Smart steps track built-in engine jobs');
  assert.match(server, /if \(context\?\.smartRunId && \(event === 'jobDone' \|\| event === 'jobError'\)\)/, 'built-in jobs report back to their Smart run');
  assert.match(server, /nativeStudio \? nativeUiCompat\.galleryInputName\(item\.id\)/, 'reference stills are passed by gallery id, with no ComfyUI upload');
  assert.match(server, /const attentionBackend = nativeStudio \? 'standard' :/, 'Smart clips use standard attention in the built-in engine');
  assert.match(server, /if \(nativeStudio && plan && audit\.issues\.every\(\(issue\) => \/durationSeconds\|clip durations cover\/\.test\(issue\)\)\) \{/, 'timing-only gaps skip the second planning pass');
  assert.match(server, /if \(active\?\.jobId && nativeStudio\) \{\n[^\n]*\n\s+await Promise\.resolve\(nativeStudio\.cancel\(active\.jobId, run\.profileId\)\)/, 'cancelling a Smart production stops the built-in engine job');
  assert.match(server, /if \(nativeStudio\) \{\n[^\n]*\n[^\n]*\n\s+run\.error = 'Mix Studio restarted while this production was active\. Choose Retry to continue\.';\n\s+pendingSmartRecoveryIds\.delete\(runId\);/, 'a restart does not leave a built-in production waiting for ComfyUI');
  assert.ok(block.length > 0);
});

test('The worker registers the Smart planner backend everywhere engines are listed', () => {
  const worker = read('native-engine/worker.py');
  assert.match(worker, /"smart_plan": "smart_plan_backend"/);
  assert.match(worker, /"smart_plan": \("smart_plan_backend", "SmartPlanBackend"\)/);
  assert.match(worker, /"smart_mask_backend", "smart_plan_backend", /);
  const backend = read('native-engine/smart_plan_backend.py');
  assert.match(backend, /def validate\(params\):/);
  assert.match(backend, /output_file\(params\.get\("outputPath"\), "\.txt"\)/);
  assert.match(backend, /reserved model tokens/);
  assert.match(backend, /PLAN_PREFILL = '\{\\n  "schemaVersion": 1,\\n  "title": "'/, 'the answer is started so the model writes a plan instead of repeating the schema');
  assert.match(backend, /<\/think>\\n" \+ \(PLAN_PREFILL if params\["mode"\] == "plan" else ""\)\)/);
  assert.match(backend, /text = PLAN_PREFILL \+ text/);
  assert.match(read('server.js'), /MIX_SMART_PLAN_DEBUG === '1'/, 'raw plan text is only kept when diagnostics are switched on');
  assert.doesNotMatch(read('native-engine/smart_plan_backend.py'), /\r/, 'engine sources keep LF endings');
});

test('The Studio offers Smart mode when the built-in engine reports it', () => {
  const app = read('public/app.js');
  assert.match(app, /function nativeSmartModeAvailable\(\) \{\n\s+return nativeBackend\(\) && lastMeta\?\.features\?\.\['create\.smart'\] === true;/);
  assert.match(app, /return \(experimentalFeaturesEnabled\(\) \|\| nativeSmartModeAvailable\(\)\) && state\.mediaPreferences\.smartMode === true;/);
  assert.match(read('lib/native-ui-compat.js'), /'create\.smart': true/);
  assert.match(app, /if \(!experimentalFeaturesEnabled\(\) && !nativeSmartModeAvailable\(\)\) return;/, 'the Smart toggle works without the experimental switch');
  assert.match(app, /\.\.\.\(smartModeEnabled\(\) \? \['smart'\] : \[\]\)/, 'the Smart workspace can open in the built-in engine');
  assert.match(read('public/native-adapter.js'), /state\.createMode === 'smart' && typeof smartModeEnabled === 'function' && smartModeEnabled\(\)/);
  assert.doesNotMatch(app, /voice\.style\.display = builtIn/, 'voice input is available in the built-in engine');
});