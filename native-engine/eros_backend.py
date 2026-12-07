"""10Eros DMD image animation using the private pinned LTX tensor library.

Reference-token mechanics are adapted from TenStrip/10S-Comfy-nodes at
257400c45394efb2fa53a0a8fe3b3e8ac7392548 (declared MIT in pyproject.toml).
See LICENSE-10S.txt. Unlike its application integration, hooks here affect only
one owned model instance and are always removed after each sampling pass.
No custom-node registry, graph executor, or external installation is imported.
"""
from contextlib import contextmanager
import copy
import gc
from pathlib import Path
import sys
from types import MethodType

from lora_guard import apply_lora
from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file

MODEL_KEYS = ("checkpoint", "textEncoder", "dmdLora", "upscaler")
SIGMA_PRESETS = {
    "dmd": ((1., .99375, .9875, .975, .909375, .78, .725, .421875, 0.),
            (.92, .909375, .725, .421875, 0.)),
    "card": ((1., .955, .893, .812, .715, .603, .482, .241, .121, 0.),
             (.92, .725, .421875, 0.)),
    "v5": ((1., .955, .893, .812, .715, .603, .482, .241, .121, 0.),
           (.6435, .4342, .2171, 0.)),
}


def capabilities():
    return {"id": "eros", "label": "10Eros DMD", "imageToVideo": True, "textToVideo": False,
            "video": True, "audio": True, "audioConditioning": True, "loras": True,
            "maxReferenceImages": 2, "fps": 24, "maxSeconds": 20, "steps": 12,
            "twoStage": True, "presets": list(SIGMA_PRESETS), "enhance": False,
            "negativePrompt": False, "masks": False, "regions": False}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Video parameters must be an object.")
    allowed = {"engine", "prompt", "negativePrompt", "enhance", "width", "height", "frames", "seconds", "fps",
               "seed", "steps", "models", "images", "firstImagePath", "lastImagePath", "audioPath", "loras",
               "outputPath", "previewPath", "jobId", "preset", "sigmaPreset", "imgCompression"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported 10Eros parameters: " + ", ".join(sorted(set(params) - allowed)))
    if params.get("enhance") or params.get("negativePrompt"):
        raise NativeError("unsupported_feature", "10Eros uses the supplied prompt with zero-negative conditioning; turn Enhance and negative prompt off.")
    if not isinstance(params.get("enhance", False), bool):
        raise NativeError("invalid_params", "enhance must be a boolean.")
    if params.get("negativePrompt", "") is not None and not isinstance(params.get("negativePrompt", ""), str):
        raise NativeError("invalid_params", "The negative prompt must be empty.")
    if "preset" in params and "sigmaPreset" in params:
        raise NativeError("invalid_params", "Choose the sigma preset once.")
    preset = params.get("sigmaPreset", params.get("preset", "dmd"))
    if not isinstance(preset, str) or preset not in SIGMA_PRESETS:
        raise NativeError("invalid_params", "Choose the 10Eros dmd, card, or v5 sigma preset.")
    steps = sum(len(stage) - 1 for stage in SIGMA_PRESETS[preset])
    if params.get("fps", 24) != 24 or params.get("steps", steps) != steps:
        raise NativeError("invalid_params", "10Eros uses 24 fps and 12 total steps for its curated presets.")
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    width = number(params.get("width", 1280), "width", 256, 2048, True)
    height = number(params.get("height", 768), "height", 256, 2048, True)
    if width % 64 or height % 64 or width * height > 2048 * 1152:
        raise NativeError("invalid_params", "Two-stage 10Eros dimensions must be multiples of 64 and at most 2.36 megapixels.")
    seconds = number(params.get("seconds", 5), "seconds", 1, 20)
    frames = number(params.get("frames", round(seconds * 24 / 8) * 8 + 1), "frames", 25, 481, True)
    if (frames - 1) % 8:
        raise NativeError("invalid_params", "10Eros frame counts must follow 8n + 1.")
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != set(MODEL_KEYS):
        raise NativeError("model_missing", "Select a 10Eros checkpoint, Gemma 3 encoder, DMD LoRA, and LTX 2.3 latent upscaler.")
    files = {key: absolute_file(models.get(key), key, ".safetensors") for key in MODEL_KEYS}
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) > 2:
        raise NativeError("invalid_params", "10Eros accepts a first frame and optional last frame.")
    if images and (params.get("firstImagePath") or params.get("lastImagePath")):
        raise NativeError("invalid_params", "Provide the reference frames once.")
    first = params.get("firstImagePath") or (images[0] if images else None)
    last = params.get("lastImagePath") or (images[1] if len(images) > 1 else None)
    if not first:
        raise NativeError("invalid_params", "10Eros requires a first reference image.")
    first = absolute_file(first, "First frame")
    last = absolute_file(last, "Last frame") if last else None
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 12:
        raise NativeError("invalid_params", "Provide up to twelve LoRAs.")
    adapters = []
    seen = {files["dmdLora"]}
    for adapter in loras:
        if not isinstance(adapter, dict) or set(adapter) - {"path", "strength", "on"}:
            raise NativeError("invalid_params", "Each LoRA requires a path and strength.")
        if adapter.get("on", True) is False:
            continue
        path = absolute_file(adapter.get("path"), "LoRA", ".safetensors")
        if path in seen:
            raise NativeError("invalid_params", "Do not apply the DMD or a user LoRA twice.")
        seen.add(path)
        adapters.append({"path": path, "strength": number(adapter.get("strength", 1), "LoRA strength", -4, 4)})
    return {"engine": "eros", "prompt": prompt.strip(), "width": width, "height": height,
            "frames": frames, "fps": 24, "steps": steps, "sigmaPreset": preset, "models": files,
            "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True),
            "images": [first] + ([last] if last else []), "firstImagePath": first, "lastImagePath": last,
            "audioPath": absolute_file(params["audioPath"], "Audio input") if params.get("audioPath") else None,
            "imgCompression": number(params.get("imgCompression", 35), "Image compression", 0, 100, True),
            "loras": adapters, "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params["previewPath"]) if params.get("previewPath") else None}


def extend_video_timestep(value, target_tokens, reference_tokens, spatial):
    """Replicate the target's first-frame modulation for clean reference tokens."""
    import torch
    if hasattr(value, "patches_per_frame") and hasattr(value, "num_frames"):
        patches = value.patches_per_frame
        if value.num_frames * patches != target_tokens or value.num_frames == 1 and patches == 1:
            return value
        result = copy.copy(value)
        count = reference_tokens // patches
        result.data = torch.cat([value.data[:, :1].expand(-1, count, -1), value.data], dim=1)
        result.num_frames += count
        return result
    if isinstance(value, torch.Tensor) and value.ndim >= 2:
        count = reference_tokens if value.shape[1] == target_tokens else reference_tokens // spatial if value.shape[1] == target_tokens // spatial else 0
        if count and value.shape[1] > 1:
            return torch.cat([value[:, :1].expand(-1, count, *value.shape[2:]), value], dim=1)
    return value


@contextmanager
def reference_tokens(model, reference, cancel):
    """Prefix one clean image in the owned LTXAV instance, restoring all hooks."""
    import torch
    from comfy.ldm.lightricks.symmetric_patchifier import latent_to_pixel_coords
    dm = model.model.diffusion_model
    names = ("_process_input", "_prepare_timestep", "_process_output")
    previous = {name: (name in dm.__dict__, dm.__dict__.get(name)) for name in names}
    original_input, original_time, original_output = [getattr(dm, name) for name in names]
    # Reference VAE latents use the same model normalization as generated video.
    clean = model.model.process_latent_in(reference)

    def input_hook(_self, x, keyframe_idxs, denoise_mask, **kwargs):
        check_cancel(cancel)
        tokens, coords, extra = original_input(x, keyframe_idxs, denoise_mask, **kwargs)
        video = tokens[0]
        shape = extra["orig_shape"]
        if tuple(clean.shape[-2:]) != tuple(shape[-2:]) or clean.shape[2] != 1:
            raise NativeError("invalid_reference", "10Eros reference latent must match this pass's spatial size and contain one frame.")
        patches, positions = dm.patchifier.patchify(clean.to(device=video.device, dtype=video.dtype))
        positions = latent_to_pixel_coords(positions, dm.vae_scale_factors, causal_fix=dm.causal_temporal_positioning)
        patches = dm.patchify_proj(patches)
        if patches.shape[0] != video.shape[0]:
            if patches.shape[0] != 1:
                raise NativeError("invalid_reference", "10Eros reference batch cannot be broadcast.")
            patches = patches.expand(video.shape[0], -1, -1)
            positions = positions.expand(video.shape[0], -1, -1, -1)
        tokens, coords, extra = list(tokens), list(coords), dict(extra)
        extra["mix_reference_tokens"] = patches.shape[1]
        extra["mix_target_tokens"] = video.shape[1]
        extra["mix_spatial_tokens"] = shape[-2] * shape[-1]
        tokens[0] = torch.cat([patches, video], dim=1)
        coords[0] = torch.cat([positions, coords[0]], dim=2)
        return tokens, coords, extra

    def time_hook(_self, *args, **kwargs):
        modulation, embedded, prompt = original_time(*args, **kwargs)
        count = kwargs.get("mix_reference_tokens", 0)
        if not count:
            return modulation, embedded, prompt
        def extend(value):
            return extend_video_timestep(value, kwargs["mix_target_tokens"], count, kwargs["mix_spatial_tokens"])
        modulation, embedded = list(modulation), list(embedded)
        modulation[0], embedded[0] = extend(modulation[0]), extend(embedded[0])
        # The pinned LTXAV return layout names the two video cross-attention
        # tensors explicitly. Never extend audio just because sizes coincide.
        cross = list(modulation[2])
        if cross:
            cross[1], cross[2] = extend(cross[1]), extend(cross[2])
        modulation[2] = cross
        return modulation, embedded, prompt

    def output_hook(_self, x, embedded, keyframe_idxs, **kwargs):
        count = kwargs.get("mix_reference_tokens", 0)
        if count:
            x, embedded = list(x), list(embedded)
            x[0] = x[0][:, count:]
            video_time = embedded[0]
            if hasattr(video_time, "patches_per_frame"):
                video_time = video_time.expand()
            if video_time.shape[1] > 1:
                video_time = video_time[:, count:]
            embedded[0] = video_time
        return original_output(x, embedded, keyframe_idxs, **kwargs)

    try:
        for name, function in zip(names, (input_hook, time_hook, output_hook)):
            setattr(dm, name, MethodType(function, dm))
        yield
    finally:
        for name, (owned, value) in previous.items():
            if owned:
                setattr(dm, name, value)
            else:
                dm.__dict__.pop(name, None)


def condition_inplace(vae, latent, first, last):
    import torch
    result = latent.clone()
    mask = torch.ones((latent.shape[0], 1, latent.shape[2], 1, 1), dtype=torch.float32, device=latent.device)
    encoded = vae.encode(first[:, :, :, :3])
    result[:, :, :encoded.shape[2]] = encoded
    mask[:, :, :encoded.shape[2]] = 0
    if last is not None:
        end = vae.encode(last[:, :, :, :3])
        result[:, :, -end.shape[2]:] = end
        mask[:, :, -end.shape[2]:] = 0
    return result, mask


class ErosBackend:
    def __init__(self):
        self.loaded = None
        self.key = None

    def reset(self):
        self.loaded, self.key = None, None
        gc.collect()
        management = sys.modules.get("comfy.model_management")
        if management:
            management.unload_all_models()
            management.soft_empty_cache()

    def generate(self, params, cancel, progress):
        check_cancel(cancel)
        bootstrap()
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.samplers
        import comfy.utils
        import comfy.model_management as management
        from comfy.nested_tensor import NestedTensor
        from ltx25_backend import prepare_image, condition_values, conditioned_audio, load_upscaler, upscale_latent, decode_video
        from h3_backend import encode_video
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "10Eros requires an NVIDIA CUDA GPU.")
        files, steps = params["models"], params["steps"]
        key = tuple(files[name] for name in MODEL_KEYS)
        if key != self.key:
            self.reset()
            progress("loading-diffusion", 0, steps)
            model, _, video_vae, _ = comfy.sd.load_checkpoint_guess_config(files["checkpoint"], output_clip=False)
            video_vae.throw_exception_if_invalid()
            check_cancel(cancel)
            progress("loading-text-encoder", 0, steps)
            clip = comfy.sd.load_clip([files["textEncoder"], files["checkpoint"]], clip_type=comfy.sd.CLIPType.LTXV)
            check_cancel(cancel)
            weights, metadata = comfy.utils.load_torch_file(files["checkpoint"], safe_load=True, return_metadata=True)
            audio_weights = comfy.utils.state_dict_prefix_replace(weights, {"audio_vae.": "autoencoder.", "vocoder.": "vocoder."}, filter_keys=True)
            audio_vae = comfy.sd.VAE(sd=audio_weights, metadata=metadata)
            audio_vae.throw_exception_if_invalid()
            del weights, audio_weights
            check_cancel(cancel)
            upscaler = load_upscaler(files["upscaler"])
            model, _ = apply_lora(model, None, files["dmdLora"], 1, 0,
                                  comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
            self.loaded, self.key = (model, clip, video_vae, audio_vae, upscaler), key
        model, clip, video_vae, audio_vae, upscaler = self.loaded
        for adapter in params["loras"]:
            check_cancel(cancel)
            model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                 comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        with torch.no_grad():
            check_cancel(cancel)
            width, height = params["width"], params["height"]
            full = prepare_image(params["firstImagePath"], width, height, 0)
            half = prepare_image(params["firstImagePath"], width // 2, height // 2, params["imgCompression"])
            # Reference-token image stays uncompressed, matching the original
            # graph's separate resize_half -> reference-conditioning path.
            half_reference = prepare_image(params["firstImagePath"], width // 2, height // 2, 0)
            last_full = prepare_image(params["lastImagePath"], width, height, 0) if params["lastImagePath"] else None
            last_half = prepare_image(params["lastImagePath"], width // 2, height // 2, params["imgCompression"]) if params["lastImagePath"] else None
            progress("encoding-prompt", 0, steps)
            positive = condition_values(clip.encode_from_tokens_scheduled(clip.tokenize(params["prompt"]), show_pbar=False), {"frame_rate": 24})
            empty = clip.encode_from_tokens_scheduled(clip.tokenize(""), show_pbar=False)
            negative = [[torch.zeros_like(tensor), {**metadata, "frame_rate": 24,
                         **({"pooled_output": torch.zeros_like(metadata["pooled_output"])} if metadata.get("pooled_output") is not None else {})}]
                        for tensor, metadata in empty]
            audio, audio_mask = conditioned_audio(audio_vae, params["audioPath"], params["frames"], cancel)
            latent = torch.zeros((1, 128, (params["frames"] - 1) // 8 + 1, height // 64, width // 64), device=management.intermediate_device())
            def sample(video, current_audio, mask, reference_image, sigmas, stage):
                check_cancel(cancel)
                reference = video_vae.encode(reference_image[:, :, :, :3])
                samples, masks = NestedTensor((video, current_audio)), NestedTensor((mask, audio_mask))
                noise = comfy.sample.prepare_noise(samples, params["seed"])
                def callback(step, _x0, _x, _total):
                    check_cancel(cancel)
                    progress(stage, step + 1, len(sigmas) - 1)
                progress(stage, 0, len(sigmas) - 1)
                # Echo's interpolate remap is algebraically the identity.
                # Its deterministic flow Euler step matches core Euler exactly.
                with reference_tokens(model, reference, cancel):
                    result = comfy.sample.sample_custom(model, noise, 1, comfy.samplers.sampler_object("euler"),
                        torch.tensor(sigmas, dtype=torch.float32), positive, negative, samples,
                        noise_mask=masks, callback=callback, disable_pbar=True, seed=params["seed"])
                return result.unbind()
            base_sigmas, refine_sigmas = SIGMA_PRESETS[params["sigmaPreset"]]
            latent, mask = condition_inplace(video_vae, latent, half, last_half)
            base, sampled_audio = sample(latent, audio, mask, half_reference, base_sigmas, "generating")
            check_cancel(cancel)
            progress("upscaling-latent", len(base_sigmas) - 1, steps)
            refined = upscale_latent(base, upscaler, video_vae)
            refined, mask = condition_inplace(video_vae, refined, full, last_full)
            refined, sampled_audio = sample(refined, sampled_audio, mask, full, refine_sigmas, "refining")
            check_cancel(cancel)
            images = decode_video(video_vae, refined, cancel, progress)
            if images.ndim == 5:
                images = images.reshape(-1, *images.shape[-3:])
            check_cancel(cancel)
            progress("decoding-audio", steps, steps)
            waveform = audio_vae.decode(sampled_audio).movedim(-1, 1)
            sample_rate = int(audio_vae.first_stage_model.output_sample_rate)
            check_cancel(cancel)
            progress("saving", steps, steps)
            result = encode_video(images, waveform, sample_rate, params, cancel)
            result["engine"] = "eros"
            return result
