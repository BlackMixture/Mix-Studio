"""Text generation with the selected Krea 2 text encoder. No image is generated.

Two modes share the encoder: "plan" writes a Smart mode production plan as JSON, and "text"
answers a short prompt-writing request (revise a prompt, describe an image, write a motion prompt).
"""
import re
import time
from pathlib import Path

from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file

MAX_INSTRUCTION = 60000
MAX_REQUEST = 60000
# The answer is started for the model. Without this the small encoder sometimes repeats the
# JSON schema from its instructions instead of writing a plan.
PLAN_PREFILL = '{\n  "schemaVersion": 1,\n  "title": "'


def capabilities():
    return {"id": "smart_plan", "label": "Smart planner", "textToImage": False, "imageEdit": False,
            "loras": False, "masks": False, "regions": False, "video": False, "text": True}


def validate(params):
    allowed = {"engine", "models", "instruction", "request", "maxTokens", "seed", "outputPath", "jobId", "images", "mode"}
    if not isinstance(params, dict) or set(params) - allowed or params.get("engine") != "smart_plan":
        raise NativeError("invalid_params", "Smart planning accepts an instruction, a request and a text encoder.")
    mode = params.get("mode", "plan")
    if mode not in ("plan", "text"):
        raise NativeError("invalid_params", "Choose plan or text generation.")
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) > (8 if mode == "text" else 2):
        raise NativeError("invalid_params", "Too many reference images for this request.")
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != {"textEncoder"}:
        raise NativeError("invalid_params", "Smart planning needs the Krea 2 text encoder.")
    instruction, request = params.get("instruction"), params.get("request")
    if not isinstance(instruction, str) or not instruction.strip() or len(instruction) > MAX_INSTRUCTION \
            or not isinstance(request, str) or not request.strip() or len(request) > MAX_REQUEST:
        raise NativeError("invalid_params", "Smart planning needs a planning instruction and a creator brief.")
    if "<|im_start|>" in instruction + request or "<|im_end|>" in instruction + request:
        raise NativeError("invalid_params", "The brief contains reserved model tokens.")
    seed = params.get("seed", 0)
    if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0 or seed > 2 ** 31 - 1:
        raise NativeError("invalid_params", "seed must be a non-negative integer.")
    return {"engine": "smart_plan", "models": {"textEncoder": absolute_file(models["textEncoder"], "Text encoder", ".safetensors")},
            "instruction": instruction, "request": request, "mode": mode,
            "images": [absolute_file(value, "Reference image") for value in images],
            "maxTokens": number(params.get("maxTokens", 8192), "maxTokens", 256, 8192, True),
            "seed": seed, "outputPath": output_file(params.get("outputPath"), ".txt")}


def plan_text(text):
    if not isinstance(text, str):
        return None
    # The decoder can echo a role boundary before the answer, with or without the role name.
    text = re.sub(r"\A(?:<\|im_start\|>(?:assistant)?\s*)+", "", text.strip())
    if "</think>" in text:
        text = text.rsplit("</think>", 1)[1]
    text = re.sub(r"\A(?:<\|im_start\|>(?:assistant)?\s*)+", "", text.strip())
    text = re.sub(r"(?:\s*(?:<\|im_end\|>|<\|endoftext\|>|<eos>|<\|end_of_turn\|>))+\s*$", "", text).strip()
    return text if text and len(text) <= 400000 else None


def reference_image(paths):
    """One image for the vision encoder: a single reference, or several side by side.

    The planning instruction describes two references as the left and right panels of one
    composite separated by a narrow black divider, so that is exactly what is built here.
    """
    import numpy as np
    import torch
    from PIL import Image
    from image_edit import read_rgb
    panels = []
    try:
        for filename in paths:
            image = read_rgb(filename)
            image.thumbnail((768, 768) if len(paths) <= 2 else (448, 448), Image.Resampling.LANCZOS)
            panels.append(image)
        if len(panels) == 1:
            canvas = panels[0].copy()
        else:
            height = min(panel.height for panel in panels)
            scaled = [panel.resize((max(1, round(panel.width * height / panel.height)), height), Image.Resampling.LANCZOS) for panel in panels]
            canvas = Image.new("RGB", (sum(panel.width for panel in scaled) + 16 * (len(scaled) - 1), height), (0, 0, 0))
            offset = 0
            for panel in scaled:
                canvas.paste(panel, (offset, 0))
                offset += panel.width + 16
            for panel in scaled:
                panel.close()
        try:
            return torch.from_numpy(np.array(canvas).astype(np.float32) / 255.0).unsqueeze(0)
        finally:
            canvas.close()
    finally:
        for panel in panels:
            panel.close()


class SmartPlanBackend:
    def __init__(self):
        self.key = None
        self.clip = None

    def reset(self):
        self.key = None
        self.clip = None
        try:
            import comfy.model_management
            comfy.model_management.unload_all_models()
            comfy.model_management.soft_empty_cache()
        except Exception:
            pass

    def generate(self, params, cancel, progress):
        bootstrap()
        import torch
        import comfy.sd
        import comfy.utils
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "Smart planning requires an NVIDIA CUDA GPU.")
        encoder = params["models"]["textEncoder"]
        budget = params["maxTokens"]
        if encoder != self.key:
            self.reset()
            progress("loading-text-encoder", 0, budget)
            self.clip = comfy.sd.load_clip([encoder], clip_type=comfy.sd.CLIPType.KREA2)
            self.key = encoder
        clip = self.clip
        if not callable(getattr(clip, "generate", None)):
            raise NativeError("planner_unavailable", "This text encoder cannot write Smart plans. Select the full Krea 2 text encoder.")
        previous_hook = comfy.utils.PROGRESS_BAR_HOOK
        last_progress = None

        def hook(value, total, _preview=None, **_kwargs):
            nonlocal last_progress
            check_cancel(cancel)
            now = time.monotonic()
            if last_progress is None or now - last_progress >= 0.5 or value == total:
                progress("planning", value, total)
                last_progress = now

        comfy.utils.PROGRESS_BAR_HOOK = hook
        try:
            progress("planning", 0, budget)
            vision = reference_image(params["images"]) if params["images"] else None
            formatted = ("<|im_start|>system\n" + params["instruction"] + "<|im_end|>\n<|im_start|>user\n"
                         + ("<|vision_start|><|image_pad|><|vision_end|>" if vision is not None else "") + params["request"]
                         + "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n" + (PLAN_PREFILL if params["mode"] == "plan" else ""))
            with torch.no_grad():
                tokens = clip.tokenize(formatted, skip_template=True, min_length=1, thinking=False,
                                       **({"images": [vision]} if vision is not None else {}))
                generated = clip.generate(tokens, do_sample=True, max_length=budget, temperature=0.6,
                                          top_k=64, top_p=0.95, min_p=0.05, repetition_penalty=1.05, presence_penalty=0.0,
                                          seed=params["seed"], mtp=False)
                check_cancel(cancel)
                text = plan_text(clip.decode(generated, skip_special_tokens=False))
                if text and params["mode"] == "plan" and not text.lstrip().startswith("{"):
                    text = PLAN_PREFILL + text
        except NativeError:
            raise
        except Exception as error:
            check_cancel(cancel)
            raise NativeError("planner_failed", "The text encoder could not write this Smart plan. Try again with a shorter brief.") from error
        finally:
            comfy.utils.PROGRESS_BAR_HOOK = previous_hook
        if not text:
            raise NativeError("planner_incomplete", "Smart planning did not return a plan. Try again.")
        check_cancel(cancel)
        Path(params["outputPath"]).write_text(text, encoding="utf-8")
        # The worker protocol reports a canvas for every result; a plan has none.
        return {"path": params["outputPath"], "engine": "smart_plan", "seed": params["seed"], "width": 1, "height": 1,
                "characters": len(text)}