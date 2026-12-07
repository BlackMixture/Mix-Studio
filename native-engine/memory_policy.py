"""Explicit, process-scoped GPU memory policy; generation settings stay unchanged.

The budget environment variable is for controlled benchmark simulations only.
It is not exposed as a promise that a workflow fits another physical GPU.
"""
import math
import os
import sys

MODES = ("auto", "low", "balanced", "high")
REVISION = "memory-policy-1"
GIB = 1024 ** 3
_applied = None


def configuration(environ=None):
    from inference_core import NativeError
    env = os.environ if environ is None else environ
    mode = env.get("MIX_NATIVE_MEMORY_MODE", "auto")
    if mode not in MODES:
        raise NativeError("invalid_memory_policy", "Choose Automatic, Low VRAM, Balanced, or High VRAM.")
    budget = env.get("MIX_NATIVE_VRAM_BUDGET_GB")
    if budget is not None:
        try:
            budget = float(budget)
        except (TypeError, ValueError):
            budget = float("nan")
        if not math.isfinite(budget) or not 4 <= budget <= 256 or mode == "high":
            raise NativeError("invalid_memory_policy", "A simulated VRAM budget must be 4–256 GiB and cannot use High VRAM mode.")
    return mode, budget


def resolve(mode, total_gb, budget=None):
    """Pure policy selection, shared with tests; does not assert model fit."""
    if mode not in MODES or not math.isfinite(total_gb) or total_gb <= 0:
        raise ValueError("Invalid GPU memory policy")
    available = min(total_gb, budget) if budget is not None else total_gb
    effective = ("low" if available <= 24.5 else "balanced") if mode == "auto" else mode
    # Low mode makes room for activations and other desktop apps, and unloads
    # unused models rather than retaining them for subsequent jobs.
    headroom = min(2.0, max(0.75, available * 0.10)) if effective == "low" else min(1.0, available * 0.05)
    return {"revision": REVISION, "requestedMode": mode, "effectiveMode": effective,
            "physicalVramGb": round(total_gb, 3), "reserveVramGb": round(total_gb - available + headroom, 3),
            "offloadUnusedModels": effective == "low", "keepModelsOnGpu": effective == "high",
            "budgetIsSimulation": budget is not None,
            **({"appliedBudgetGb": available} if budget is not None else {})}


def describe():
    if _applied is not None:
        return dict(_applied)
    mode, budget = configuration()
    return {"revision": REVISION, "requestedMode": mode, "effectiveMode": None, "applied": False,
            "supportedModes": list(MODES), "initializeAction": "initialize-performance",
            "budgetIsSimulation": budget is not None}


def device_configuration(torch):
    """Resolve the selected policy without importing or claiming a backend."""
    from inference_core import NativeError
    mode, budget = configuration()
    if not torch.cuda.is_available():
        raise NativeError("cuda_unavailable", "CUDA is unavailable. Install a compatible NVIDIA driver before generating.")
    device = torch.cuda.current_device()
    properties = torch.cuda.get_device_properties(device)
    policy = resolve(mode, properties.total_memory / GIB, budget)
    if budget is not None:
        torch.cuda.set_per_process_memory_fraction(min(1.0, policy["appliedBudgetGb"] * GIB / properties.total_memory), device)
    return {**policy, "applied": False, "deviceName": str(properties.name), "deviceIndex": device,
            "supportedModes": list(MODES), "initializeAction": "initialize-performance"}


def configure_diffusers(pipeline, policy):
    """Apply the same preset to Diffusers' own offload implementation."""
    mode, device = policy["effectiveMode"], policy["deviceIndex"]
    if mode == "low":
        pipeline.enable_sequential_cpu_offload(gpu_id=device)
        placement = "sequential-cpu-offload"
    elif mode == "balanced":
        pipeline.enable_model_cpu_offload(gpu_id=device)
        placement = "model-cpu-offload"
    else:
        pipeline.to("cuda:%s" % device)
        placement = "cuda"
    result = {**policy, "applied": True, "backend": "diffusers", "placement": placement}
    # Diffusers controls placement, not the tensor core's reserved headroom.
    result.pop("reserveVramGb", None)
    return result


def apply(args, torch):
    """Set core flags before model_management imports and freezes them."""
    global _applied
    configuration()
    if _applied is not None:
        return dict(_applied)
    from inference_core import NativeError
    if "comfy.model_management" in sys.modules:
        raise NativeError("memory_policy_conflict", "Restart the native worker to change its GPU memory policy.")
    policy = device_configuration(torch)
    effective = policy["effectiveMode"]
    args.lowvram = effective == "low"
    args.highvram = effective == "high"
    args.normalvram = effective == "balanced"
    args.novram = False
    args.gpu_only = False
    args.disable_smart_memory = effective == "low"
    args.reserve_vram = policy["reserveVramGb"]
    _applied = {**policy, "backend": "tensor-core"}
    return dict(_applied)


def initialize():
    from inference_core import bootstrap
    bootstrap()
    return describe()


def verify(management):
    """Verify the core consumed our flags rather than echoing environment."""
    global _applied
    policy = describe()
    expected = {"low": "LOW_VRAM", "balanced": "NORMAL_VRAM", "high": "HIGH_VRAM"}[policy["effectiveMode"]]
    if management.vram_state.name != expected or abs(management.extra_reserved_memory() / GIB - policy["reserveVramGb"]) > 0.001:
        from inference_core import NativeError
        raise NativeError("memory_policy_conflict", "The native runtime did not apply the requested GPU memory policy.")
    _applied = {**_applied, "applied": True}
    return describe()


def begin_measurement(policy=None):
    torch = sys.modules.get("torch")
    # A Diffusers placement is configured after its weights load; resetting
    # first includes those allocations without claiming the placement succeeded.
    if policy is None and (_applied is None or _applied.get("applied") is not True):
        return False
    policy = policy if policy is not None else _applied
    if policy is None or "deviceIndex" not in policy or torch is None:
        return False
    try:
        torch.cuda.reset_peak_memory_stats(policy["deviceIndex"])
        return True
    except (RuntimeError, AttributeError):
        return False


def measurement(started, policy=None):
    if not started:
        return {}
    torch = sys.modules.get("torch")
    policy = policy if policy is not None else describe()
    try:
        device = policy["deviceIndex"]
        return {"memoryPolicy": dict(policy), "gpuMemory": {
            "peakAllocatedBytes": torch.cuda.max_memory_allocated(device),
            "peakReservedBytes": torch.cuda.max_memory_reserved(device),
            "scope": "pytorch-worker-job"}}
    except (RuntimeError, AttributeError):
        return {"memoryPolicy": dict(policy)}
