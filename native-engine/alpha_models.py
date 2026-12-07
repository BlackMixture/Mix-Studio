"""Bounded, CPU-only Alpha model compatibility and complete adapter checks."""
import json
from pathlib import Path

from inference_core import NativeError

MAX_HEADER_BYTES = 4 * 1024 * 1024
MAX_QUANT_BYTES = 2 * 1024 * 1024
TARGET_PARTS = ("attn1.to_q", "attn1.to_k", "attn1.to_v", "attn1.to_out.0",
                "attn2.to_q", "attn2.to_k", "attn2.to_v", "attn2.to_out.0",
                "ff.net.0.proj", "ff.net.2")
EXPECTED_TARGETS = frozenset(f"transformer_blocks.{layer}.{part}.weight"
                             for layer in range(48) for part in TARGET_PARTS)


def invalid(message):
    return NativeError("unsupported_model", message)


def normalized(key):
    for prefix in ("model.diffusion_model.", "diffusion_model."):
        if key.startswith(prefix):
            return key[len(prefix):]
    return key


def read_header(filename):
    """Read a header and small quantization JSON tensors, never model weights."""
    with Path(filename).open("rb") as stream:
        before = Path(filename).stat()
        prefix = stream.read(8)
        size = int.from_bytes(prefix, "little")
        if len(prefix) != 8 or not 2 <= size <= MAX_HEADER_BYTES or size > before.st_size - 8:
            raise invalid("The Alpha model has an invalid or oversized header.")
        try:
            header = json.loads(stream.read(size))
        except (ValueError, UnicodeError):
            raise invalid("The Alpha model header is unreadable.") from None
        if not isinstance(header, dict):
            raise invalid("The Alpha model header is invalid.")
        entries = [entry for name, entry in header.items() if name != "__metadata__"]
        for entry in entries:
            offsets = entry.get("data_offsets") if isinstance(entry, dict) else None
            shape = entry.get("shape") if isinstance(entry, dict) else None
            if not isinstance(shape, list) or any(type(n) is not int or n < 0 for n in shape) \
                    or not isinstance(offsets, list) or len(offsets) != 2 \
                    or any(type(n) is not int for n in offsets) \
                    or not 0 <= offsets[0] <= offsets[1] <= before.st_size - 8 - size:
                raise invalid("The Alpha model contains invalid tensor records.")
        covered = 0
        for start, end in sorted(entry["data_offsets"] for entry in entries):
            if start != covered:
                raise invalid("The Alpha model contains missing or overlapping tensor data.")
            covered = end
        if not entries or covered != before.st_size - 8 - size:
            raise invalid("The Alpha model is incomplete or has extra data after its tensors.")
        total = 0
        for name, entry in header.items():
            if not name.endswith(".comfy_quant"):
                continue
            start, end = entry["data_offsets"]
            total += end - start
            if entry.get("dtype") != "U8" or not 0 < end - start <= 4096 or total > MAX_QUANT_BYTES:
                raise invalid("The Alpha model quantization configuration exceeds its supported bounds.")
            stream.seek(8 + size + start)
            try:
                entry = dict(entry)
                entry["quantConfig"] = json.loads(stream.read(end - start))
                header[name] = entry
            except (ValueError, UnicodeError):
                raise invalid("The Alpha model quantization configuration is unreadable.") from None
        after = Path(filename).stat()
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise invalid("An Alpha model changed during inspection. Rescan its location.")
        return header


def tensor_map(header):
    result = {normalized(key): value for key, value in header.items() if key != "__metadata__"}
    if len(result) != len(header) - int("__metadata__" in header):
        raise invalid("The Alpha model contains ambiguous tensor names.")
    return result


def legacy_quantization(header):
    try:
        metadata = header.get("__metadata__", {})
        config = json.loads(metadata.get("_quantization_metadata", "{}"))
        layers = config.get("layers", {})
        if not isinstance(layers, dict):
            raise ValueError()
        return {normalized(key): value for key, value in layers.items()}
    except (ValueError, TypeError, AttributeError):
        raise invalid("The Alpha model quantization metadata is invalid.") from None


def precision(header, required):
    weights, legacy = tensor_map(header), legacy_quantization(header)
    counts = {}
    for key in required:
        entry = weights.get(key, {})
        dtype = entry.get("dtype")
        if dtype not in ("BF16", "F16", "F32", "I8"):
            raise invalid("Alpha requires BF16/FP16/FP32 or compatible INT8 model weights.")
        if dtype == "I8":
            prefix = key[:-len("weight")]
            config = weights.get(prefix + "comfy_quant", {}).get("quantConfig") or legacy.get(prefix.rstrip("."))
            scale = weights.get(prefix + "weight_scale", {})
            # The pinned INT8 implementation accepts scalar and per-output-row
            # scales; the published convrot checkpoints use [out_features, 1].
            shape = entry.get("shape", [])
            scale_shape = scale.get("shape")
            valid_scale = scale_shape in ([], [1], [1, 1]) or (len(shape) == 2 and scale_shape == [shape[0], 1])
            if not isinstance(config, dict) or config.get("format") != "int8_tensorwise" \
                    or scale.get("dtype") not in ("F32", "BF16", "F16") or not valid_scale:
                raise invalid("The INT8 Alpha model is missing compatible tensorwise quantization scales or configuration.")
        counts[dtype] = counts.get(dtype, 0) + 1
    return "int8" if "I8" in counts else {"BF16": "bf16", "F16": "fp16", "F32": "fp32"}[max(counts, key=counts.get)]


def inspect_headers(diffusion, encoder, adapter, mode="configured"):
    """Validate every published Alpha target, plus the complete Gemma4 stack."""
    base, lora = tensor_map(diffusion), tensor_map(adapter)
    used = set()
    for target in EXPECTED_TARGETS:
        prefix = target[:-len(".weight")]
        a, b = prefix + ".lora_A.weight", prefix + ".lora_B.weight"
        down, up = lora.get(a, {}).get("shape", []), lora.get(b, {}).get("shape", [])
        if len(down) != 2 or len(up) != 2 or down[0] <= 0 or down[0] != up[1] \
                or base.get(target, {}).get("shape") != [up[0], down[1]]:
            raise invalid("The Alpha adapter must match all 480 complete LTX 2.5 targets.")
        used.update((a, b))
    if set(lora) != used:
        raise invalid("The Alpha adapter contains unexpected or incomplete weights.")
    text = tensor_map(encoder)
    if text.get("model.embed_tokens.weight", {}).get("shape") != [262144, 3840] \
            or text.get("audio_projector.embedding_projection.weight", {}).get("shape") != [3840, 640]:
        raise invalid("Alpha requires the complete LTX 2.5 Gemma 4 12B conditioning encoder.")
    text_targets = []
    for layer in range(48):
        for suffix, expected in (("mlp.down_proj.weight", [3840, 15360]),
                                 ("mlp.up_proj.weight", [15360, 3840]),
                                 ("mlp.gate_proj.weight", [15360, 3840])):
            key = f"model.layers.{layer}.{suffix}"
            if text.get(key, {}).get("shape") != expected:
                raise invalid("The Alpha text encoder does not contain the complete Gemma 4 12B layer stack.")
            text_targets.append(key)
        for suffix in ("self_attn.q_proj.weight", "self_attn.o_proj.weight"):
            key = f"model.layers.{layer}.{suffix}"
            shape = text.get(key, {}).get("shape", [])
            if len(shape) != 2 or min(shape) <= 0 or (shape[1] if ".q_proj." in key else shape[0]) != 3840:
                raise invalid("The Alpha text encoder attention layers are incompatible.")
            text_targets.append(key)
    # Check all quantized matrices too, including K/V projections not adapted by Alpha.
    diffusion_targets = set(EXPECTED_TARGETS) | {key for key, entry in base.items() if key.endswith(".weight") and entry.get("dtype") == "I8"}
    text_targets = set(text_targets) | {key for key, entry in text.items() if key.endswith(".weight") and entry.get("dtype") == "I8"}
    actual = {"diffusion": precision(diffusion, diffusion_targets), "textEncoder": precision(encoder, text_targets)}
    if mode == "int8" and any(value != "int8" for value in actual.values()):
        raise invalid("INT8 Alpha needs both the INT8 distilled transformer and INT8 Gemma 4 encoder. Select them in Models & storage.")
    return actual


def inspect_models(files, mode="configured"):
    return inspect_headers(*(read_header(files[role]) for role in ("diffusion", "textEncoder", "alphaLora")), mode=mode)


def verify_patches(model):
    actual = {normalized(key) for key in model.patches}
    if actual != EXPECTED_TARGETS:
        raise invalid("The Alpha adapter did not apply to all 480 required model targets.")
