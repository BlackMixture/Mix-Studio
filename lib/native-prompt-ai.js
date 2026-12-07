'use strict';
const fs = require('node:fs/promises');
const { externalLlmRequest, normalizeExternalLlmSettings, normalizeLmStudioUrl, normalizeOllamaUrl } = require('./external-llm');
const { promptEnhanceParts, videoPromptEnhanceParts, motionPromptEnhanceParts, videoPromptRevisionParts, cleanGeneratedPrompt, ENHANCE_TAIL } = require('./prompt-enhance');
const { imagePromptRevisionParts, IMAGE_RECREATION_INSTRUCTION } = require('./image-prompt');
const { validatedH3Prompt, h3AuthoredTextSegments, appendH3ValidationFeedback } = require('./h3-prompt-validation');
const VIDEO = new Set(['h3', 'ltx25', 'eros', 'wan', 'scail']);
const GENERATION = new Set(['krea2', 'qwen', 'qwen21', 'klein4', ...VIDEO]);
const SETTING_KEYS = Object.freeze(['externalLlmProvider', 'externalLlmLocalProvider', 'externalLlmExternalProvider', 'externalLlmOpenAiModel', 'externalLlmGeminiModel', 'externalLlmOllamaUrl', 'externalLlmOllamaModel', 'externalLlmLmStudioUrl', 'externalLlmLmStudioModel', 'externalLlmOpenAiApiKey', 'externalLlmGeminiApiKey', 'externalLlmImageRevise', 'externalLlmImageEnhance', 'externalLlmVideoRevise', 'externalLlmVideoEnhance', 'clearExternalLlmOpenAiApiKey', 'clearExternalLlmGeminiApiKey']);
const problem = (message, code = 'native_prompt_ai', status = 400) => Object.assign(new Error(message), { code, status });
// builtIn: the Krea 2 text encoder can answer prompt-writing requests on this machine.
// It covers the prompt assistant, image descriptions and Auto Motion. Enhance during a
// generation still uses an external provider (Krea 2 text-to-image has its own).
function providerStatus(provider, builtIn = false) {
  const selected = provider?.provider || 'local';
  const local = builtIn === true && selected === 'local';
  const configured = ['ollama', 'lmstudio', 'openai', 'gemini'].includes(selected) && !!provider.model
    && (!['openai', 'gemini'].includes(selected) || !!provider.apiKey);
  return { configured, provider: selected, label: selected === 'local' ? (local ? 'Built-in · Krea 2 text encoder' : 'Built-in Krea Enhance') : provider.label,
    model: selected === 'local' ? '' : provider.model || '', enhance: configured, autoMotion: configured || local,
    revise: configured || local, describe: configured || local, builtIn: local };
}
function settingsResponse(settings, env = process.env) {
  const normalized = normalizeExternalLlmSettings(settings);
  return { ...normalized, externalLlmOpenAiApiKeyConfigured: !!(settings.externalLlmOpenAiApiKey || env.OPENAI_API_KEY),
    externalLlmGeminiApiKeyConfigured: !!(settings.externalLlmGeminiApiKey || env.GEMINI_API_KEY || env.GOOGLE_API_KEY),
    externalLlmOpenAiApiKeyStored: !!settings.externalLlmOpenAiApiKey, externalLlmGeminiApiKeyStored: !!settings.externalLlmGeminiApiKey };
}
function applySettings(settings, body) {
  const next = { ...settings };
  for (const key of SETTING_KEYS) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (key.startsWith('clear') || /(?:Revise|Enhance)$/.test(key)) {
      if (typeof value !== 'boolean') throw problem('Prompt AI switches must be on or off.');
      if (!key.startsWith('clear')) next[key] = value;
    } else {
      if (typeof value !== 'string' || value.length > 1000) throw problem('Enter a valid prompt provider setting.');
      if (value.trim()) next[key] = value.trim();
      else if (!key.endsWith('ApiKey')) next[key] = '';
    }
  }
  if (body.externalLlmProvider !== undefined && !['local', 'ollama', 'lmstudio', 'openai', 'gemini'].includes(body.externalLlmProvider)) throw problem('Choose a supported prompt provider.');
  try {
    if (Object.hasOwn(body, 'externalLlmOllamaUrl')) next.externalLlmOllamaUrl = normalizeOllamaUrl(body.externalLlmOllamaUrl);
    if (Object.hasOwn(body, 'externalLlmLmStudioUrl')) next.externalLlmLmStudioUrl = normalizeLmStudioUrl(body.externalLlmLmStudioUrl);
  } catch (error) { throw problem(error.message); }
  if (body.clearExternalLlmOpenAiApiKey) next.externalLlmOpenAiApiKey = '';
  if (body.clearExternalLlmGeminiApiKey) next.externalLlmGeminiApiKey = '';
  return Object.assign(next, normalizeExternalLlmSettings(next));
}
function requestOptions(params) {
  const images = params.refImages || [], mode = params.mode || params.h3Mode || 'frames';
  const tokens = mode === 'reference' ? [
    ...images.map((_, index) => `<Picture ${index + 1}>`),
    ...(params.refVideos || []).map((_, index) => `<Video ${index + 1}>`),
    ...(params.refAudios || []).map((_, index) => `<Audio ${index + 1}>`),
  ] : [];
  return { engine: params.engine, seconds: params.seconds || params.frames / (params.fps || 24) || 5, mode,
    hasImage: !!images.length, hasFirstImage: mode !== 'reference' && !!images[0], hasFirstFrame: mode !== 'reference' && !!images[0],
    hasLastImage: mode !== 'reference' && !!images[1], hasLastFrame: mode !== 'reference' && !!images[1],
    allowedReferenceTokens: params.allowedReferenceTokens || tokens, preserveAuthoredText: true,
    allowDialogueFormatFallback: true, advisoryStructure: true, useFallbackOnEmpty: false };
}
function cleanOutput(raw) {
  const text = String(raw || '');
  // Never turn an unfinished reasoning block into the generation prompt.
  if (/<think>/i.test(text) && !/<\/think>/i.test(text)) return '';
  if (/<final_prompt>/i.test(text) && !/<\/final_prompt>/i.test(text)) return '';
  return cleanGeneratedPrompt(text, '').slice(0, 8000);
}
async function readImage(file) {
  const original = await fs.lstat(file);
  if (!original.isFile() || original.isSymbolicLink()) throw problem('Prompt reference images must be regular files.');
  const handle = await fs.open(file, require('node:fs').constants.O_RDONLY | (require('node:fs').constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== original.ino || stat.dev !== original.dev || stat.size <= 0 || stat.size > 20 * 1024 * 1024) throw problem('Prompt reference images must be regular files of up to 20 MB.');
    const data = await handle.readFile();
    const mimeType = data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png'
      : data[0] === 255 && data[1] === 216 ? 'image/jpeg'
        : data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : '';
    if (!mimeType) throw problem('Use a PNG, JPEG, or WebP image for prompt assistance.');
    return { data, mimeType };
  } finally { await handle.close(); }
}
function createNativePromptAi({ getProvider, getSettings = () => ({}), resolveInput, request = externalLlmRequest, timeoutMs = 180000,
  localRequest = null, localAvailable = () => false, localTimeoutMs = 420000 }) {
  const builtIn = () => { try { return typeof localRequest === 'function' && localAvailable() === true; } catch { return false; } };
  const status = () => providerStatus(getProvider(), builtIn());
  async function run(action, params, { profileId, signal, onProgress = () => {} } = {}) {
    const provider = { ...getProvider() }; // One request uses one explicitly selected configuration.
    const state = providerStatus(provider, builtIn());
    const useLocal = !state.configured && state.builtIn && ['motion', 'image', 'revise', 'test'].includes(action);
    if (!state.configured && !useLocal) throw problem('Choose and configure an external Prompt AI provider in Preferences first.', 'native_prompt_setup', 409);
    if (!['enhance', 'motion', 'image', 'revise', 'test'].includes(action)) throw problem('Choose a supported prompt action.');
    if (params.engine && !GENERATION.has(params.engine)) throw problem('Choose a supported native image or video engine.');
    const names = params.refImages || [];
    const maxImages = params.engine === 'qwen21' ? 10 : 8;
    if (!Array.isArray(names) || names.length > maxImages || names.some((name) => typeof name !== 'string' || !/^[\w.-]+$/.test(name))) throw problem(`Choose up to ${maxImages} owned reference images.`);
    const prompt = String(params.prompt || '').trim(), change = String(params.changeRequest || '').trim();
    if (prompt.length > 8000 || change.length > 1200 || (action === 'revise' && !change)) throw problem('Enter a prompt up to 8,000 characters and a revision up to 1,200 characters.');
    if (['motion', 'image'].includes(action) && !names.length) throw problem('Attach a source image first.');
    const controller = new AbortController(), abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    const timer = setTimeout(() => controller.abort(problem('Prompt assistance timed out.', 'prompt_timeout', 504)), useLocal ? Math.max(timeoutMs, localTimeoutMs) : timeoutMs); timer.unref?.();
    try {
      controller.signal.throwIfAborted();
      const images = [];
      // The built-in encoder reads the image files itself, so they are not loaded here.
      if (!useLocal) for (const name of names) { images.push(await readImage(await resolveInput(name, profileId, 'image'))); controller.signal.throwIfAborted(); }
      const opts = requestOptions(params), video = VIDEO.has(params.engine) || params.kind === 'video';
      let parts = action === 'test' ? { instruction: 'Follow the user request exactly.', userInput: 'Reply with exactly: Connection ready' }
        : action === 'image' ? { instruction: IMAGE_RECREATION_INSTRUCTION, userInput: ENHANCE_TAIL }
          : action === 'motion' ? motionPromptEnhanceParts(prompt, opts)
            : action === 'revise' ? (video ? videoPromptRevisionParts(prompt, change, opts) : imagePromptRevisionParts(prompt, change, { hasImage: !!images.length }))
              : video ? videoPromptEnhanceParts(prompt, opts) : promptEnhanceParts(getSettings().systemPrompt || 'Write a concrete, coherent image generation prompt preserving the user’s intent.', prompt);
      if (params.engine === 'h3' && opts.mode === 'reference') parts.instruction += `\nOnly these reference tokens are available: ${opts.allowedReferenceTokens.join(', ') || '(none)'}. Preserve their meanings and never invent another token.`;
      const call = async (attempt, feedback = '') => {
        controller.signal.throwIfAborted(); onProgress({ stage: 'enhancing-prompt', attempt: attempt + 1, provider: provider.label });
        const refinedParts = feedback ? appendH3ValidationFeedback(parts, feedback) : parts;
        const tokenBudget = action === 'test' ? 64 : params.engine === 'h3' ? (opts.mode === 'reference' ? 1400 : 900) : 768;
        const raw = useLocal ? await localRequest({ instruction: refinedParts.instruction, userInput: refinedParts.userInput, imageNames: names,
          maxTokens: tokenBudget, profileId, signal: controller.signal }) : await request({ ...provider, ...refinedParts, images, ...(params.engine === 'qwen21' ? { maxImages: 10 } : {}), maxTokens: action === 'test' ? 64 : params.engine === 'h3' ? (opts.mode === 'reference' ? 1400 : 900) : 768, signal: controller.signal,
          fetchImpl: (url, init) => globalThis.fetch(url, { ...init, redirect: 'error' }) });
        controller.signal.throwIfAborted();
        const cleaned = cleanOutput(raw);
        if (params.engine === 'h3' && action !== 'revise' && h3AuthoredTextSegments(prompt).some((text) => !cleaned.includes(text))) return '';
        return cleaned;
      };
      let refined;
      if (params.engine === 'h3' && action !== 'test') refined = await validatedH3Prompt(call, prompt || change, { ...opts, referenceSource: `${prompt}\n${change}`, authoredTextSource: prompt });
      else { refined = await call(0); if (!refined) refined = await call(1); }
      if (!refined) throw problem('The prompt provider returned no finished prompt. Try again or disable Enhance.', 'prompt_empty', 502);
      return { prompt: refined, provider: provider.provider, model: useLocal ? 'Krea 2 text encoder' : provider.model };
    } catch (error) {
      if (controller.signal.aborted) throw signal?.aborted ? problem('Prompt assistance cancelled.', 'cancelled', 409) : problem('Prompt assistance timed out.', 'prompt_timeout', 504);
      if (error.status) throw error;
      // Providers can echo credentials or input content in error bodies. Never forward them.
      throw problem('The selected Prompt AI provider could not complete the request. Check its connection, model, and image support in Preferences.', 'native_prompt_failed', 502);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  async function prepare(params, context) {
    if (!GENERATION.has(params.engine) || (!params.enhance && !params.autoMotionPrompt)) return null;
    if (params.preparedMotionPrompt) return { prompt: params.prompt, provider: 'prepared', model: '' };
    return run(params.autoMotionPrompt ? 'motion' : 'enhance', params, context);
  }
  return { status, run, prepare };
}
module.exports = { createNativePromptAi, providerStatus, settingsResponse, applySettings, SETTING_KEYS, requestOptions, cleanOutput, readImage };
