"""DA3-Large estimation and request-local Krea depth conditioning.

Uses the bundled tensor core only. No custom-node, network or graph imports.
V2-style reciprocal-depth normalization follows the MIT-licensed
PozzettiAndrea/ComfyUI-DepthAnythingV3 (6b08cf4); see THIRD-PARTY-NOTICES.md.
"""
import gc
import json
from pathlib import Path
import re

from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png

MAX_HEADER = 4 * 1024 * 1024
DEPTH_PATCH = "model.backbone.pretrained.patch_embed.proj.weight"
CONTROL_TARGETS = ("attn.gate", "attn.wk", "attn.wo", "attn.wq", "attn.wv", "mlp.down", "mlp.gate", "mlp.up")


def header(filename):
    with open(filename, "rb") as stream:
        size = int.from_bytes(stream.read(8), "little")
        if not 2 <= size <= MAX_HEADER:
            raise NativeError("unsupported_model", "The depth model header is invalid or too large.")
        try:
            value = json.loads(stream.read(size))
        except (ValueError, UnicodeError):
            raise NativeError("unsupported_model", "The depth model header is unreadable.") from None
    if not isinstance(value, dict):
        raise NativeError("unsupported_model", "The depth model header is invalid.")
    return value


def validate_depth_model(filename):
    data = header(filename)
    expected = {DEPTH_PATCH: [1024, 3, 14, 14], "model.head.projects.0.weight": [256, 2048, 1, 1],
                "model.backbone.pretrained.camera_token": [1, 2, 1024]}
    if any(data.get(key, {}).get("shape") != shape for key, shape in expected.items()) \
            or not all(f"model.backbone.pretrained.blocks.{i}.attn.qkv.weight" in data for i in range(24)):
        raise NativeError("unsupported_model", "Choose the original DA3-Large checkpoint for Depth Guide.")
    return data


def validate_control_model(filename):
    data = header(filename)
    if data.get("first.weight", {}).get("shape") != [6144, 128] or data.get("first.bias", {}).get("shape") != [6144]:
        raise NativeError("unsupported_model", "Choose the Krea 2 depth Control LoRA with its expanded input projection.")
    for i in range(28):
        for target in CONTROL_TARGETS:
            for suffix in ("A", "B"):
                shape = data.get(f"blocks.{i}.{target}.{suffix}", {}).get("shape", [])
                if len(shape) != 2 or shape[0 if suffix == "A" else 1] != 64:
                    raise NativeError("unsupported_model", "The Krea depth Control LoRA is incomplete.")
    return data


def validate_options(params, images, files):
    mode = params.get("imageGuideMode", "image")
    if mode not in ("image", "depth"):
        raise NativeError("unsupported_feature", "Native Krea supports image and depth guidance; style guidance is unavailable.")
    if mode == "image":
        if "depthStrength" in params or "depth" in files or "depthLora" in files:
            raise NativeError("invalid_params", "Depth settings require Depth Guide mode.")
        return {}
    if len(images) != 1:
        raise NativeError("invalid_params", "Depth Guide requires one source image.")
    if any(params.get(key) for key in ("mask", "maskPath", "outpaint", "regions", "enhance")):
        raise NativeError("unsupported_feature", "Depth Guide cannot be combined with masks, Expand, regions or prompt enhancement.")
    if "denoise" in params and params["denoise"] != 1:
        raise NativeError("unsupported_feature", "Depth Guide generates from noise with denoise 1.")
    if params["width"] * params["height"] > 1048576:
        raise NativeError("invalid_params", "Depth Guide supports generation canvases up to one megapixel.")
    depth = absolute_file(files.get("depth"), "DA3-Large model", ".safetensors")
    control = absolute_file(files.get("depthLora"), "Depth Control LoRA", ".safetensors")
    validate_depth_model(depth); validate_control_model(control)
    return {"imageGuideMode": "depth", "depthStrength": number(params.get("depthStrength", 1), "depthStrength", .05, 2),
            "denoise": 1, "models": {**files, "depth": depth, "depthLora": control}}


def remap_da3(weights, metadata=None):
    """Convert upstream DA3-Large names without changing tensor values/files."""
    result = {}
    for original, tensor in weights.items():
        key = original.removeprefix("model.")
        if key.startswith("backbone.pretrained."):
            tail = key[len("backbone.pretrained."):]
            fixed = {"cls_token": "embeddings.cls_token", "pos_embed": "embeddings.position_embeddings",
                     "camera_token": "embeddings.camera_token", "norm.weight": "layernorm.weight", "norm.bias": "layernorm.bias"}
            if tail in fixed:
                key = "backbone." + fixed[tail]
            elif tail.startswith("patch_embed.proj."):
                key = "backbone.embeddings.patch_embeddings.projection." + tail.split(".")[-1]
            else:
                match = re.fullmatch(r"blocks\.(\d+)\.(.+)", tail)
                if not match:
                    raise NativeError("unsupported_model", "The DA3 checkpoint contains an unsupported backbone tensor.")
                index, field = match.groups(); prefix = f"backbone.encoder.layer.{index}."
                if field in ("attn.qkv.weight", "attn.qkv.bias"):
                    if tensor.shape[0] != 3072:
                        raise NativeError("unsupported_model", "DA3 attention dimensions do not match the Large model.")
                    for name, part in zip(("query", "key", "value"), tensor.chunk(3, dim=0)):
                        result[prefix + "attention.attention." + name + "." + field.split(".")[-1]] = part
                    continue
                field = field.replace("attn.proj.", "attention.output.dense.").replace("attn.q_norm.", "attention.q_norm.").replace("attn.k_norm.", "attention.k_norm.")
                field = field.replace("ls1.gamma", "layer_scale1.lambda1").replace("ls2.gamma", "layer_scale2.lambda1")
                key = prefix + field
        if key in result:
            raise NativeError("unsupported_model", "The DA3 checkpoint has duplicate converted tensors.")
        result[key] = tensor
    # safetensors stores these shared-head aliases in metadata, not tensor data.
    for target, source in (metadata or {}).items():
        target, source = target.removeprefix("model."), source.removeprefix("model.") if isinstance(source, str) else ""
        if re.fullmatch(r"head\.scratch\.output_conv2_aux\.[123]\.2\.(weight|bias)", target) and source in result:
            result.setdefault(target, result[source])
    return result


def normalized_disparity(depth):
    """Legacy DA3-Large V2-style mapping (this variant has no sky head)."""
    import torch
    depth = depth.float()
    if not torch.isfinite(depth).all() or bool((depth < 0).any()):
        raise NativeError("invalid_depth", "Depth estimation returned invalid values.")
    disparity = 1 / (depth + 1e-6)
    pixels = disparity.flatten()
    if pixels.numel() > 1000:
        ordered = pixels.sort().values
        lo, hi = ordered[int(len(ordered) * .01)], ordered[int(len(ordered) * .99)]
    else:
        lo, hi = pixels.min(), pixels.max()
    return ((disparity - lo) / (hi - lo + 1e-6)).clamp(0, 1).sqrt()


def estimate_depth(filename, model_file, width, height, cancel, progress):
    bootstrap()
    import torch
    import numpy as np
    import comfy.sd
    import comfy.utils
    import comfy.model_management as management
    import torch.nn.functional as F
    from image_edit import read_rgb
    check_cancel(cancel)
    validate_depth_model(model_file)
    progress("loading-depth-model", 0, 1)
    weights, metadata = comfy.utils.load_torch_file(model_file, safe_load=True, return_metadata=True)
    mapped = remap_da3(weights, metadata)
    shapes = {key: tuple(value.shape) for key, value in mapped.items()}
    del weights
    device = management.get_torch_device()
    dtype = torch.bfloat16 if management.should_use_bf16(device) else torch.float16 if management.should_use_fp16(device) else torch.float32
    model = comfy.sd.load_diffusion_model_state_dict(mapped, model_options={"dtype": dtype})
    del mapped
    if model is None:
        raise NativeError("unsupported_model", "The private runtime could not load DA3-Large.")
    handles = []
    try:
        network = model.model.diffusion_model
        actual = network.state_dict()
        if any(shapes.get(key) != tuple(value.shape) for key, value in actual.items()):
            raise NativeError("unsupported_model", "DA3-Large has missing or incompatible inference weights.")
        del actual
        def interrupt(_module, _args): check_cancel(cancel)
        for module in network.modules():
            if not list(module.children()): handles.append(module.register_forward_pre_hook(interrupt))
        with read_rgb(filename) as source:
            pixels = torch.from_numpy(np.asarray(source).copy()).float().div(255).permute(2, 0, 1)[None]
        pixels = comfy.utils.common_upscale(pixels, width, height, "lanczos", "center")
        nearest = lambda n: max(14, int(n / 14 + .5) * 14)
        pixels = F.interpolate(pixels, size=(nearest(height), nearest(width)), mode="bilinear", align_corners=False)
        mean = torch.tensor([.485, .456, .406]).reshape(1, 3, 1, 1)
        std = torch.tensor([.229, .224, .225]).reshape(1, 3, 1, 1)
        pixels = ((pixels - mean) / std).to(device=device, dtype=dtype)
        management.load_model_gpu(model)
        progress("estimating-depth", 0, 1)
        with torch.no_grad():
            output = network(pixels)
            depth = normalized_disparity(output["depth"])
            depth = F.interpolate(depth.reshape(-1, 1, *depth.shape[-2:]), size=(height, width), mode="bilinear", align_corners=False)
            depth = depth[0, 0].clamp(0, 1).cpu()
        check_cancel(cancel); progress("estimating-depth", 1, 1)
        return depth
    finally:
        for handle in handles: handle.remove()
        del model
        management.unload_all_models(); gc.collect(); management.soft_empty_cache()


def attach_control(model, vae, depth, model_file, strength, cancel, progress):
    import torch
    import torch.nn.functional as F
    import comfy.utils
    from comfy.weight_adapter.lora import LoRAAdapter
    from inference_core import vae_output_context
    check_cancel(cancel); progress("encoding-depth", 0, 1)
    with vae_output_context(vae):
        latent = vae.encode(depth[None, :, :, None].expand(-1, -1, -1, 3))
    if latent.ndim == 4 and getattr(model.model.latent_format, "latent_dimensions", 2) == 3:
        latent = latent.unsqueeze(2)
    latent = model.model.process_latent_in(latent)
    if latent.ndim == 5 and latent.shape[2] == 1: latent = latent[:, :, 0]
    if latent.ndim != 4 or latent.shape[1] != 16 or latent.shape[-2] % 2 or latent.shape[-1] % 2:
        raise NativeError("invalid_depth", "The depth VAE produced incompatible latent dimensions.")
    batch, channels, height, width = latent.shape
    tokens = latent.reshape(batch, channels, height // 2, 2, width // 2, 2).permute(0, 2, 4, 1, 3, 5).reshape(batch, -1, 64).cpu()
    weights = comfy.utils.load_torch_file(model_file, safe_load=True)
    control_weight = weights["first.weight"][:, 64:].detach().cpu()
    projection_patches = {"diffusion_model.first.weight": ("set", (weights["first.weight"][:, :64].contiguous(),)),
                          "diffusion_model.first.bias": ("set", (weights["first.bias"],))}
    patches = {}
    for i in range(28):
        for target in CONTROL_TARGETS:
            base = f"blocks.{i}.{target}"; down, up = weights[base + ".A"], weights[base + ".B"]
            live = model.get_model_object("diffusion_model." + base + ".weight")
            shape = getattr(live, "tensor_shape", None) or getattr(getattr(live, "data", None), "tensor_shape", None) or live.shape
            if tuple(shape) != (up.shape[0], down.shape[1]) or down.shape[0] != up.shape[1]:
                raise NativeError("unsupported_model", "The depth Control LoRA does not match the selected Krea model.")
            patches["diffusion_model." + base + ".weight"] = LoRAAdapter({base + ".A", base + ".B"}, (up, down, down.shape[0], None, None, None))
    controlled = model.clone()
    if len(controlled.add_patches(projection_patches, strength_patch=1, strength_model=1)) != 2:
        raise NativeError("unsupported_model", "The Krea model did not accept the depth input projection.")
    if len(controlled.add_patches(patches, strength_patch=strength, strength_model=1)) != len(patches):
        raise NativeError("unsupported_model", "The Krea model did not accept all depth adapter weights.")
    def post_input(values):
        check_cancel(cancel)
        image = values["img"]
        if image.shape[1] != tokens.shape[1]:
            raise NativeError("invalid_depth", "Depth tokens do not match the generated canvas.")
        guide = tokens.to(device=image.device, dtype=image.dtype)
        projection = control_weight.to(device=image.device, dtype=image.dtype)
        return {**values, "img": image + F.linear(guide, projection)}
    controlled.set_model_patch(post_input, "post_input")
    check_cancel(cancel); progress("encoding-depth", 1, 1)
    return controlled


def validate(params):
    if not isinstance(params, dict) or set(params) - {"engine", "images", "models", "width", "height", "seed", "outputPath", "jobId"} or params.get("engine") != "depth_preview":
        raise NativeError("invalid_params", "Depth preview accepts one image, canvas dimensions and a DA3 model.")
    images, models = params.get("images"), params.get("models")
    if not isinstance(images, list) or len(images) != 1 or not isinstance(models, dict) or set(models) != {"depth"}:
        raise NativeError("invalid_params", "Choose one image and a DA3 model.")
    width = number(params.get("width"), "width", 256, 2048, True); height = number(params.get("height"), "height", 256, 2048, True)
    if width % 16 or height % 16 or width * height > 1048576 or isinstance(params.get("seed", 0), bool) or params.get("seed", 0) != 0:
        raise NativeError("invalid_params", "Depth preview requires a canvas up to one megapixel, aligned to 16 pixels.")
    model = absolute_file(models["depth"], "DA3-Large model", ".safetensors"); validate_depth_model(model)
    return {"engine": "depth_preview", "images": [absolute_file(images[0], "Guide image")], "models": {"depth": model},
            "width": width, "height": height, "seed": 0, "outputPath": output_file(params.get("outputPath"))}


class DepthPreviewBackend:
    def reset(self): pass  # Estimation owns and releases its model per call.
    def generate(self, params, cancel, progress):
        from PIL import Image
        depth = estimate_depth(params["images"][0], params["models"]["depth"], params["width"], params["height"], cancel, progress)
        with Image.fromarray((depth.numpy() * 255).clip(0, 255).astype("uint8"), mode="L") as image:
            return save_png(image, params["outputPath"], {"engine": "depth_preview", "seed": 0}, cancel)
