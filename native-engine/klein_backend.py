"""FLUX.2 Klein image editing from existing safetensors, with no graph executor.

Follows Mix Studio's ComfyUI Klein workflow: each reference is scaled to about one megapixel,
encoded and attached to the conditioning as a reference latent, then four Euler steps run on
the FLUX.2 schedule without CFG. The schedule maths is ComfyUI's Flux2Scheduler (GPL-3.0).
"""
import gc
import math
from pathlib import Path
import sys

from lora_guard import apply_lora
from inference_core import vae_output_context, NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png
from image_edit import composite_masked, load_mask, localized_prompt, mask_options

STEPS = 4


def capabilities():
    return {"id": "klein", "label": "FLUX.2 Klein", "textToImage": False, "imageEdit": True, "maxReferenceImages": 3,
            "steps": STEPS, "loras": True, "masks": False, "regions": False, "video": False}


def empirical_mu(image_seq_len, num_steps):
    a1, b1 = 8.73809524e-05, 1.89833333
    a2, b2 = 0.00016927, 0.45666666
    if image_seq_len > 4300:
        return float(a2 * image_seq_len + b2)
    m_200 = a2 * image_seq_len + b2
    m_10 = a1 * image_seq_len + b1
    a = (m_200 - m_10) / 190.0
    b = m_200 - 200.0 * a
    return float(a * num_steps + b)


def flux2_sigmas(steps, width, height):
    import torch
    mu = empirical_mu(round(width * height / 256), steps)
    timesteps = torch.linspace(1, 0, steps + 1)
    return math.exp(mu) / (math.exp(mu) + (1 / timesteps - 1) ** 1.0)


def megapixel_size(source_width, source_height):
    """About one megapixel in the source shape, aligned to the 16 pixel latent grid."""
    scale = math.sqrt(1024 * 1024 / (source_width * source_height))
    return max(256, round(source_width * scale / 16) * 16), max(256, round(source_height * scale / 16) * 16)


def validate(params):
    allowed = {"engine", "variant", "prompt", "negativePrompt", "width", "height", "seed", "steps", "cfg", "loras", "models",
               "outputPath", "jobId", "images", "enhance", "denoise", "mask", "maskPath", "maskExpand", "outpaint"}
    if not isinstance(params, dict) or params.get("engine") != "klein" or set(params) - allowed:
        raise NativeError("invalid_params", "Klein editing accepts a prompt, reference images and its three models.")
    if params.get("variant", "klein9") not in ("klein9", "klein4"):
        raise NativeError("invalid_params", "Choose Klein 9B or Klein 4B.")
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    if params.get("negativePrompt") or params.get("enhance"):
        raise NativeError("unsupported_feature", "Klein editing uses your prompt as written, without a negative prompt or Enhance.")
    if params.get("steps", STEPS) != STEPS or params.get("cfg", 1) != 1:
        raise NativeError("unsupported_feature", "Klein editing uses four steps without CFG.")
    if not params.get("maskPath") and params.get("denoise", 1) != 1:
        raise NativeError("unsupported_feature", "Klein edit strength is available when using a mask.")
    dimensions = {}
    if ("width" in params) != ("height" in params):
        raise NativeError("invalid_params", "Choose both output width and height.")
    if "width" in params:
        width = number(params["width"], "width", 256, 2048, True)
        height = number(params["height"], "height", 256, 2048, True)
        if width % 16 or height % 16 or width * height > 2097152:
            raise NativeError("invalid_params", "Klein dimensions must be multiples of 16, up to two megapixels.")
        dimensions = {"width": width, "height": height}
    models = params.get("models")
    if not isinstance(models, dict):
        raise NativeError("model_missing", "Select the Klein diffusion model, its text encoder and the FLUX.2 VAE.")
    files = {key: absolute_file(models.get(key), key, ".safetensors") for key in ("diffusion", "textEncoder", "vae")}
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 12:
        raise NativeError("invalid_params", "Provide up to twelve LoRAs.")
    adapters = []
    for item in loras:
        if not isinstance(item, dict) or set(item) - {"path", "strength", "on"}:
            raise NativeError("invalid_params", "Each LoRA needs a local path and strength.")
        if item.get("on", True) is False:
            continue
        adapters.append({"path": absolute_file(item.get("path"), "LoRA", ".safetensors"),
                         "strength": number(item.get("strength", 1), "LoRA strength", -4, 4)})
    images = params.get("images", [])
    if not isinstance(images, list) or not 1 <= len(images) <= 3:
        raise NativeError("invalid_params", "Klein editing needs one to three reference images.")
    mask = mask_options(params, images, minimum_denoise=0.25)
    from outpaint import validate_options
    outpaint = validate_options(params.get("outpaint"), images, dimensions.get("width"), dimensions.get("height"))
    if outpaint and mask:
        raise NativeError("unsupported_feature", "Expand and a painted mask cannot run together.")
    if mask:
        dimensions = {}  # a masked edit keeps the shape of its source
    return {"engine": "klein", "variant": params.get("variant", "klein9"), "prompt": prompt.strip(), **dimensions, **mask,
            **({"outpaint": outpaint} if outpaint else {}),
            "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True), "steps": STEPS, "cfg": 1,
            "models": files, "loras": adapters, "images": [absolute_file(value, "Reference image") for value in images],
            "outputPath": output_file(params.get("outputPath"))}


class KleinBackend:
    def __init__(self):
        self.loaded = None
        self.key = None

    def reset(self):
        self.loaded = None
        self.key = None
        gc.collect()
        management = sys.modules.get("comfy.model_management")
        if management:
            management.unload_all_models()
            management.soft_empty_cache()

    def generate(self, params, cancel, progress):
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.samplers
        import comfy.model_management
        import comfy.utils
        import node_helpers
        from PIL import Image
        from image_edit import read_rgb
        from krea2_backend import zero_conditioning
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "Klein editing requires an NVIDIA CUDA GPU.")
        files, steps = params["models"], params["steps"]
        key = tuple(files[k] for k in ("diffusion", "textEncoder", "vae"))
        if key != self.key:
            self.reset()
            progress("loading-diffusion", 0, steps)
            model = comfy.sd.load_diffusion_model(files["diffusion"])
            check_cancel(cancel)
            progress("loading-text-encoder", 0, steps)
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.FLUX2)
            check_cancel(cancel)
            vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
            self.loaded = model, clip, vae
            self.key = key
        model, clip, vae = self.loaded
        for adapter in params["loras"]:
            check_cancel(cancel)
            if adapter["strength"]:
                progress("loading-lora", 0, steps)
                model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                      comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        with torch.no_grad():
            progress("encoding-prompt", 0, steps)
            masked = bool(params.get("maskPath"))
            expanding = bool(params.get("outpaint"))
            prompt = localized_prompt(params["prompt"]) if masked else params["prompt"]
            canvas, canvas_mask = None, None
            if expanding:
                # Expand follows the official image-extend recipe: pad the source, paint the new
                # canvas green and let the padded image steer a fresh latent.
                from outpaint import prepare, prompt as expand_prompt
                prompt = expand_prompt(params["prompt"], "klein")
                canvas, canvas_mask = prepare(params, cancel)
            positive = clip.encode_from_tokens_scheduled(clip.tokenize(prompt), show_pbar=False)
            negative = zero_conditioning(positive, torch.zeros_like)
            check_cancel(cancel)
            progress("encoding-image", 0, steps)
            first_size, source, source_latent = None, None, None
            if expanding:
                pixels = torch.from_numpy(np.array(canvas).astype(np.float32) / 255.0).unsqueeze(0)
                latent = vae.encode(pixels)
                positive = node_helpers.conditioning_set_values(positive, {"reference_latents": [latent]}, append=True)
                negative = node_helpers.conditioning_set_values(negative, {"reference_latents": [latent]}, append=True)
            for filename in ([] if expanding else params["images"]):
                check_cancel(cancel)
                image = read_rgb(filename)
                try:
                    size = megapixel_size(*image.size)
                    first_size = first_size or size
                    resized = image.resize(size, Image.Resampling.LANCZOS)
                    try:
                        pixels = torch.from_numpy(np.array(resized).astype(np.float32) / 255.0).unsqueeze(0)
                        if masked and source is None:
                            source = resized.copy()
                    finally:
                        resized.close()
                finally:
                    image.close()
                latent = vae.encode(pixels)
                if source_latent is None:
                    source_latent = latent
                positive = node_helpers.conditioning_set_values(positive, {"reference_latents": [latent]}, append=True)
                negative = node_helpers.conditioning_set_values(negative, {"reference_latents": [latent]}, append=True)
            width, height = (params["width"], params["height"]) if "width" in params else first_size
            empty = torch.zeros((1, 128, height // 16, width // 16), device=comfy.model_management.intermediate_device())
            empty = comfy.sample.fix_empty_latent_channels(model, empty)
            noise_mask, edit_mask = None, None
            if masked:
                # Start from the source and repaint only the masked area, at the chosen strength.
                width, height = first_size
                edit_mask = load_mask(params["maskPath"], source.size, params["maskExpand"], cancel)
                noise_mask = torch.from_numpy(np.array(edit_mask).astype(np.float32) / 255.0).unsqueeze(0)
                empty = source_latent
            noise = comfy.sample.prepare_noise(empty, params["seed"])
            sigmas = flux2_sigmas(steps, width, height)
            if masked and params["denoise"] < 1:
                total = max(steps + 1, round(steps / params["denoise"]))
                sigmas = flux2_sigmas(total, width, height)[-(steps + 1):]

            def callback(step, _x0, _x, total):
                check_cancel(cancel)
                progress("generating", step + 1, total)

            progress("generating", 0, steps)
            samples = comfy.sample.sample_custom(model, noise, 1.0, comfy.samplers.sampler_object("euler"), sigmas,
                                                 positive, negative, empty, noise_mask=noise_mask, callback=callback, disable_pbar=True,
                                                 seed=params["seed"])
            check_cancel(cancel)
            progress("decoding", steps, steps)
            with vae_output_context(vae):
                decoded = vae.decode(samples)
            pixels = decoded.reshape(-1, *decoded.shape[-3:])[0].detach().cpu().numpy()
        image = Image.fromarray(np.clip(pixels * 255.0, 0, 255).astype(np.uint8))
        if edit_mask is not None:
            try:
                image = composite_masked(image, source, edit_mask)
            finally:
                edit_mask.close()
                source.close()
        if canvas is not None:
            try:
                if params["outpaint"]["preserve"]:
                    image = composite_masked(image, canvas, canvas_mask)
            finally:
                canvas_mask.close()
                canvas.close()
        metadata = {"backend": "native", "engine": "klein", "masked": edit_mask is not None, "variant": params["variant"], "prompt": params["prompt"],
                    "seed": params["seed"], "steps": steps, "cfg": 1, "sampler": "euler", "scheduler": "flux2",
                    "model": Path(files["diffusion"]).name, "references": len(params["images"]),
                    "loras": [{"name": Path(l["path"]).name, "strength": l["strength"]} for l in params["loras"]]}
        if params.get("outpaintGeometry"):
            metadata["outpaint"] = params["outpaintGeometry"]
        result = save_png(image, params["outputPath"], metadata, cancel)
        if params.get("outpaintGeometry"):
            result["outpaint"] = params["outpaintGeometry"]
        return result