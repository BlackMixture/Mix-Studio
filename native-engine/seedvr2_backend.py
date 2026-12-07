"""Direct, one-step SeedVR2 image restoration using the private inference core.

The tensor preparation follows Comfy-Org/ComfyUI d80736d2 (GPL-3.0-or-later)
and ByteDance-Seed/SeedVR e4de8c24 (Apache-2.0). No graph nodes are imported.
"""
import gc
import math
import hashlib
from pathlib import Path
import sys

from inference_core import vae_output_context, NativeError, bootstrap, check_cancel, save_png

EMBEDDINGS = {
    "positive_conditioning": ("seedvr2-positive.pt", 58, "fa07a14844314772266b66c3b95deb0027696d8fe7065721263db5176f45d799"),
    "negative_conditioning": ("seedvr2-negative.pt", 64, "6a43e5800ef2354f1c156d27535834da055cbec8248298b8923492bba2076581"),
}


def add_fixed_conditioning(weights, torch):
    """Older standalone checkpoints omit the two fixed prompt tensors."""
    for key, (filename, rows, digest) in EMBEDDINGS.items():
        if key in weights:
            if tuple(weights[key].shape) != (rows, 5120):
                raise NativeError("unsupported_model", "The SeedVR2 checkpoint has invalid fixed conditioning.")
            continue
        file = Path(__file__).with_name(filename)
        if hashlib.sha256(file.read_bytes()).hexdigest() != digest:
            raise NativeError("model_integrity", "The bundled SeedVR2 conditioning failed its integrity check. Reinstall the application.")
        tensor = torch.load(str(file), map_location="cpu", weights_only=True)
        if not isinstance(tensor, torch.Tensor) or tuple(tensor.shape) != (rows, 5120):
            raise NativeError("unsupported_model", "The bundled SeedVR2 conditioning has an unsupported shape.")
        weights[key] = tensor
    return weights


class SeedVR2Backend:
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

    def restore_images(self, images, params, cancel, progress):
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.utils
        from PIL import Image, ImageOps
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "Native SeedVR2 currently requires an NVIDIA CUDA GPU.")
        files = params["models"]
        key = files["model"], files["vae"]
        if key != self.key:
            self.reset()
            progress("loading-seedvr2", 0, 1)
            weights = comfy.utils.load_torch_file(files["model"], safe_load=True)
            weights = add_fixed_conditioning(weights, torch)
            model = comfy.sd.load_diffusion_model_state_dict(weights)
            if model is None or type(model.model).__name__ != "SeedVR2":
                raise NativeError("unsupported_model", "The selected checkpoint is not a supported SeedVR2 model.")
            del weights
            check_cancel(cancel)
            vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
            if vae.latent_channels != 16 or vae.latent_dim != 3:
                raise NativeError("unsupported_model", "Select the SeedVR2 video VAE for this model.")
            self.loaded, self.key = (model, vae), key
        model, vae = self.loaded
        if not images or len(images) > 9:
            raise NativeError("invalid_params", "SeedVR2 restores one to nine frames per temporal batch.")
        width, height = math.floor(images[0].width * params["scale"] + 0.5), math.floor(images[0].height * params["scale"] + 0.5)
        if max(width, height) > 8192 or width * height > 16 * 1024 * 1024:
            raise NativeError("invalid_params", "SeedVR2 output is limited to 8192 pixels per edge and 16 megapixels in this preview.")
        if any(image.size != images[0].size for image in images):
            raise NativeError("invalid_media", "All restored frames must have matching dimensions.")
        arrays = []
        for image in images:
            check_cancel(cancel)
            with image.resize((width, height), Image.Resampling.LANCZOS) as resized:
                arrays.append(np.array(resized, dtype=np.float32) / 255)
        # Temporal VAE batches use 4n+1 frames. Repeated tail frames are cropped
        # after restoration, preserving the source frame count exactly.
        while (len(arrays) - 1) % 4:
            arrays.append(arrays[-1])
        pixels = torch.from_numpy(np.stack(arrays))
        # The architecture requires spatial multiples of 16. Padding is cropped
        # after decode; requested image dimensions remain exact.
        pixels = torch.nn.functional.pad(pixels.movedim(-1, 1), (0, (-width) % 16, 0, (-height) % 16)).movedim(1, -1)
        with torch.no_grad():
            check_cancel(cancel)
            progress("encoding-seedvr2", 0, 1)
            latent = vae.encode_tiled(pixels, tile_x=512, tile_y=512, overlap=128)
            if latent.ndim != 5 or latent.shape[1] != 16:
                raise NativeError("unsupported_model", "The selected VAE produced an incompatible SeedVR2 latent.")
            conditioning = latent.movedim(1, -1).contiguous()
            mask = conditioning.new_ones(conditioning.shape[:-1] + (1,))
            condition = torch.cat((conditioning, mask), dim=-1).movedim(-1, 1)
            diffusion = model.model.diffusion_model
            positive = [[diffusion.positive_conditioning.unsqueeze(0), {"condition": condition}]]
            negative = [[diffusion.negative_conditioning.unsqueeze(0), {"condition": condition}]]
            noise = comfy.sample.prepare_noise(latent, params["seed"])

            def callback(step, _x0, _x, total):
                check_cancel(cancel)
                progress("restoring-seedvr2", step + 1, total)

            check_cancel(cancel)
            progress("restoring-seedvr2", 0, 1)
            samples = comfy.sample.sample(model, noise, 1, 1, "euler", "simple", positive, negative, latent,
                                          callback=callback, disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("decoding-seedvr2", 1, 1)
            with vae_output_context(vae):
                decoded = vae.decode_tiled(samples, tile_x=64, tile_y=64, overlap=16)
            if decoded.ndim == 5:
                decoded = decoded.reshape(-1, *decoded.shape[-3:])
            output = decoded[:len(images), :height, :width, :3].detach().float().cpu().clamp(0, 1).numpy()
        check_cancel(cancel)
        if len(output) != len(images):
            raise NativeError("invalid_output", "SeedVR2 returned an unexpected frame count.")
        return (output * 255).astype(np.uint8)

    def generate(self, params, cancel, progress):
        from PIL import Image, ImageOps
        check_cancel(cancel)
        with Image.open(params["imagePath"]) as source:
            image = ImageOps.exif_transpose(source).convert("RGB")
        try:
            output = self.restore_images([image], params, cancel, progress)
        finally:
            image.close()
        result = Image.fromarray(output[0])
        try:
            progress("saving", 1, 1)
            saved = save_png(result, params["outputPath"], {"backend": "native", "engine": "upscale", "method": "seedvr2",
                             "seed": params["seed"], "model": Path(params["models"]["model"]).name, "steps": 1}, cancel)
            return {**saved, "method": "seedvr2"}
        finally:
            result.close()
