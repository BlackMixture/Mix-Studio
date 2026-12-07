'use strict';

// Features that can be made supporter-only. Listing a feature here does not
// lock it: a feature is exclusive only when public/supporter-config.json names
// it under "exclusive". Routes are the POST endpoints that start the feature's
// work. Viewing, exporting and organizing existing results is never gated.
const FEATURES = Object.freeze([
  { id: 'smart-mode', label: 'Smart mode', description: 'Plan and run multi-shot productions from one brief.',
    routes: ['/api/smart/plan', '/api/smart/transcribe', '/api/smart/runs'],
    patterns: [/^\/api\/smart\/runs\/[a-f0-9]+\/(?:resume|retry|references\/[a-f0-9-]+\/reroll)$/] },
  { id: 'director', label: 'LTX Director', description: 'Multi-shot video with per-shot prompts and timing.',
    routes: ['/api/director/generate'] },
  { id: 'photo-to-3d', label: 'Photo to 3D', description: 'Turn photos and video into explorable 3D scenes.',
    routes: ['/api/splats/photo', '/api/splats/create', '/api/splats/video'],
    patterns: [/^\/api\/splats\/[\w-]+\/refine$/] },
  { id: 'video-finishing', label: 'Video finishing', description: 'Video upscaling, frame interpolation and alpha export.',
    routes: ['/api/video/upscale', '/api/video/interpolate', '/api/video/alpha'] },
  { id: 'supporter-packs', label: 'Supporter Mix Packs', description: 'Install Mix Packs published for supporters.',
    routes: [] },
].map(feature => Object.freeze({ patterns: [], ...feature })));

const FEATURE_IDS = Object.freeze(FEATURES.map(feature => feature.id));

function featureForRoute(method, route) {
  if (method !== 'POST') return null;
  return FEATURES.find(feature => feature.routes.includes(route) || feature.patterns.some(pattern => pattern.test(route))) || null;
}

module.exports = { FEATURES, FEATURE_IDS, featureForRoute };