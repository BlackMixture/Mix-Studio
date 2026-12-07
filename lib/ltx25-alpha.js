'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const ALPHA_LORA = 'ltx-2.5-22b-ic-lora-alpha-gen-0.9.safetensors';
const REQUIRED_NODES = ['UNETLoader', 'CLIPLoader', 'VAELoader', 'LTXICLoRALoaderModelOnly', 'LTXAddVideoICLoRAGuide', 'LoadVideo', 'GetVideoComponents', 'CLIPTextEncode', 'LTXVConditioning', 'EmptyLTXVLatentVideo', 'LTXVEmptyLatentAudio', 'LTXVConcatAVLatent', 'RandomNoise', 'CFGGuider', 'KSamplerSelect', 'ManualSigmas', 'SamplerCustomAdvanced', 'LTXVSeparateAVLatent', 'LTXVCropGuides', 'VAEDecodeTiled', 'ImageFromBatch', 'ImageCrop', 'CreateVideo', 'SaveVideo'];
function reject(message) { return Object.assign(new Error(message), { status: 400 }); }
function alphaPlan({ width, height, frames, fps }) {
  if (![width, height, frames].every(Number.isInteger) || width < 32 || height < 32 || frames < 2 || !(fps >= 1 && fps <= 120)) throw reject('Could not read reliable video dimensions, frame count, and frame rate.');
  if (width > 1920 || height > 1088) throw reject('Alpha Gen supports up to 1920 × 1088. Resize this clip before processing.');
  if (width % 2 || height % 2) throw reject('Alpha matte MP4 output requires even video dimensions. Resize this clip first.');
  if (frames > 145) throw reject('Alpha Gen supports up to 145 frames per clip (121 recommended). Trim or split this video first.');
  return { width, height, frames, fps, paddedWidth: Math.max(64, Math.ceil(width / 32) * 32), paddedHeight: Math.max(64, Math.ceil(height / 32) * 32), paddedFrames: Math.ceil((frames - 1) / 8) * 8 + 1 };
}
function alphaReadiness(info, settings) {
  const missingNodes = REQUIRED_NODES.filter(name => !info[name]);
  const specs = [
    ['ltx25AlphaUnet', 'UNETLoader', 'unet_name'], ['ltx25AlphaTextEncoder', 'CLIPLoader', 'clip_name'],
    ['ltx25VideoVae', 'VAELoader', 'vae_name'], ['ltx25AudioVae', 'VAELoader', 'vae_name'],
    ['ltx25AlphaLora', 'LTXICLoRALoaderModelOnly', 'lora_name'],
  ];
  const missingModels = specs.filter(([key, node, input]) => {
    const definition = info[node]?.input?.required?.[input];
    const values = Array.isArray(definition?.[0]) ? definition[0] : definition?.[1]?.options;
    return !Array.isArray(values) || !values.includes(settings[key]);
  }).map(([key]) => key);
  return { ready: !missingNodes.length && !missingModels.length, missingNodes, missingModels };
}
function parseAlphaProbe(stderr) {
  const rate = stderr.match(/config in time_base:.*?frame_rate:\s*(\d+)\/(\d+)/);
  const rows = [...stderr.matchAll(/\bn:\s*\d+\s+pts:.*?pts_time:([\d.e+-]+).*?\bs:(\d+)x(\d+)/g)];
  const fps = rate ? Number(rate[1]) / Number(rate[2]) : 0;
  const plan = alphaPlan({ width: Number(rows[0]?.[2]), height: Number(rows[0]?.[3]), frames: rows.length, fps });
  if (rows.some(row => Number(row[2]) !== plan.width || Number(row[3]) !== plan.height)) throw reject('Alpha Gen requires a clip with a consistent resolution.');
  for (let n = 1; n < rows.length; n++) {
    if (Math.abs((Number(rows[n][1]) - Number(rows[n - 1][1])) - 1 / fps) > Math.max(0.002, 0.02 / fps)) throw reject('Alpha Gen needs constant-frame-rate video for an aligned matte. Convert this clip to constant frame rate first.');
  }
  return plan;
}
async function prepareAlphaVideo(source, destination, ffmpeg, run = exec) {
  if (!ffmpeg) throw reject('Alpha Gen needs FFmpeg to inspect and pad the source video.');
  // Decode at most 146 frames: reject oversized clips rather than silently trimming.
  const result = await run(ffmpeg, ['-hide_banner', '-nostdin', '-i', source, '-map', '0:v:0', '-an', '-vf', 'showinfo', '-frames:v', '146', '-fps_mode', 'passthrough', '-f', 'null', '-'], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  const plan = parseAlphaProbe(result.stderr);
  const filter = `pad=${plan.paddedWidth}:${plan.paddedHeight}:0:0:black,tpad=stop_mode=clone:stop=${plan.paddedFrames - plan.frames},setsar=1`;
  await run(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-i', source, '-map', '0:v:0', '-an', '-vf', filter, '-frames:v', String(plan.paddedFrames), '-fps_mode', 'passthrough', '-c:v', 'ffv1', destination], { timeout: 120000, maxBuffer: 1024 * 1024 });
  return plan;
}
function buildAlphaGraph(settings, video, plan, seed = 1234, objectInfo = {}) {
  const p = alphaPlan(plan);
  const g = {};
  const add = (id, class_type, inputs) => { g[id] = { class_type, inputs }; return [id, 0]; };
  const model = add('model', 'UNETLoader', { unet_name: settings.ltx25AlphaUnet, weight_dtype: 'default' });
  const adapted = add('alpha_lora', 'LTXICLoRALoaderModelOnly', { model, lora_name: settings.ltx25AlphaLora, strength_model: 1 });
  const clip = add('clip', 'CLIPLoader', { clip_name: settings.ltx25AlphaTextEncoder, type: 'ltxv', device: 'default' });
  const vae = add('video_vae', 'VAELoader', { vae_name: settings.ltx25VideoVae });
  const audioVae = add('audio_vae', 'VAELoader', { vae_name: settings.ltx25AudioVae });
  const source = add('source', 'LoadVideo', { file: video });
  const images = add('source_frames', 'GetVideoComponents', { video: source });
  const text = add('empty_prompt', 'CLIPTextEncode', { clip, text: '' });
  add('conditioning', 'LTXVConditioning', { positive: text, negative: text, frame_rate: p.fps });
  const latent = add('video_latent', 'EmptyLTXVLatentVideo', { width: p.paddedWidth, height: p.paddedHeight, length: p.paddedFrames, batch_size: 1 });
  add('guide', 'LTXAddVideoICLoRAGuide', { positive: ['conditioning', 0], negative: ['conditioning', 1], vae, latent, image: images, frame_idx: 0, strength: 1, latent_downscale_factor: 1, crop: 'disabled', use_tiled_encode: true, tile_size: 256, tile_overlap: 64 });
  const audio = add('audio_latent', 'LTXVEmptyLatentAudio', { frames_number: p.paddedFrames, frame_rate: p.fps, batch_size: 1, audio_vae: audioVae });
  const av = add('av_latent', 'LTXVConcatAVLatent', { video_latent: ['guide', 2], audio_latent: audio });
  const noise = add('noise', 'RandomNoise', { noise_seed: seed });
  const guider = add('guider', 'CFGGuider', { model: adapted, positive: ['guide', 0], negative: ['guide', 1], cfg: 1 });
  const sampler = add('sampler', 'KSamplerSelect', { sampler_name: 'euler_ancestral' });
  const sigmas = add('sigmas', 'ManualSigmas', { sigmas: '1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0' });
  const sampled = add('sample', 'SamplerCustomAdvanced', { noise, guider, sampler, sigmas, latent_image: av });
  const separated = add('separate', 'LTXVSeparateAVLatent', { av_latent: sampled });
  add('crop_guides', 'LTXVCropGuides', { positive: ['guide', 0], negative: ['guide', 1], latent: separated });
  const decoded = add('decode', 'VAEDecodeTiled', { samples: ['crop_guides', 2], vae, tile_size: 512, overlap: 64, temporal_size: 128, temporal_overlap: 32 });
  const trimmed = add('trim_padding', 'ImageFromBatch', { image: decoded, batch_index: 0, length: p.frames });
  const cropped = add('crop_padding', 'ImageCrop', { image: trimmed, width: p.width, height: p.height, x: 0, y: 0 });
  const output = add('matte_video', 'CreateVideo', { images: cropped, fps: p.fps });
  const saveInputs = { video: output, filename_prefix: 'MixStudio/AlphaMatte', format: 'mp4' };
  // Newer ComfyUI nests codec under format; serialize DynamicCombo inputs flat.
  const dynamicFormat = objectInfo.SaveVideo?.input?.required?.format?.[0] === 'COMFY_DYNAMICCOMBO_V3';
  saveInputs[dynamicFormat ? 'format.codec' : 'codec'] = 'h264';
  add('save', 'SaveVideo', saveInputs);
  return g;
}
module.exports = { ALPHA_LORA, REQUIRED_NODES, alphaPlan, alphaReadiness, parseAlphaProbe, prepareAlphaVideo, buildAlphaGraph };
