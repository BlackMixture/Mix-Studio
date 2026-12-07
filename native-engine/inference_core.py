"""Bootstrap the private inference library; never start its graph application.

The bundled library is derived from ComfyUI under GPL-3.0-or-later. Only its
tensor loading, sampling, and model implementations are used here.
"""
import json
import math
import os
from contextlib import contextmanager
from pathlib import Path
import sys


class NativeError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def check_cancel(event):
    if event.is_set():
        raise NativeError("cancelled", "The operation was cancelled.")


def absolute_file(value, label, suffix=None):
    if not isinstance(value, str) or not value or "\0" in value or not Path(value).is_absolute():
        raise NativeError("invalid_path", label + " must be an absolute local file.")
    path = Path(value).resolve()
    if not path.is_file() or (suffix and path.suffix.lower() != suffix):
        raise NativeError("model_missing", label + " is missing or has an unsupported format.")
    return str(path)


def number(value, label, minimum, maximum, integral=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise NativeError("invalid_params", label + " must be a finite number.")
    if not minimum <= value <= maximum or (integral and int(value) != value):
        raise NativeError("invalid_params", "%s must be %sfrom %s to %s." % (label, "an integer " if integral else "", minimum, maximum))
    return int(value) if integral else float(value)


def output_file(value, suffix=".png"):
    if not isinstance(value, str) or not value or "\0" in value or not Path(value).is_absolute():
        raise NativeError("invalid_path", "outputPath must be an absolute path.")
    path = Path(value).resolve()
    if path.suffix.lower() != suffix or not path.parent.is_dir():
        raise NativeError("invalid_path", "outputPath must name a %s file in an existing directory." % suffix)
    if path.exists():
        raise NativeError("output_exists", "The output file already exists; choose a new filename.")
    return str(path)


def bootstrap():
    value = os.environ.get("MIX_NATIVE_CORE_PATH", "")
    if not value or not Path(value).is_absolute():
        raise NativeError("core_missing", "The private inference library is missing. Run native engine setup.")
    root = Path(value).resolve()
    if not (root / "comfy" / "sd.py").is_file() or not (root / "node_helpers.py").is_file():
        raise NativeError("core_missing", "The private inference library is incomplete. Run native engine setup again.")
    # A separately installed graph application is never needed or imported.
    if any(name in sys.modules for name in ("server", "execution", "nodes")):
        raise NativeError("core_conflict", "The native worker must run independently of a graph server.")
    existing = sys.modules.get("comfy")
    if existing and getattr(existing, "__file__", None) and root not in Path(existing.__file__).resolve().parents:
        raise NativeError("core_conflict", "An unrelated inference library is already loaded.")
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    sys.dont_write_bytecode = True
    import comfy.options
    comfy.options.enable_args_parsing(False)
    from comfy.cli_args import args
    # Dynamic VRAM needs application-level initialization. Ordinary model
    # management provides compatible memory offload in this standalone worker.
    args.disable_dynamic_vram = True
    import torch
    import memory_policy
    memory_policy.apply(args, torch)
    import comfy.model_management
    memory_policy.verify(comfy.model_management)
    return root


def save_png(image, path, metadata, cancel):
    from PIL import PngImagePlugin
    check_cancel(cancel)
    pnginfo = PngImagePlugin.PngInfo()
    pnginfo.add_text("mix_studio", json.dumps(metadata, ensure_ascii=False))
    target = Path(path)
    created = False
    try:
        with target.open("xb") as stream:
            created = True
            image.save(stream, format="PNG", pnginfo=pnginfo)
        check_cancel(cancel)
    except BaseException:
        if created:
            target.unlink(missing_ok=True)
        raise
    return {"path": str(target), "width": image.width, "height": image.height, "seed": metadata["seed"]}
@contextmanager
def vae_output_context(vae):
    """Permit pointwise normalization of tiled inference tensors, without
    putting model loading/offload back inside inference_mode or copying frames.
    The pinned core's process_output is a pixel/audio normalization or identity.
    """
    import torch
    original = getattr(vae, "process_output", None)
    if original is None:
        yield
        return
    missing = object()
    owned = getattr(vae, "__dict__", {}).get("process_output", missing)
    def normalize(value):
        if torch.is_tensor(value) and torch.is_inference(value):
            with torch.inference_mode():
                return original(value)
        return original(value)
    vae.process_output = normalize
    try:
        yield
    finally:
        if owned is missing:
            delattr(vae, "process_output")
        else:
            vae.process_output = owned


