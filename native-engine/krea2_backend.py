"""Direct Krea 2 inference with existing safetensors and no graph executor."""
import gc
import math
from pathlib import Path
import sys

from lora_guard import apply_lora
from inference_core import vae_output_context, NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png
from image_edit import composite_masked, localized_prompt, mask_options, source_and_mask


def zero_conditioning(positive, zeros_like):
    result = []
    for tensor, values in positive:
        values = values.copy()
        if values.get("pooled_output") is not None:
            values["pooled_output"] = zeros_like(values["pooled_output"])
        result.append([zeros_like(tensor), values])
    return result


def identity_edit_size(source_width, source_height):
    """Match the reference shape at about 1.3 megapixels, as the ComfyUI workflow does."""
    scale = math.sqrt(1.3 * 1024 * 1024 / (source_width * source_height))
    width = max(256, round(source_width * scale / 16) * 16)
    height = max(256, round(source_height * scale / 16) * 16)
    while width * height > 2000000:
        if width >= height:
            width -= 16
        else:
            height -= 16
    return width, height


def validate_identity_edit(params, remix=False):
    """Krea 2 Edit keeps one or two references recognisable with the Identity Edit LoRA.

    Krea 2 Remix shares the request shape: up to four references steer a fresh image through
    rebalanced conditioning, with no extra model.
    """
    label = "Krea 2 Remix" if remix else "Krea 2 Edit"
    if params.get("remix" if remix else "identityEdit") is not True:
        raise NativeError("invalid_params", "The edit mode must be a boolean.")
    if remix and "refBoost" in params:
        raise NativeError("invalid_params", "Reference strength applies to Krea 2 Edit.")
    for key in ("mask", "maskPath", "maskExpand", "regions", "regionSettings", "outpaint", "enhance", "imageGuideMode", "depthStrength", "turboLora"):
        if params.get(key):
            raise NativeError("unsupported_feature", label + " cannot be combined with masks, Expand, regions, Depth Guide or Enhance.")
    if params.get("batch", 1) != 1:
        raise NativeError("unsupported_feature", "Native Krea 2 currently produces one image per job.")
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    if params.get("negativePrompt"):
        raise NativeError("unsupported_feature", label + " does not use a negative prompt.")
    dimensions = {}
    if ("width" in params) != ("height" in params):
        raise NativeError("invalid_params", "Choose both output width and height.")
    if "width" in params:
        width = number(params["width"], "width", 256, 2048, True)
        height = number(params["height"], "height", 256, 2048, True)
        if width % 16 or height % 16 or width * height > 2097152:
            raise NativeError("invalid_params", label + " dimensions must be multiples of 16, up to two megapixels.")
        dimensions = {"width": width, "height": height}
    models = params.get("models")
    if not isinstance(models, dict):
        raise NativeError("model_missing", "Select Krea 2 diffusion, text encoder, VAE and the Identity Edit LoRA.")
    files = {key: absolute_file(models.get(key), key, ".safetensors")
             for key in (("diffusion", "textEncoder", "vae") if remix else ("diffusion", "textEncoder", "vae", "identityLora"))}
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
    if not isinstance(images, list) or not 1 <= len(images) <= (4 if remix else 2):
        raise NativeError("invalid_params", label + (" needs one to four reference images." if remix else " needs one or two reference images."))
    if params.get("denoise", 1) != 1:
        raise NativeError("unsupported_feature", label + " generates from noise with denoise 1.")
    mode = {"remix": True, "steps": number(params.get("steps", 8), "steps", 4, 12, True), "cfg": 1} if remix else {
        "identityEdit": True, "steps": number(params.get("steps", 10), "steps", 8, 12, True),
        "cfg": number(params.get("cfg", 1), "cfg", 1, 5), "refBoost": number(params.get("refBoost", 4), "Reference strength", 0, 20)}
    if remix and params.get("cfg", 1) != 1:
        raise NativeError("unsupported_feature", "Krea 2 Remix samples without CFG.")
    return {"engine": "krea2", **mode, "prompt": prompt.strip(), "negativePrompt": "", **dimensions,
            "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True), "turbo": True,
            "models": files, "loras": adapters, "images": [absolute_file(value, "Reference image") for value in images],
            "enhance": False, "regions": [], "denoise": 1, "outputPath": output_file(params.get("outputPath"))}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Generation parameters must be an object.")
    allowed = {"engine", "prompt", "negativePrompt", "width", "height", "seed", "steps", "cfg", "turbo",
               "loras", "models", "outputPath", "jobId", "images", "mask", "maskPath", "maskExpand", "regions", "regionSettings", "batch", "scheduler", "sampler", "denoise", "turboLora", "outpaint", "enhance", "imageGuideMode", "depthStrength", "identityEdit", "refBoost", "remix", "styleStrength"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported Krea 2 parameters: " + ", ".join(sorted(set(params) - allowed)))
    if params.get("identityEdit") and params.get("remix"):
        raise NativeError("invalid_params", "Choose Krea 2 Edit or Krea 2 Remix.")
    if params.get("remix"):
        return validate_identity_edit(params, remix=True)
    if params.get("identityEdit"):
        return validate_identity_edit(params)
    if "refBoost" in params:
        raise NativeError("invalid_params", "Reference strength applies to Krea 2 Edit.")
    from regional import validate_regions
    regions, region_settings = validate_regions(params.get("regions"), params.get("regionSettings"))
    if params.get("batch", 1) != 1:
        raise NativeError("unsupported_feature", "Native Krea 2 currently produces one image per job.")
    if params.get("scheduler", "beta") != "beta" or params.get("sampler", "euler") != "euler":
        raise NativeError("unsupported_feature", "This Krea 2 release uses the Euler sampler and beta schedule.")
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    negative = params.get("negativePrompt", "")
    if not isinstance(negative, str) or len(negative) > 16000:
        raise NativeError("invalid_params", "The negative prompt must contain at most 16000 characters.")
    width = number(params.get("width", 1024), "width", 256, 2048, True)
    height = number(params.get("height", 1024), "height", 256, 2048, True)
    if width % 16 or height % 16:
        raise NativeError("invalid_params", "Image dimensions must be multiples of 16.")
    turbo = params.get("turbo", True)
    if not isinstance(turbo, bool):
        raise NativeError("invalid_params", "turbo must be a boolean.")
    models = params.get("models")
    if not isinstance(models, dict):
        raise NativeError("model_missing", "Select Krea 2 diffusion, text encoder, and VAE models.")
    files = {key: absolute_file(models.get(key), key, ".safetensors") for key in ("diffusion", "textEncoder", "vae")}
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 12:
        raise NativeError("invalid_params", "Provide up to twelve LoRAs.")
    adapters = []
    turbo_lora = params.get("turboLora")
    if turbo_lora:
        if not isinstance(turbo_lora, dict) or set(turbo_lora) - {"path", "strength"}:
            raise NativeError("invalid_params", "Turbo LoRA needs a local path and strength.")
        loras = [turbo_lora] + loras
    for item in loras:
        if not isinstance(item, dict) or set(item) - {"path", "strength", "on"}:
            raise NativeError("invalid_params", "Each LoRA needs a local path and strength.")
        if item.get("on", True) is False:
            continue
        adapters.append({"path": absolute_file(item.get("path"), "LoRA", ".safetensors"),
                         "strength": number(item.get("strength", 1), "LoRA strength", -4, 4)})
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) > 1:
        raise NativeError("unsupported_feature", "Krea 2 image-to-image accepts one source image.")
    images = [absolute_file(value, "Source image") for value in images]
    if not isinstance(params.get("enhance", False), bool):
        raise NativeError("invalid_params", "enhance must be a boolean.")
    if params.get("enhance") and images:
        raise NativeError("unsupported_feature", "Krea prompt enhancement is available for text-to-image only.")
    mask = mask_options(params, images, minimum_denoise=0.75)
    from outpaint import validate_options
    outpaint = validate_options(params.get("outpaint"), images, width, height)
    if regions and outpaint:
        raise NativeError("unsupported_feature", "Regional guidance and Expand cannot be combined in the native engine.")
    from depth_guide import validate_options
    style_options = {}
    guide_params = params
    if params.get("imageGuideMode") == "style":
        if len(images) != 1 or any(params.get(key) for key in ("mask", "maskPath", "outpaint", "regions", "enhance")):
            raise NativeError("unsupported_feature", "Style guidance needs one style image and cannot be combined with masks, Expand, regions or Enhance.")
        if "denoise" in params and params["denoise"] != 1:
            raise NativeError("unsupported_feature", "Style guidance generates from noise with denoise 1.")
        style_options = {"imageGuideMode": "style", "styleStrength": number(params.get("styleStrength", 1), "Style strength", 0, 2), "denoise": 1}
        guide_params = {key: value for key, value in params.items() if key not in ("imageGuideMode", "styleStrength")}
    elif "styleStrength" in params:
        raise NativeError("invalid_params", "Style strength requires style guidance.")
    depth_options = validate_options({**guide_params, "width": width, "height": height}, images, {**models, **files})
    return {"engine": "krea2", "prompt": prompt.strip(), "negativePrompt": negative, "width": width,
            "height": height, "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True),
            "steps": number(params.get("steps", 8 if turbo else 12), "steps", 1, 100, True),
            "cfg": number(params.get("cfg", 1), "cfg", 0, 20), "turbo": turbo,
            "models": files, "loras": adapters, "images": images, "enhance": params.get("enhance", False),
            "regions": regions, "regionSettings": region_settings,
            "denoise": number(params.get("denoise", 0.45 if images else 1), "denoise", 0.05, 1), **mask,
            **({"outpaint": outpaint, "denoise": 1} if outpaint else {}),
            **depth_options, **style_options,
            "outputPath": output_file(params.get("outputPath"))}


class Krea2Backend:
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
        if params.get("identityEdit") or params.get("remix"):
            return self._identity_edit(params, cancel, progress)
        source, mask = (None, None) if params.get("imageGuideMode") in ("depth", "style") else source_and_mask(params, cancel)
        try:
            return self._generate(params, cancel, progress, source, mask)
        finally:
            if source is not None:
                source.close()
            if mask is not None:
                mask.close()

    def _generate(self, params, cancel, progress, source, mask):
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.model_management
        import comfy.utils
        from PIL import Image
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "This native Krea 2 release requires an NVIDIA CUDA GPU.")
        files = params["models"]
        depth = None
        if params.get("imageGuideMode") == "depth":
            from depth_guide import estimate_depth
            depth = estimate_depth(params["images"][0], files["depth"], params["width"], params["height"], cancel, progress)
        key = tuple(files[k] for k in ("diffusion", "textEncoder", "vae"))
        if key != self.key:
            self.reset()
            progress("loading-diffusion", 0, params["steps"])
            model = comfy.sd.load_diffusion_model(files["diffusion"])
            check_cancel(cancel)
            progress("loading-text-encoder", 0, params["steps"])
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.KREA2)
            check_cancel(cancel)
            vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
            self.loaded = model, clip, vae
            self.key = key
        model, clip, vae = self.loaded
        if depth is not None:
            from depth_guide import attach_control
            model = attach_control(model, vae, depth, files["depthLora"], params["depthStrength"], cancel, progress)
        for adapter in params["loras"]:
            check_cancel(cancel)
            if adapter["strength"]:
                progress("loading-lora", 0, params["steps"])
                model, clip = apply_lora(model, clip, adapter["path"], adapter["strength"], adapter["strength"],
                                     comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        check_cancel(cancel)
        refined_prompt = None
        # Model management may move quantized Parameters between sampling and
        # VAE decode. They need ordinary tensor version counters when rewrapped.
        with torch.no_grad():
            if params.get("enhance"):
                from prompt_enhance import enhance_prompt
                refined_prompt = enhance_prompt(clip, params["prompt"], "krea2", cancel, progress, seed=params["seed"])
            progress("encoding-prompt", 0, params["steps"])
            if params.get("outpaint"):
                from outpaint import prompt as expand_prompt
                prompt = expand_prompt(params["prompt"], "krea2")
            else:
                prompt = localized_prompt(params["prompt"]) if mask is not None else (refined_prompt or params["prompt"])
            if params.get("regions"):
                from regional import regional_prompt
                prompt = regional_prompt(refined_prompt or params["prompt"], params["regions"])
            positive = clip.encode_from_tokens_scheduled(clip.tokenize(prompt), show_pbar=False)
            if params["negativePrompt"]:
                negative = clip.encode_from_tokens_scheduled(clip.tokenize(params["negativePrompt"]), show_pbar=False)
            else:
                negative = zero_conditioning(positive, torch.zeros_like)
            check_cancel(cancel)
            if params["images"] and depth is None and params.get("imageGuideMode") != "style":
                progress("encoding-image", 0, params["steps"])
                pixels = torch.from_numpy(np.array(source).astype(np.float32) / 255.0).unsqueeze(0)
                latent = vae.encode(pixels)
            else:
                latent = torch.zeros((1, 16, params["height"] // 8, params["width"] // 8), device="cpu")
            latent = comfy.sample.fix_empty_latent_channels(model, latent)
            noise = comfy.sample.prepare_noise(latent, params["seed"])
            noise_mask = torch.from_numpy(np.array(mask).astype(np.float32) / 255.0).unsqueeze(0) if mask is not None else None
            if params.get("regions"):
                from regional import configure_regional
                model = configure_regional(model, vae, params, cancel, progress)
            sampler_name, scheduler = "euler", "beta"
            if params.get("imageGuideMode") == "style":
                # Style guidance: the style image steers attention while the picture is generated from noise.
                from image_edit import read_rgb
                from krea2_style_nodes import Krea2StyleReference, Krea2StyleTransfer
                progress("encoding-image", 0, params["steps"])
                style_image = read_rgb(params["images"][0])
                try:
                    if max(style_image.size) > 2048:
                        style_image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
                    style_pixels = torch.from_numpy(np.array(style_image).astype(np.float32) / 255.0).unsqueeze(0)
                finally:
                    style_image.close()
                reference_latent = Krea2StyleReference().build(vae, {"samples": latent}, style_pixels, "crop", "lanczos")[0]
                model = Krea2StyleTransfer().patch(model, reference_latent, positive, "custom", params["styleStrength"], 0.65, 1.0, 1.06,
                                                   "flowturbo_pc", 0.5, 2.5, 1.04, 0.0, 1.0, 1.1, 0.85, "7-27")[0]
                sampler_name, scheduler = "euler_ancestral", "simple"

            def callback(step, _x0, _x, total):
                check_cancel(cancel)
                progress("generating", step + 1, total)

            progress("generating", 0, params["steps"])
            samples = comfy.sample.sample(model, noise, params["steps"], params["cfg"], sampler_name, scheduler,
                                          positive, negative, latent, denoise=params["denoise"] if params["images"] else 1,
                                          noise_mask=noise_mask,
                                          callback=callback, disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("decoding", params["steps"], params["steps"])
            with vae_output_context(vae):
                decoded = vae.decode(samples)
            # Qwen's VAE can retain a one-frame temporal dimension: B,T,H,W,C.
            pixels = decoded.reshape(-1, *decoded.shape[-3:])[0].detach().cpu().numpy()
        image = Image.fromarray(np.clip(pixels * 255.0, 0, 255).astype(np.uint8))
        if mask is not None and (not params.get("outpaint") or params["outpaint"]["preserve"]):
            image = composite_masked(image, source, mask)
        metadata = {"backend": "native", "engine": "krea2", "prompt": params["prompt"], "seed": params["seed"],
                    "steps": params["steps"], "cfg": params["cfg"], "sampler": "euler", "scheduler": "beta",
                    "model": Path(files["diffusion"]).name,
                    "masked": mask is not None, "maskExpand": params.get("maskExpand"), "denoise": params["denoise"],
                    "loras": [{"name": Path(l["path"]).name, "strength": l["strength"]} for l in params["loras"]]}
        if params.get("outpaintGeometry"):
            metadata["outpaint"] = params["outpaintGeometry"]
        if refined_prompt:
            metadata["refinedPrompt"] = refined_prompt
        if params.get("regions"):
            from regional import metadata as regional_metadata
            metadata["regions"] = regional_metadata(params["regions"])
            metadata["regionSettings"] = params["regionSettings"]
        if params.get("imageGuideMode") == "style":
            metadata.update(imageGuideMode="style", styleStrength=params["styleStrength"], sampler="euler_ancestral", scheduler="simple")
        if depth is not None:
            metadata.update(imageGuideMode="depth", depthStrength=params["depthStrength"], depthModel=Path(files["depth"]).name,
                            depthLora=Path(files["depthLora"]).name)
        result = save_png(image, params["outputPath"], metadata, cancel)
        if refined_prompt:
            result["refinedPrompt"] = refined_prompt
        if params.get("outpaintGeometry"):
            result["outpaint"] = params["outpaintGeometry"]
        return result

    def _identity_edit(self, params, cancel, progress):
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.model_management
        import comfy.utils
        from PIL import Image
        from image_edit import read_rgb
        remix = params.get("remix") is True
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "This native Krea 2 release requires an NVIDIA CUDA GPU.")
        files, steps = params["models"], params["steps"]
        key = tuple(files[k] for k in ("diffusion", "textEncoder", "vae"))
        if key != self.key:
            self.reset()
            progress("loading-diffusion", 0, steps)
            model = comfy.sd.load_diffusion_model(files["diffusion"])
            check_cancel(cancel)
            progress("loading-text-encoder", 0, steps)
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.KREA2)
            check_cancel(cancel)
            vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
            self.loaded = model, clip, vae
            self.key = key
        model, clip, vae = self.loaded
        if not remix:
            progress("loading-lora", 0, steps)
            model, _ = apply_lora(model, None, files["identityLora"], 1.0, 0, comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        for adapter in params["loras"]:
            check_cancel(cancel)
            if adapter["strength"]:
                model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                      comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        sources, first_size = [], None
        for filename in params["images"]:
            check_cancel(cancel)
            image = read_rgb(filename)
            try:
                first_size = first_size or image.size
                if max(image.size) > 2048:  # the patch resamples to the target grid; bound the encode cost
                    image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
                sources.append(torch.from_numpy(np.array(image).astype(np.float32) / 255.0).unsqueeze(0))
            finally:
                image.close()
        width, height = (params["width"], params["height"]) if "width" in params else identity_edit_size(*first_size)
        second = sources[1] if len(sources) > 1 else None
        with torch.no_grad():
            progress("encoding-prompt", 0, steps)
            latent = comfy.sample.fix_empty_latent_channels(model, torch.zeros((1, 16, height // 8, width // 8), device="cpu"))
            if remix:
                return self._remix(params, cancel, progress, model, clip, vae, sources, latent)
            from krea2edit_nodes import Krea2EditGroundedEncode, Krea2EditModelPatch
            encoder = Krea2EditGroundedEncode()
            positive = encoder.encode(clip, params["prompt"], image=sources[0], image_b=second, grounding_px=768)[0]
            negative = encoder.encode(clip, "", image=sources[0], image_b=second, grounding_px=768)[0]
            check_cancel(cancel)
            # With the VAE and source images supplied the patch encodes the references itself, fitted to
            # the target grid. These placeholders only satisfy its latent inputs.
            placeholder = {"samples": torch.zeros_like(latent)}
            patched = Krea2EditModelPatch().patch(model, placeholder, source_latent_b=placeholder if second is not None else None,
                                                  ref_boost=params["refBoost"], ref_boost_a=1.0, vae=vae,
                                                  source_image=sources[0], source_image_b=second, fit_mode="fit")[0]
            noise = comfy.sample.prepare_noise(latent, params["seed"])

            def callback(step, _x0, _x, total):
                check_cancel(cancel)
                progress("generating", step + 1, total)

            progress("generating", 0, steps)
            samples = comfy.sample.sample(patched, noise, steps, params["cfg"], "euler", "simple", positive, negative, latent,
                                          denoise=1, callback=callback, disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("decoding", steps, steps)
            with vae_output_context(vae):
                decoded = vae.decode(samples)
            pixels = decoded.reshape(-1, *decoded.shape[-3:])[0].detach().cpu().numpy()
        image = Image.fromarray(np.clip(pixels * 255.0, 0, 255).astype(np.uint8))
        metadata = {"backend": "native", "engine": "krea2", "identityEdit": True, "prompt": params["prompt"], "seed": params["seed"],
                    "steps": steps, "cfg": params["cfg"], "sampler": "euler", "scheduler": "simple",
                    "model": Path(files["diffusion"]).name, "identityLora": Path(files["identityLora"]).name,
                    "refBoost": params["refBoost"], "references": len(sources),
                    "loras": [{"name": Path(l["path"]).name, "strength": l["strength"]} for l in params["loras"]]}
        return save_png(image, params["outputPath"], metadata, cancel)

    def _remix(self, params, cancel, progress, model, clip, vae, sources, latent):
        """Krea 2 Remix: references steer a fresh image through rebalanced conditioning, without CFG."""
        import numpy as np
        import torch
        import comfy.sample
        from PIL import Image
        from krea2_rebalance.krea2 import Krea2EditRebalance
        steps, files = params["steps"], params["models"]
        images = {}
        for index, source in enumerate(sources[:4], start=1):
            images["image%d" % index] = source
            # The first reference carries the subject, so it gets the larger token budget.
            images["image%d_tokens" % index] = "high" if index == 1 else "normal"
        positive = Krea2EditRebalance().main(params["prompt"], clip, refocus_strength=0.8, guidance_strength=0.5, **images)[0]
        check_cancel(cancel)
        negative = zero_conditioning(positive, torch.zeros_like)
        noise = comfy.sample.prepare_noise(latent, params["seed"])

        def callback(step, _x0, _x, total):
            check_cancel(cancel)
            progress("generating", step + 1, total)

        progress("generating", 0, steps)
        samples = comfy.sample.sample(model, noise, steps, 1.0, "euler", "simple", positive, negative, latent,
                                      denoise=1, callback=callback, disable_pbar=True, seed=params["seed"])
        check_cancel(cancel)
        progress("decoding", steps, steps)
        with vae_output_context(vae):
            decoded = vae.decode(samples)
        pixels = decoded.reshape(-1, *decoded.shape[-3:])[0].detach().cpu().numpy()
        image = Image.fromarray(np.clip(pixels * 255.0, 0, 255).astype(np.uint8))
        metadata = {"backend": "native", "engine": "krea2", "remix": True, "prompt": params["prompt"], "seed": params["seed"],
                    "steps": steps, "cfg": 1, "sampler": "euler", "scheduler": "simple",
                    "model": Path(files["diffusion"]).name, "references": len(sources),
                    "loras": [{"name": Path(l["path"]).name, "strength": l["strength"]} for l in params["loras"]]}
        return save_png(image, params["outputPath"], metadata, cancel)
