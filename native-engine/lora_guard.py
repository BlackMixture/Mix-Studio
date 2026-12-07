"""Reject adapters that add no patches to the components they actually affect.

The pinned loader clones ModelPatchers and appends a five-part tuple to each
matched target's patch list. Target-list growth also detects a second compatible
adapter on an already patched layer; an existing patch is not proof of a match.
"""
from inference_core import NativeError


def patch_counts(patcher):
    return {key: len(entries) for key, entries in patcher.patches.items()}


def added_patches(before, patcher):
    return sum(max(0, len(entries) - before.get(key, 0))
               for key, entries in patcher.patches.items())


def apply_lora(model, clip, path, model_strength, clip_strength, load_weights, load_lora):
    """Load one adapter safely, or skip disabled adapters before reading weights."""
    active_model = model is not None and model_strength != 0
    active_clip = clip is not None and clip_strength != 0
    if not active_model and not active_clip:
        return model, clip
    before_model = patch_counts(model) if active_model else None
    before_clip = patch_counts(clip.patcher) if active_clip else None
    weights = load_weights(path, safe_load=True)
    try:
        patched_model, patched_clip = load_lora(model, clip, weights, model_strength, clip_strength)
    finally:
        del weights
    count = added_patches(before_model, patched_model) if active_model else 0
    if active_clip:
        count += added_patches(before_clip, patched_clip.patcher)
    if not count:
        raise NativeError("lora_incompatible", "This LoRA has no matching weights for the selected model. Choose a compatible LoRA.")
    return patched_model, patched_clip
