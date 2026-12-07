"""Direct Qwen Image Edit 2511 inference; no graph executor or installed app.

Conditioning, bucket sizes, shift and CFG normalization follow ComfyUI's
GPL-3.0-or-later reference implementation at
d80736d2aa63d318bbe60417e75dd1d49d532eaf (nodes_qwen, nodes_flux,
nodes_model_advanced and nodes_cfg). Only private inference modules are loaded.
"""
import math
from pathlib import Path

from lora_guard import apply_lora
from inference_core import vae_output_context, NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png
from image_edit import composite_masked, localized_prompt, mask_options, read_rgb, source_and_mask
from krea2_backend import Krea2Backend

BUCKETS = ((672, 1568), (688, 1504), (720, 1456), (752, 1392), (800, 1328), (832, 1248),
           (880, 1184), (944, 1104), (1024, 1024), (1104, 944), (1184, 880), (1248, 832),
           (1328, 800), (1392, 752), (1456, 720), (1504, 688), (1568, 672))
LLAMA_TEMPLATE = "<|im_start|>system\nDescribe the key features of the input image (color, shape, size, texture, objects, background), then explain how the user's text instruction should alter or modify the image. Generate a new image that meets the user's requirements while maintaining consistency with the original input where appropriate.<|im_end|>\n<|im_start|>user\n{}<|im_end|>\n<|im_start|>assistant\n"


def capabilities():
    return {"id": "qwen", "label": "Qwen Image Edit 2511", "textToImage": False,
            "imageEdit": True, "maxReferenceImages": 3, "loras": True, "masks": True,
            "regions": False, "video": False, "qualities": ["fast", "quality"]}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Generation parameters must be an object.")
    allowed = {"engine", "prompt", "negativePrompt", "width", "height", "seed", "steps", "cfg", "quality",
               "loras", "lightningLora", "models", "outputPath", "jobId", "images", "mask", "maskPath", "maskExpand", "denoise", "outpaint"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported Qwen Edit parameters: " + ", ".join(sorted(set(params) - allowed)))
    quality = params.get("quality", "quality")
    if quality not in ("fast", "quality"):
        raise NativeError("invalid_params", "Choose Fast or Quality Qwen editing.")
    steps, cfg = (4, 1) if quality == "fast" else (20, 4)
    if number(params.get("steps", steps), "steps", 1, 100, True) != steps or number(params.get("cfg", cfg), "cfg", 0, 20) != cfg:
        raise NativeError("invalid_params", "Qwen %s uses %s steps and CFG %s." % (quality, steps, cfg))
    prompt, negative = params.get("prompt"), params.get("negativePrompt", "")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    if not isinstance(negative, str) or len(negative) > 16000:
        raise NativeError("invalid_params", "The negative prompt must contain at most 16000 characters.")
    images = params.get("images")
    if not isinstance(images, list) or not 1 <= len(images) <= 3:
        raise NativeError("invalid_params", "Qwen editing requires one to three source images.")
    images = [absolute_file(value, "Reference image") for value in images]
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != {"diffusion", "textEncoder", "vae"}:
        raise NativeError("model_missing", "Select the Qwen Edit 2511 diffusion, Qwen 2.5 VL encoder and Qwen VAE.")
    models = {key: absolute_file(value, key, ".safetensors") for key, value in models.items()}
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 8:
        raise NativeError("invalid_params", "Choose up to eight Qwen LoRAs.")
    lightning = params.get("lightningLora")
    if quality == "fast":
        if not lightning:
            raise NativeError("model_missing", "Fast Qwen editing needs its 2511 Lightning four-step LoRA.")
        loras = [lightning] + loras
    elif lightning:
        raise NativeError("invalid_params", "The Quality preset does not use the Lightning LoRA.")
    adapters = []
    for entry in loras:
        if not isinstance(entry, dict) or set(entry) - {"path", "strength"}:
            raise NativeError("invalid_params", "Each Qwen LoRA needs a local path and strength.")
        adapters.append({"path": absolute_file(entry.get("path"), "LoRA", ".safetensors"),
                         "strength": number(entry.get("strength", 1), "LoRA strength", -2, 2)})
    if len({entry["path"] for entry in adapters}) != len(adapters):
        raise NativeError("invalid_params", "A Qwen LoRA is selected twice. The Fast preset already includes Lightning.")
    if quality == "fast" and adapters[0]["strength"] <= 0:
        raise NativeError("invalid_params", "Fast Qwen editing requires an active Lightning LoRA.")
    width = height = None
    if "width" in params or "height" in params:
        width = number(params.get("width"), "width", 256, 2048, True)
        height = number(params.get("height"), "height", 256, 2048, True)
        if width % 16 or height % 16 or width * height > 2097152:
            raise NativeError("invalid_params", "Qwen output dimensions must be multiples of 16 and at most two megapixels.")
    mask = mask_options(params, images)
    from outpaint import validate_options
    outpaint = validate_options(params.get("outpaint"), images, width, height)
    if not mask and params.get("denoise", 1) != 1:
        raise NativeError("unsupported_feature", "Whole-image Qwen editing uses denoise 1. Edit strength is available with a mask.")
    return {"engine": "qwen", "prompt": prompt.strip(), "negativePrompt": negative, "quality": quality,
            "steps": steps, "cfg": cfg, "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True),
            "models": models, "loras": adapters, "images": images, "width": width, "height": height,
            "denoise": 1, **mask, **({"outpaint": outpaint, "denoise": 1} if outpaint else {}), "outputPath": output_file(params.get("outputPath"))}


def bucket_size(width, height):
    return min(BUCKETS, key=lambda pair: (abs(width / height - pair[0] / pair[1]), pair[0], pair[1]))


def attach_references(conditioning, latents):
    return [[tensor, {**values, "reference_latents": list(values.get("reference_latents", [])) + list(latents),
                      "reference_latents_method": "index_timestep_zero"}] for tensor, values in conditioning]


def encode_references(clip, vae, images, upscale, prompt, negative_prompt, cancel):
    vision_images, latents = [], []
    for image in images:
        check_cancel(cancel)
        samples = image.movedim(-1, 1)
        width, height = samples.shape[3], samples.shape[2]
        scale = math.sqrt(384 * 384 / (width * height))
        vision_images.append(upscale(samples, max(1, round(width * scale)), max(1, round(height * scale)), "area", "disabled").movedim(1, -1))
        scale = math.sqrt(1024 * 1024 / (width * height))
        reference = upscale(samples, max(8, round(width * scale / 8) * 8), max(8, round(height * scale / 8) * 8), "area", "disabled").movedim(1, -1)
        latents.append(vae.encode(reference[:, :, :, :3]))
    prefix = "".join("Picture %d: <|vision_start|><|image_pad|><|vision_end|>" % (index + 1) for index in range(len(images)))
    outputs = []
    for text in (prompt, negative_prompt):
        check_cancel(cancel)
        tokens = clip.tokenize(prefix + text, images=vision_images, llama_template=LLAMA_TEMPLATE)
        conditioning = clip.encode_from_tokens_scheduled(tokens, show_pbar=False)
        outputs.append(attach_references(conditioning, latents))
    return outputs


def patch_sampling(model, sampling, torch):
    patched = model.clone()
    class QwenSampling(sampling.ModelSamplingDiscreteFlow, sampling.CONST):
        pass
    original = patched.get_model_object("model_sampling")
    schedule = QwenSampling(model.model.model_config)
    schedule.set_parameters(shift=3.1, multiplier=1.0)
    if hasattr(original, "noise_scale"):
        schedule.set_noise_scale(original.noise_scale)
    patched.add_object_patch("model_sampling", schedule)
    def norm(arguments):
        conditional, prediction = arguments["cond_denoised"], arguments["denoised"]
        scale = (torch.norm(conditional, dim=1, keepdim=True) / (torch.norm(prediction, dim=1, keepdim=True) + 1e-8)).clamp(min=0.0, max=1.0)
        return prediction * scale
    patched.set_model_sampler_post_cfg_function(norm)
    return patched


class QwenBackend(Krea2Backend):
    def generate(self, params, cancel, progress):
        from PIL import Image, ImageOps
        check_cancel(cancel)
        prepared = dict(params)
        if prepared["width"] is None:
            with read_rgb(params["images"][0]) as original:
                prepared["width"], prepared["height"] = bucket_size(*original.size)
        source, mask = source_and_mask(prepared, cancel)
        additional = []
        try:
            for filename in params["images"][1:]:
                check_cancel(cancel)
                image = read_rgb(filename)
                if params["width"] is not None:
                    resized = ImageOps.fit(image, (params["width"], params["height"]), method=Image.Resampling.LANCZOS)
                    image.close()
                    image = resized
                additional.append(image)
            return self._generate_qwen(prepared, cancel, progress, source, mask, additional)
        finally:
            for image in [source, mask, *additional]:
                if image is not None:
                    image.close()

    def _generate_qwen(self, params, cancel, progress, source, mask, additional):
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.model_management
        import comfy.model_sampling
        import comfy.utils
        from PIL import Image
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "Native Qwen editing requires an NVIDIA CUDA GPU.")
        files = params["models"]
        key = tuple(files[role] for role in ("diffusion", "textEncoder", "vae"))
        if self.key != key:
            self.reset()
            progress("loading-diffusion", 0, params["steps"])
            model = comfy.sd.load_diffusion_model(files["diffusion"])
            check_cancel(cancel)
            progress("loading-text-encoder", 0, params["steps"])
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.QWEN_IMAGE)
            check_cancel(cancel)
            vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
            self.loaded, self.key = (model, clip, vae), key
        model, clip, vae = self.loaded
        for adapter in params["loras"]:
            check_cancel(cancel)
            if adapter["strength"]:
                progress("loading-lora", 0, params["steps"])
                model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                     comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        model = patch_sampling(model, comfy.model_sampling, torch)
        with torch.no_grad():
            images = [torch.from_numpy(np.array(image).astype(np.float32) / 255.0).unsqueeze(0) for image in [source, *additional]]
            progress("encoding-reference-images", 0, params["steps"])
            if params.get("outpaint"):
                from outpaint import prompt as expand_prompt
                prompt = expand_prompt(params["prompt"], "qwen")
            else:
                prompt = localized_prompt(params["prompt"]) if mask is not None else params["prompt"]
            positive, negative = encode_references(clip, vae, images, comfy.utils.common_upscale, prompt, params["negativePrompt"], cancel)
            check_cancel(cancel)
            latent = comfy.sample.fix_empty_latent_channels(model, vae.encode(images[0]))
            noise = comfy.sample.prepare_noise(latent, params["seed"])
            noise_mask = torch.from_numpy(np.array(mask).astype(np.float32) / 255.0).unsqueeze(0) if mask is not None and not params.get("outpaint") else None
            def callback(step, _x0, _x, total):
                check_cancel(cancel)
                progress("generating", step + 1, total)
            progress("generating", 0, params["steps"])
            samples = comfy.sample.sample(model, noise, params["steps"], params["cfg"], "euler", "simple", positive, negative, latent,
                                          denoise=params["denoise"], noise_mask=noise_mask, callback=callback, disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("decoding", params["steps"], params["steps"])
            with vae_output_context(vae):
                decoded = vae.decode(samples)
            pixels = decoded.reshape(-1, *decoded.shape[-3:])[0].detach().cpu().numpy()
        image = Image.fromarray(np.clip(pixels * 255.0, 0, 255).astype(np.uint8))
        if mask is not None and (not params.get("outpaint") or params["outpaint"]["preserve"]):
            image = composite_masked(image, source, mask)
        metadata = {"backend": "native", "engine": "qwen", "prompt": params["prompt"], "seed": params["seed"],
                    "quality": params["quality"], "steps": params["steps"], "cfg": params["cfg"], "sampler": "euler", "scheduler": "simple",
                    "model": Path(files["diffusion"]).name, "masked": mask is not None, "maskExpand": params.get("maskExpand"),
                    "loras": [{"name": Path(entry["path"]).name, "strength": entry["strength"]} for entry in params["loras"]]}
        try:
            if params.get("outpaintGeometry"):
                metadata["outpaint"] = params["outpaintGeometry"]
            result = save_png(image, params["outputPath"], metadata, cancel)
            if params.get("outpaintGeometry"):
                result["outpaint"] = params["outpaintGeometry"]
            return result
        finally:
            image.close()
