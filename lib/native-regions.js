'use strict';

const { DEFAULT_REGION_SETTINGS } = require('./regional-workflows');
const fail = (message) => { throw Object.assign(new Error(message), { code: 'native_regions', status: 400 }); };
function value(input, fallback, min, max) {
  const n = input === undefined ? fallback : Number(input);
  if (!Number.isFinite(n) || n < min || n > max) fail(`Choose a regional value between ${min} and ${max}.`);
  return n;
}
function validateRegions(regions = [], settings) {
  if (!Array.isArray(regions) || regions.length > 8) fail('Choose up to eight regions.');
  if (settings !== undefined && (!settings || typeof settings !== 'object' || Array.isArray(settings)
    || Object.keys(settings).some((key) => !Object.hasOwn(DEFAULT_REGION_SETTINGS, key)))) fail('Choose supported regional settings.');
  const opts = { ...DEFAULT_REGION_SETTINGS, ...settings };
  for (const [key, max] of Object.entries({ seamFeather: 0.5, blendOverride: 1, baseStrength: 2, refStrength: 2, refStartPercent: 1, refEndPercent: 1, refFeather: 0.5 })) opts[key] = value(opts[key], DEFAULT_REGION_SETTINGS[key], 0, max);
  if (typeof opts.includeBackground !== 'boolean') fail('Background guidance must be on or off.');
  const ids = new Set();
  const result = regions.map((region, index) => {
    if (!region || typeof region !== 'object' || Array.isArray(region)
      || Object.keys(region).some((key) => !['id', 'description', 'refinedDescription', 'x', 'y', 'w', 'h', 'lora', 'refImageName', 'color', 'enhance'].includes(key))) fail('Choose supported region controls.');
    if (region.enhance !== undefined && region.enhance !== false) fail('Per-region prompt enhancement is not available yet.');
    const id = region.id ?? `region-${index + 1}`;
    if (typeof id !== 'string' || !id || id.length > 120 || ids.has(id)) fail('Each region needs a unique ID of up to 120 characters.');
    ids.add(id);
    const output = { id, enhance: false };
    for (const key of ['description', 'refinedDescription']) {
      if (region[key] !== undefined && (typeof region[key] !== 'string' || region[key].length > 4000)) fail('Region descriptions must contain at most 4,000 characters.');
      output[key] = (region[key] || '').trim();
    }
    for (const key of ['x', 'y', 'w', 'h']) output[key] = value(region[key], NaN, ['w', 'h'].includes(key) ? 0.03 : 0, 1);
    if (output.x + output.w > 1.000001 || output.y + output.h > 1.000001) fail('Keep each region inside the image.');
    if (region.lora !== undefined) {
      const lora = region.lora;
      if (!lora || typeof lora !== 'object' || Object.keys(lora).some((key) => !['id', 'strength'].includes(key)) || !/^[a-f0-9]{24}$/.test(lora.id)) fail('Choose a region LoRA from your model library.');
      output.lora = { id: lora.id, strength: value(lora.strength, 1, -2, 2) };
    }
    if (region.refImageName) {
      if (typeof region.refImageName !== 'string' || !/^[\w.-]+$/.test(region.refImageName)) fail('Choose an uploaded region reference image.');
      output.refImageName = region.refImageName;
    }
    if (region.color) {
      if (typeof region.color !== 'string' || !/^#[a-f0-9]{6}$/i.test(region.color)) fail('Choose a valid region color.');
      output.color = region.color;
    }
    if (!output.description && !output.refinedDescription && !output.lora && !output.refImageName) fail('Add text, a LoRA, or a reference to each region.');
    return output;
  });
  if (!result.length && settings !== undefined) fail('Add a region before changing its settings.');
  return result.length ? { regions: result, regionSettings: opts } : {};
}
function reusableRegions(regions = []) {
  return regions.map(({ lora, ...region }) => ({ ...region, lora: lora?.id || 'None', strength: lora?.strength ?? 1, enabled: true, enhance: false }));
}
module.exports = { validateRegions, reusableRegions };
