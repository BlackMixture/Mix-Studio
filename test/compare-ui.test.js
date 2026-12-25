'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');

test('upscale comparison supports synchronized zoom, pan, reveal, and image dimensions', () => {
  for (const id of ['cmpBMask', 'cmpRevealMode', 'cmpMoveMode', 'cmpZoomOut', 'cmpZoomIn', 'cmpActual', 'cmpFit', 'cmpZoomValue', 'cmpDimensions']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(app, /const compareState = \{/);
  assert.match(app, /function setCompareZoom\(value, clientX, clientY\)/);
  assert.match(app, /function actualSizeCompare\(\)/);
  assert.match(app, /gesture\?\.kind === 'pinch'/);
  assert.match(app, /stage\.addEventListener\('wheel'/);
  assert.match(app, /stage\.addEventListener\('dblclick'/);
  assert.match(app, /stage\.addEventListener\('keydown'/);
  assert.match(app, /#cmpBMask/);
  assert.match(css, /\.compare-upscaled-mask \{[\s\S]*clip-path: inset\(0 0 0 var\(--split, 50%\)\)/);
  assert.match(css, /\.compare-stage\.mode-pan \{ cursor: grab; \}/);
  assert.match(css, /\.compare-console \{[\s\S]*background: #000/);
  assert.match(html, /id="cmpDivider"><span[^>]*><svg[\s\S]*M5 12h14/);
  assert.match(css, /\.compare-divider \{[\s\S]*width: 1px/);
});

test('switching images preserves the crop, reveal point and chosen split gesture', () => {
  const controls = ['original', 'split', 'result'].map(view => ({
    dataset: { view },
    setAttribute(key, value) { this[key] = value; },
  }));
  const stage = { dataset: {}, querySelectorAll: () => controls };
  const percent = {};
  const compareState = { view: 'split', split: 32.5, zoom: 2.8, x: -42, y: 15, mode: 'reveal' };
  const before = { ...compareState };
  const ctx = {
    compareState,
    $: selector => ({ '#cmpStage': stage, '#cmpRevealValue': percent })[selector],
    setCompareMode(mode) { compareState.mode = mode; },
  };
  vm.runInNewContext(app.slice(app.indexOf('function compareGesture('), app.indexOf('function setCompareMode(')), ctx);
  for (const view of ['original', 'result', 'split']) {
    ctx.setCompareView(view);
    assert.equal(stage.dataset.view, view);
    assert.equal(percent.hidden, view !== 'split');
    assert.deepEqual(controls.filter(b => b['aria-pressed'] === 'true').map(b => b.dataset.view), [view]);
    assert.equal(ctx.compareGesture(), view === 'split' ? 'reveal' : 'pan');
    assert.deepEqual(compareState, { ...before, view });
  }
  compareState.mode = 'pan';
  ctx.setCompareView('result');
  ctx.setCompareView('split');
  assert.equal(ctx.compareGesture(), 'pan');
  // The demo uses the same controls without mutating the open pair.
  const preview = { dataset: {}, querySelectorAll: () => [] };
  ctx.selectComparisonImage(preview, 'original');
  assert.equal(compareState.view, 'split');
  assert.equal(stage.dataset.view, 'split');
});

test('comparison offers touch and keyboard controls with a reduced-motion option', () => {
  for (const [id, key] of [['cmpOriginal', 'A'], ['cmpResult', 'B'], ['cmpSplit', 'S']]) {
    assert.match(html, new RegExp(`<button [^>]*id="${id}"[^>]*aria-keyshortcuts="${key}"`));
  }
  assert.match(app, /event\.target\.closest\('\.compare-views'\) \|\| [^\n]+return;/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{\s+\.compare-views::before,[^}]+transition: none/);
});
