"""Native image upscaling: explicit Lanczos resize or a real Spandrel model."""
import gc
import math
from pathlib import Path
import sys

from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png

# Pinned-core tiling bounds GPU tiles, but assembles a full native-scale CPU
# image before final resizing. Reject oversized working-buffer estimates;
# this is not streaming assembly and excludes model weights and other apps.
MAX_NEURAL_WORKING_BYTES = 2 * 1024 ** 3


def neural_working_bytes(width, height, native_scale, target_size):
    if not isinstance(native_scale, (int, float)) or isinstance(native_scale, bool) \
            or not 1 <= native_scale <= 16 or native_scale != int(native_scale):
        raise NativeError("unsupported_model", "Choose an upscale model with a whole native scale between 1× and 16×.")
    native_scale = int(native_scale)
    native_pixels = width * height * native_scale ** 2
    tile_pixels = min(width, 256) * min(height, 256) * native_scale ** 2
    # Pinned tiling uses one float RGB output, an output view, one-channel
    # divisor and in-place division. 24 bytes/native pixel also covers the
    # later uint8/Pillow conversion; tile temporaries are counted separately.
    # Include input conversion, final resize scratch/output and a 20% margin.
    estimated = (native_pixels * 24 + width * height * 28 + target_size[0] * target_size[1] * 8
                 + tile_pixels * 40 + 32 * 1024 ** 2)
    return (estimated * 6 + 4) // 5


def neural_memory_budget():
    try:
        import psutil
        available = psutil.virtual_memory().available
        if not isinstance(available, bool) and isinstance(available, (int, float)) and math.isfinite(available) and available >= 0:
            return min(MAX_NEURAL_WORKING_BYTES, int(available * 0.25))
    except Exception:
        pass
    return MAX_NEURAL_WORKING_BYTES


def check_neural_memory(width, height, native_scale, target_size):
    needed = neural_working_bytes(width, height, native_scale, target_size)
    budget = neural_memory_budget()
    if needed > budget:
        raise NativeError("upscale_memory_limit",
                          f"This {native_scale:g}× model needs about {needed / 1024 ** 3:.2f} GiB of intermediate image memory; "
                          f"the current working-memory limit is {budget / 1024 ** 3:.2f} GiB. Choose Resize, a smaller source, "
                          "or a model with a lower native scale; SeedVR2 is another option with its own memory limits. A smaller requested output alone "
                          "does not reduce this model's intermediate image size.")
    return needed


def capabilities():
    return {"id": "upscale", "label": "Image Upscale", "upscale": True, "neural": True,
            "methods": ["neural", "seedvr2", "lanczos"], "maxScale": 4, "video": False, "seedvr2": True}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Upscale parameters must be an object.")
    allowed = {"engine", "imagePath", "images", "outputPath", "models", "modelFiles", "scale", "method", "jobId", "seed"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported upscale parameters: " + ", ".join(sorted(set(params) - allowed)))
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) > 1:
        raise NativeError("invalid_params", "Select one image to upscale.")
    image = absolute_file(params.get("imagePath") or (images[0] if images else None), "Input image")
    method = params.get("method", "neural")
    if method not in ("neural", "seedvr2", "lanczos"):
        raise NativeError("unsupported_feature", "Choose neural upscaling, SeedVR2, or Lanczos resize.")
    models = params.get("models", params.get("modelFiles", {}))
    if not isinstance(models, dict):
        raise NativeError("invalid_params", "Upscale models must be an object.")
    model = None
    vae = None
    if method in ("neural", "seedvr2"):
        model = absolute_file(models.get("model", models.get("upscaleModel")), "Upscale model")
        if Path(model).suffix.lower() not in (".safetensors", ".pth", ".pt"):
            raise NativeError("unsupported_model", "Select a supported safetensors or PyTorch upscale model.")
        if method == "seedvr2":
            if Path(model).suffix.lower() != ".safetensors":
                raise NativeError("unsupported_model", "Native SeedVR2 currently requires a safetensors diffusion checkpoint.")
            vae = absolute_file(models.get("vae", models.get("upscaleVae")), "SeedVR2 VAE", ".safetensors")
        elif "seedvr" in Path(model).name.lower() or models.get("vae") or models.get("upscaleVae"):
            raise NativeError("unsupported_model", "Choose the SeedVR2 method for a SeedVR2 checkpoint, or select a Spandrel-compatible model such as RealESRGAN.")
    return {"engine": "upscale", "imagePath": image, "method": method, "models": {"model": model, **({"vae": vae} if vae else {})},
            "scale": number(params.get("scale", 2), "scale", 1, 4), "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True),
            "outputPath": output_file(params.get("outputPath"))}


class UpscaleBackend:
    def __init__(self):
        self.loaded = None
        self.key = None
        self.seedvr2 = None

    def reset(self):
        self.loaded, self.key = None, None
        if self.seedvr2:
            self.seedvr2.reset()
            self.seedvr2 = None
        gc.collect()
        torch = sys.modules.get("torch")
        if torch is not None and torch.cuda.is_available():
            torch.cuda.empty_cache()

    def generate(self, params, cancel, progress):
        if params["method"] == "seedvr2":
            if self.seedvr2 is None:
                self.reset()
                from seedvr2_backend import SeedVR2Backend
                self.seedvr2 = SeedVR2Backend()
            return self.seedvr2.generate(params, cancel, progress)
        if self.seedvr2:
            self.reset()
        from PIL import Image, ImageOps
        check_cancel(cancel)
        with Image.open(params["imagePath"]) as source:
            image = ImageOps.exif_transpose(source).convert("RGB")
        try:
            return self._generate_image(image, params, cancel, progress)
        finally:
            image.close()

    def _generate_image(self, image, params, cancel, progress):
        from PIL import Image
        # Match the positive-dimension rounding used by the request planner/UI.
        target_size = (math.floor(image.width * params["scale"] + 0.5), math.floor(image.height * params["scale"] + 0.5))
        if max(target_size) > 16384 or target_size[0] * target_size[1] > 64 * 1024 * 1024:
            raise NativeError("invalid_params", "The upscaled image exceeds the supported output size.")
        if params["method"] == "lanczos":
            progress("resizing", 0, 1)
            result = image.resize(target_size, Image.Resampling.LANCZOS)
        else:
            bootstrap()
            import numpy as np
            import torch
            import comfy.utils
            import comfy.model_management
            from spandrel import ModelLoader, ImageModelDescriptor
            if not torch.cuda.is_available():
                raise NativeError("cuda_unavailable", "Neural upscaling currently requires an NVIDIA GPU.")
            file = params["models"]["model"]
            if file != self.key:
                self.reset()
                progress("loading-upscaler", 0, 1)
                # safe_load=True uses restricted tensor loading for .pth/.pt;
                # arbitrary pickle code is never accepted by this adapter.
                weights = comfy.utils.load_torch_file(file, safe_load=True)
                model = ModelLoader().load_from_state_dict(weights)
                if not isinstance(model, ImageModelDescriptor) or model.input_channels != 3 or model.output_channels != 3:
                    raise NativeError("unsupported_model", "This model is not a supported RGB image upscaler.")
                model = model.eval()
                self.loaded, self.key = model, file
                del weights
            model = self.loaded
            check_cancel(cancel)
            check_neural_memory(image.width, image.height, model.scale, target_size)
            completed = 0
            total = comfy.utils.get_tiled_scale_steps(image.width, image.height, tile_x=256, tile_y=256, overlap=32)

            def tile(tensor):
                nonlocal completed
                check_cancel(cancel)
                result = model(tensor.to(device="cuda"))
                completed += 1
                progress("upscaling", completed, total)
                return result

            inputs = pixels = array = converted = None
            result = None
            try:
                # Keep transfers and image allocation inside cleanup: either
                # can fail after the model has partially moved to the GPU.
                model.to(device="cuda")
                check_cancel(cancel)
                array = np.array(image, dtype=np.float32)
                array /= 255
                inputs = torch.from_numpy(array).movedim(-1, 0).unsqueeze(0)
                with torch.inference_mode():
                    pixels = comfy.utils.tiled_scale(inputs, tile, tile_x=256, tile_y=256, overlap=32,
                                                    upscale_amount=model.scale, output_device="cpu")[0].movedim(0, -1)
                    check_cancel(cancel)
                    pixels.clamp_(0, 1).mul_(255)
                    converted = pixels.numpy().astype(np.uint8)
                    result = Image.fromarray(converted)
            finally:
                inputs = pixels = array = converted = None
                failed = sys.exc_info()[0] is not None
                cleanup_error = None
                try:
                    model.to(device="cpu")
                except Exception as error:
                    cleanup_error = error
                try:
                    comfy.model_management.soft_empty_cache()
                except Exception as error:
                    cleanup_error = cleanup_error or error
                if cleanup_error is not None:
                    # A broken offload must not poison the cached model or
                    # conceal the original allocation/cancellation exception.
                    self.loaded, self.key = None, None
                    if result is not None:
                        result.close()
                    if not failed:
                        raise cleanup_error
            if result.size != target_size:
                try:
                    resized = result.resize(target_size, Image.Resampling.LANCZOS)
                finally:
                    result.close()
                result = resized
        try:
            check_cancel(cancel)
            progress("saving", 1, 1)
            output = save_png(result, params["outputPath"], {"backend": "native", "engine": "upscale", "seed": 0,
                              "method": params["method"], "model": Path(params["models"]["model"]).name if params["models"]["model"] else None}, cancel)
            return {**output, "method": params["method"]}
        finally:
            result.close()
