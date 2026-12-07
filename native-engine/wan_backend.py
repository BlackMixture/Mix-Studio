"""Direct Wan 2.2 A14B dual-expert inference using private tensor modules.

Image conditioning and sampler handoff follow ComfyUI d80736d2aa63d318bbe60417e75dd1d49d532eaf,
GPL-3.0-or-later, and this product's buildAnimateWan. No node graph, registry,
server, or separately installed application is imported.
"""
from fractions import Fraction
from pathlib import Path
import shutil
import tempfile

from lora_guard import apply_lora
from inference_core import vae_output_context, NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png
from krea2_backend import Krea2Backend

NEGATIVE = "色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走"
MODEL_KEYS = ("high", "low", "textEncoder", "vae")


def capabilities():
    return {"id": "wan", "label": "Wan 2.2", "textToVideo": True, "imageToVideo": True,
            "video": True, "audio": False, "loras": True, "maxReferenceImages": 1,
            "fps": 16, "maxSeconds": 20, "qualityModes": ["fast", "quality"], "twoStage": True,
            "masks": False, "regions": False}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Video parameters must be an object.")
    allowed = {"engine", "mode", "quality", "prompt", "negativePrompt", "width", "height", "frames", "seconds", "fps",
               "seed", "steps", "cfg", "models", "highLora", "lowLora", "loras", "images", "outputPath", "previewPath", "jobId"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported Wan parameters: " + ", ".join(sorted(set(params) - allowed)))
    prompt, negative = params.get("prompt"), params.get("negativePrompt", "")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    if not isinstance(negative, str) or len(negative) > 16000:
        raise NativeError("invalid_params", "The negative prompt must contain at most 16000 characters.")
    mode, quality = params.get("mode", "i2v"), params.get("quality", "fast")
    if mode not in ("i2v", "t2v") or quality not in ("fast", "quality"):
        raise NativeError("invalid_params", "Choose image-to-video or text-to-video and the Fast or Quality preset.")
    steps, cfg = (4, 1) if quality == "fast" else (20, 3.5)
    if number(params.get("steps", steps), "steps", 1, 100, True) != steps or number(params.get("cfg", cfg), "cfg", 0, 20) != cfg:
        raise NativeError("invalid_params", "Wan %s uses %s steps with CFG %s." % (quality, steps, cfg))
    if params.get("fps", 16) != 16:
        raise NativeError("invalid_params", "Wan 2.2 generates at 16 fps.")
    width = number(params.get("width", 832), "width", 256, 2048, True)
    height = number(params.get("height", 480), "height", 256, 2048, True)
    if width % 16 or height % 16 or width * height > 2048 * 1152:
        raise NativeError("invalid_params", "Wan dimensions must be multiples of 16 and at most 2.36 megapixels.")
    seconds = number(params.get("seconds", 5), "seconds", 0.25, 20)
    frames = number(params.get("frames", round(seconds * 16 / 4) * 4 + 1), "frames", 5, 321, True)
    if (frames - 1) % 4:
        raise NativeError("invalid_params", "Wan frame counts must follow 4n + 1.")
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) != (1 if mode == "i2v" else 0):
        raise NativeError("invalid_params", "Image-to-video needs one image; text-to-video uses no image.")
    images = [absolute_file(value, "Source image") for value in images]
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != set(MODEL_KEYS):
        raise NativeError("model_missing", "Select both matching Wan experts, the UMT5 encoder and Wan VAE.")
    files = {key: absolute_file(models[key], key, ".safetensors") for key in MODEL_KEYS}
    if files["high"] == files["low"]:
        raise NativeError("invalid_params", "Wan requires separate high-noise and low-noise experts.")
    def adapter(value):
        if not isinstance(value, dict) or set(value) - {"path", "strength"}:
            raise NativeError("invalid_params", "Each Wan LoRA requires a local path and strength.")
        return {"path": absolute_file(value.get("path"), "LoRA", ".safetensors"),
                "strength": number(value.get("strength", 1), "LoRA strength", -2, 2)}
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 8:
        raise NativeError("invalid_params", "Choose up to eight ordinary Wan LoRAs.")
    loras = [adapter(value) for value in loras]
    high = low = None
    if quality == "fast":
        if not params.get("highLora") or not params.get("lowLora"):
            raise NativeError("model_missing", "Wan Fast needs both matching high-noise and low-noise acceleration LoRAs.")
        high, low = adapter(params["highLora"]), adapter(params["lowLora"])
        if high["strength"] != 1 or low["strength"] != 1:
            raise NativeError("invalid_params", "Wan Fast uses both acceleration LoRAs at strength 1.")
    elif params.get("highLora") or params.get("lowLora"):
        raise NativeError("invalid_params", "The Wan Quality preset does not use acceleration LoRAs.")
    paths = [entry["path"] for entry in loras] + ([high["path"], low["path"]] if high else [])
    if len(set(paths)) != len(paths):
        raise NativeError("invalid_params", "A Wan LoRA is selected twice.")
    return {"engine": "wan", "mode": mode, "quality": quality, "prompt": prompt.strip(), "negativePrompt": negative,
            "width": width, "height": height, "frames": frames, "fps": 16, "steps": steps, "cfg": cfg,
            "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True), "models": files, "images": images,
            "highLora": high, "lowLora": low, "loras": loras, "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params["previewPath"]) if params.get("previewPath") else None}


def patch_sampling(model, sampling):
    patched = model.clone()
    class WanSampling(sampling.ModelSamplingDiscreteFlow, sampling.CONST):
        pass
    original = patched.get_model_object("model_sampling")
    schedule = WanSampling(model.model.model_config)
    schedule.set_parameters(shift=5, multiplier=1000)
    if hasattr(original, "noise_scale"):
        schedule.set_noise_scale(original.noise_scale)
    patched.add_object_patch("model_sampling", schedule)
    return patched


def condition_image(positive, negative, vae, image, latent, params, torch):
    if image is None:
        return positive, negative
    # Wan's conditioning video intentionally pads unseen future frames at0.5.
    # This is separate from masked image-edit encoding, which never erases source pixels.
    video = torch.full((params["frames"], params["height"], params["width"], 3), 0.5, device=image.device, dtype=image.dtype)
    video[:1] = image
    encoded = vae.encode(video)
    mask = torch.ones((1, 1, latent.shape[2], encoded.shape[-2], encoded.shape[-1]), device=image.device, dtype=image.dtype)
    mask[:, :, :1] = 0
    def attach(conditioning):
        return [[tensor, {**metadata, "concat_latent_image": encoded, "concat_mask": mask}] for tensor, metadata in conditioning]
    return attach(positive), attach(negative)


def encode_video(images, params, cancel):
    import av
    import numpy as np
    from PIL import Image
    target, temporary, created = Path(params["outputPath"]), None, False
    preview_created = False
    try:
        with tempfile.NamedTemporaryFile(prefix=".mix-wan-", suffix=".mp4", dir=target.parent, delete=False) as stream:
            temporary = Path(stream.name)
        pixels = images.detach().float().cpu().clamp(0, 1)
        with av.open(str(temporary), "w", format="mp4", options={"movflags": "+faststart"}) as container:
            video = container.add_stream("libx264", rate=16)
            video.width, video.height = int(pixels.shape[2]), int(pixels.shape[1])
            video.pix_fmt, video.options = "yuv420p", {"crf": "16", "preset": "medium"}
            for index, image in enumerate(pixels):
                check_cancel(cancel)
                frame = av.VideoFrame.from_ndarray((image.numpy() * 255).astype(np.uint8), format="rgb24")
                frame.pts, frame.time_base = index, Fraction(1, 16)
                for packet in video.encode(frame):
                    container.mux(packet)
            for packet in video.encode():
                container.mux(packet)
        check_cancel(cancel)
        with target.open("xb") as output, temporary.open("rb") as source:
            created = True
            shutil.copyfileobj(source, output)
        if params["previewPath"]:
            with Image.fromarray((pixels[0].numpy() * 255).astype(np.uint8)) as image:
                save_png(image, params["previewPath"], {"backend": "native", "engine": "wan", "seed": params["seed"], "prompt": params["prompt"]}, cancel)
            preview_created = True
        check_cancel(cancel)
        return {"path": str(target), "previewPath": params["previewPath"], "width": int(pixels.shape[2]),
                "height": int(pixels.shape[1]), "frames": len(pixels), "fps": 16, "duration": len(pixels) / 16,
                "seed": params["seed"], "hasAudio": False, "engine": "wan"}
    except BaseException:
        if created:
            target.unlink(missing_ok=True)
        if preview_created:
            Path(params["previewPath"]).unlink(missing_ok=True)
        raise
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


class WanBackend(Krea2Backend):
    def generate(self, params, cancel, progress):
        check_cancel(cancel)
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.model_sampling
        import comfy.model_management as management
        import comfy.utils
        from PIL import Image, ImageOps
        from image_edit import read_rgb
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "Wan generation requires an NVIDIA CUDA GPU.")
        files = params["models"]
        key = tuple(files[name] for name in MODEL_KEYS)
        if key != self.key:
            self.reset()
            progress("loading-high-noise-model", 0, params["steps"])
            high = comfy.sd.load_diffusion_model(files["high"])
            check_cancel(cancel)
            progress("loading-low-noise-model", 0, params["steps"])
            low = comfy.sd.load_diffusion_model(files["low"])
            check_cancel(cancel)
            progress("loading-text-encoder", 0, params["steps"])
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.WAN)
            vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
            self.loaded, self.key = (high, low, clip, vae), key
        high, low, clip, vae = self.loaded
        expected_channels = 36 if params["mode"] == "i2v" else 16
        for model in (high, low):
            if model.model.diffusion_model.patch_embedding.weight.shape[1] != expected_channels:
                raise NativeError("unsupported_model", "Select both matching Wan 2.2 A14B %s experts." % params["mode"].upper())
        def patch_loras(model, acceleration):
            for adapter in ([acceleration] if acceleration else []) + params["loras"]:
                check_cancel(cancel)
                if adapter["strength"]:
                    model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                         comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
            return patch_sampling(model, comfy.model_sampling)
        high = patch_loras(high, params["highLora"])
        low = patch_loras(low, params["lowLora"])
        with torch.no_grad():
            progress("encoding-prompt", 0, params["steps"])
            positive = clip.encode_from_tokens_scheduled(clip.tokenize(params["prompt"]), show_pbar=False)
            negative = clip.encode_from_tokens_scheduled(clip.tokenize(NEGATIVE + (", " + params["negativePrompt"] if params["negativePrompt"] else "")), show_pbar=False)
            check_cancel(cancel)
            latent = torch.zeros((1, 16, (params["frames"] - 1) // 4 + 1, params["height"] // 8, params["width"] // 8), device=management.intermediate_device())
            image = None
            if params["images"]:
                with read_rgb(params["images"][0]) as original:
                    with ImageOps.fit(original, (params["width"], params["height"]), method=Image.Resampling.BILINEAR) as source:
                        image = torch.from_numpy(np.array(source).astype(np.float32) / 255).unsqueeze(0)
                progress("encoding-image", 0, params["steps"])
            positive, negative = condition_image(positive, negative, vae, image, latent, params, torch)
            check_cancel(cancel)
            split = params["steps"] // 2
            def callback(stage):
                def report(step, _x0, _x, total):
                    check_cancel(cancel); progress(stage, step + 1, total)
                return report
            progress("generating-high", 0, split)
            samples = comfy.sample.sample(high, comfy.sample.prepare_noise(latent, params["seed"]), params["steps"], params["cfg"],
                "euler", "simple", positive, negative, latent, start_step=0, last_step=split, force_full_denoise=False,
                callback=callback("generating-high"), disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("switching-model", 0, split)
            progress("generating-low", 0, split)
            samples = comfy.sample.sample(low, comfy.sample.prepare_empty_noise(samples), params["steps"], params["cfg"],
                "euler", "simple", positive, negative, samples, disable_noise=True, start_step=split,
                last_step=params["steps"], force_full_denoise=True, callback=callback("generating-low"), disable_pbar=True, seed=0)
            check_cancel(cancel)
            progress("decoding", params["steps"], params["steps"])
            with vae_output_context(vae):
                images = vae.decode(samples)
            if images.ndim == 5:
                images = images.reshape(-1, *images.shape[-3:])
            check_cancel(cancel)
            progress("saving", params["steps"], params["steps"])
            return encode_video(images, params, cancel)
