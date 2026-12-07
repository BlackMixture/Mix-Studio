"""Direct H3 conditioning, adapted from Comfy-Org/ComfyUI.

Source: d80736d2aa63d318bbe60417e75dd1d49d532eaf/comfy_extras/nodes_minimax_h3.py
SPDX-License-Identifier: GPL-3.0-or-later
Changes: removed node schemas/registration, standalone callable functions.
This module does not import the UI, graph executor, nodes registry, or server.
"""
import math
import torch
import comfy.audio
import comfy.model_management
import comfy.model_sampling
import comfy.nested_tensor
import comfy.utils

CANVAS_MULTIPLE = 32
BASE_SHORT_EDGE = 768
MAX_PIXELS = 768 * 1344
REF_IMAGE_SHORT_EDGE = 2048
FPS = 24
AUDIO_LATENT_FPS = 40


def conditioning_set_values(conditioning, values):
    return [[entry[0], {**entry[1], **values}] for entry in conditioning]

def align_frame_count(n):
    while n % 17 != 5:
        n += 1
    return n


def video_latent_t(frame_count):
    return 2 if frame_count <= 5 else ((frame_count - 5) // 17) * 5 + 2


def temporal_shape(length):
    frame_count = align_frame_count(max(5, length))
    duration = frame_count / FPS
    return frame_count, video_latent_t(frame_count), round(duration * AUDIO_LATENT_FPS)


def adapt_canvas(width, height):
    """768-short-edge canvas with 768*1344 area cap, per-axis round to 32."""
    ratio = width / height
    if ratio >= 1.0:
        nom_w, nom_h = BASE_SHORT_EDGE * ratio, BASE_SHORT_EDGE
    else:
        nom_w, nom_h = BASE_SHORT_EDGE, BASE_SHORT_EDGE / ratio
    if nom_w * nom_h > MAX_PIXELS:
        s = math.sqrt(MAX_PIXELS / (nom_w * nom_h))
        nom_w, nom_h = nom_w * s, nom_h * s
    return (max(CANVAS_MULTIPLE, round(nom_w / CANVAS_MULTIPLE) * CANVAS_MULTIPLE),
            max(CANVAS_MULTIPLE, round(nom_h / CANVAS_MULTIPLE) * CANVAS_MULTIPLE))


def _resize(image, width, height, crop):
    # image [B, H, W, C] -> [B, height, width, 3]
    samples = image[..., :3].movedim(-1, 1)
    samples = comfy.utils.common_upscale(samples, width, height, "lanczos", crop)
    return samples.movedim(1, -1)


def _encode_ref_audio(audio_vae, audio):
    waveform = audio["waveform"]  # [B, C, L]
    sr = audio["sample_rate"]
    vae_sr = getattr(audio_vae, "audio_sample_rate", 32000)
    if sr != vae_sr:
        waveform = comfy.audio.resample(waveform, sr, vae_sr)
    z = audio_vae.encode(waveform[:1].movedim(1, -1))  # [1, 32, 2, T]
    return z, z.shape[-1]


def _empty_av_latent(width, height, length, batch_size=1):
    frame_count, latent_t, audio_t = temporal_shape(length)
    video = torch.zeros([batch_size, 24, latent_t, height // 16, width // 16],
                        device=comfy.model_management.intermediate_device())
    audio = torch.zeros([batch_size, 32, 2, audio_t],
                        device=comfy.model_management.intermediate_device())
    return {"samples": comfy.nested_tensor.NestedTensor((video, audio))}, frame_count


def condition_frames(clip, vae, prompt, width, height, length, first_frame=None, last_frame=None):
    (latent, frame_count) = _empty_av_latent(width, height, length)
    images = []
    keyframes = []
    if first_frame is not None:
        img = _resize(first_frame[:1], width, height, 'disabled')
        images.append(img)
        keyframes.append({'resolved_frame_index': 0, 'image': img})
    if last_frame is not None:
        img = _resize(last_frame[:1], width, height, 'center')
        images.append(img)
        keyframes.append({'resolved_frame_index': frame_count - 1, 'image': img})
    tokens = clip.tokenize(prompt, images=images)
    cond = clip.encode_from_tokens_scheduled(tokens)
    if keyframes:
        for kf in keyframes:
            kf['latent'] = vae.encode(kf.pop('image'))
        cond = conditioning_set_values(cond, {'minimax_keyframes': keyframes})
    return (cond, latent)


def condition_references(clip, prompt, width, height, length, ref_image_size='match', vae=None, audio_vae=None, ref_images=None, ref_videos=None, ref_video_audios=None, ref_audios=None):
    (latent, frame_count) = _empty_av_latent(width, height, length)
    ref_items = []
    ref_blocks = []
    for img in (ref_images or {}).values():
        if img is None:
            continue
        (h, w) = (img.shape[1], img.shape[2])
        if ref_image_size == 'match':
            scale = min(1.0, math.sqrt(width * height / (w * h)))
        else:
            scale = min(1.0, REF_IMAGE_SHORT_EDGE / min(w, h))
        tw = max(CANVAS_MULTIPLE, round(w * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
        th = max(CANVAS_MULTIPLE, round(h * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
        resized = _resize(img[:1], tw, th, 'disabled')
        ref_items.append({'type': 'image', 'data': resized})
        if vae is not None:
            z = vae.encode(resized)
            ref_blocks.append({'kind': 'image', 'latent_h': th // 16, 'latent_w': tw // 16, 'latent': z})
    ref_video_audios = ref_video_audios or {}
    for (name, video_frames) in (ref_videos or {}).items():
        if video_frames is None:
            continue
        soundtrack = ref_video_audios.get('ref_video_audio_' + name.rsplit('_', 1)[-1])
        (vh, vw) = (video_frames.shape[1], video_frames.shape[2])
        (cw, ch) = adapt_canvas(vw, vh)
        if vw * vh < cw * ch:
            cw = max(CANVAS_MULTIPLE, round(vw / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
            ch = max(CANVAS_MULTIPLE, round(vh / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
        frames = _resize(video_frames, cw, ch, 'disabled')
        if frames.shape[0] > frame_count:
            frames = frames[:frame_count]
        n = frames.shape[0]
        if n < 5:
            raise ValueError('MiniMax H3 reference videos need at least 5 frames (~0.2s at 24 fps)')
        while n % 17 != 5:
            n -= 1
        frames = frames[:n]
        if soundtrack is not None:
            ref_items.append({'type': 'audio'})
        sample_idx = list(range(0, frames.shape[0], FPS // 2))
        qwen_frames = frames[sample_idx]
        ref_items.append({'type': 'video', 'data': qwen_frames, 'timestamps': [i / 2.0 for i in range(len(sample_idx))]})
        if vae is None:
            continue
        z = vae.encode(frames)
        (audio_latent, ref_audio_t) = (None, 0)
        if soundtrack is not None and audio_vae is not None:
            (audio_latent, ref_audio_t) = _encode_ref_audio(audio_vae, soundtrack)
        ref_blocks.append({'kind': 'video_audio' if ref_audio_t else 'video', 'latent_t': z.shape[2], 'latent_h': ch // 16, 'latent_w': cw // 16, 'ref_audio_t': ref_audio_t, 'latent': z, 'audio_latent': audio_latent})
    for audio in (ref_audios or {}).values():
        if audio is None:
            continue
        ref_items.append({'type': 'audio'})
        if audio_vae is not None:
            (audio_latent, ref_audio_t) = _encode_ref_audio(audio_vae, audio)
            ref_blocks.append({'kind': 'audio', 'ref_audio_t': ref_audio_t, 'audio_latent': audio_latent})
    tokens = clip.tokenize(prompt, minimax_ref_items=ref_items)
    cond = clip.encode_from_tokens_scheduled(tokens)
    if ref_blocks:
        cond = conditioning_set_values(cond, {'minimax_refs': ref_blocks})
    return (cond, latent)


def sigma_shift(model, shift_video, shift_audio):
    m = model.clone()

    class ModelSamplingAdvanced(comfy.model_sampling.ModelSamplingAV, comfy.model_sampling.CONST):
        pass
    original = m.get_model_object('model_sampling')
    model_sampling = ModelSamplingAdvanced(model.model.model_config)
    model_sampling.set_parameters(shift=shift_video, audio_shift=shift_audio)
    if hasattr(original, 'noise_scale'):
        model_sampling.set_noise_scale(original.noise_scale)
    m.add_object_patch('model_sampling', model_sampling)
    to = m.model_options['transformer_options'] = m.model_options.get('transformer_options', {}).copy()
    to['minimax_h3_sigma_shift_video'] = shift_video
    to['minimax_h3_sigma_shift_audio'] = shift_audio
    return m
