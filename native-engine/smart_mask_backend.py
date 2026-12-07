"""Temporary image selection using the private pinned SAM3/SAM3.1 tensor library.

Preprocessing and decoder conventions follow ComfyUI d80736d2 (GPL-3.0),
comfy_extras/nodes_sam3.py. No node, graph, application or network imports.
"""
import gc
import json
from pathlib import Path

from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png

MAX_PIXELS = 16 * 1024 * 1024
MAX_HEADER = 4 * 1024 * 1024
SAM_KEYS = ("detector.backbone.vision_backbone.trunk.blocks.0.attn.qkv.weight",
            "detector.transformer.decoder.query_embed.weight")


def capabilities():
    return {"id": "smart_mask", "label": "Smart Select", "smartSelect": True,
            "textSelection": True, "pointSelection": True, "maxPoints": 10}


def model_header(filename):
    with open(filename, "rb") as stream:
        size = int.from_bytes(stream.read(8), "little")
        if not 2 <= size <= MAX_HEADER:
            raise NativeError("unsupported_model", "Choose a complete SAM3 or SAM3.1 checkpoint.")
        try:
            header = json.loads(stream.read(size))
        except (ValueError, UnicodeError):
            raise NativeError("unsupported_model", "The SAM checkpoint header is invalid.") from None
    if not isinstance(header, dict) or not all(key in header for key in SAM_KEYS) \
            or not any(key.startswith("tracker.") for key in header) \
            or not any("language_backbone" in key and "resizer" not in key for key in header):
        raise NativeError("unsupported_model", "Choose a complete SAM3 or SAM3.1 checkpoint with its text encoder and interactive decoder.")
    return header


def checkpoint_clip_options(header):
    """Honor the optional pooled projection in original SAM3 checkpoints.

    The pinned core declares SAM3 projection_dim=512 but its generic CLIP
    constructor creates a square 1024 projection. SAM3.1 omits this pooled
    weight. Keep the original SAM3 weight and adapt only its instance, using
    the supported SD1ClipModel class override; token features stay 1024-wide.
    """
    prefix = "detector.backbone.language_backbone.encoder.text_projection"
    keys = [key for key in (prefix, prefix + ".weight") if key in header]
    if not keys:
        return {}
    shape = header[keys[0]].get("shape")
    if len(keys) != 1 or not isinstance(shape, list) or len(shape) != 2:
        raise NativeError("unsupported_model", "The SAM text projection has an unsupported shape.")
    input_dim, output_dim = shape if keys[0] == prefix else shape[::-1]
    if input_dim != 1024 or output_dim not in (512, 1024):
        raise NativeError("unsupported_model", "The SAM text projection has an unsupported shape.")
    if output_dim == 1024:
        return {}
    from comfy.text_encoders.sam3_clip import SAM3ClipModel

    class CheckpointSAM3ClipModel(SAM3ClipModel):
        def __init__(self, device="cpu", dtype=None, model_options=None):
            super().__init__(device=device, dtype=dtype, model_options=model_options or {})
            projection = self.operations.Linear(input_dim, output_dim, bias=False, device=device, dtype=dtype)
            self.transformer.text_projection = projection.requires_grad_(False).eval()

    return {"sam3_clip_class": CheckpointSAM3ClipModel}


def validate(params):
    if not isinstance(params, dict) or set(params) - {"engine", "images", "models", "prompt", "points", "outputPath", "seed", "jobId"}:
        raise NativeError("invalid_params", "Smart Select accepts one image, text or points, and a SAM model.")
    if params.get("engine") != "smart_mask" or params.get("seed", 0) != 0 or isinstance(params.get("seed", 0), bool):
        raise NativeError("invalid_params", "Invalid Smart Select request.")
    images = params.get("images")
    if not isinstance(images, list) or len(images) != 1:
        raise NativeError("invalid_params", "Choose one source image for Smart Select.")
    image = absolute_file(images[0], "Source image")
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != {"sam"}:
        raise NativeError("invalid_params", "Select a SAM checkpoint.")
    model = absolute_file(models["sam"], "SAM checkpoint", ".safetensors")
    model_header(model)
    prompt = params.get("prompt", "")
    if not isinstance(prompt, str) or len(prompt) > 240 or "\0" in prompt:
        raise NativeError("invalid_params", "Describe the selection in up to 240 characters.")
    prompt = prompt.strip()
    points = params.get("points", [])
    if not isinstance(points, list) or len(points) > 10:
        raise NativeError("invalid_params", "Use up to ten selection points.")
    parsed = []
    for point in points:
        if not isinstance(point, dict) or set(point) != {"x", "y", "foreground"} or not isinstance(point["foreground"], bool):
            raise NativeError("invalid_params", "Selection points need normalized coordinates and a foreground flag.")
        parsed.append({"x": number(point["x"], "x", 0, 1), "y": number(point["y"], "y", 0, 1), "foreground": point["foreground"]})
    if bool(prompt) == bool(parsed):
        raise NativeError("invalid_params", "Describe an object or provide selection points, separately.")
    if parsed and not any(point["foreground"] for point in parsed):
        raise NativeError("invalid_params", "Add a positive selection point before excluding an area.")
    return {"engine": "smart_mask", "images": [image], "models": {"sam": model}, "prompt": prompt,
            "points": parsed, "seed": 0, "outputPath": output_file(params.get("outputPath"))}


def select_mask(model, clip, pixels, params, cancel, progress, management):
    """Bound candidate masks at detector resolution; resize only selected masks."""
    import torch
    import torch.nn.functional as F
    height, width = pixels.shape[:2]
    device, dtype = management.get_torch_device(), model.model.get_dtype()
    sam = model.model.diffusion_model
    image = pixels[..., :3].permute(2, 0, 1).unsqueeze(0).float().div(255)
    image = F.interpolate(image, size=(1008, 1008), mode="bilinear", align_corners=False).to(device=device, dtype=dtype)
    conditions = None
    if params["prompt"]:
        progress("encoding-selection", 0, 1)
        conditions = clip.encode_from_tokens_scheduled(clip.tokenize(params["prompt"]), show_pbar=False)
    check_cancel(cancel)
    management.load_model_gpu(model)
    handles = []
    # Cooperative cancellation between model blocks; never interrupt a CUDA kernel.
    def cancel_hook(_module, _args):
        check_cancel(cancel)
    try:
        for module in sam.modules():
            if not list(module.children()):
                handles.append(module.register_forward_pre_hook(cancel_hook))
        progress("selecting", 0, 1)
        if params["points"]:
            point_inputs = {"point_coords": torch.tensor([[[p["x"] * 1008, p["y"] * 1008] for p in params["points"]]], device=device, dtype=dtype),
                            "point_labels": torch.tensor([[int(p["foreground"]) for p in params["points"]]], device=device, dtype=torch.int32)}
            logits = sam.forward_segment(image, point_inputs=point_inputs)
            selected = (F.interpolate(logits.float(), size=(height, width), mode="bilinear", align_corners=False)[0, 0] > 0).cpu()
        else:
            candidates = []
            metadata = conditions[0][1]
            prompts = metadata.get("sam3_multi_cond") or [{"cond": conditions[0][0], "attention_mask": metadata.get("attention_mask")}]
            # A single comma-separated prompt can create multiple CLIP entries.
            # Bound detection work, and apply the same total top-12 cap as the UI.
            if len(prompts) > 12:
                raise NativeError("invalid_params", "Describe up to twelve object categories.")
            for prompt in prompts:
                check_cancel(cancel)
                embedding = prompt["cond"].to(device=device, dtype=dtype)
                mask = prompt.get("attention_mask")
                mask = mask.to(device) if mask is not None else torch.ones(embedding.shape[:2], device=device, dtype=torch.int64)
                result = sam(image, text_embeddings=embedding, text_mask=mask)
                scores = result["scores"][0].sigmoid()
                # Meta's Sam3Processor gates instance confidence by the image
                # presence head. Instance logits alone can select unrelated
                # objects even when the requested category is absent.
                presence = result.get("presence")
                if presence is None or presence[0].numel() != 1:
                    raise NativeError("unsupported_model", "The SAM detector did not return an object-presence score.")
                scores = scores * presence[0].reshape(()).sigmoid()
                order = torch.argsort(scores, descending=True)[:12]
                for index in order.tolist():
                    if float(scores[index]) > 0.2:
                        candidates.append((float(scores[index]), result["masks"][0, index].detach().cpu()))
            selected = torch.zeros((height, width), dtype=torch.bool)
            for _, logits in sorted(candidates, key=lambda row: row[0], reverse=True)[:12]:
                check_cancel(cancel)
                selected |= F.interpolate(logits.float()[None, None], size=(height, width), mode="bilinear", align_corners=False)[0, 0] > 0
        check_cancel(cancel)
        progress("selecting", 1, 1)
        return selected
    finally:
        for handle in handles:
            handle.remove()


class SmartMaskBackend:
    def __init__(self):
        self.key = self.model = self.clip = None

    def reset(self):
        self.key = self.model = self.clip = None
        import sys
        management = sys.modules.get("comfy.model_management")
        if management:
            management.unload_all_models()
            gc.collect()
            management.soft_empty_cache()

    def generate(self, params, cancel, progress):
        check_cancel(cancel)
        from image_inspection import inspect_image
        info = inspect_image({"path": params["images"][0]})
        if info["width"] * info["height"] > MAX_PIXELS:
            raise NativeError("invalid_image", "Smart Select supports source images up to 16 megapixels.")
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.model_management as management
        from PIL import Image
        from image_edit import read_rgb
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "Smart Select requires an NVIDIA CUDA GPU.")
        check_cancel(cancel)
        if self.key != params["models"]["sam"]:
            self.reset()
            progress("loading-selection-model", 0, 1)
            clip_options = checkpoint_clip_options(model_header(params["models"]["sam"]))
            self.model, self.clip, _, _ = comfy.sd.load_checkpoint_guess_config(params["models"]["sam"], output_vae=False, output_clip=True,
                                                                            output_clipvision=False, te_model_options=clip_options)
            if self.model is None or self.clip is None or self.model.model.model_config.unet_config.get("image_model") not in ("SAM3", "SAM31"):
                self.reset()
                raise NativeError("unsupported_model", "Choose a complete SAM3 or SAM3.1 checkpoint.")
            self.key = params["models"]["sam"]
        with read_rgb(params["images"][0]) as original, torch.no_grad():
            pixels = torch.from_numpy(np.asarray(original).copy())
            selected = select_mask(self.model, self.clip, pixels, params, cancel, progress, management)
            empty = not bool(selected.any())
            image = Image.fromarray(selected.numpy().astype(np.uint8) * 255, mode="L")
            try:
                progress("saving-selection", 0, 1)
                result = save_png(image, params["outputPath"], {"engine": "smart_mask", "seed": 0}, cancel)
                return {**result, "empty": empty}
            finally:
                image.close()
