'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('gallery save menu offers a documentation image builder', () => {
  assert.match(app, /label: 'Documentation image'/);
  assert.match(app, /action: \(\) => openDocumentationBuilder\(it\)/);
  assert.match(html, /id="documentationSheet"/);
  assert.match(html, /id="documentationCanvas"/);
});

test('documentation builder supports overlay and contact-card exports', () => {
  assert.match(html, /data-doc-layout="contact"/);
  assert.match(html, /data-doc-layout="overlay"/);
  assert.match(html, /data-doc-theme="dark"/);
  assert.match(html, /data-doc-theme="light"/);
  assert.match(app, /function renderDocumentationContactCard/);
  assert.match(app, /function renderDocumentationOverlay/);
  assert.match(app, /canvas\.toBlob/);
});

test('documentation metadata omits unavailable values and exposes saved generation details', () => {
  assert.match(app, /function hasDocumentationValue\(value\)/);
  assert.match(app, /if \(hasDocumentationValue\(value\)\) metadata\.push/);
  for (const key of ['model', 'prompt', 'size', 'seed', 'steps', 'cfg', 'loras']) {
    assert.match(app, new RegExp(`add\\('${key}'`));
  }
  assert.match(app, /documentationBuilderState\.metadata\.forEach/);
  assert.match(app, /documentationBuilderState\.selected/);
});

test('generation info and documentation identify the Mix Pack presets used', () => {
  assert.match(app, /function promptPresetsForItem\(item\)/);
  assert.match(app, /function promptPresetGenerationInfoMarkup\(presets\)/);
  assert.match(app, /meta\.push\(promptPresetGenerationInfoMarkup\(usedPromptPresets\)\)/);
  assert.match(app, /add\('promptPresets', 'Mix Pack presets', promptPresetNames\(promptPresets\)\.join\(', '\)\)/);
  assert.match(app, /\['Mix Pack presets', promptPresetNames\(promptPresets\)\.join\(', '\)\]/);
  assert.match(css, /\.lightbox-preset-meta/);
  assert.match(css, /\.lightbox-preset-chip/);
});

test('H3 R2V references persist in generation details and documentation exports', () => {
  assert.match(app, /function h3GenerationReferenceDescriptors\(info = \{\}\)/);
  assert.match(app, /function h3ReferenceGenerationInfoMarkup\(info\)/);
  assert.match(app, /meta\.push\(h3ReferenceMarkup\)/);
  assert.match(app, /class="lightbox-reference-chip"/);
  assert.match(app, /engine === 'h3' && h3ReferenceBackedMode\(info\.h3Mode\)[\s\S]*h3GenerationReferenceDescriptors\(info\)/);
  assert.match(app, /addImage\(label, reference\.name/);
  assert.match(app, /addVideo\(label, reference\.name/);
  assert.match(app, /addAudio\(label, reference\.name/);
  assert.match(app, /spec\.type === 'audio'[\s\S]*AUDIO REFERENCE/);
  assert.match(app, /\['Inputs', inputSummary\]/);
  assert.doesNotMatch(app, /\['H3 references', h3ReferenceSummary\]/);
  assert.match(css, /\.lightbox-reference-meta/);
  assert.match(css, /\.lightbox-reference-chip/);
});

test('prompt control represents the prompt used for generation', () => {
  assert.match(app, /const prompt = documentationAnglePrompt\(item\) \|\| item\.refinedPrompt \|\| item\.prompt/);
  assert.match(app, /add\('prompt', 'Prompt', prompt\)/);
  assert.match(app, /add\('originalPrompt', 'Original prompt', item\.prompt\)/);
});

test('camera variation documentation uses its angle-specific graph prompt', () => {
  assert.match(server, /anglePrompt: job\.params\.anglePrompt \|\| undefined/);
  assert.match(app, /function documentationAnglePrompt\(item\)/);
  assert.match(app, /item && item\.anglePrompt/);
  assert.match(app, /front-right quarter view/);
  assert.match(app, /item\.editEngine === 'qwen'/);
});

test('region documentation uses the annotated region map as its figure', () => {
  assert.match(html, /id="documentationRegionGroup" hidden/);
  assert.match(html, /data-doc-region-map="false">Original/);
  assert.match(html, /data-doc-region-map="true"[^>]*>Region map/);
  assert.match(app, /function setDocumentationFigure\(useRegionMap\)/);
  assert.match(app, /await buildRegionOverlay\(item\)/);
  assert.match(app, /await loadDocumentationOriginal\(item\)/);
  assert.match(app, /image\.naturalWidth \|\| image\.width \|\| 1024/);
  assert.match(app, /image\.naturalHeight \|\| image\.height \|\| 1024/);
});

test('export uses a restrained research-record treatment without branding', () => {
  assert.doesNotMatch(app, /GENERATION DOCUMENTATION|GENERATION RECORD|MIX STUDIO/);
  assert.match(app, /setDocumentationMonoFont/);
  assert.doesNotMatch(app, /accent\.addColorStop|createLinearGradient\(0, imageHeight/);
  assert.match(css, /\.documentation-preview \{[\s\S]*background: #111216/);
});

test('documentation builder has responsive preview and adjustment controls', () => {
  assert.match(html, /id="documentationTextScale"/);
  assert.match(html, /id="documentationShade"/);
  assert.match(html, /id="documentationFields"/);
  assert.match(css, /\.documentation-builder/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.documentation-preview/);
});

test('focused videos can export source, generation details, and result in one persistent view', () => {
  assert.match(app, /label: 'Documentation video'/);
  assert.match(app, /action: \(\) => saveDocumentationVideo\(item, video\)/);
  assert.match(html, /id="documentationVideoSheet"/);
  assert.match(html, /id="documentationVideoCanvas"/);
  assert.match(app, /function documentationVideoDetails\(item, video, inputMedia = \[\], resultMedia = null\)/);
  assert.match(html, /Generation inputs, settings, and the complete result stay together in one view/);
  assert.match(app, /const boardRatio = portrait \? ratio \/ 1\.32 : ratio \+ \.52/);
  assert.match(app, /function documentationVideoLayout\(width, height, mediaRatio = width \/ height, inputCount = 1, storyboardCount = 0\)/);
  assert.match(app, /function drawDocumentationVideoFrame\(ctx, canvas, inputMedia, item, video, resultMedia, splatRenderer = null\)/);
  assert.match(app, /drawDocumentationVideoMedia\(ctx, finalMedia, layout\.result, splatRenderer \? '3D scene' : 'Final Result', '#ea4335', \{ quiet: true \}\)/);
  assert.match(app, /inputMedia\.forEach\(\(input, index\) => \{[\s\S]*drawDocumentationVideoMedia\(ctx, input\.media, box, input\.label, input\.accent\)/);
  assert.match(app, /function drawDocumentationVideoMedia[\s\S]*setDocumentationFont\(ctx, quiet \? 650 : 700, fontSize\)/);
  assert.match(app, /quiet[\s\S]*Math\.min\(12, Math\.round\(scaledFontSize \* \.78\)\)/);
  assert.match(app, /quiet \? 'rgba\(0,0,0,\.62\)'/);
  assert.doesNotMatch(app, /'FINAL RESULT'|'START FRAME'/);
  assert.doesNotMatch(app, /const introMs =/);
  assert.match(app, /canvas\.captureStream\(captureFps\)/);
  assert.match(app, /new MediaRecorder\(stream/);
  assert.match(app, /mirrorExportFile\(exportBlob, filename\)/);
  assert.match(css, /\.documentation-video-preview/);
});

test('documentation videos offer social aspect ratios with a preview-first export flow', () => {
  for (const aspect of ['auto', '16:9', '4:3', '1:1', '4:5', '3:4', '9:16']) {
    assert.match(html, new RegExp(`data-documentation-video-aspect="${aspect.replace(':', '\\:')}"`));
  }
  assert.match(html, /id="documentationVideoAspects"[^>]*role="radiogroup"/);
  assert.match(html, /id="documentationVideoStart"[^>]*disabled>Export MP4/);
  assert.match(app, /const DOCUMENTATION_VIDEO_ASPECTS = Object\.freeze/);
  assert.match(app, /'4:3': Object\.freeze\(\{ width: 1280, height: 960/);
  assert.match(app, /'3:4': Object\.freeze\(\{ width: 960, height: 1280/);
  assert.match(app, /'9:16': Object\.freeze\(\{ width: 720, height: 1280/);
  assert.match(app, /function documentationVideoDimensions\(width, height, aspect = 'auto'\)/);
  assert.match(app, /function applyDocumentationVideoAspect\(run, aspect\)/);
  assert.match(app, /const stacked = width \/ height < 1\.08/);
  assert.match(app, /run\.phase = 'ready'[\s\S]*Choose an aspect ratio, then export MP4/);
  assert.match(app, /documentationVideoStart[^\n]*recordDocumentationVideo\(documentationVideoRun\)/);
  assert.match(app, /aspectSuffix[\s\S]*run\.aspect\.replace\(':', 'x'\)/);
  assert.match(css, /\.documentation-video-aspects/);
  assert.match(css, /\.documentation-video-preview canvas \{[\s\S]*width: auto;[\s\S]*max-width: 100%/);
});

test('documentation video labels stay clean and prompts use the available panel height', () => {
  assert.match(app, /const promptLineLimit = Math\.max\(2, Math\.floor\(availablePromptHeight \/ promptLineHeight\)\)/);
  assert.match(app, /wrapCanvasText\(ctx, details\.prompt, contentWidth, promptLineLimit\)/);
  assert.doesNotMatch(app, /Math\.min\(5, Math\.floor\(availablePromptHeight/);
  assert.doesNotMatch(app, /ctx\.fillStyle = accent/);
  assert.doesNotMatch(app, /badgeHeight \* \.42\);\n\s*ctx\.fillStyle = quiet/);
});

test('documentation videos resolve the real model-specific generation inputs', () => {
  assert.match(app, /function documentationVideoInputSpecs\(item, video\)/);
  assert.match(app, /if \(info\.composite\) return \[\];/);
  assert.match(app, /info\.processed && info\.parentVideoId[\s\S]*addVideo\('Source Video'/);
  assert.match(app, /engine === 'ltx-edit'[\s\S]*addVideo\('Source Video', info\.driveVideoName/);
  assert.match(app, /info\.faceImageName[\s\S]*addImage\('Face Reference'/);
  assert.match(app, /!info\.t2v[\s\S]*engine === 'scail' \? 'Reference Image' : 'Start Frame'/);
  assert.match(app, /info\.endImageName[\s\S]*addImage\('Last Frame'/);
  assert.match(app, /engine === 'scail' \? 'Motion Video' : 'Source Video'/);
  assert.match(app, /item && item\.mode !== 'video' && item\.file[\s\S]*encodeURIComponent\(item\.file\)/);
  assert.match(app, /Promise\.all\(specs\.map/);
  assert.match(app, /if \(!spec\.fallbackSrc\) return null/);
});

test('Director documentation videos include a compact ordered keyframe storyboard', () => {
  assert.match(app, /function documentationVideoStoryboardSegments\(video, limit = 8\)/);
  assert.match(app, /video\?\.info\?\.workflow === 'director'/);
  assert.match(app, /segment\?\.type === 'image' && segment\.imageFile/);
  assert.match(app, /Math\.round\(index \* \(keyframes\.length - 1\) \/ \(count - 1\)\)/);
  assert.match(app, /storyboard:\s*true/);
  assert.match(app, /storyboardTime:/);
  assert.match(app, /function drawDocumentationVideoStoryboard\(ctx, inputMedia, box\)/);
  assert.match(app, /`KEYFRAMES · \$\{inputMedia\.length\}/);
  assert.match(app, /drawCoveredMedia\(ctx, input\.media/);
  assert.match(app, /const storyboardMedia = inputMedia\.filter\(\(input\) => input\.storyboard\)/);
  assert.match(app, /drawDocumentationVideoStoryboard\(ctx, storyboardMedia, layout\.storyboard\)/);
});

test('documentation video recording follows result fps and retains result audio when supported', () => {
  assert.match(app, /const measuredSeconds = resultMedia && Number\(resultMedia\.duration\)/);
  assert.match(app, /Math\.max\(16, Math\.min\(60, Math\.round\(Number\(savedInfo\.fps\) \|\| 30\)\)\)/);
  assert.match(app, /function documentationResultAudioStream\(result\)/);
  assert.match(app, /resultStream\.getAudioTracks\(\)[\s\S]*stream\.addTrack\(track\)/);
  assert.match(app, /function syncDocumentationVideoInputs\(inputMedia, resultTime\)/);
  assert.match(app, /input\.startAt \+ Math\.max\(0, resultTime \|\| 0\)/);
  assert.match(app, /run\.inputs \|\| \[\][\s\S]*input\.media\.pause\(\)/);
});

test('documentation video recording normalizes native MP4 and retains a WebM fallback', () => {
  const mp4 = app.indexOf("'video/mp4;codecs=avc1.42E01E,mp4a.40.2'");
  const bareMp4 = app.indexOf("'video/mp4'", mp4);
  const webm = app.indexOf("'video/webm;codecs=vp9'");
  assert.ok(mp4 >= 0 && bareMp4 > mp4 && webm > bareMp4);
  assert.match(app, /function convertDocumentationVideoToMp4\(blob, fps, signal\)/);
  assert.match(app, /fetch\('\/api\/video\/convert-mp4'/);
  assert.match(app, /await convertDocumentationVideoToMp4\(recordedBlob, captureFps, run\.abortController\.signal\)/);
  assert.doesNotMatch(app, /if \(recordedBlob\.type !== 'video\/mp4'\) \{\s*run\.phase = 'converting'/);
  assert.match(app, /conversionError[\s\S]*extension = 'webm'/);
  assert.match(app, /Finalizing editor-compatible MP4/);
  assert.match(app, /Documentation video saved as MP4/);
  assert.match(server, /route === '\/api\/video\/convert-mp4'/);
  assert.match(server, /\['video\/mp4', 'video\/webm'/);
  assert.match(server, /'x-video-fps'/);
  assert.match(server, /receiveInputFile\(req, source, MAX_DOCUMENTATION_VIDEO_BYTES\)/);
  assert.match(server, /transcodeVideoFileToMp4\(\{/);
  assert.match(server, /'Content-Type': 'video\/mp4'/);
});
