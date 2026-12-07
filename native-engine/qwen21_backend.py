"""Qwen Image 2.1 direct inference, separate from the 2511 edit recipe.

Reference conditioning follows GPL-3.0-or-later ComfyUI nodes_qwen.py at
d80736d2aa63d318bbe60417e75dd1d49d532eaf. No graph/application imports.
The Qwen model itself carries the publisher's research/evaluation-only license.
"""
import math
import re
from pathlib import Path

from inference_core import (NativeError, absolute_file, bootstrap, check_cancel,
                            number, output_file, save_png, vae_output_context)
from krea2_backend import Krea2Backend

MAX_PIXELS = 4718592


def apply_model_lora(model, weights, strength, load_lora):
    """Require a new weight patch, including when adapters share target keys."""
    if not strength:
        return model
    # Pinned ModelPatcher.clone copies each list; add_patches appends a five-part
    # patch tuple. Counting keys would reject a second valid LoRA on the same
    # layers, while checking only for any patches would accept a later no-op.
    before = sum(len(entries) for entries in model.patches.values())
    patched, _ = load_lora(model, None, weights, strength, 0)
    after = sum(len(entries) for entries in patched.patches.values())
    if after <= before:
        raise NativeError("lora_incompatible", "This LoRA has no matching Qwen Image 2.1 model weights. Choose a compatible Qwen 2.1 LoRA.")
    return patched


def capabilities():
    return {"id": "qwen21", "label": "Qwen Image 2.1", "textToImage": True,
            "imageEdit": True, "maxReferenceImages": 10, "loras": True,
            "masks": False, "regions": False, "video": False, "alpha": True,
            "steps": [25, 40], "license": "qwen-research"}


def dimensions(width, height):
    width = number(width, "width", 256, 4096, True)
    height = number(height, "height", 256, 4096, True)
    if width % 32 or height % 32 or width * height > MAX_PIXELS:
        raise NativeError("invalid_params", "Qwen 2.1 dimensions must be multiples of 32 and at most 4.5 megapixels.")
    return width, height


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Generation parameters must be an object.")
    allowed = {"engine", "prompt", "negativePrompt", "width", "height", "seed", "steps", "cfg",
               "loras", "models", "outputPath", "jobId", "images", "denoise", "editAspectOverride"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported Qwen 2.1 parameters: " + ", ".join(sorted(set(params) - allowed)))
    prompt, negative = params.get("prompt"), params.get("negativePrompt", "")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    if not isinstance(negative, str) or len(negative) > 16000:
        raise NativeError("invalid_params", "The negative prompt must contain at most 16000 characters.")
    steps = number(params.get("steps", 40), "steps", 25, 40, True)
    if steps not in (25, 40):
        raise NativeError("invalid_params", "Qwen 2.1 uses 25 or 40 steps.")
    if number(params.get("denoise", 1), "denoise", 0, 1) != 1:
        raise NativeError("unsupported_feature", "Qwen 2.1 uses full denoise with an empty latent.")
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) > 10:
        raise NativeError("invalid_params", "Qwen 2.1 accepts up to ten reference images.")
    images = [absolute_file(value, "Reference image") for value in images]
    override = params.get("editAspectOverride", False)
    if not isinstance(override, bool) or (override and not images):
        raise NativeError("invalid_params", "Aspect override requires reference images and a boolean selection.")
    width = height = None
    if "width" in params or "height" in params:
        width, height = dimensions(params.get("width"), params.get("height"))
        if images and not override:
            raise NativeError("invalid_params", "Enable aspect override to resize the first Qwen 2.1 reference.")
    elif override:
        raise NativeError("invalid_params", "Aspect override requires width and height.")
    elif not images:
        width = height = 1024
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != {"diffusion", "textEncoder", "vae"}:
        raise NativeError("model_missing", "Select Qwen Image 2.1 diffusion, Qwen3 VL 8B encoder and Qwen 2.1 VAE.")
    models = {key: absolute_file(value, key, ".safetensors") for key, value in models.items()}
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 8:
        raise NativeError("invalid_params", "Choose up to eight Qwen 2.1 LoRAs.")
    adapters = []
    for entry in loras:
        if not isinstance(entry, dict) or set(entry) - {"path", "strength"}:
            raise NativeError("invalid_params", "Each LoRA needs a local path and strength.")
        adapters.append({"path": absolute_file(entry.get("path"), "LoRA", ".safetensors"),
                         "strength": number(entry.get("strength", 1), "LoRA strength", -2, 2)})
    if len({entry["path"] for entry in adapters}) != len(adapters):
        raise NativeError("invalid_params", "A Qwen 2.1 LoRA is selected twice.")
    return {"engine": "qwen21", "prompt": prompt.strip(), "negativePrompt": negative,
            "steps": steps, "cfg": number(params.get("cfg", 2.5), "cfg", 0, 30),
            "seed": number(params.get("seed", 0), "seed", 0, 2**53 - 1, True),
            "models": models, "loras": adapters, "images": images, "width": width, "height": height,
            "denoise": 1, "editAspectOverride": override, "outputPath": output_file(params.get("outputPath"))}


def reference_size(width, height, resolution=1024):
    if resolution:
        ratio = width / height
        width, height = math.sqrt(resolution * resolution * ratio), math.sqrt(resolution * resolution / ratio)
    width, height = max(32, round(width / 32) * 32), max(32, round(height / 32) * 32)
    if max(width, height) > 4096 or width * height > MAX_PIXELS:
        raise NativeError("invalid_image", "Resize Qwen 2.1 references to at most 4096 pixels per side and 4.5 megapixels.")
    return width, height


def native_image_slots(text, count):
    return re.sub(r"(?:@image-|\bimage\s+)(10|[1-9])\b",
                  lambda match: "<image%d>" % int(match[1]) if int(match[1]) <= count else match[0], text, flags=re.I)


def read_reference(filename):
    from PIL import Image, ImageOps
    from image_inspection import BoundedReader, MAX_FILE_BYTES, MAX_PIXELS as INPUT_PIXELS, SUPPORTED_FORMATS
    try:
        size = Path(filename).stat().st_size
        if not 0 < size <= MAX_FILE_BYTES:
            raise NativeError("invalid_image", "Source images must be nonempty and at most 256 MiB.")
        with open(filename, "rb") as stream, Image.open(BoundedReader(stream, size), formats=SUPPORTED_FORMATS) as source:
            if source.width * source.height > INPUT_PIXELS:
                raise NativeError("invalid_image", "Source image exceeds the 64-megapixel input limit.")
            ImageOps.exif_transpose(source, in_place=True)
            return source.convert("RGBA" if "A" in source.getbands() or "transparency" in source.info else "RGB")
    except NativeError:
        raise
    except Exception as error:
        raise NativeError("invalid_image", "The reference image could not be decoded.") from error


def encode_references(clip, vae, images, upscale, prompt, negative, cancel, resolution=1024):
    vision, latents = [], []
    first_size = None
    for image in images:
        check_cancel(cancel)
        width, height = reference_size(image.shape[2], image.shape[1], resolution)
        samples = image[:1]
        if (width, height) != (image.shape[2], image.shape[1]):
            samples = upscale(samples.movedim(-1, 1), width, height, "lanczos", "disabled").movedim(1, -1)
        if first_size is None:
            first_size = dimensions(width, height)
        rgb = samples[..., :3]
        if samples.shape[-1] == 4:
            rgb = rgb * samples[..., 3:] + (1 - samples[..., 3:])
        vision.append(rgb)
        with vae_output_context(vae):
            latents.append(vae.encode(samples))
    outputs = []
    for text in (prompt, negative):
        check_cancel(cancel)
        tokens = clip.tokenize(native_image_slots(text, len(images)), images=vision,
                               keep_vision=not latents, prevent_empty_text=True)
        conditioning = clip.encode_from_tokens_scheduled(tokens, show_pbar=False)
        if latents:
            conditioning = [[tensor, {**values, "reference_latents": list(values.get("reference_latents", [])) + latents}]
                            for tensor, values in conditioning]
        outputs.append(conditioning)
    return *outputs, first_size


class Qwen21Backend(Krea2Backend):
    def generate(self, params, cancel, progress):
        # Inspect geometry before touching CUDA or loading the large models.
        prepared = []
        try:
            total_pixels = 0
            for index, filename in enumerate(params["images"]):
                check_cancel(cancel)
                image = read_reference(filename)
                prepared.append(image)
                total_pixels += image.width * image.height
                if total_pixels > 64 * 1024 * 1024:
                    raise NativeError("invalid_image", "Qwen 2.1 references must total at most 64 megapixels. Resize the references first.")
                size = reference_size(*( (params["width"], params["height"]) if index == 0 and params["editAspectOverride"] else image.size),
                                      resolution=0 if params["editAspectOverride"] else 1024)
                if index == 0:
                    dimensions(*size)
            return self._generate(params, cancel, progress, prepared)
        finally:
            for image in prepared:
                image.close()

    def _generate(self, params, cancel, progress, prepared):
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.utils
        import comfy.model_management
        from PIL import Image
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "Native Qwen 2.1 requires an NVIDIA CUDA GPU.")
        files = params["models"]
        key = tuple(files[role] for role in ("diffusion", "textEncoder", "vae"))
        if self.key != key:
            self.reset()
            progress("loading-diffusion", 0, params["steps"])
            model = comfy.sd.load_diffusion_model(files["diffusion"])
            if model is None or model.model.model_config.unet_config.get("image_model") != "qwen_image21":
                raise NativeError("model_incompatible", "Select the Qwen Image 2.1 diffusion model.")
            check_cancel(cancel)
            progress("loading-text-encoder", 0, params["steps"])
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.QWEN_IMAGE)
            if clip.tokenizer.__class__.__name__ != "QwenImage21Tokenizer":
                raise NativeError("model_incompatible", "Select the Qwen3 VL 8B encoder for Qwen Image 2.1.")
            check_cancel(cancel)
            progress("loading-vae", 0, params["steps"])
            vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
            if vae.latent_channels != 64 or vae.output_channels != 4 or vae.downscale_ratio != 16:
                raise NativeError("model_incompatible", "Select the 64-channel RGBA Qwen Image 2.1 VAE.")
            self.loaded, self.key = (model, clip, vae), key
        model, clip, vae = self.loaded
        for adapter in params["loras"]:
            check_cancel(cancel)
            if adapter["strength"]:
                progress("loading-lora", 0, params["steps"])
                weights = comfy.utils.load_torch_file(adapter["path"], safe_load=True)
                try:
                    model = apply_model_lora(model, weights, adapter["strength"], comfy.sd.load_lora_for_models)
                finally:
                    del weights
        with torch.no_grad():
            images = [torch.from_numpy(np.asarray(image).astype(np.float32) / 255).unsqueeze(0) for image in prepared]
            if images and params["editAspectOverride"]:
                images[0] = comfy.utils.common_upscale(images[0].movedim(-1, 1), params["width"], params["height"], "lanczos", "center").movedim(1, -1)
            progress("encoding-reference-images" if images else "encoding-prompt", 0, params["steps"])
            positive, negative, size = encode_references(clip, vae, images, comfy.utils.common_upscale,
                params["prompt"], params["negativePrompt"], cancel, 0 if params["editAspectOverride"] else 1024)
            width, height = size or (params["width"], params["height"])
            latent = torch.zeros([1, 64, height // 16, width // 16], device=comfy.model_management.intermediate_device())
            noise = comfy.sample.prepare_noise(latent, params["seed"])
            def callback(step, _x0, _x, total):
                check_cancel(cancel)
                progress("generating", step + 1, total)
            check_cancel(cancel)
            progress("generating", 0, params["steps"])
            samples = comfy.sample.sample(model, noise, params["steps"], params["cfg"], "euler", "simple", positive, negative, latent,
                                          denoise=1, callback=callback, disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("decoding", params["steps"], params["steps"])
            with vae_output_context(vae):
                decoded = vae.decode(samples)
            pixels = decoded.reshape(-1, *decoded.shape[-3:])[0].detach().cpu().numpy()
        image = Image.fromarray(np.clip(pixels * 255, 0, 255).astype(np.uint8))
        try:
            metadata = {"backend": "native", "engine": "qwen21", "prompt": params["prompt"], "negativePrompt": params["negativePrompt"],
                        "seed": params["seed"], "steps": params["steps"], "cfg": params["cfg"], "sampler": "euler", "scheduler": "simple",
                        "model": Path(files["diffusion"]).name, "referenceCount": len(images), "editAspectOverride": params["editAspectOverride"],
                        "loras": [{"name": Path(entry["path"]).name, "strength": entry["strength"]} for entry in params["loras"]]}
            return {**save_png(image, params["outputPath"], metadata, cancel), "hasAlpha": image.mode == "RGBA"}
        finally:
            image.close()
