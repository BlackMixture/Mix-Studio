'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

function openingTagById(source, id) {
  const match = source.match(new RegExp(`<[^>]+\\bid="${id}"[^>]*>`));
  assert.ok(match, `expected #${id} to be mounted`);
  return match[0];
}

function sourceSection(source, start, end) {
  const startIndex = source.indexOf(start);
  assert.notEqual(startIndex, -1, `expected source section beginning with ${start}`);
  const endIndex = end ? source.indexOf(end, startIndex + start.length) : source.length;
  assert.ok(endIndex > startIndex, `expected source section ending with ${end}`);
  return source.slice(startIndex, endIndex);
}

test('Director is a pinned LTX model workflow and not a navigation destination', () => {
  const directorOption = openingTagById(html, 'directorModelOption');
  assert.match(directorOption, /\bdata-director-entry\b/);
  assert.match(directorOption, /data-feature-engine="video\.ltx"/);
  assert.doesNotMatch(directorOption, /\bdata-engine=/, 'Director must not leak into normal video engine state');
  assert.doesNotMatch(html, /id="directorModeBtn"/);
  assert.match(html, /id="directorWorkspace"[^>]*hidden/);
  assert.doesNotMatch(html, /id="directorBack"/);
  assert.match(openingTagById(html, 'directorModelHeader'), /aria-controls="directorModelBody"/);
  assert.match(openingTagById(html, 'directorModelHeader'), /aria-expanded="false"/);
  assert.match(html, /id="directorModelHeader"[\s\S]{0,400}>LTX Director<[\s\S]{0,180}>Directed Sequences</);
  assert.match(html, /id="directorEngineRow"[^>]*aria-label="Video model"/);
  assert.doesNotMatch(html, /data-(?:primary-mode|create-mode)="director"/);
  assert.match(app, /function openDirectorMode\(project, options = \{\}\)/);
  assert.match(app, /function closeDirectorMode\(\)/);
  assert.match(app, /function renderDirectorModelChoices\(\)/);
  assert.match(app, /closeDirectorMode\(\);[\s\S]{0,100}source\.click\(\)/);
  assert.match(app, /if \(rowId === 'vidEngineRow'\)[\s\S]{0,260}ltxOption\.after\(directorOption\)/);
  assert.match(app, /\$\('#directorModelOption'\)\.addEventListener\('click'[\s\S]{0,620}hasSavedProject[\s\S]{0,220}openDirectorMode\(undefined, \{ mode:[\s\S]{0,160}else openDirectorWorkflowChooser\(\)/);
  assert.match(css, /@media \(min-width: 721px\)[\s\S]{0,260}\.director-head\s*\{[\s\S]{0,180}width:\s*100%/);
  assert.match(css, /@media \(min-width: 721px\)[\s\S]{0,600}\.director-head-actions\s*\{[\s\S]{0,120}right:\s*0/);
});

test('Director timeline exposes accessible drag and exact-value editing at 24 fps', () => {
  assert.match(app, /const DIRECTOR_FPS = 24/);
  assert.match(app, /const DIRECTOR_MAX_FRAMES = 24000/);
  assert.match(app, /const DIRECTOR_MAX_WINDOW = 480/);
  for (const id of ['directorMainTrack', 'directorAudioTrack', 'directorMotionTrack', 'directorSegmentStart', 'directorSegmentLength', 'directorRangeStart', 'directorRangeLength']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /function startDirectorDrag\(event\)/);
  assert.match(app, /\['ArrowLeft', 'ArrowRight'\]/);
  assert.match(app, /event\.shiftKey \? DIRECTOR_FPS : 1/);
  assert.match(css, /\.director-segment-handle[\s\S]*touch-action: none/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.director-segment-handle \{ width: 18px/);
});

test('Director defaults to a focused Story timeline with progressive disclosure', () => {
  assert.match(html, /<label[^>]*for="directorGlobalPrompt"[^>]*>\s*Overall direction\s*<\/label>/);
  assert.doesNotMatch(html, />\s*Global prompt\s*</);
  assert.doesNotMatch(html, />\s*Main\s*</);
  assert.doesNotMatch(html, />\s*IC guide\s*</);
  assert.doesNotMatch(html, />\s*Marked generation\s*</);

  const addActions = html.match(/<button\b[^>]*id="directorAddBtn"[^>]*>[\s\S]*?<\/button>/g) || [];
  assert.equal(addActions.length, 1, 'Director should expose one primary Add action');
  assert.match(addActions[0], />\s*(?:\+\s*)?Add\s*</);
  assert.match(openingTagById(html, 'directorStoryTrackRow'), /data-director-track="main"/);
  assert.doesNotMatch(openingTagById(html, 'directorStoryTrackRow'), /\bhidden\b/);
  assert.match(html, /id="directorStoryTrackRow"[\s\S]{0,320}id="directorMainTrack"[^>]*aria-label="Story timeline"[\s\S]{0,320}id="directorAddBtn"/);
  assert.doesNotMatch(html, /class="director-track-name"/);

  for (const [id, label] of [['directorAudioTrackRow', 'Audio'], ['directorMotionTrackRow', 'Motion guide']]) {
    assert.match(openingTagById(html, id), /\bhidden\b/, `${label} should be hidden until it contains media`);
    assert.match(html, new RegExp(`id="${id}"[\\s\\S]{0,240}aria-label="${label} timeline"`));
  }
  assert.match(app, /directorAudioTrackRow'\)\.hidden\s*=\s*(?:!project\.audioSegments\.length|project\.audioSegments\.length === 0)/);
  assert.match(app, /directorMotionTrackRow'\)\.hidden\s*=\s*(?:!project\.motionSegments\.length|project\.motionSegments\.length === 0)/);
  assert.match(app, /directorStoryTrackRow'\)\.classList\.toggle\('is-empty', project\.segments\.length === 0\)/);
  assert.match(app, /const timelineEmpty = project\.segments\.length === 0 && project\.audioSegments\.length === 0 && project\.motionSegments\.length === 0/);
  assert.match(app, /directorTimelineViewport'\)\.classList\.toggle\('is-empty', timelineEmpty\)/);
  assert.match(css, /\.director-timeline\.is-empty \.director-timeline-add\s*\{[\s\S]{0,260}position:\s*absolute;\s*inset:\s*0;\s*width:\s*auto/);
  assert.match(html, /id="directorValidationInline"[^>]*role="alert"/);
});

test('Director offers streamlined Extend and Keyframe presets beside the full timeline', () => {
  for (const id of ['directorWorkflowChooser', 'directorChooseExtend', 'directorChooseKeyframes', 'directorChooseTimeline', 'directorModeSwitch', 'directorExtendPreset', 'directorKeyframePreset', 'directorExtendKeyframeChoose', 'directorExtendKeyframePreview']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(html, /id="directorStartSheet"/, 'workflow choice belongs in the Director workspace, not a popup');
  assert.ok(html.indexOf('id="directorWorkflowChooser"') > html.indexOf('id="directorWorkspace"'));
  assert.match(openingTagById(html, 'directorModeSwitch'), /data-active-mode="timeline"/);
  assert.match(html, /class="director-mode-indicator"/);
  assert.match(html, /id="directorChooseExtend"[\s\S]{0,300}<svg/);
  assert.match(html, /id="directorChooseKeyframes"[\s\S]{0,300}<svg/);
  assert.match(html, /id="directorChooseTimeline"[\s\S]{0,300}<svg/);
  for (const label of ['Extend video', 'Keyframe video', 'Timeline']) assert.match(html, new RegExp(`>\\s*${label}\\s*<`));
  assert.match(app, /directorComposerMode: state\.directorComposerMode/);
  assert.match(app, /function openDirectorWorkflowChooser\(\)[\s\S]{0,180}chooseWorkflow: true/);
  assert.match(app, /directorWorkflowChooser'\)\.hidden = !directorChoosingWorkflow/);
  assert.match(app, /function startDirectorWorkflow\(mode\)/);
  assert.match(app, /function switchDirectorWorkflow\(mode\)/);
  assert.match(app, /timeline\.hidden = streamlined/);
  assert.match(app, /function directorRedistributeStoryItems\(ordered = directorStoryItems\(\)\)/);
  assert.match(app, /const anchorDivisor = Math\.max\(1, endsOnImage && ordered\.length > 1 \? ordered\.length - 1 : ordered\.length\)/);
  assert.match(app, /const anchors = ordered\.map\(\(segment, index\) => Math\.round\(index \* lastFrame \/ anchorDivisor\)\)/);
  assert.match(app, /segment\.isEndFrame = images\.length > 1 && segment === lastImage && segment\.start === lastFrame/);
  assert.match(app, /directorComposerMode === 'extend' && !project\.extensionSource\) return 'Choose a video to extend\.'/);
  assert.match(app, /directorComposerMode === 'keyframes'[\s\S]{0,260}return 'Add at least one image or video clip\.'/);
  assert.match(html, /id="directorExtendKeyframeChoose"[\s\S]{0,180}>Add ending keyframe<[\s\S]{0,120}>Guide where the new footage lands</);
  assert.match(app, /function directorChooseExtensionKeyframe\(\)[\s\S]{0,420}pickUpload\('image\/\*'[\s\S]{0,300}'Choose an ending keyframe'\)/);
  assert.match(app, /function directorCommitExtensionKeyframe\(asset\)[\s\S]{0,900}isEndFrame: true/);
  assert.match(app, /function directorPlaceExtensionKeyframe\(project = state\.directorProject\)[\s\S]{0,220}project\.durationFrames - 1/);
  assert.match(app, /const extensionKeyframe = project\.extensionSource \? directorExtensionKeyframe\(project\) : null[\s\S]{0,700}directorPlaceExtensionKeyframe\(project\)/);
  assert.match(app, /function directorRemoveExtensionKeyframe\(\)[\s\S]{0,360}project\.segments = project\.segments\.filter/);
  assert.match(css, /\.director-extend-keyframe\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
});

test('Director media additions reuse the upload-or-gallery source picker', () => {
  assert.match(app, /function directorOpenMediaPicker\(kind\)/);
  assert.match(app, /pickUpload\([\s\S]{0,260}\(asset\) => directorHandlePickedMedia\(asset, kind\)[\s\S]{0,160}\{ multiple \}/);
  assert.match(app, /function directorChooseExtensionSource\(\)[\s\S]{0,900}'Choose a video to extend', \{ galleryReference: true \}\)/);
  assert.match(app, /if \(picker\.galleryReference\)[\s\S]{0,360}srcItemId: asset\.itemId[\s\S]{0,120}srcVideoId: asset\.videoId/);
  assert.match(app, /\$\('#directorAddImage'\)\.addEventListener\('click'[\s\S]{0,180}directorOpenMediaPicker\('image'\)/);
  assert.match(app, /\$\('#directorAddIcVideo'\)\.addEventListener\('click'[\s\S]{0,180}directorOpenMediaPicker\('video'\)/);
});

test('desktop Library media can be dropped into compatible Director workflows and timeline times', () => {
  const targetList = sourceSection(app, 'const DESKTOP_GALLERY_DROP_SELECTOR', 'const DIRECTOR_EXTENSION_VIDEO_DROP_SELECTOR');
  for (const selector of [
    '#directorTimelineViewport',
    '#directorExtendChoose',
    '#directorExtendChange',
    '#directorExtensionSource',
    '#directorExtendKeyframeChoose',
    '#directorExtendKeyframePreview',
    '#directorKeyframeAdd',
    '[data-director-story-insert]',
  ]) assert.match(targetList, new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const targetGate = sourceSection(app, 'function directorGalleryDropTargetAllowed', 'function directorTimelineFrameAtClientX');
  assert.match(targetGate, /state\.directorOpen/);
  assert.match(targetGate, /DIRECTOR_EXTENSION_VIDEO_DROP_SELECTOR[\s\S]{0,220}directorComposerMode === 'extend'[\s\S]{0,100}!!drag\.video[\s\S]{0,100}composite !== true/);
  assert.match(targetGate, /DIRECTOR_EXTENSION_KEYFRAME_DROP_SELECTOR[\s\S]{0,180}directorComposerMode === 'extend'[\s\S]{0,100}!!drag\.item\.file/);
  assert.match(targetGate, /DIRECTOR_STORYBOARD_DROP_SELECTOR[\s\S]{0,180}directorComposerMode === 'keyframes'/);
  assert.match(targetGate, /#directorTimelineViewport[\s\S]{0,180}directorComposerMode === 'timeline'/);

  const frameAtPointer = sourceSection(app, 'function directorTimelineFrameAtClientX', 'function clearDirectorGalleryDropIndicator');
  assert.match(frameAtPointer, /viewport\.classList\.contains\('is-empty'\)[\s\S]{0,220}canvasRect\.width/);
  assert.match(frameAtPointer, /directorPixelsPerSecond \/ DIRECTOR_FPS/);
  assert.match(frameAtPointer, /directorSnapFrame\(frame, event\)/);
  assert.match(frameAtPointer, /project\.durationFrames - 1/);

  const durableAsset = sourceSection(app, 'async function directorGalleryDropAsset', 'async function applyDirectorGalleryDrop');
  assert.match(durableAsset, /kind === 'video' \? '\/videos\/' : '\/images\/'/);
  assert.match(durableAsset, /await uploadInputAsset\(blob, file\)/);
  assert.match(durableAsset, /srcItemId: item\.id/);
  assert.match(durableAsset, /srcVideoId: video\?\.id/);

  const applyDrop = sourceSection(app, 'async function applyDirectorGalleryDrop', 'function desktopGalleryDropTarget');
  assert.match(app, /button\.dataset\.directorStoryInsert = String\(index\)/);
  assert.match(applyDrop, /openDirectorExtension\(drag\.item, drag\.video\)/);
  assert.match(applyDrop, /directorCommitExtensionKeyframe\(await directorGalleryDropAsset\(drag, 'image'\)\)/);
  assert.match(applyDrop, /directorCommitMedia\(prepared, kind, \{ storyboardIndex \}\)/);
  assert.match(applyDrop, /directorTimelineFrameAtClientX\(event\?\.clientX, event \|\| \{\}\)/);
  assert.match(applyDrop, /directorCommitMedia\(prepared, kind, \{ startFrame \}\)/);
  assert.match(app, /async function applyDesktopGalleryDrop\(target, drag, event\)[\s\S]{0,120}applyDirectorGalleryDrop\(target, drag, event\)/);

  assert.match(app, /target\.setAttribute\('aria-dropeffect', 'copy'\)/);
  assert.match(app, /target\.removeAttribute\('aria-dropeffect'\)/);
  assert.match(css, /\.director-timeline-canvas\.director-gallery-drop-position::before/);
  assert.match(css, /\.director-timeline-canvas\.director-gallery-drop-position::after/);
  assert.match(css, /#directorTimelineViewport\.gallery-drop-active[\s\S]{0,180}transform:\s*none/);
});

test('Keyframe preset accepts multi-image picks and supports direct drag reordering', () => {
  for (const id of ['assetPickerMultiBar', 'assetPickerMultiCount', 'assetPickerMultiUse']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /multiple: options\.multiple === true && assetPickerKind\(accept\) === 'image'/);
  assert.match(app, /input\.multiple = options\.multiple === true/);
  assert.match(app, /usePreviousGenerations\(\[\.\.\.assetPickerState\.selected\.values\(\)\]\)/);
  assert.match(app, /ordered\.splice\(insertion, 0, \.\.\.segments\)/);
  assert.match(app, /function wireDirectorKeyframeDrag\(card, list\)/);
  assert.match(app, /directorCommitKeyframeDomOrder\(list\)/);
  assert.match(app, /event\.pointerType === 'touch'[\s\S]{0,100}director-keyframe-grip/);
  assert.match(css, /\.director-keyframe-card\.dragging/);
  assert.match(css, /\.director-keyframe-grip[^}]*touch-action:\s*none/);
});

test('Keyframe workflow is a reorderable storyboard with inline image, video, or direction insertion', () => {
  assert.match(html, /id="directorKeyframeList"[^>]*aria-label="Video storyboard/);
  assert.match(html, /id="directorKeyframeAdd"[\s\S]{0,180}>Add to storyboard<[\s\S]{0,140}>Choose an image, video clip, or direction</);
  assert.match(app, /function directorOpenStoryboardAdd\(index\)/);
  assert.match(app, /button\.className = 'director-storyboard-add'/);
  assert.match(app, /button\.innerHTML = '<span aria-hidden="true">＋<\/span><small>Image, clip, or direction<\/small>'/);
  assert.match(app, /directorConfigureAddSheet\(true\)/);
  assert.match(app, /for \(const id of \['directorAddAudio', 'directorAddIcImage'\]\)[\s\S]{0,120}hidden = storyOnly/);
  assert.match(app, /video\.querySelector\('span'\)\.textContent = storyOnly \? 'Video clip' : 'Motion guide video'/);
  assert.match(app, /function directorStoryItems\(project = state\.directorProject\)[\s\S]{0,180}project\?\.motionSegments/);
  const commitMedia = sourceSection(app, 'async function directorCommitMedia', 'async function directorHandlePickedMedia');
  const videoBranch = sourceSection(commitMedia, "if (kind === 'video' && state.directorComposerMode === 'keyframes')", "if (kind === 'audio')");
  assert.match(videoBranch, /type: 'motion_video'/);
  assert.match(videoBranch, /ordered\.splice\(insertion, 0, segment\)/);
  assert.match(videoBranch, /directorRedistributeStoryItems\(ordered\)/);
  assert.match(app, /video: \['video\/\*', state\.directorComposerMode === 'keyframes' \? 'Choose a video clip'/);
  assert.match(app, /document\.createElement\('video'\)[\s\S]{0,480}director-storyboard-video-mark/);
  assert.match(app, /project\.motionSegments = ordered\.filter\(\(segment\) => segment\.type === 'motion_video'\)/);
  assert.match(app, /state\.directorComposerMode === 'keyframes' && directorStoryboardInsertIndex != null[\s\S]{0,500}type: 'text'[\s\S]{0,300}ordered\.splice\(insertion, 0, segment\)/);
  assert.match(app, /prompt\.placeholder = 'Describe what happens here…'/);
  assert.match(app, /prompt\.addEventListener\('input'[\s\S]{0,180}segment\.prompt = prompt\.value[\s\S]{0,120}directorRefreshGenerationValidation\(\)/);
  assert.match(app, /querySelectorAll\('\[data-director-story-id\]'\)/);
  assert.match(css, /\.director-storyboard-add\s*\{/);
  assert.match(css, /\.director-keyframe-card\.direction/);
  assert.match(css, /\.director-keyframe-copy textarea/);
  assert.match(css, /\.director-keyframe-media img, \.director-keyframe-media video/);
  assert.match(css, /\.director-storyboard-video-mark/);
});

test('Director has a project-scoped LoRA picker and editable LoRA stack', () => {
  for (const id of ['directorLoraSummary', 'directorAddLora', 'directorLoraList']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /function directorLoras\(\)/);
  assert.match(app, /function renderDirectorLoras\(\)/);
  assert.match(app, /function openDirectorLoraPicker\(\)/);
  assert.match(app, /openLoraPicker\([\s\S]{0,700}title: 'Add Director LoRA'/);
  assert.match(app, /exclude: selected\.map\(\(lora\) => lora\.name\)/);
  assert.match(app, /state\.directorProject\.output\.loras = \[\.\.\.loras, lora\]/);
  assert.match(app, /const activeLoras = directorLoras\(\)[\s\S]{0,220}\.filter\(\(lora\) => lora\.on && lora\.name\)/);
  assert.match(app, /loras: activeLoras, width: project\.output\.width/);
  assert.match(app, /toggle\.setAttribute\('aria-checked', String\(lora\.on\)\)/);
  assert.match(app, /toggle\.innerHTML = '<span class="settings-media-switch"/);
  assert.match(app, /row\.addEventListener\('click', \(event\) => \{[\s\S]{0,180}commitLoraPick\(name\)/);
  assert.match(app, /loraPickList'\)\.addEventListener\('pointerdown'[\s\S]{0,420}row\.dataset\.loraPickName/);
  assert.match(app, /window\.addEventListener\('pointerup'[\s\S]{0,700}Math\.hypot[\s\S]{0,240}commitLoraPick\(candidate\.name\)/);
  assert.match(css, /\.director-lora-item\.on/);
  assert.match(css, /\.lora-picker-panel\s*\{[^}]*height:\s*min\(620px,calc\(100dvh - 40px\)\)/);
});

test('Selected timeline segments expose contextual add and delete controls outside the segment button', () => {
  for (const id of ['directorSelectionControls', 'directorAddBefore', 'directorSelectionDelete', 'directorAddAfter']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  const selectionControlsIndex = html.indexOf('id="directorSelectionControls"');
  const storyLaneIndex = html.indexOf('id="directorMainTrack"');
  assert.ok(selectionControlsIndex > storyLaneIndex, 'selection actions should be a stable canvas overlay');
  assert.match(app, /function directorFindPlacementBefore\(track, beforeFrame, length, excludeId\)/);
  assert.match(app, /function directorOpenAddRelative\(side\)/);
  assert.match(app, /context\.side === 'before'[\s\S]{0,120}directorFindPlacementBefore/);
  assert.match(app, /context\.side === 'after'[\s\S]{0,120}directorFindPlacement/);
  assert.match(app, /directorSelectionDelete'\)\.addEventListener\('click'[\s\S]{0,140}directorDeleteSelected\(\)/);
  assert.match(css, /\.director-selection-controls \.delete\s*\{[\s\S]{0,180}top:\s*-16px;\s*right:\s*-11px/);
  assert.match(css, /\.director-selection-controls \.before\s*\{\s*right:\s*calc\(100% \+ var\(--director-selection-action-gap\)\)/);
  assert.match(css, /\.director-selection-controls \.after\s*\{\s*left:\s*calc\(100% \+ var\(--director-selection-action-gap\)\)/);
  assert.doesNotMatch(css, /\.director-selection-controls\.at-(?:start|end)/);
  assert.match(app, /directorAddBefore'\)\.hidden = atStart/);
  assert.match(app, /directorAddAfter'\)\.hidden = atEnd/);
  assert.match(app, /querySelectorAll\('button:not\(\[hidden\]\)'\)/);
  assert.match(css, /\.director-segment\.compact \.director-segment-handle\s*\{\s*display:\s*none/);
  assert.doesNotMatch(css, /\.director-track-name/);
  assert.match(css, /\.director-track-lane\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*1/);
  assert.match(app, /const segmentRect = segmentNode\.getBoundingClientRect\(\)[\s\S]{0,260}segmentRect\.left - canvasRect\.left/);
});

test('Director groups project and output controls into focused sheets while keeping timeline navigation visible', () => {
  for (const id of ['directorProjectMenuSheet', 'directorAddSheet', 'directorSettingsSheet']) {
    assert.match(openingTagById(html, id), /class="[^"]*\bsheet\b/);
  }
  for (const [button, sheet] of [
    ['directorProjectMenuBtn', 'directorProjectMenuSheet'],
    ['directorAddBtn', 'directorAddSheet'],
    ['directorSettingsBtn', 'directorSettingsSheet'],
  ]) {
    assert.match(openingTagById(html, button), new RegExp(`aria-controls="${sheet}"`));
  }

  for (const label of ['Timed direction', 'Keyframe', 'Audio', 'Motion guide image', 'Motion guide video']) {
    assert.match(html, new RegExp(`>\\s*(?:\\+\\s*)?${label}\\s*<`));
  }
  for (const label of ['Import', 'Export', 'New', 'About']) assert.match(html, new RegExp(`>\\s*${label}(?: project| Director)?\\s*<`));

  assert.match(openingTagById(html, 'directorTimelineToolbar'), /aria-label="Timeline controls"/);
  for (const id of ['directorPlay', 'directorPlayhead', 'directorAutoFit', 'directorZoom', 'directorSnap']) assert.match(html, new RegExp(`id="${id}"`));
  assert.ok(html.indexOf('id="directorTimelineToolbar"') < html.indexOf('id="directorTimelineViewport"'), 'timeline controls belong directly above the timeline');
  assert.doesNotMatch(html, /id="directorTimelineSettings(?:Btn)?"/);
  assert.match(css, /\.director-timeline-toolbar\s*\{/);
  assert.match(css, /\.director-zoom input\[type="range"\][\s\S]{0,360}--director-zoom-progress/);
  assert.match(app, /function renderDirectorZoomFill\(\)/);
});

test('Director uses friendly seconds while retaining exact frame controls under Advanced', () => {
  for (const id of ['directorSegmentStartSeconds', 'directorSegmentDurationSeconds']) {
    const input = openingTagById(html, id);
    assert.match(input, /type="number"/);
    assert.match(input, /step="0\.01"/);
  }
  assert.match(html, /id="directorInspectorAdvancedBtn"[^>]*aria-controls="directorInspectorAdvanced"/);
  assert.match(openingTagById(html, 'directorInspectorAdvanced'), /\bhidden\b/);
  for (const id of ['directorSegmentStart', 'directorSegmentLength', 'directorTrimStart', 'directorAttentionStrength', 'directorEndFrame']) {
    assert.match(html, new RegExp(`id="${id}"`), `Advanced editing should retain #${id}`);
  }

  assert.match(app, /function directorSecondsToFrames\([^)]*\)[\s\S]{0,260}Math\.round\([\s\S]{0,100}\* DIRECTOR_FPS\)/);
  assert.match(app, /function directorFramesToSeconds\([^)]*\)[\s\S]{0,220}DIRECTOR_FPS[\s\S]{0,120}toFixed\(2\)/);
  assert.match(app, /directorSegmentStartSeconds/);
  assert.match(app, /directorSegmentDurationSeconds/);
});

test('Director auto-fit, partial ranges, contextual inspector, and drag gating are explicit behaviors', () => {
  assert.match(app, /function directorUsesPartialRange\(project/);
  assert.match(app, /const partialRange = directorUsesPartialRange\(project\)/);
  assert.match(app, /range\.hidden = !partialRange/);
  assert.match(app, /directorRangeTools'\)\.hidden = !partialRange/);
  assert.match(app, /function directorAutoFitTimeline\(project/);
  assert.match(app, /function directorAutoFitTimeline\(project[\s\S]{0,220}DIRECTOR_MAX_WINDOW/);
  assert.match(app, /directorPixelsPerSecond = directorAutoFitTimeline\(project\)/);
  assert.match(html, /id="directorRangeTools"[^>]*hidden/);
  assert.match(html, /id="directorAutoFit"/);

  assert.match(openingTagById(html, 'directorInspector'), /\bhidden\b/);
  assert.match(openingTagById(html, 'directorEmptyInspector'), /\bhidden\b/);
  assert.match(app, /function directorOpenInspector\(/);
  assert.match(css, /@media \(min-width: 900px\)[\s\S]*#directorInspector|@media \(min-width: 900px\)[\s\S]*\.director-inspector/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*#directorInspector|@media \(max-width: 720px\)[\s\S]*\.director-inspector/);

  assert.match(app, /directorDragMoved/);
  assert.match(app, /directorSuppressClickUntil/);
  assert.match(app, /const dragThreshold = event\.pointerType === 'touch' \? 10 : 6/);
  assert.match(app, /const cancel = \(\) => \{[\s\S]{0,420}segment\.start = original\.start[\s\S]{0,180}renderDirector\(\)/);
  assert.doesNotMatch(app.match(/const cancel = \(\) => \{[\s\S]*?\n\s*\};\n\s*window\.addEventListener\('pointermove'/)?.[0] || '', /directorOpenInspector\(\)/);
  assert.match(app, /directorTimelineCanvas'\)\.addEventListener\('click'[\s\S]{0,240}directorSuppressClickUntil[\s\S]{0,100}return/);
  assert.match(app, /directorTimelineCanvas'\)\.addEventListener\('click'[\s\S]{0,700}directorDeselect\(\)/);
  assert.match(app, /function directorDeselect\(\)[\s\S]{0,180}state\.directorSelection = null;[\s\S]{0,100}directorCloseInspector\(\)/);
  assert.match(openingTagById(html, 'directorInspectorBackdrop'), /aria-label="Deselect segment"/);
  assert.match(app, /directorInspectorBackdrop'\)\.addEventListener\('click', directorDeselect\)/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.director-inspector-backdrop\s*\{[\s\S]{0,220}position:\s*fixed/);
});

test('Director starts populated timelines at a comfortable scrollable scale', () => {
  assert.match(app, /let directorPixelsPerSecond = 320/);
  assert.match(app, /let directorAutoFit = false/);
  assert.match(app, /function directorCompact\(\)/);
  assert.match(app, /function directorComfortableTimelineScale\(\)/);
  assert.match(app, /visibleSeconds = directorCompact\(\) \? 1\.5 : 3\.25/);
  assert.match(app, /function directorUseComfortableTimelineScale\(\)[\s\S]{0,220}directorAutoFit = false[\s\S]{0,220}directorComfortableTimelineScale\(\)/);
  assert.match(app, /openDirectorMode\(project, options = \{\}\)[\s\S]{0,1200}directorWorkspace'\)\.hidden = false;[\s\S]{0,220}directorUseComfortableTimelineScale\(\)/);
  assert.match(css, /\.director-timeline\s*\{[^}]*overflow-x:\s*auto[^}]*scrollbar-gutter:\s*stable/);
  assert.doesNotMatch(css, /\.director-workspace\.auto-fit \.director-timeline-canvas\s*\{[^}]*width:\s*100%\s*!important/);
  const autoFit = openingTagById(html, 'directorAutoFit');
  assert.match(autoFit, /role="switch"/);
  assert.match(autoFit, /aria-checked="false"/);
  assert.doesNotMatch(autoFit, /\schecked(?:\s|=|>)/);
  const zoom = openingTagById(html, 'directorZoom');
  assert.match(zoom, /min="80"/);
  assert.match(zoom, /max="960"/);
  assert.match(zoom, /value="320"/);
});

test('Director settings use centered app-native animated switches', () => {
  assert.match(openingTagById(html, 'directorSettingsSheet'), /\bdirector-modal-sheet\b/);
  for (const id of ['directorFourK', 'directorContinueAudio', 'directorInpaintAudio', 'directorOverrideAudio', 'directorAutoFit', 'directorSnap', 'directorEndFrame']) {
    const control = openingTagById(html, id);
    assert.match(control, /<button\b/);
    assert.match(control, /role="switch"/);
    assert.match(control, /aria-checked="(?:true|false)"/);
  }
  const directorSettingsStart = html.lastIndexOf('<div', html.indexOf('id="directorSettingsSheet"'));
  let directorSettings = '';
  for (let depth = 0, tag = /<\/?div\b/g, match = (tag.lastIndex = directorSettingsStart, tag.exec(html)); match; match = tag.exec(html)) {
    depth += match[0] === '<div' ? 1 : -1;
    if (depth === 0) { directorSettings = html.slice(directorSettingsStart, match.index); break; }
  }
  assert.ok(directorSettings.length > 200, 'found the Director settings dialog');
  assert.doesNotMatch(directorSettings, /type="checkbox"/);
  assert.match(app, /function wireDirectorToggle\(id, onChange\)/);
  assert.match(css, /\.director-modal-sheet\s*\{[^}]*align-items:\s*center/);
  assert.match(css, /\.director-setting-toggle\[aria-checked="true"\]/);
  assert.match(css, /\.director-settings-advanced\[open\][\s\S]{0,260}rotate\(45deg\)/);
});

test('Director output settings reuse the site resolution, duration, playback, and random-seed conventions', () => {
  for (const id of ['directorDurationSlider', 'directorDurationRange', 'directorResolutionPicker', 'directorAspectRow', 'directorSizeSeg', 'directorSmoothRow']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(html, /id="director(?:Width|Height|Smooth|IcLora)"/);
  for (const label of ['24 fps', '48 fps · RIFE', '72 fps · RIFE']) assert.match(html, new RegExp(label.replace('·', '·')));
  assert.match(html, /Seed[\s\S]{0,100}blank uses a new random seed/);
  assert.match(app, /function renderDirectorResolutionPicker\(\)/);
  assert.match(app, /dimensionsForMegapixels\(aspect\.ar, sizeMatches \? selectedMp : 1\)/);
  assert.match(app, /function renderDirectorDurationControl\(\)/);
  assert.match(app, /output\.seed !== '' && output\.seed != null/);
  assert.match(app, /directorDurationRange'\)\.addEventListener\('input'/);
  assert.match(css, /\.director-resolution-picker/);
  assert.match(css, /\.director-field-grid \.duration-slider-value/);
});

test('Relative timeline insertion makes room instead of rejecting an occupied adjacent frame', () => {
  assert.match(app, /function directorInsertRelative\(track, anchor, side, length\)/);
  assert.match(app, /const shifted = directorTrackSegments\(track\)\.filter\(\(segment\) => segment\.start >= insertionFrame\)/);
  assert.match(app, /shifted\.forEach\(\(segment\) => \{ segment\.start \+= length; \}\)/);
  assert.match(app, /project\.durationFrames = Math\.max\(previousDuration, requiredEnd\)/);
  assert.match(app, /anchor && context\.track === track\) start = directorInsertRelative/);
});

test('Director gives instant keyframes usable controls without changing frame precision', () => {
  assert.match(app, /const DIRECTOR_TIMELINE_ACTION_GUTTER = 96/);
  assert.match(app, /function directorSegmentVisualWidth\(segment, ppf\)/);
  assert.match(app, /instantWidth = directorCompact\(\) \? 72 : 80/);
  assert.match(app, /segment\.type === 'image' && segment\.length <= 1 \? instantWidth : 12/);
  assert.match(app, /button\.style\.width = `\$\{directorSegmentVisualWidth\(segment, ppf\)\}px`/);
  assert.match(app, /button\.classList\.toggle\('compact', segment\.length \* ppf < 40\)/);
  assert.match(app, /project\.durationFrames \* ppf \+ DIRECTOR_TIMELINE_ACTION_GUTTER/);
  assert.match(css, /\.director-segment\.instant::after/);
  assert.match(app, /thumbnail\.className = 'director-segment-thumbnail'/);
  assert.match(app, /thumbnail\.src = `\/api\/input\?name=\$\{encodeURIComponent\(segment\.imageFile\)\}`/);
  assert.match(app, /if \(segment\.type === 'image'\)[\s\S]{0,900}button\.append\(thumbnail, fallback\)/);
  assert.match(css, /\.director-segment-thumbnail\s*\{[^}]*object-fit:\s*cover/);
  assert.match(app, /function directorRevealSelection\(\)/);
  assert.match(app, /const visibleLeft = viewportRect\.left \+ 8/);
  assert.match(app, /directorSelect\(track, segment\.id, \{ openInspector: false, reveal: false \}\)/);
  assert.match(app, /requestAnimationFrame\(directorRevealSelection\)/);
});

test('Director keeps compact sequence metadata beside the shared generation dock', () => {
  assert.match(html, /<footer[^>]*class="[^"]*director-summary[^"]*"/);
  assert.match(html, /id="directorSummaryLabel"/);
  assert.doesNotMatch(html, /id="directorGenerate"/);
  assert.match(app, /directorSummaryLabel/);
  assert.match(app, /(?:Full sequence|Selected range)/);
  assert.match(app, /if \(state\.directorOpen\) return state\.directorProject\?\.extensionSource \? 'Generate Extension' : 'Generate Video'/);
  assert.match(css, /\.director-summary\s*\{[^}]*position:\s*static;[^}]*background:\s*transparent/);
  assert.doesNotMatch(css, /\.director-summary \.btn-generate/);
});

test('streamlined Director modes dock sequence metadata inside the setup card', () => {
  assert.match(css, /\.director-workspace\[data-composer-mode="extend"\] \.director-preset,[\s\S]{0,240}grid-column:\s*1[\s\S]{0,120}margin-bottom:\s*0[\s\S]{0,80}padding-bottom:\s*67px/);
  assert.match(css, /\.director-workspace\[data-composer-mode="extend"\] \.director-summary,[\s\S]{0,280}grid-row:\s*4;\s*grid-column:\s*1[\s\S]{0,180}padding:\s*0 28px 26px/);
  assert.match(css, /\.director-workspace\[data-composer-mode="extend"\] \.director-summary > div,[\s\S]{0,280}border-top:\s*1px solid var\(--line\)/);
  assert.match(css, /@media \(max-width:\s*720px\)[\s\S]*?\.director-workspace\[data-composer-mode="extend"\] \.director-summary small,[\s\S]{0,200}grid-column:\s*1 \/ -1/);
});

test('Director generation uses the shared progress card and queue lifecycle', () => {
  assert.match(app, /function setDirectorProgressLocation\(inDirector\)/);
  assert.match(app, /if \(preview\.parentElement !== home\) home\.insertBefore\(preview, home\.firstElementChild\)/);
  assert.match(app, /preview\.classList\.remove\('director-live-preview'\)/);
  assert.match(app, /function openDirectorMode[\s\S]{0,1300}setDirectorProgressLocation\(true\)/);
  assert.match(app, /function closeDirectorMode[\s\S]{0,700}setDirectorProgressLocation\(false\)/);
  assert.match(app, /async function generateDirector\(\)[\s\S]{0,900}setGenerating\(true, 'Queued…'\)[\s\S]{0,1100}queueRefreshSoon\(\)/);
  assert.match(app, /async function generateDirector\(\)[\s\S]{0,1900}catch \(requestError\) \{[\s\S]{0,100}setGenerating\(false\)/);
  assert.match(app, /\$\('#generateBtn'\)\.addEventListener\('click', async \(\) => \{[\s\S]{0,300}if \(state\.directorOpen\) \{[\s\S]{0,80}await generateDirector\(\)/);
  assert.match(app, /async function generateDirector\(\)[\s\S]{0,700}const button = \$\('#generateBtn'\)/);
  assert.doesNotMatch(css, /\.director-workspace > \.director-live-preview/);
});

test('Director reuses the desktop creation surface alongside the Library rail', () => {
  assert.doesNotMatch(css, /\.director-open #desktopStage[^\n{]*\{\s*display:\s*none/);
  assert.doesNotMatch(css, /\.director-open #genDock\s*\{\s*display:\s*none/);
  assert.match(css, /@media \(min-width: 1180px\)[\s\S]*body\.director-open \.studio-workspace\s*\{[^}]*grid-template-columns:\s*var\(--studio-left-width\) minmax\(420px,1fr\) var\(--studio-right-width\)/);
  assert.match(css, /@media \(min-width: 1180px\)[\s\S]*body\.director-open #view-create\s*\{[^}]*grid-column:\s*1;/);
  assert.match(css, /body\.director-open #desktopStage\s*\{[^}]*display:\s*grid;[^}]*grid-column:\s*2;/);
  assert.match(css, /body\.director-open #view-gallery\s*\{[^}]*display:\s*block;[^}]*grid-column:\s*3;/);
  assert.match(css, /body\.director-open \.director-workflow-cards\s*\{[^}]*grid-template-columns:\s*minmax\(0,1fr\)/);
  assert.match(css, /body\.director-open \.director-timeline-toolbar\s*\{[^}]*display:\s*flex;[^}]*overflow-x:\s*auto/);
  assert.match(app, /const compact = directorCompact\(\)[\s\S]{0,340}backdrop\.hidden = !compact/);
});

test('Director projects autosave, import, export, preflight media, and restore from gallery metadata', () => {
  assert.match(app, /profileStorageKey\('ks-director'\)/);
  assert.match(app, /profileStorageKey\('ks-director-mode'\)/);
  assert.match(app, /localStorage\.setItem\(modeKey, state\.directorComposerMode\)/);
  assert.match(app, /directorProject: directorSerializableProject\(\)/);
  assert.match(app, /directorNormalizeClientProject\(JSON\.parse\(await file\.text\(\)\)\)/);
  assert.match(app, /new Blob\(\[.*JSON\.stringify\(directorSerializableProject\(\)/s);
  assert.match(app, /api\('\/api\/director\/assets'/);
  assert.match(app, /directorMissingAssets\.has\(assetName\)/);
  assert.match(app, /info\.workflow === 'director' && info\.directorProject/);
  assert.match(app, /const savedOutput = project\.output && typeof project\.output === 'object'/);
  assert.match(app, /const savedLoras = Array\.isArray\(savedOutput\.loras\)/);
  assert.match(app, /const legacyStoryboard = !project\.extensionSource[\s\S]{0,300}segment\.type === 'image' \|\| segment\.type === 'motion_video'/);
  assert.match(app, /openDirectorMode\(project, \{ mode: composerMode \}\)/);
  assert.match(app, /composerMode: state\.directorComposerMode/);
  assert.match(app, /batchSeed: baseSeed/);
  assert.match(app, /if \(info\?\.workflow === 'director'\) return 'LTX 2\.3 Director'/);
  assert.match(server, /route === '\/api\/director\/assets'/);
  assert.match(server, /route === '\/api\/director\/generate'/);
  assert.match(server, /workflow: 'director',/);
  assert.match(server, /const directorProject = Object\.assign/);
  assert.match(server, /directorComposerMode,/);
  assert.match(server, /batch: requestedBatch/);
  assert.match(server, /seed: requestedSeed \?\? seed/);
  assert.match(server, /loras: savedLoras/);
});

test('Director keeps mobile storyboard text focused while the software keyboard resizes the viewport', () => {
  assert.match(app, /window\.addEventListener\('resize'[\s\S]{0,240}active\?\.closest\('#directorWorkspace'\)[\s\S]{0,140}active\.matches\('input, textarea, select, \[contenteditable\]'\)\) return/);
  assert.match(app, /window\.matchMedia\('\(pointer: fine\)'\)\.matches[\s\S]{0,180}data-director-story-id/);
  assert.match(app, /contextmenu'[\s\S]{0,180}!event\.target\.closest\('button,input,textarea,select,a,\[contenteditable\]'\)/);
  assert.match(css, /\.director-keyframe-copy textarea[^}]*touch-action:\s*manipulation/);
});

test('Video model cards are centered and Director uses a neutral selected treatment', () => {
  assert.match(css, /\.video-choice-grid :is\(\.chip\[data-engine\], \.chip\[data-image-engine\], \.video-model-option\)\s*\{[^}]*justify-items:\s*center;[^}]*text-align:\s*center/);
  assert.match(css, /\.video-choice-grid \.video-model-option\s*\{[^}]*border-color:\s*var\(--line\);[^}]*background:\s*rgba\(255,255,255,\.025\)/);
  assert.match(css, /\.director-model-options \.video-model-option\.active\s*\{[^}]*border-color:\s*rgba\(226,232,255,\.3\);[^}]*box-shadow:\s*none/);
});

test('Director generation remains a separate dependency and uses literal prompts', () => {
  assert.match(app, /if \(state\.directorOpen\) components\.add\('ltxdirector'\)/);
  assert.match(app, /api\('\/api\/director\/generate'/);
  assert.match(server, /ltxdirector: \['LTXDirector', 'LTXDirectorGuide', 'LTXDirectorCropGuides'\]/);
  assert.match(server, /enhance: false/);
  assert.match(html, /WhatDreamsCost \(GPL-3\.0\)/);
  assert.match(html, /LTX-2\.3-22b-IC-LoRA-Ingredients/);
});
