"""Direct Krea regional caption, activation adapters, and reference guidance.

Activation and reference-mask math is adapted from CliffNodes' MIT-licensed
Krea2 Regional MultiLoRA at 3c3541029b5de88f0e6eebce7ece7cb7d4f65b0f.
See LICENSE-REGIONAL.txt. No application nodes or folder discovery are imported.
"""
import json
from pathlib import Path
import re

from inference_core import NativeError, absolute_file, check_cancel, number

DEFAULT_SETTINGS = {"seamFeather": 0.08, "blendOverride": 0.0, "baseStrength": 1.0,
                    "refStrength": 0.3, "refStartPercent": 0.0, "refEndPercent": 0.6,
                    "refFeather": 0.06, "includeBackground": True}
_SPATIAL = re.compile(r"\b(left|right|top|bottom|upper|lower|center|centre|middle|foreground|background|corner|above|below|beside|behind|front)\b", re.I)


def validate_regions(values, settings=None):
    if values is None:
        values = []
    if not isinstance(values, list) or len(values) > 8:
        raise NativeError("invalid_regions", "Provide up to eight regions.")
    settings = {} if settings is None else settings
    if not isinstance(settings, dict) or set(settings) - set(DEFAULT_SETTINGS):
        raise NativeError("invalid_regions", "Unknown regional settings.")
    opts = {**DEFAULT_SETTINGS, **settings}
    for key, maximum in (("seamFeather", 0.5), ("blendOverride", 1), ("baseStrength", 2),
                         ("refStrength", 2), ("refStartPercent", 1), ("refEndPercent", 1), ("refFeather", 0.5)):
        opts[key] = number(opts[key], key, 0, maximum)
    if not isinstance(opts["includeBackground"], bool):
        raise NativeError("invalid_regions", "includeBackground must be a boolean.")
    regions, ids = [], set()
    for index, value in enumerate(values):
        if not isinstance(value, dict) or set(value) - {"id", "description", "refinedDescription", "x", "y", "w", "h", "lora", "refImagePath", "enhance"}:
            raise NativeError("invalid_regions", "Each region needs a description, normalized box, and optional local LoRA or reference.")
        if value.get("enhance", False) is not False:
            raise NativeError("unsupported_feature", "Per-region prompt enhancement is not available in the native engine.")
        ident = value.get("id", "region-%d" % (index + 1))
        if not isinstance(ident, str) or not ident or len(ident) > 120 or ident in ids:
            raise NativeError("invalid_regions", "Region IDs must be unique strings containing at most 120 characters.")
        ids.add(ident)
        region = {"id": ident}
        for key in ("description", "refinedDescription"):
            text = value.get(key, "")
            if not isinstance(text, str) or len(text) > 4000:
                raise NativeError("invalid_regions", "Region descriptions must contain at most 4000 characters.")
            region[key] = text.strip()
        for key in ("x", "y", "w", "h"):
            region[key] = number(value.get(key), "Region " + key, 0 if key in ("x", "y") else 0.03, 1)
        if region["x"] + region["w"] > 1.000001 or region["y"] + region["h"] > 1.000001:
            raise NativeError("invalid_regions", "Region boxes must fit inside the image.")
        adapter = value.get("lora")
        if adapter is not None:
            if not isinstance(adapter, dict) or set(adapter) - {"path", "strength"}:
                raise NativeError("invalid_regions", "A region LoRA needs an existing local path and strength.")
            region["lora"] = {"path": absolute_file(adapter.get("path"), "Region LoRA", ".safetensors"),
                              "strength": number(adapter.get("strength", 1), "Region LoRA strength", -2, 2)}
        reference = value.get("refImagePath")
        if reference is not None:
            region["refImagePath"] = absolute_file(reference, "Region reference image")
        if not (region["description"] or region["refinedDescription"] or adapter or reference):
            raise NativeError("invalid_regions", "A region needs text, a LoRA, or a reference image.")
        regions.append(region)
    return regions, opts


def position_phrase(region):
    cx, cy = region["x"] + region["w"] / 2, region["y"] + region["h"] / 2
    horizontal = "left" if cx < 0.38 else "right" if cx > 0.62 else "center"
    vertical = "top" if cy < 0.38 else "bottom" if cy > 0.62 else "middle"
    if region["w"] > 0.85 and region["h"] > 0.85:
        return "filling the entire frame"
    if region["w"] > 0.85:
        return "spanning the full width across the %s of the frame" % ("center" if vertical == "middle" else vertical)
    if region["h"] > 0.85:
        return "occupying the full %s of the frame" % ("middle column" if horizontal == "center" else horizontal + " half")
    if vertical == "middle" and horizontal == "center":
        return "positioned in the center of the frame"
    if vertical == "middle":
        return "positioned on the %s side of the frame" % horizontal
    if horizontal == "center":
        return "positioned in the %s center of the frame" % vertical
    return "positioned in the %s %s of the frame" % (vertical, horizontal)


def regional_prompt(prompt, regions):
    elements = []
    for region in regions:
        text = region["refinedDescription"] or region["description"] or "subject"
        if not _SPATIAL.search(text):
            text += ", " + position_phrase(region)
        # Match the existing Ideogram builder: y/x bounds on a 0..1000 grid.
        box = [round(1000 * value) for value in (region["y"], region["x"], region["y"] + region["h"], region["x"] + region["w"])]
        elements.append({"type": "obj", "bbox": box, "desc": text})
    return json.dumps({"high_level_description": prompt,
                       "compositional_deconstruction": {"background": prompt or "a coherent image background", "elements": elements}},
                      ensure_ascii=False, separators=(",", ":"))


def _signature(name):
    name = name.lower()
    prefixes = ("base_model.", "model.", "diffusion_model.", "diffusion_model_", "transformer.", "lora_unet_", "lora_")
    while True:
        prefix = next((value for value in prefixes if name.startswith(value)), None)
        if prefix is None:
            break
        name = name[len(prefix):]
    return name.replace(".", "").replace("_", "")


def load_adapters(path, torch):
    from safetensors.torch import load_file
    weights = load_file(path, device="cpu")
    groups, alphas = {}, {}
    for key, tensor in weights.items():
        if key.endswith(".alpha"):
            if tensor.numel() != 1:
                raise NativeError("unsupported_adapter", "Region LoRA alpha must be a scalar.")
            alphas[key[:-6]] = number(tensor.item(), "Region adapter alpha", -100000, 100000)
            continue
        match = re.fullmatch(r"(.*)\.(lora_down|lora_up|lora_A|lora_B)\.weight", key)
        if match:
            base, kind = match.groups()
            groups.setdefault(base, {})[{"lora_down": "down", "lora_A": "down", "lora_up": "up", "lora_B": "up"}[kind]] = tensor.float()
            continue
        match = re.fullmatch(r"(.*)\.(lokr_w1|lokr_w2|lokr_w1_a|lokr_w1_b|lokr_w2_a|lokr_w2_b|lokr_t2)", key)
        if match:
            groups.setdefault(match[1], {})[match[2]] = tensor.float()
            continue
        raise NativeError("unsupported_adapter", "Unsupported tensor in a regional adapter: " + key)
    result = {}
    for base, matrices in groups.items():
        if "down" in matrices or "up" in matrices:
            down, up = matrices.get("down"), matrices.get("up")
            if down is None or up is None or down.ndim != 2 or up.ndim != 2 or down.shape[0] < 1 or up.shape[1] != down.shape[0]:
                raise NativeError("unsupported_adapter", "Regional LoRA requires compatible two-dimensional A/B matrices.")
            entry = {"kind": "lora", "down": down, "up": up,
                     "scale": alphas.get(base, down.shape[0]) / down.shape[0], "shape": (up.shape[0], down.shape[1])}
        else:
            if "lokr_t2" in matrices:
                raise NativeError("unsupported_adapter", "Regional convolution/Tucker LoKr adapters are not supported.")
            factors, rank = [], None
            for label in ("lokr_w1", "lokr_w2"):
                factor = matrices.get(label)
                if factor is None:
                    a, b = matrices.get(label + "_a"), matrices.get(label + "_b")
                    if a is None or b is None or a.ndim != 2 or b.ndim != 2 or a.shape[1] != b.shape[0]:
                        raise NativeError("unsupported_adapter", "Regional LoKr factors are incomplete or incompatible.")
                    rank = b.shape[0]
                    factor = a @ b
                if factor.ndim != 2 or min(factor.shape) < 1:
                    raise NativeError("unsupported_adapter", "Regional LoKr factors must be matrices.")
                factors.append(factor)
            first, second = factors
            entry = {"kind": "lokr", "w1": first, "w2": second,
                     "scale": alphas.get(base, rank) / rank if rank else 1.0,
                     "shape": (first.shape[0] * second.shape[0], first.shape[1] * second.shape[1])}
        signature = _signature(base)
        if signature in result:
            raise NativeError("unsupported_adapter", "A regional adapter contains ambiguous layer names.")
        result[signature] = entry
    if not result:
        raise NativeError("unsupported_adapter", "This file contains no supported regional LoRA or LoKr matrices.")
    return result


def token_mask(torch, rows, cols, box, feather, device="cpu"):
    x0, y0, x1, y1 = box
    cc = torch.arange(cols, device=device, dtype=torch.float32).unsqueeze(0)
    rr = torch.arange(rows, device=device, dtype=torch.float32).unsqueeze(1)
    fc, fr = max(1e-3, feather * cols), max(1e-3, feather * rows)
    horizontal = torch.sigmoid((cc - x0 * cols) / fc) * torch.sigmoid((x1 * cols - cc) / fc)
    vertical = torch.sigmoid((rr - y0 * rows) / fr) * torch.sigmoid((y1 * rows - rr) / fr)
    return (horizontal * vertical).flatten().clamp(0, 1)


def _box(region):
    return region["x"], region["y"], min(1, region["x"] + region["w"]), min(1, region["y"] + region["h"])


class RegionalSession:
    def __init__(self, model, regions, settings, torch, cancel, progress, steps):
        self.torch, self.cancel, self.settings = torch, cancel, settings
        self.regions, self.targets, self.prepared = regions, [], {}
        modules = { _signature(name): (name, module) for name, module in model.model.diffusion_model.named_modules()
                    if hasattr(module, "weight") and getattr(module.weight, "ndim", 0) == 2 }
        cache = {}
        for index, region in enumerate(regions):
            adapter = region.get("lora")
            if not adapter or not adapter["strength"] or not settings["baseStrength"]:
                continue
            check_cancel(cancel)
            progress("loading-regional-lora", index, len(regions))
            if adapter["path"] not in cache:
                cache[adapter["path"]] = load_adapters(adapter["path"], torch)
            for signature, entry in cache[adapter["path"]].items():
                target = modules.get(signature)
                if target is None:
                    raise NativeError("unsupported_adapter", "A regional adapter does not match this Krea model: " + Path(adapter["path"]).name)
                name, module = target
                spatial = name == "first" or name == "last.linear" or re.fullmatch(r"blocks\.\d+\.(attn\.(wq|wk|wv|gate|wo)|mlp\.(gate|up|down))", name)
                text_fusion = bool(re.fullmatch(r"txtfusion\.(layerwise_blocks|refiner_blocks)\.\d+\.(attn\.(wq|wk|wv|gate|wo)|mlp\.(gate|up|down))", name))
                # The original adapter applies mask.mean() to the short text-fusion
                # sequences. Preserve that trained contribution explicitly, even
                # for long prompts, instead of confusing text positions with the
                # trailing image-token block. Time and projector layers stay out.
                if not spatial and not text_fusion:
                    raise NativeError("unsupported_adapter", "This regional adapter targets a nonspatial layer: " + name)
                if tuple(module.weight.shape) != entry["shape"]:
                    raise NativeError("unsupported_adapter", "Regional adapter dimensions do not match layer " + name)
                self.targets.append((module, name, index, entry, adapter["strength"] * settings["baseStrength"], text_fusion))

    def run(self, executor, *args, **kwargs):
        torch = self.torch
        check_cancel(self.cancel)
        latent = args[0] if args else kwargs.get("x")
        context = args[2] if len(args) > 2 else kwargs.get("context")
        if latent is None or context is None or latent.ndim not in (4, 5) or context.ndim != 3:
            raise NativeError("regional_shape", "The regional adapter received an unsupported Krea tensor layout.")
        rows, cols = (latent.shape[-2] + 1) // 2, (latent.shape[-1] + 1) // 2
        image_count, text_count = rows * cols, context.shape[1]
        masks = [token_mask(torch, rows, cols, _box(region), self.settings["seamFeather"], latent.device) for region in self.regions]
        blend = self.settings["blendOverride"]
        if blend:
            active_count = sum(bool(region.get("refImagePath")) or bool(region.get("lora", {}).get("strength", 0) * self.settings["baseStrength"]) for region in self.regions)
            masks = [(1 - blend) * mask + blend / max(1, active_count) for mask in masks]
        handles = []
        try:
            for module, name, index, entry, strength, text_fusion in self.targets:
                def hook(_module, inputs, output, name=name, index=index, entry=entry, strength=strength, text_fusion=text_fusion):
                    check_cancel(self.cancel)
                    value = inputs[0]
                    if value.ndim != 3 or output.ndim != 3:
                        raise NativeError("regional_shape", "A regional layer lost its image-token axis.")
                    count = value.shape[1]
                    start = 0 if name == "first" else text_count
                    if not text_fusion and count != image_count + start:
                        raise NativeError("regional_shape", "Unexpected regional sequence length; refusing to affect text or reference tokens.")
                    dtype = torch.bfloat16 if value.device.type == "cuda" else torch.float32
                    key = (id(entry), str(value.device), dtype)
                    prepared = self.prepared.get(key)
                    if prepared is None:
                        prepared = {k: entry[k].to(device=value.device, dtype=dtype) for k in ("down", "up") if k in entry}
                        prepared.update({k: entry[k].to(device=value.device, dtype=dtype) for k in ("w1", "w2") if k in entry})
                        self.prepared[key] = prepared
                    spatial = (value if text_fusion else value[:, start:start + image_count]).to(dtype)
                    if entry["kind"] == "lora":
                        delta = (spatial @ prepared["down"].t()) @ prepared["up"].t()
                    else:
                        w1, w2 = prepared["w1"], prepared["w2"]
                        grouped = spatial.reshape(*spatial.shape[:-1], w1.shape[1], w2.shape[1])
                        projected = torch.nn.functional.linear(grouped, w2)
                        delta = torch.nn.functional.linear(projected.transpose(-1, -2), w1).transpose(-1, -2).reshape(*spatial.shape[:-1], -1)
                    mask = masks[index].mean() if text_fusion else masks[index].view(1, image_count, 1)
                    delta = delta * (strength * entry["scale"]) * mask.to(dtype)
                    if text_fusion:
                        return output + delta.to(output.dtype)
                    result = output.clone()
                    result[:, start:start + image_count] += delta.to(output.dtype)
                    return result
                handles.append(module.register_forward_hook(hook))
            return executor(*args, **kwargs)
        finally:
            for handle in handles:
                handle.remove()


def configure_regional(model, vae, params, cancel, progress):
    """Attach job-scoped hooks to a cloned patcher, never modify loaded weights."""
    import torch
    import comfy.patcher_extension
    regions, settings = params["regions"], params["regionSettings"]
    patched = model.clone()
    session = RegionalSession(patched, regions, settings, torch, cancel, progress, params["steps"])
    if session.targets:
        patched.add_wrapper_with_key(comfy.patcher_extension.WrappersMP.DIFFUSION_MODEL, "mix_native_regional", session.run)
    references = []
    if settings["refStrength"] and settings["refEndPercent"] > settings["refStartPercent"]:
        import numpy as np
        from PIL import Image
        from image_edit import read_rgb
        for region in regions:
            if not region.get("refImagePath"):
                continue
            check_cancel(cancel)
            progress("encoding-region-reference", len(references), len(regions))
            image = read_rgb(region["refImagePath"])
            try:
                # References are guidance inputs; cap the encode area to the canvas
                # rather than allocate an arbitrary uploaded image at native size.
                image.thumbnail((params["width"], params["height"]), Image.Resampling.LANCZOS)
                width, height = max(16, image.width // 16 * 16), max(16, image.height // 16 * 16)
                image = image.resize((width, height), Image.Resampling.LANCZOS)
                pixels = torch.from_numpy(np.array(image).astype(np.float32) / 255.0).unsqueeze(0)
                storage = vae.encode(pixels)
                reference = patched.model.process_latent_in(storage)
                if reference.ndim == 5 and reference.shape[2] == 1:
                    reference = reference.squeeze(2)
                if reference.ndim != 4:
                    raise NativeError("regional_shape", "A regional reference produced an unsupported latent shape.")
                references.append((_box(region), reference))
            finally:
                image.close()
    if references:
        sampling = patched.get_model_object("model_sampling")
        start = sampling.percent_to_sigma(settings["refStartPercent"])
        end = sampling.percent_to_sigma(settings["refEndPercent"])

        def guide(values):
            check_cancel(cancel)
            denoised, sigma = values["denoised"], values["sigma"]
            sigma = float(sigma.max().item()) if torch.is_tensor(sigma) else float(sigma)
            if sigma > start + 1e-9 or sigma < end - 1e-9:
                return denoised
            temporal = denoised.ndim == 5 and denoised.shape[2] == 1
            base = denoised.squeeze(2) if temporal else denoised
            if base.ndim != 4:
                raise NativeError("regional_shape", "Regional reference guidance requires a still-image latent.")
            _, channels, height, width = base.shape
            result = base.float()
            for box, reference in references:
                if reference.shape[1] != channels:
                    raise NativeError("regional_shape", "Regional reference and image latent channels differ.")
                x0, y0, x1, y1 = box
                x0, y0 = min(width - 1, round(x0 * width)), min(height - 1, round(y0 * height))
                x1, y1 = min(width, max(x0 + 1, round(x1 * width))), min(height, max(y0 + 1, round(y1 * height)))
                fitted = torch.nn.functional.interpolate(reference[:1].to(device=base.device, dtype=torch.float32), size=(y1 - y0, x1 - x0), mode="bilinear", align_corners=False)
                mold = torch.zeros((1, channels, height, width), device=base.device, dtype=torch.float32)
                mold[:, :, y0:y1, x0:x1] = fitted
                mask = token_mask(torch, height, width, box, settings["refFeather"], base.device).view(1, 1, height, width)
                result = result + settings["refStrength"] * mask * (mold - result)
            result = result.to(denoised.dtype)
            return result.unsqueeze(2) if temporal else result
        patched.set_model_sampler_post_cfg_function(guide)
    return patched


def metadata(regions):
    return [{**{key: region[key] for key in ("id", "description", "refinedDescription", "x", "y", "w", "h")},
             **({"lora": {"name": Path(region["lora"]["path"]).name, "strength": region["lora"]["strength"]}} if region.get("lora") else {}),
             **({"refImage": Path(region["refImagePath"]).name} if region.get("refImagePath") else {})} for region in regions]
