"""Direct LTX 2.5 Fast and Quality inference with the private pinned tensor library.

Tensor conditioning and latent upsampling adapted from ComfyUI d80736d2,
GPL-3.0-or-later (LICENSE-INFERENCE-CORE.txt). No application, graph, node
registry, custom nodes, or external ComfyUI installation is imported.
"""
import gc
from io import BytesIO
import json
import math
from pathlib import Path
import sys

from lora_guard import apply_lora
from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file, vae_output_context

BASE_SIGMAS = (1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0)
REFINE_SIGMAS = (0.909375, 0.725, 0.421875, 0.0)
TOTAL_STEPS = 11
QUALITY_BASE_STEPS = 30
QUALITY_TOTAL_STEPS = 33
QUALITY_NEGATIVE = "pc game, console game, video game, cartoon, childish, ugly"
MODEL_KEYS = ("diffusion", "textEncoder", "videoVae", "audioVae", "upscaler")


def decode_video(vae, samples, cancel, progress):
    """Bound temporal workspace; keep source latents, output size and cadence.

    Eight latent frames / one overlap is the pinned core's VAEDecodeTiled
    64-frame / 8-frame default after temporal compression. Preserve the existing
    768-pixel spatial tiles and 64-pixel overlap. A full-clip temporal tile can
    reserve tens of GB alongside the cached generator and text encoder.
    """
    check_cancel(cancel)
    tiles, overlaps = (8, 24, 24), (1, 2, 2)
    shape = samples.shape
    total = int(shape[0]) * math.prod(1 if int(size) <= tile else math.ceil((int(size) - overlap) / (tile - overlap))
                                    for size, tile, overlap in zip(shape[2:], tiles, overlaps))
    stage = vae.first_stage_model
    original = stage.decode
    missing = object()
    owned = getattr(stage, "__dict__", {}).get("decode", missing)
    completed = 0
    def guarded_decode(*args, **kwargs):
        nonlocal completed
        check_cancel(cancel)
        output = original(*args, **kwargs)
        check_cancel(cancel)
        completed += 1
        progress("decoding-video", completed, total)
        return output
    progress("decoding-video", 0, total)
    stage.decode = guarded_decode
    try:
        with vae_output_context(vae):
            result = vae.decode_tiled(samples, tile_x=24, tile_y=24, overlap=2, tile_t=8, overlap_t=1)
        check_cancel(cancel)
        return result
    finally:
        # Restore the descriptor, not a permanent bound-method override. This
        # VAE may be reused by later generation, including another engine.
        if owned is missing:
            delattr(stage, "decode")
        else:
            stage.decode = owned


def capabilities():
    return {"id": "ltx25", "label": "LTX 2.5", "textToVideo": True, "imageToVideo": True,
            "video": True, "audio": True, "audioConditioning": True, "loras": True,
            "maxReferenceImages": 2, "fps": 24, "maxSeconds": 20, "steps": TOTAL_STEPS,
            "twoStage": True, "qualityModes": ["fast", "quality"], "masks": False, "regions": False}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Video parameters must be an object.")
    allowed = {"engine", "prompt", "negativePrompt", "width", "height", "frames", "seconds", "fps", "seed", "steps",
               "models", "modelFiles", "images", "firstImagePath", "lastImagePath", "audioPath", "loras",
               "outputPath", "previewPath", "jobId", "quality", "imgCompression", "enhance", "distilledLora"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported LTX 2.5 parameters: " + ", ".join(sorted(set(params) - allowed)))
    quality = params.get("quality", "fast")
    if not isinstance(params.get("enhance", False), bool):
        raise NativeError("invalid_params", "enhance must be a boolean.")
    if params.get("enhance"):
        raise NativeError("unsupported_feature", "Prompt Enhance is unavailable for LTX 2.5. Turn Enhance off to generate.")
    if quality not in ("fast", "quality"):
        raise NativeError("unsupported_feature", "Choose LTX 2.5 Fast or Quality.")
    total_steps = QUALITY_TOTAL_STEPS if quality == "quality" else TOTAL_STEPS
    if params.get("fps", 24) != 24 or params.get("steps", total_steps) != total_steps:
        raise NativeError("invalid_params", "LTX 2.5 uses 24 fps and %s steps for this preset." % total_steps)
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    negative = params.get("negativePrompt", "")
    if not isinstance(negative, str) or len(negative) > 16000:
        raise NativeError("invalid_params", "The negative prompt must contain at most 16000 characters.")
    if quality == "quality" and not negative:
        negative = QUALITY_NEGATIVE
    width = number(params.get("width", 1280), "width", 256, 2048, True)
    height = number(params.get("height", 768), "height", 256, 2048, True)
    if width % 64 or height % 64 or width * height > 2048 * 1152:
        raise NativeError("invalid_params", "Two-stage LTX 2.5 dimensions must be multiples of 64 and at most 2.36 megapixels.")
    seconds = number(params.get("seconds", 5), "seconds", 1, 20)
    frames = number(params.get("frames", round(seconds * 24 / 8) * 8 + 1), "frames", 25, 481, True)
    if (frames - 1) % 8:
        raise NativeError("invalid_params", "LTX 2.5 frame counts must follow 8n + 1.")
    models = params.get("models", params.get("modelFiles"))
    if not isinstance(models, dict):
        raise NativeError("model_missing", "Select the distilled diffusion model, text encoder, both VAEs, and latent upscaler.")
    files = {key: absolute_file(models.get(key), key, ".safetensors") for key in MODEL_KEYS}
    if params.get("distilledLora") is not None and models.get("distilledLora") is not None:
        raise NativeError("invalid_params", "Choose the distilled refinement LoRA once.")
    adapter = params.get("distilledLora", models.get("distilledLora"))
    if quality != "quality" and adapter is not None:
        raise NativeError("invalid_params", "The Fast preset does not use a separate distilled refinement LoRA.")
    if quality == "quality":
        if isinstance(adapter, dict):
            if set(adapter) - {"path", "strength"} or adapter.get("strength", 0.8) != 0.8:
                raise NativeError("invalid_params", "LTX Quality refinement requires the distilled LoRA at strength 0.8.")
            adapter = adapter.get("path")
        files["distilledLora"] = absolute_file(adapter, "Distilled refinement LoRA", ".safetensors")
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) > 2:
        raise NativeError("invalid_params", "LTX 2.5 accepts a first frame and optional last frame.")
    images = [absolute_file(value, "Reference image") for value in images]
    first = params.get("firstImagePath") or (images[0] if images else None)
    last = params.get("lastImagePath") or (images[1] if len(images) > 1 else None)
    if last and not first:
        raise NativeError("invalid_params", "A last frame also needs a first frame.")
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 12:
        raise NativeError("invalid_params", "Provide up to twelve LoRAs.")
    adapters = []
    for item in loras:
        if not isinstance(item, dict) or set(item) - {"path", "strength", "on"}:
            raise NativeError("invalid_params", "Each LoRA requires a path and strength.")
        if item.get("on", True) is not False:
            adapters.append({"path": absolute_file(item.get("path"), "LoRA", ".safetensors"),
                             "strength": number(item.get("strength", 1), "LoRA strength", -4, 4)})
    if quality == "quality" and any(item["path"] == files["distilledLora"] for item in adapters):
        raise NativeError("invalid_params", "The distilled refinement LoRA is managed by the Quality preset; do not add it twice.")
    return {"engine": "ltx25", "prompt": prompt.strip(), "negativePrompt": negative, "width": width, "height": height,
            "frames": frames, "fps": 24, "steps": total_steps, "quality": quality, "models": files, "enhance": params.get("enhance", False),
            "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True), "images": images,
            "firstImagePath": absolute_file(first, "First frame") if first else None,
            "lastImagePath": absolute_file(last, "Last frame") if last else None,
            "audioPath": absolute_file(params["audioPath"], "Audio input") if params.get("audioPath") else None,
            "imgCompression": number(params.get("imgCompression", 18), "Image compression", 0, 100, True), "loras": adapters,
            "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params["previewPath"]) if params.get("previewPath") else None}


def condition_values(conditioning, values):
    return [[tensor, {**metadata, **values}] for tensor, metadata in conditioning]


def prepare_image(path, width, height, compression):
    import av
    import numpy as np
    import torch
    from PIL import Image, ImageOps
    with Image.open(path) as source:
        image = ImageOps.fit(ImageOps.exif_transpose(source).convert("RGB"), (width, height), method=Image.Resampling.LANCZOS)
        pixels = np.array(image)
    if compression:
        # Match the original LTX image preparation without writing user files.
        memory = BytesIO()
        with av.open(memory, "w", format="mp4") as container:
            stream = container.add_stream("libx264", rate=1)
            stream.width, stream.height, stream.pix_fmt = width, height, "yuv420p"
            stream.options = {"crf": str(compression), "preset": "veryfast"}
            frame = av.VideoFrame.from_ndarray(pixels, format="rgb24")
            for packet in stream.encode(frame):
                container.mux(packet)
            for packet in stream.encode():
                container.mux(packet)
        memory.seek(0)
        with av.open(memory) as container:
            pixels = next(container.decode(video=0)).to_ndarray(format="rgb24")
    return torch.from_numpy(pixels.astype(np.float32) / 255).unsqueeze(0)


def condition_images(vae, samples, positive, negative, first, last, strength, frames):
    """First frame pins its latent; first+last use positioned guide tokens."""
    import torch
    import comfy.utils
    from comfy.ldm.lightricks.symmetric_patchifier import SymmetricPatchifier, latent_to_pixel_coords
    mask = torch.ones((samples.shape[0], 1, samples.shape[2], 1, 1), dtype=torch.float32, device=samples.device)
    if first is None:
        return samples, mask, positive, negative, 0
    width, height = samples.shape[-1] * 32, samples.shape[-2] * 32
    def encode(image):
        pixels = comfy.utils.common_upscale(image.movedim(-1, 1), width, height, "bilinear", "center").movedim(1, -1)
        return vae.encode(pixels[:, :, :, :3])
    if last is None:
        guiding = encode(first)
        samples = samples.clone()
        samples[:, :, :guiding.shape[2]] = guiding
        mask[:, :, :guiding.shape[2]] = 1 - strength
        return samples, mask, positive, negative, 0
    guides = 0
    patchifier = SymmetricPatchifier(1, start_end=True)
    for image, frame_idx in ((first, 0), (last, frames - 1)):
        guiding = encode(image)
        _, coordinates = patchifier.patchify(guiding)
        pixels = latent_to_pixel_coords(coordinates, vae.downscale_index_formula, causal_fix=True)
        pixels[:, 0] += frame_idx
        entry = {"pre_filter_count": math.prod(guiding.shape[2:]), "strength": strength,
                 "pixel_mask": None, "latent_shape": list(guiding.shape[2:])}
        def append(conditioning):
            result = []
            for tensor, metadata in conditioning:
                prior = metadata.get("keyframe_idxs")
                result.append([tensor, {**metadata, "keyframe_idxs": pixels if prior is None else torch.cat([prior, pixels], dim=2),
                                         "guide_attention_entries": [*(metadata.get("guide_attention_entries") or []), entry]}])
            return result
        positive, negative = append(positive), append(negative)
        samples = torch.cat([samples, guiding], dim=2)
        guide_mask = torch.full((mask.shape[0], 1, guiding.shape[2], 1, 1), 1 - strength, dtype=mask.dtype, device=mask.device)
        mask = torch.cat([mask, guide_mask], dim=2)
        guides += guiding.shape[2]
    return samples, mask, positive, negative, guides


def empty_audio(vae, frames):
    import torch
    import comfy.model_management
    stage = vae.first_stage_model
    count = stage.num_of_latents_from_frames(frames, 24)
    return torch.zeros((1, vae.latent_channels, count, stage.latent_frequency_bins), device=comfy.model_management.intermediate_device())


def conditioned_audio(vae, path, frames, cancel):
    import av
    import numpy as np
    import torch
    target = empty_audio(vae, frames)
    mask = torch.ones_like(target)
    if not path:
        return target, mask
    rate = int(getattr(vae, "audio_sample_rate", 44100))
    limit = math.ceil(frames * rate / 24)
    pieces, count = [], 0
    with av.open(path) as container:
        if not container.streams.audio:
            raise NativeError("invalid_media", "The audio input has no audio stream.")
        resampler = av.AudioResampler(format="fltp", layout="stereo", rate=rate)
        for frame in container.decode(audio=0):
            check_cancel(cancel)
            for converted in resampler.resample(frame):
                piece = converted.to_ndarray()[:, :max(0, limit - count)]
                pieces.append(piece)
                count += piece.shape[-1]
            if count >= limit:
                break
    if not count:
        raise NativeError("invalid_media", "The audio input is empty.")
    waveform = torch.from_numpy(np.ascontiguousarray(np.concatenate(pieces, axis=1))).unsqueeze(0)
    encoded = vae.encode(waveform.movedim(1, -1))
    amount = min(encoded.shape[2], target.shape[2])
    target[:, :, :amount] = encoded[:, :, :amount]
    mask[:, :, :amount] = 0
    return target, mask


def load_upscaler(path):
    import torch
    import comfy.utils
    import comfy.ops
    import comfy.model_management as management
    import comfy.model_patcher
    import comfy.storage
    from comfy.ldm.lightricks.latent_upsampler import LatentUpsampler
    weights, metadata = comfy.utils.load_torch_file(path, safe_load=True, return_metadata=True)
    try:
        config = json.loads(metadata["config"])
    except (TypeError, KeyError, ValueError) as error:
        raise NativeError("unsupported_model", "The LTX latent upscaler is missing its architecture metadata.") from error
    if config.get("temporal_upsample", False) or config.get("spatial_scale", 2) != 2:
        raise NativeError("unsupported_model", "Select the LTX 2.5 spatial x2 latent upscaler.")
    model = LatentUpsampler.from_config(config, operations=comfy.ops.disable_weight_init)
    model = model.to(dtype=management.vae_dtype(allowed_dtypes=[torch.bfloat16, torch.float32]))
    management.archive_model_dtypes(model)
    patcher = comfy.model_patcher.CoreModelPatcher(model, load_device=management.get_torch_device(),
        offload_device=management.unet_offload_device(), fast_disk=comfy.storage.state_dict_fast_disk(weights))
    model.load_state_dict(weights, assign=patcher.is_dynamic())
    return patcher


def upscale_latent(samples, upscaler, vae):
    import comfy.model_management as management
    management.load_models_gpu([upscaler], memory_required=math.prod(samples.shape) * 3000)
    latent = samples.to(dtype=upscaler.model_dtype(), device=upscaler.load_device)
    stats = vae.first_stage_model.per_channel_statistics
    latent = stats.normalize(upscaler.model(stats.un_normalize(latent)))
    return latent.to(dtype=samples.dtype, device=management.intermediate_device())


def quality_sigmas(video_latent):
    """The original LTX shifted/stretched 30-step schedule, including guides."""
    import torch
    tokens = math.prod(video_latent.shape[2:])
    slope = (2.05 - 0.95) / (4096 - 1024)
    shift = tokens * slope + 0.95 - slope * 1024
    sigmas = torch.linspace(1.0, 0.0, QUALITY_BASE_STEPS + 1)
    shifted = torch.where(sigmas != 0, math.exp(shift) / (math.exp(shift) + (1 / sigmas - 1)), 0)
    nonzero = shifted != 0
    distance = 1 - shifted[nonzero]
    shifted[nonzero] = 1 - distance / (distance[-1] / 0.9)
    return shifted


def quality_guidance(model, video_elements):
    """Independent video/audio CFG with original STG and A/V coupling hooks."""
    import comfy.samplers
    guided = model.clone()
    sampling = guided.get_model_object("model_sampling")
    start, end = sampling.percent_to_sigma(0), sampling.percent_to_sigma(1)

    def dual_cfg(args):
        cond, uncond = args["cond"], args["uncond"]
        result = uncond + (cond - uncond) * 3
        result[..., video_elements:] = uncond[..., video_elements:] + (cond[..., video_elements:] - uncond[..., video_elements:]) * 7
        return result

    guided.set_model_sampler_cfg_function(dual_cfg, disable_cfg1_optimization=True)

    def guidance(options, scale):
        def post_cfg(args):
            sigma = args["sigma"][0].item()
            if sigma > start or sigma < end:
                return args["denoised"]
            model_options = args["model_options"].copy()
            model_options["transformer_options"] = {**model_options.get("transformer_options", {}), **options}
            (perturbed,) = comfy.samplers.calc_cond_batch(args["model"], [args["cond"]], args["input"], args["sigma"], model_options)
            return args["denoised"] + (args["cond_denoised"] - perturbed) * scale
        return post_cfg

    guided.set_model_sampler_post_cfg_function(guidance({"stg_self_attn_blocks": frozenset({28})}, 1))
    guided.set_model_sampler_post_cfg_function(guidance({"a2v_cross_attn": False, "v2a_cross_attn": False}, 2))
    return guided


class LTX25Backend:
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
        from h3_backend import encode_video
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "LTX 2.5 requires an NVIDIA CUDA GPU.")
        total_steps = params["steps"]
        quality = params["quality"] == "quality"
        base_steps = QUALITY_BASE_STEPS if quality else 8
        files = params["models"]
        key = tuple(files[name] for name in MODEL_KEYS)
        if key != self.key:
            self.reset()
            progress("loading-diffusion", 0, total_steps)
            model = comfy.sd.load_diffusion_model(files["diffusion"])
            check_cancel(cancel)
            progress("loading-text-encoder", 0, total_steps)
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.LTXV)
            def load_vae(path):
                check_cancel(cancel)
                weights, metadata = comfy.utils.load_torch_file(path, safe_load=True, return_metadata=True)
                vae = comfy.sd.VAE(sd=weights, metadata=metadata)
                vae.throw_exception_if_invalid()
                return vae
            video_vae, audio_vae = load_vae(files["videoVae"]), load_vae(files["audioVae"])
            upscaler = load_upscaler(files["upscaler"])
            self.loaded, self.key = (model, clip, video_vae, audio_vae, upscaler), key
        model, clip, video_vae, audio_vae, upscaler = self.loaded
        for adapter in params["loras"]:
            check_cancel(cancel)
            model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                 comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        with torch.no_grad():
            check_cancel(cancel)
            first = prepare_image(params["firstImagePath"], params["width"], params["height"], params["imgCompression"]) if params["firstImagePath"] else None
            progress("encoding-prompt", 0, total_steps)
            positive = condition_values(clip.encode_from_tokens_scheduled(clip.tokenize(params["prompt"]), show_pbar=False), {"frame_rate": 24})
            negative = condition_values(clip.encode_from_tokens_scheduled(clip.tokenize(params["negativePrompt"]), show_pbar=False), {"frame_rate": 24})
            last = prepare_image(params["lastImagePath"], params["width"], params["height"], params["imgCompression"]) if params["lastImagePath"] else None
            audio, audio_mask = conditioned_audio(audio_vae, params["audioPath"], params["frames"], cancel)
            latent = torch.zeros((1, 128, (params["frames"] - 1) // 8 + 1, params["height"] // 64, params["width"] // 64),
                                 device=management.intermediate_device())
            def sample(sample_model, video, current_audio, video_mask, current_audio_mask, pos, neg, sigmas, sampler_name, offset, cfg=1):
                check_cancel(cancel)
                samples = NestedTensor((video, current_audio))
                masks = NestedTensor((video_mask, current_audio_mask))
                noise = comfy.sample.prepare_noise(samples, params["seed"])
                stage_steps = len(sigmas) - 1
                def callback(step, _x0, _x, _total):
                    check_cancel(cancel)
                    progress("generating" if offset == 0 else "refining", step + 1, stage_steps)
                progress("generating" if offset == 0 else "refining", 0, stage_steps)
                result = comfy.sample.sample_custom(sample_model, noise, cfg, comfy.samplers.sampler_object(sampler_name),
                    (sigmas if quality and offset == 0 else torch.tensor(sigmas, dtype=torch.float32)), pos, neg, samples, noise_mask=masks,
                    callback=callback, disable_pbar=True, seed=params["seed"])
                return result.unbind()
            base, base_mask, base_pos, base_neg, guides = condition_images(video_vae, latent, positive, negative, first, last, 0.7, params["frames"])
            base_model, refine_model = model, model
            base_sigmas = BASE_SIGMAS
            if quality:
                base_model = quality_guidance(model, math.prod(base.shape[1:]))
                base_sigmas = quality_sigmas(base)
                refine_model, _ = apply_lora(model, None, files["distilledLora"], 0.8, 0,
                                             comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
            base, sampled_audio = sample(base_model, base, audio, base_mask, audio_mask, base_pos, base_neg, base_sigmas, "euler_ancestral", 0, 7 if quality else 1)
            if guides:
                base = base[:, :, :-guides]
            check_cancel(cancel)
            progress("upscaling-latent", base_steps, total_steps)
            refined = upscale_latent(base, upscaler, video_vae)
            refined, refine_mask, refine_pos, refine_neg, guides = condition_images(video_vae, refined, positive, negative, first, last, 1, params["frames"])
            refined, sampled_audio = sample(refine_model, refined, sampled_audio, refine_mask, audio_mask, refine_pos, refine_neg, REFINE_SIGMAS, "euler", base_steps)
            if guides:
                refined = refined[:, :, :-guides]
            check_cancel(cancel)
            images = decode_video(video_vae, refined, cancel, progress)
            if images.ndim == 5:
                images = images.reshape(-1, *images.shape[-3:])
            check_cancel(cancel)
            progress("decoding-audio", total_steps, total_steps)
            waveform = audio_vae.decode(sampled_audio).movedim(-1, 1)
            sample_rate = int(audio_vae.first_stage_model.output_sample_rate)
            check_cancel(cancel)
            progress("saving", total_steps, total_steps)
            # Shared encoder only uses tensors/PyAV; no H3 model execution.
            result = encode_video(images, waveform, sample_rate, params, cancel)
            result["engine"] = "ltx25"
            return result
