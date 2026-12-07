"""Larryvrh H3 Turbo adapter library, without custom-node registration.

Source: Larryvrh/ComfyUI-MiniMax-H3-Turbo@77bfa67575b14e3be6214f1747732e540c68b5dd
SPDX-License-Identifier: Apache-2.0
Changes: explicit adapter path, removed graph-node classes and diagnostic hooks.
Only the low-rank projection/adaptive normalization inference helpers remain.
"""
import math
import os
import torch
import torch.nn.functional as F
import comfy.lora
import comfy.weight_adapter
import comfy.utils
import comfy.patcher_extension
SHIFT_V, SHIFT_A = 12.0, 3.0
_EGRID = None

def _time_shift_sigma(sigma, fr, to):
    base = sigma / (fr + sigma * (1.0 - fr))
    return to * base / (1.0 + (to - 1.0) * base)


def _egrid():
    global _EGRID
    if _EGRID is None:
        p = os.path.join(os.path.dirname(__file__), "h3_silu_temb_grid.safetensors")
        _EGRID = comfy.utils.load_torch_file(p)["silu_t_emb_grid"]   # [1025, 2688]
    return _EGRID


def _unique_t(timestep, shift_v, shift_a, has_vis_cond):
    sv = float((timestep.flatten()[0] / 1000.0).clamp(min=1e-6))
    t_v = 1.0 - sv
    t_a = 1.0 - _time_shift_sigma(sv, shift_v, shift_a)
    s = {t_v, t_a}
    if has_vis_cond:
        s.add(max(t_v, 0.999))
    return sorted(s)


def _interp_egrid(unique_t, E, device, dtype):
    E = E.to(device)
    n = E.shape[0]
    rows = []
    for t in unique_t:
        pos = min(max(t, 0.0), 1.0) * (n - 1)
        i0 = min(int(math.floor(pos)), n - 2)
        rows.append(torch.lerp(E[i0].float(), E[i0 + 1].float(), pos - i0))
    return torch.stack(rows).to(dtype)


def _make_adaln_forward(base, a, b, shared):
    """Curve-mode adaln injection as a *forward-attribute* patch: returns a
    replacement AdalnProj.forward that adds B @ A @ silu(t_emb) to the projection
    before the reference view/chunk. Installed via add_object_patch on the
    "<adaln_proj>.forward" attribute, so the module tree is left untouched.

    Why not a wrapper module: replacing the whole AdalnProj with an nn.Module that
    holds the original under .base injects a `.base` submodule (and its
    `.base.linear.weight`) into the model's parameter/buffer tree. ComfyUI's
    dynamic-VRAM streaming loader records every such path in its backup and, on
    unload, restores it by that path via set_attr_param/set_attr_buffer — but the
    object-patch has by then reverted AdalnProj to the plain module, so `.base`
    no longer resolves and it crashes with
    `AttributeError: 'AdalnProj' object has no attribute 'base'` (issue #4).
    Patching only the .forward attribute keeps adaln_proj.linear.weight at its
    natural path, so streaming backup/restore behaves exactly as unpatched.

    a/b are held as plain captured tensors (never registered), so they never enter
    the tree; they're cast to x's device/dtype per call, which also covers the
    VRAM-offload case where the projection runs on GPU while a/b sit on CPU."""

    def forward(t_emb):
        x = base.linear(F.silu(t_emb) if base.apply_silu else t_emb)
        st = shared.get("silu_temb")
        if st is not None:
            av = a.to(x.device, x.dtype)
            bv = b.to(x.device, x.dtype)
            sv = st.to(x.device, x.dtype)
            x = x + (bv @ (av @ sv.T)).T                              # [M, out]
        x = x.view(x.shape[0] * base.modalities, base.expand * base.hidden)
        return x.chunk(base.expand, dim=-1)

    return forward


class _FrugalLoRA(comfy.weight_adapter.LoRAAdapter):
    """LoRA bypass adapter with a memory-frugal additive path.

    ComfyUI's default bypass is g(base_out + h(x)); for LoRA, h(x) allocates the
    full-size projection twice (`out` and `out * scale`) and the outer add
    allocates a third, so each bypassed layer holds ~3× its output activation
    transiently. On the DiT's MLP down-projection (fc2, out = hidden, over a
    ~46k-token sequence) that is ~1.5 GB of avoidable peak per block and is what
    OOMs low-VRAM / pruned-fp8 runs that used to fit under the old merge path
    (issue #4). Overriding bypass_forward to accumulate up(down(x))*scale straight
    into base_out in place keeps one temporary instead of three. base_out is the
    module's fresh output, so the in-place add is safe. Numerically identical to
    the stock LoRA bypass. Linear-only (all H3 lora modules are Linear); anything
    else falls back to the stock path."""

    def bypass_forward(self, org_forward, x, *args, **kwargs):
        base_out = org_forward(x, *args, **kwargs)
        if getattr(self, "is_conv", False):
            return super().bypass_forward(org_forward, x, *args, **kwargs)
        up, down, alpha = self.weights[0], self.weights[1], self.weights[2]
        rank = down.shape[0]
        scale = (alpha / rank if alpha is not None else 1.0) * getattr(self, "multiplier", 1.0)
        down = down.to(dtype=x.dtype)
        up = up.to(dtype=x.dtype)
        return base_out.add_(F.linear(F.linear(x, down), up), alpha=scale)


def _apply_bypass_lora(new_model, lora, modules, strength):
    """Apply the low-rank update at RUN TIME (output = base(x) + lora(x)) via
    ComfyUI's bypass injection, so it is never folded into the weights. The delta
    is tiny relative to the base weight — merging rounds it away in bf16 and
    requantizes it away in int8/fp8 — whereas bypass runs the base's own
    (possibly quantized) forward and adds the bf16 update in activation space,
    exactly like the standalone generate.py reference. The stock
    model_lora_keys_unet does not recognise the H3 lora naming, so build the key
    map directly (module -> diffusion_model.<module>.weight). Adapters are wrapped
    in _FrugalLoRA for the in-place additive path (see its docstring)."""
    key_map = {m: "diffusion_model.{}.weight".format(m) for m in modules}
    loaded = comfy.lora.load_lora(lora, key_map, log_missing=False)
    manager = comfy.weight_adapter.BypassInjectionManager()
    sd_keys = set(new_model.model.state_dict().keys())
    n = 0
    for key, adapter in loaded.items():
        if key not in sd_keys:
            continue
        if isinstance(adapter, comfy.weight_adapter.LoRAAdapter):
            adapter = _FrugalLoRA(adapter.loaded_keys, adapter.weights)
        elif not isinstance(adapter, comfy.weight_adapter.WeightAdapterBase):
            continue
        manager.add_adapter(key, adapter, strength=strength)
        n += 1
    injections = manager.create_injections(new_model.model)
    if manager.get_hook_count() > 0:
        new_model.set_injections("bypass_lora", injections)
    return n


def _apply_merge_lora(new_model, lora, modules, strength):
    """Low-VRAM path: fold the low-rank update into the weights (add_patches, the
    same call ComfyUI's own load_lora_for_models makes), so nothing extra is
    computed at forward time. This is the cheapest on peak VRAM and lets small
    GPUs run, but on a quantized base the delta is partly rounded away when it is
    merged back into int8/fp8 (and on bf16 it sits near the ULP), i.e. softer than
    the bypass path — the sharpness/VRAM trade the low_vram switch exposes."""
    key_map = {m: "diffusion_model.{}.weight".format(m) for m in modules}
    loaded = comfy.lora.load_lora(lora, key_map, log_missing=False)
    return len(new_model.add_patches(loaded, strength))


def _int8_fused_fc2(dm, modules):
    """MLP fc2 modules whose base weight rides ComfyUI's fused int8 matmul.

    comfy.ops.linear_input_act (minimax MLP.forward) folds the swiglu activation
    into an INT8 activation quantizer and calls the fused int8 kernel on
    linear.weight DIRECTLY — it never calls the module's forward, so a
    BypassForwardHook installed on fc2.forward never fires and that fc2's LoRA is
    silently dropped (measured: on int8_convrot the 50 DiT-block fc2 hooks fire 0
    times). Those fc2 must instead go through the merge/weight-function path, where
    ComfyUI dequantizes the int8 weight and applies the LoRA during the weight cast
    (delta preserved in fp32; ~one fc2 weight dequantized transiently per call, no
    resident cost). fc2 on bf16 / fp8 bases is left on bypass — there the fused int8
    path isn't taken (the eager `linear(swiglu(x))` fallback runs) so the hook fires
    normally."""
    fused = []
    for m in modules:
        if not m.endswith(".mlp.fc2"):
            continue
        try:
            w = comfy.utils.get_attr(dm, m + ".weight")
        except Exception:
            continue
        if (getattr(w, "_layout_cls", None) == "TensorWiseINT8Layout"
                and not getattr(getattr(w, "_params", None), "transposed", False)):
            fused.append(m)
    return fused


def _inject_adaln_egrid(new_model, dm, lora, adaln, strength):
    """Pruned/curve base only: the adaln update lives in the 2688-dim silu(t_emb)
    space, which the pruned base has collapsed into a small curve, so it can be
    neither a bypass adapter nor a merged weight patch. Re-inject it at run time —
    a shared silu(t_emb) interpolated from the bundled E-grid each forward, plus a
    forward-attribute patch on each adaln projection that adds B @ A @ silu(t_emb)
    (see _make_adaln_forward). Peak memory is negligible (M <= 3 rows), so this is
    identical in both the bypass and low_vram modes."""
    E = _egrid()
    shared = {"silu_temb": None}
    shift_v = float(getattr(dm, "sigma_shift_video", SHIFT_V))
    shift_a = float(getattr(dm, "sigma_shift_audio", SHIFT_A))

    def wrap(executor, *args, **kwargs):
        ts = args[1] if len(args) > 1 else kwargs.get("timestep")
        ctx = args[2] if len(args) > 2 else kwargs.get("context")
        payload = kwargs.get("minimax_payload") or {}
        has_vc = bool(payload.get("keyframes") or payload.get("refs"))
        us = _unique_t(ts, shift_v, shift_a, has_vc)
        shared["silu_temb"] = _interp_egrid(us, E, ctx.device, ctx.dtype)
        return executor(*args, **kwargs)

    new_model.add_wrapper_with_key(
        comfy.patcher_extension.WrappersMP.DIFFUSION_MODEL, "h3turbo", wrap)
    for name in adaln:                       # name = "....adaln_proj.linear"
        a = lora[name + ".lora_A.weight"]
        b = lora[name + ".lora_B.weight"] * strength
        key = "diffusion_model." + name.rsplit(".linear", 1)[0]
        new_model.add_object_patch(
            key + ".forward",
            _make_adaln_forward(new_model.get_model_object(key), a, b, shared))


def apply_turbo(model, path, strength=1.0, low_vram=False):
    lora = comfy.utils.load_torch_file(path, safe_load=True)
    dm = model.model.diffusion_model
    pruned = getattr(dm, "use_adaln_curves", False)
    modules = sorted({k.rsplit(".lora_", 1)[0] for k in lora if ".lora_" in k})
    if not modules:
        raise ValueError("This file does not contain a Larry H3 Turbo adapter.")
    new_model = model.clone()
    backbone = [m for m in modules if not pruned or "adaln_proj" not in m]
    adaln = [m for m in modules if pruned and "adaln_proj" in m]
    if low_vram:
        count = _apply_merge_lora(new_model, lora, backbone, strength)
    else:
        fused = set(_int8_fused_fc2(dm, backbone))
        count = _apply_bypass_lora(new_model, lora, [m for m in backbone if m not in fused], strength)
        if fused:
            count += _apply_merge_lora(new_model, lora, sorted(fused), strength)
    if not count:
        raise ValueError("The Turbo adapter does not match the selected H3 model.")
    if adaln:
        _inject_adaln_egrid(new_model, dm, lora, adaln, strength)
    return new_model

