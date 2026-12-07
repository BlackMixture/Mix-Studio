"""Mix Studio's curated native worker. No ComfyUI application or graph server.

The protocol is JSON lines over stdin/stdout; diagnostics go to stderr. Heavy
inference imports are lazy so protocol inspection and unit tests need no GPU.
"""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
import threading
import traceback

sys.path.insert(0, str(Path(__file__).resolve().parent))
from inference_core import NativeError
from worker_errors import public_error

MODEL = json.loads(Path(__file__).with_name("model-manifest.json").read_text(encoding="utf-8"))
MODEL_ID = MODEL["modelId"]
MODEL_REVISION = MODEL["revision"]
MAX_COMMAND_BYTES = 1024 * 1024
PACKAGES = {"torch": "torch", "diffusers": "diffusers", "transformers": "transformers",
            "accelerate": "accelerate", "huggingface-hub": "huggingface_hub",
            "safetensors": "safetensors", "Pillow": "PIL"}
COMPONENTS = {
    "scheduler": ["diffusers", "FlowMatchEulerDiscreteScheduler"],
    "text_encoder": ["transformers", "Qwen3ForCausalLM"],
    "tokenizer": ["transformers", "Qwen2TokenizerFast"],
    "transformer": ["diffusers", "Flux2Transformer2DModel"],
    "vae": ["diffusers", "AutoencoderKLFlux2"],
}


WorkerError = NativeError


class Cancelled(WorkerError):
    def __init__(self):
        super().__init__("cancelled", "The operation was cancelled.")


def check_cancel(event):
    if event.is_set():
        raise Cancelled()


def absolute_path(value, label):
    if not isinstance(value, str) or not value or "\0" in value or not Path(value).is_absolute():
        raise WorkerError("invalid_path", label + " must be an absolute local path.")
    return Path(value).resolve()


def integer(value, label, minimum, maximum):
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        raise WorkerError("invalid_params", "%s must be an integer from %s to %s." % (label, minimum, maximum))
    return value


def validate_generation(params):
    if not isinstance(params, dict):
        raise WorkerError("invalid_params", "Generation parameters must be an object.")
    if params.get("engine") in ("krea2", "qwen", "qwen21", "h3", "ltx25", "ltx_faceid", "ltx25_alpha", "wan", "scail", "smart_mask", "depth_preview", "smart_plan", "klein", "eros", "upscale", "video_upscale", "video_rtx_upscale", "video_alpha_export", "video_composite", "video_interpolate"):
        module = __import__({"krea2": "krea2_backend", "qwen": "qwen_backend", "qwen21": "qwen21_backend", "h3": "h3_backend", "ltx25": "ltx25_backend", "ltx_faceid": "faceid_backend", "ltx25_alpha": "ltx25_alpha_backend", "wan": "wan_backend", "scail": "scail_backend", "smart_mask": "smart_mask_backend", "depth_preview": "depth_guide", "smart_plan": "smart_plan_backend", "klein": "klein_backend", "eros": "eros_backend", "upscale": "upscale_backend", "video_upscale": "video_upscale_backend", "video_rtx_upscale": "video_rtx_backend", "video_alpha_export": "video_alpha_export_backend", "video_composite": "video_composite_backend", "video_interpolate": "video_interpolate_backend"}[params["engine"]])
        return module.validate(params)
    if params.get("engine", "klein4") != "klein4":
        raise WorkerError("unsupported_engine", "Choose a supported native engine: Krea 2, Qwen Edit, MiniMax H3, LTX 2.5, Wan 2.2, SCAIL 2, 10Eros, image or video upscale, or Klein 4B.")
    allowed = {"engine", "prompt", "width", "height", "seed", "steps", "images", "outputPath", "modelPath",
               "modelId", "device", "cpuOffload", "jobId", "loras", "mask", "maskPath", "regions", "video", "batch"}
    unknown = set(params) - allowed
    if unknown:
        raise WorkerError("unsupported_params", "Unsupported native parameters: " + ", ".join(sorted(unknown)))
    for flag in ("loras", "mask", "maskPath", "regions", "video"):
        if params.get(flag):
            raise WorkerError("unsupported_feature", "The native Klein engine does not yet support " + flag + ".")
    if params.get("batch", 1) != 1:
        raise WorkerError("unsupported_feature", "The native engine currently generates one image per job.")
    if params.get("modelId", MODEL_ID) != MODEL_ID:
        raise WorkerError("unsupported_model", "Only the curated FLUX.2 Klein 4B model is supported.")
    if params.get("device", "cuda") != "cuda":
        raise WorkerError("unsupported_device", "Native generation currently requires an NVIDIA CUDA GPU. MPS and CPU are not supported in this release.")
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise WorkerError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    width = integer(params.get("width", 1024), "width", 256, 2048)
    height = integer(params.get("height", 1024), "height", 256, 2048)
    if width % 16 or height % 16:
        raise WorkerError("invalid_params", "Image dimensions must be multiples of 16.")
    steps = integer(params.get("steps", 4), "steps", 4, 4)
    seed = integer(params.get("seed", secrets.randbits(32)), "seed", 0, 2 ** 53 - 1)
    references = params.get("images", [])
    if not isinstance(references, list) or len(references) > 4:
        raise WorkerError("invalid_params", "Provide up to four reference image paths.")
    images = []
    for item in references:
        image = absolute_path(item, "Reference image")
        if not image.is_file() or image.stat().st_size > 256 * 1024 * 1024:
            raise WorkerError("invalid_image", "A reference image is missing or exceeds 256 MB.")
        images.append(str(image))
    output = absolute_path(params.get("outputPath"), "outputPath")
    if output.suffix.lower() != ".png" or not output.parent.is_dir():
        raise WorkerError("invalid_path", "outputPath must name a PNG inside an existing directory.")
    if output.exists():
        raise WorkerError("output_exists", "The output file already exists; choose a new filename.")
    model = absolute_path(params.get("modelPath"), "modelPath")
    if not model.is_dir():
        raise WorkerError("model_missing", "Download the curated Klein model before generating.")
    offload = params.get("cpuOffload", True)
    if not isinstance(offload, bool):
        raise WorkerError("invalid_params", "cpuOffload must be a boolean.")
    return {"engine": "klein4", "prompt": prompt.strip(), "width": width, "height": height,
            "seed": seed, "steps": steps, "images": images, "outputPath": str(output),
            "modelPath": str(model), "device": "cuda", "cpuOffload": offload}


def validate_model_path(value, manifest=MODEL, verify_hashes=False, cancel=None, progress=None):
    root = absolute_path(str(value), "modelPath")
    if not root.is_dir():
        raise WorkerError("model_missing", "The curated model directory does not exist.")
    for index, entry in enumerate(manifest["files"]):
        if cancel is not None:
            check_cancel(cancel)
        file = root / entry["path"]
        if not file.is_file() or file.stat().st_size != entry["bytes"]:
            raise WorkerError("model_incomplete", "The model is missing or incomplete: " + entry["path"] + ". Run model download again.")
        # Hub snapshot files may legitimately be symlinks into its blob cache.
        # The only files ever interpreted as model code are the allowed built-in
        # classes below; tensor loading is restricted to safetensors.
        if verify_hashes:
            hashed = hashlib.sha256() if entry.get("sha256") else hashlib.sha1()
            if entry.get("gitBlobSha1"):
                hashed.update(("blob %d\0" % entry["bytes"]).encode("ascii"))
            with file.open("rb") as stream:
                while True:
                    if cancel is not None:
                        check_cancel(cancel)
                    chunk = stream.read(8 * 1024 * 1024)
                    if not chunk:
                        break
                    hashed.update(chunk)
            if hashed.hexdigest() != (entry.get("sha256") or entry.get("gitBlobSha1")):
                raise WorkerError("model_integrity", "The downloaded model failed its integrity check: " + entry["path"])
            if progress:
                progress("verifying", index + 1, len(manifest["files"]))
    try:
        config = json.loads((root / "model_index.json").read_text(encoding="utf-8"))
    except (ValueError, OSError) as error:
        raise WorkerError("model_incomplete", "The model index is unreadable.") from error
    if config.get("_class_name") != "Flux2KleinPipeline" or config.get("is_distilled") is not True:
        raise WorkerError("unsupported_model", "The selected directory is not the curated distilled Klein pipeline.")
    if any(config.get(key) != value for key, value in COMPONENTS.items()):
        raise WorkerError("unsupported_model", "The model contains unsupported pipeline components.")
    return str(root)


def capabilities():
    import memory_policy
    missing = []
    for name, module in PACKAGES.items():
        try:
            if importlib.util.find_spec(module) is None:
                missing.append(name)
        except (ImportError, ValueError):
            missing.append(name)
    engines = [{"id": "klein4", "label": "FLUX.2 Klein 4B", "textToImage": True,
                         "imageEdit": True, "maxReferenceImages": 4, "steps": 4,
                         "loras": False, "masks": False, "regions": False, "video": False},
               {"id": "krea2", "label": "Krea 2", "textToImage": True, "imageEdit": True,
                "maxReferenceImages": 1, "steps": 8, "loras": True, "masks": True, "regions": True, "depthGuide": True, "video": False}]
    for module_name in ("qwen_backend", "qwen21_backend", "h3_backend", "ltx25_backend", "faceid_backend", "ltx25_alpha_backend", "wan_backend", "scail_backend", "smart_mask_backend", "smart_plan_backend", "klein_backend", "eros_backend", "upscale_backend", "video_upscale_backend", "video_rtx_backend", "video_alpha_export_backend", "video_composite_backend", "video_interpolate_backend"):
        if Path(__file__).with_name(module_name + ".py").is_file():
            module = __import__(module_name)
            if hasattr(module, "capabilities"):
                engines.append(module.capabilities())
    return {"backend": "native", "protocolVersion": 1, "engines": engines, "memoryPolicy": memory_policy.describe(),
            "devices": ["cuda"], "pythonReady": not missing and sys.version_info >= (3, 11),
            "missingPackages": missing, "pythonVersion": sys.version.split()[0],
            "model": {"id": MODEL_ID, "revision": MODEL_REVISION, "downloadBytes": MODEL["downloadBytes"], "license": MODEL["license"]}}


class InferenceBackend:
    def __init__(self):
        self.pipeline = None
        self.pipeline_key = None
        self.memory_policy = None

    def reset(self):
        self.pipeline = None
        self.pipeline_key = None
        self.memory_policy = None
        torch = sys.modules.get("torch")
        if torch is not None:
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass

    def generate(self, params, cancel, progress):
        validate_model_path(params["modelPath"], cancel=cancel)
        check_cancel(cancel)
        progress("loading", 0, params["steps"])
        try:
            import torch
            from diffusers import Flux2KleinPipeline
            from PIL import Image, ImageOps, PngImagePlugin
        except ImportError as error:
            raise WorkerError("dependencies_missing", "The native Python environment is incomplete. Run engine setup again. " + str(error)) from error
        if not torch.cuda.is_available():
            raise WorkerError("cuda_unavailable", "CUDA is unavailable. Install a compatible NVIDIA driver before generating.")
        if not torch.cuda.is_bf16_supported():
            raise WorkerError("unsupported_device", "This initial native Klein engine requires an NVIDIA GPU with bfloat16 support.")
        import memory_policy
        policy = memory_policy.device_configuration(torch)
        measured = memory_policy.begin_measurement(policy)
        # The app's shared preset controls placement. cpuOffload remains an
        # accepted legacy field, but cannot bypass the selected Low mode.
        key = (params["modelPath"], params["device"], policy["effectiveMode"], policy["deviceIndex"])
        if self.pipeline is None or self.pipeline_key != key:
            self.reset()
            pipe = Flux2KleinPipeline.from_pretrained(params["modelPath"], torch_dtype=torch.bfloat16,
                                                    local_files_only=True, use_safetensors=True)
            pipe.set_progress_bar_config(disable=True)
            policy = memory_policy.configure_diffusers(pipe, policy)
            if hasattr(pipe, "enable_vae_tiling"):
                pipe.enable_vae_tiling()
            self.pipeline, self.pipeline_key = pipe, key
        else:
            policy = {**policy, "applied": True, "backend": "diffusers", "placement": {
                "low": "sequential-cpu-offload", "balanced": "model-cpu-offload", "high": "cuda"}[policy["effectiveMode"]]}
            policy.pop("reserveVramGb", None)
        self.memory_policy = policy
        progress("memory-policy", 0, 0, memoryPolicy=policy)
        check_cancel(cancel)
        pipe = self.pipeline
        images = []
        try:
            for filename in params["images"]:
                check_cancel(cancel)
                with Image.open(filename) as source:
                    images.append(ImageOps.exif_transpose(source).convert("RGB"))

            def step_callback(_pipeline, step, _timestep, kwargs):
                check_cancel(cancel)
                progress("generating", step + 1, params["steps"])
                return kwargs

            arguments = dict(prompt=params["prompt"], width=params["width"], height=params["height"],
                             num_inference_steps=4, guidance_scale=1.0,
                             generator=torch.Generator(device="cuda").manual_seed(params["seed"]),
                             callback_on_step_end=step_callback)
            if images:
                arguments["image"] = images
            progress("generating", 0, 4)
            with torch.inference_mode():
                result = pipe(**arguments).images[0]
            check_cancel(cancel)
            progress("saving", 4, 4)
            metadata = PngImagePlugin.PngInfo()
            metadata.add_text("mix_studio", json.dumps({"backend": "native", "engine": "klein4", "modelId": MODEL_ID,
                                                       "revision": MODEL_REVISION, "prompt": params["prompt"], "seed": params["seed"]}))
            output = Path(params["outputPath"])
            temporary = None
            committed = False
            try:
                with tempfile.NamedTemporaryFile(prefix=".mix-native-", suffix=".png", dir=str(output.parent), delete=False) as stream:
                    temporary = Path(stream.name)
                    result.save(stream, format="PNG", pnginfo=metadata)
                check_cancel(cancel)
                # Exclusive creation prevents a request from replacing another
                # gallery file or its own source image, including a racing job.
                with output.open("xb") as target, temporary.open("rb") as source:
                    committed = True
                    shutil.copyfileobj(source, target)
                    target.flush()
                    os.fsync(target.fileno())
                return {"path": str(output), "width": result.width, "height": result.height, "seed": params["seed"],
                        **memory_policy.measurement(measured, policy)}
            except Exception:
                if committed:
                    output.unlink(missing_ok=True)
                raise
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
        finally:
            for image in images:
                image.close()

    def download(self, params, cancel, progress):
        if not isinstance(params, dict) or set(params) - {"cacheDir", "modelId", "engine"}:
            raise WorkerError("invalid_params", "Model download accepts cacheDir and the curated model ID only.")
        if params.get("engine", "klein4") != "klein4" or params.get("modelId", MODEL_ID) != MODEL_ID:
            raise WorkerError("unsupported_model", "Only the curated FLUX.2 Klein 4B model can be downloaded.")
        cache = absolute_path(params.get("cacheDir"), "cacheDir")
        cache.mkdir(parents=True, exist_ok=True)
        snapshot = cache / ("models--" + MODEL_ID.replace("/", "--")) / "snapshots" / MODEL_REVISION
        existing_bytes = sum((snapshot / entry["path"]).stat().st_size for entry in MODEL["files"]
                             if (snapshot / entry["path"]).is_file()
                             and (snapshot / entry["path"]).stat().st_size == entry["bytes"])
        if shutil.disk_usage(str(cache)).free < MODEL["downloadBytes"] - existing_bytes + 1024 ** 3:
            raise WorkerError("insufficient_storage", "Model setup needs approximately 17 GB of free storage.")
        check_cancel(cancel)
        try:
            from huggingface_hub import snapshot_download
            from tqdm.auto import tqdm
        except ImportError as error:
            raise WorkerError("dependencies_missing", "Model download requires the native Python environment. Run engine setup first.") from error

        class DownloadProgress(tqdm):
            def __init__(self, *args, **kwargs):
                kwargs["disable"] = False
                kwargs["file"] = sys.stderr
                super().__init__(*args, **kwargs)
            def display(self, *args, **kwargs):
                return None
            def update(self, n=1):
                check_cancel(cancel)
                answer = super().update(n)
                progress("downloading", int(self.n), int(self.total or len(MODEL["files"])))
                return answer

        progress("downloading", 0, len(MODEL["files"]))
        downloaded = snapshot_download(repo_id=MODEL_ID, revision=MODEL_REVISION, cache_dir=str(cache),
                                       allow_patterns=[entry["path"] for entry in MODEL["files"]],
                                       max_workers=2, tqdm_class=DownloadProgress, local_files_only=False)
        check_cancel(cancel)
        model_path = validate_model_path(downloaded, verify_hashes=True, cancel=cancel, progress=progress)
        return {"modelPath": model_path, "modelId": MODEL_ID, "revision": MODEL_REVISION}


def tensor_core_job(params):
    if not isinstance(params, dict):
        return False
    engine = params.get("engine", "klein4")
    return engine in ("krea2", "qwen", "qwen21", "h3", "ltx25", "ltx_faceid", "ltx25_alpha", "wan", "scail", "smart_mask", "depth_preview", "smart_plan", "klein", "eros", "video_upscale", "video_interpolate") \
        or (engine == "upscale" and params.get("method", "neural") == "seedvr2")


class CuratedBackend:
    """Own a single active engine and release its tensors before switching."""
    def __init__(self):
        self.engine = None
        self.current = None

    def select(self, engine):
        if engine != self.engine:
            self.reset()
            if engine == "klein4":
                self.current = InferenceBackend()
            else:
                module_name, class_name = {"krea2": ("krea2_backend", "Krea2Backend"),
                                           "qwen": ("qwen_backend", "QwenBackend"),
                                           "qwen21": ("qwen21_backend", "Qwen21Backend"),
                                           "h3": ("h3_backend", "H3Backend"),
                                           "ltx25": ("ltx25_backend", "LTX25Backend"),
                                           "ltx_faceid": ("faceid_backend", "FaceIDBackend"),
                                           "ltx25_alpha": ("ltx25_alpha_backend", "LTX25AlphaBackend"),
                                           "wan": ("wan_backend", "WanBackend"),
                                           "scail": ("scail_backend", "ScailBackend"),
                                           "smart_mask": ("smart_mask_backend", "SmartMaskBackend"),
                                           "depth_preview": ("depth_guide", "DepthPreviewBackend"),
                                           "smart_plan": ("smart_plan_backend", "SmartPlanBackend"),
                                           "klein": ("klein_backend", "KleinBackend"),
                                           "eros": ("eros_backend", "ErosBackend"),
                                           "video_upscale": ("video_upscale_backend", "VideoUpscaleBackend"),
                                           "video_rtx_upscale": ("video_rtx_backend", "VideoRTXBackend"),
                                           "video_alpha_export": ("video_alpha_export_backend", "VideoAlphaExportBackend"),
                                           "video_composite": ("video_composite_backend", "VideoCompositeBackend"),
                                           "video_interpolate": ("video_interpolate_backend", "VideoInterpolateBackend"),
                                           "upscale": ("upscale_backend", "UpscaleBackend")}[engine]
                self.current = getattr(__import__(module_name), class_name)()
            self.engine = engine
        return self.current

    def prepare(self, action, params):
        if action == "composite-image":
            from PIL import Image
            Image.init()
            return
        # Core flags must be consumed before the first job's allocator reset
        # on every platform, not only Windows' DLL initialization path.
        needs_core = action == "generate" and isinstance(params, dict) and (tensor_core_job(params)
            or (params.get("engine") == "upscale" and params.get("method", "neural") == "neural"))
        if needs_core:
            from inference_core import bootstrap
            bootstrap()
        # On Windows some NumPy/OpenBLAS builds block inside DllMain when
        # first imported by a background thread while the main thread reads
        # stdin. Initialize native DLLs on the main thread; models and GPU
        # work still load lazily in the cancellable job thread.
        if action == "generate" and sys.platform == "win32":
            if isinstance(params, dict) and params.get("engine") == "upscale" and params.get("method") == "lanczos":
                from PIL import Image
                return
            if isinstance(params, dict) and params.get("engine") in ("video_alpha_export", "video_rtx_upscale", "video_composite"):
                import numpy
                import av
                from PIL import Image
                if params["engine"] == "video_rtx_upscale":
                    import torch
                    try:
                        import nvvfx
                    except ImportError:
                        from inference_core import NativeError
                        raise NativeError("rtx_unavailable", "Install the NVIDIA RTX Video runtime in desktop setup.")
                return
            import numpy
            import torch
            engine = params.get("engine", "klein4") if isinstance(params, dict) else "klein4"
            if engine in ("krea2", "qwen", "qwen21", "h3", "ltx25", "ltx_faceid", "ltx25_alpha", "wan", "scail", "smart_mask", "depth_preview", "smart_plan", "klein", "eros", "upscale", "video_upscale", "video_rtx_upscale", "video_alpha_export", "video_interpolate"):
                import comfy.sd
                import comfy.sample
                if engine in ("h3", "ltx25", "ltx_faceid", "ltx25_alpha", "wan", "scail", "smart_mask", "depth_preview", "smart_plan", "klein", "eros", "video_upscale", "video_interpolate"):
                    import av
                if engine == "upscale":
                    import spandrel
            elif engine == "klein4":
                from diffusers import Flux2KleinPipeline

    def generate(self, params, cancel, progress):
        return self.select(params["engine"]).generate(params, cancel, progress)

    def download(self, params, cancel, progress):
        return self.select("klein4").download(params, cancel, progress)

    def reset(self):
        previous = self.current
        self.current = None
        self.engine = None
        if previous is not None:
            previous.reset()


class Worker:
    def __init__(self, output=None, backend=None):
        self.output = output or sys.stdout
        self.backend = backend or CuratedBackend()
        self.output_lock = threading.Lock()
        self.lock = threading.Lock()
        self.active = None
        self.thread = None
        self.stopping = False
        self.inspection_lock = threading.Lock()
        self.inspection_thread = None

    def emit(self, job_id, event, **fields):
        message = {"type": event, **fields}
        if job_id is not None:
            message["id"] = job_id
        with self.output_lock:
            self.output.write(json.dumps(message, ensure_ascii=False, allow_nan=False) + "\n")
            self.output.flush()

    def error(self, job_id, error):
        code, message = public_error(error)
        if not isinstance(error, WorkerError):
            traceback.print_exception(type(error), error, error.__traceback__, file=sys.stderr)
        self.emit(job_id, "error", code=code, message=message)

    def run_job(self, job_id, action, params, cancel):
        result = None
        failure = None
        try:
            import memory_policy
            uses_torch = action == "generate" and isinstance(params, dict) and params.get("engine", "klein4") not in ("klein4", "video_alpha_export", "video_rtx_upscale", "video_composite") \
                and not (params.get("engine") == "upscale" and params.get("method") == "lanczos")
            measured = memory_policy.begin_measurement() if uses_torch else False
            progress = lambda stage, step, total, **metadata: self.emit(job_id, "progress", stage=stage, step=step, totalSteps=total, **metadata)
            if action == "generate":
                if tensor_core_job(params) and memory_policy.describe().get("applied"):
                    progress("memory-policy", 0, 0, memoryPolicy=memory_policy.describe())
                result = self.backend.generate(validate_generation(params), cancel, progress)
                policy = memory_policy.describe()
                if not tensor_core_job(params):
                    policy = {**policy, "applied": False, "backend": "spandrel", "placement": "fixed-tiled-cuda"}
                result = {**memory_policy.measurement(measured, policy), **result}
            elif action == "composite-image":
                from image_composite import validate, compose
                result = compose(validate(params), cancel, progress)
            else:
                result = self.backend.download(params, cancel, progress)
            check_cancel(cancel)
        except Exception as error:
            if action != "composite-image":
                try:
                    self.backend.reset()
                except Exception:
                    print("Native backend cleanup failed; preserving the original job error.", file=sys.stderr)
                    traceback.print_exc(file=sys.stderr)
            if cancel.is_set():
                if action in ("generate", "composite-image") and result is not None:
                    for field in ("path", "previewPath"):
                        if result.get(field):
                            try:
                                Path(result[field]).unlink(missing_ok=True)
                            except Exception:
                                print("Cancelled output cleanup failed for " + field + "; preserving the cancelled result.", file=sys.stderr)
                                traceback.print_exc(file=sys.stderr)
                error = Cancelled()
            failure = error
        finally:
            with self.lock:
                if self.active and self.active[0] == job_id:
                    self.active = None
        # Clear busy before emitting a terminal event. The bridge can enqueue
        # the next job immediately on receiving this line.
        if failure is not None:
            self.error(job_id, failure)
        else:
            self.emit(job_id, "result", **result)

    def inspect_image(self, job_id, params):
        result = failure = None
        try:
            from image_inspection import inspect_image
            result = inspect_image(params)
        except Exception as error:
            failure = error
        finally:
            self.inspection_lock.release()
        if failure is not None:
            self.error(job_id, failure)
        else:
            self.emit(job_id, "result", **result)

    def dispatch(self, command):
        job_id = command.get("id") if isinstance(command, dict) else None
        try:
            if not isinstance(command, dict) or not isinstance(job_id, str) or not job_id or len(job_id) > 256:
                raise WorkerError("invalid_command", "Each command needs a nonempty string id.")
            action = command.get("action")
            params = command.get("params", {})
            if action == "capabilities":
                described = capabilities()
                current = getattr(self.backend, "current", None)
                if getattr(current, "memory_policy", None):
                    described["memoryPolicy"] = dict(current.memory_policy)
                self.emit(job_id, "result", **described)
            elif action == "initialize-performance":
                if params not in ({}, None):
                    raise WorkerError("invalid_params", "Memory policy is configured when the worker starts.")
                with self.lock:
                    if self.stopping or self.active is not None:
                        raise WorkerError("busy", "Wait for the native engine to finish before inspecting GPU memory policy.")
                    import memory_policy
                    self.emit(job_id, "result", memoryPolicy=memory_policy.initialize())
            elif action == "inspect-image":
                if self.stopping:
                    raise WorkerError("shutting_down", "The native engine is shutting down.")
                # Initialize native Pillow DLLs on the input thread on Windows;
                # the bounded decode itself runs separately from GPU control.
                from PIL import Image, ImageOps
                Image.init()
                if not self.inspection_lock.acquire(blocking=False):
                    raise WorkerError("inspection_busy", "Another image inspection is still running. Try again shortly.")
                self.inspection_thread = threading.Thread(target=self.inspect_image, args=(job_id, params), daemon=True)
                self.inspection_thread.start()
            elif action in ("generate", "download-model", "composite-image"):
                with self.lock:
                    if self.stopping:
                        raise WorkerError("shutting_down", "The native engine is shutting down.")
                    if self.active is not None:
                        raise WorkerError("busy", "The native engine is already working on another operation.")
                    prepare = getattr(self.backend, "prepare", None)
                    if prepare:
                        self.emit(job_id, "progress", stage="initializing", step=0, totalSteps=0)
                        prepare(action, params)
                    cancel = threading.Event()
                    self.active = (job_id, cancel)
                    self.thread = threading.Thread(target=self.run_job, args=(job_id, action, params, cancel), daemon=True)
                    self.thread.start()
            elif action == "cancel":
                if not isinstance(params, dict) or not isinstance(params.get("jobId"), str):
                    raise WorkerError("invalid_params", "Cancellation requires params.jobId.")
                with self.lock:
                    found = bool(self.active and self.active[0] == params["jobId"])
                    if found:
                        self.active[1].set()
                self.emit(job_id, "result", cancelled=found, jobId=params["jobId"])
            elif action == "shutdown":
                self.stopping = True
                with self.lock:
                    if self.active:
                        self.active[1].set()
                self.emit(job_id, "result", shutdown=True)
            else:
                raise WorkerError("unsupported_action", "Unknown native engine action.")
        except Exception as error:
            self.error(job_id, error)

    def wait(self, timeout=None):
        thread = self.thread
        if thread is not None:
            thread.join(timeout)

    def serve(self, input_stream):
        self.emit(None, "ready", protocolVersion=1, backend="native", engine="curated")
        while not self.stopping:
            line = input_stream.readline(MAX_COMMAND_BYTES + 1)
            if not line:
                break
            if len(line.encode("utf-8")) > MAX_COMMAND_BYTES:
                self.error(None, WorkerError("invalid_command", "Command exceeds one megabyte."))
                # Resynchronize at the next newline without treating fragments
                # of one oversized command as new commands.
                while line and not line.endswith("\n"):
                    line = input_stream.readline(MAX_COMMAND_BYTES + 1)
                continue
            try:
                command = json.loads(line)
            except (ValueError, UnicodeError):
                self.error(None, WorkerError("invalid_json", "Command is not valid JSON."))
                continue
            self.dispatch(command)
        self.stopping = True
        with self.lock:
            if self.active:
                self.active[1].set()
        # A library call may take time to return after cancellation. The owning
        # desktop process may terminate this worker after its shutdown grace.
        self.wait()
        if self.inspection_thread is not None:
            self.inspection_thread.join()
        self.backend.reset()


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="strict")
    protocol_output = sys.stdout
    # Redirect third-party print() calls as well as their normal logging. The
    # protocol writer retains the original stdout handle and a dedicated lock.
    sys.stdout = sys.stderr
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    Worker(output=protocol_output).serve(sys.stdin)


if __name__ == "__main__":
    main()
