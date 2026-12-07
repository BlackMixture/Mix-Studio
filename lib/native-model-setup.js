'use strict';

const OPTIONS = Object.freeze({
  krea2: { turbo: 'boolean', identityEdit: 'boolean', imageGuideMode: ['depth'] },
  klein: { variant: ['klein9', 'klein4'] },
  h3: { mode: ['frames', 'reference'], turbo: 'boolean' },
  qwen21: {},
  qwen: { quality: ['fast', 'quality'] },
  ltx25: { quality: ['fast', 'quality'] },
  ltx25_alpha: { alphaModelMode: ['configured', 'int8'] },
  wan: { mode: ['i2v', 't2v'], quality: ['fast', 'quality'] },
  eros: {},
  scail: {},
  ltx_faceid: {},
  smart_mask: {},
  upscale: { method: ['neural', 'lanczos', 'seedvr2'] },
});

function modelSetupRequest(body) {
  const invalid = () => Object.assign(new Error('Choose a supported model setup and its available options.'), {
    status: 400, code: 'model_setup_invalid',
  });
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.engine !== 'string' || !Object.hasOwn(OPTIONS, body.engine)) throw invalid();
  const allowed = OPTIONS[body.engine], options = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'engine') continue;
    if (key === 'unclassifiedReviewToken') {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw invalid();
      continue;
    }
    if (!Object.hasOwn(allowed, key)) throw invalid();
    const choices = allowed[key];
    if (choices === 'boolean' ? typeof value !== 'boolean' : !choices.includes(value)) throw invalid();
    options[key] = value;
  }
  return { engine: body.engine, options, ...(body.unclassifiedReviewToken ? { review: { unclassifiedReviewToken: body.unclassifiedReviewToken } } : {}) };
}

module.exports = { modelSetupRequest };
