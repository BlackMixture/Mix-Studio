"""Direct MiniMax H3 audio/video inference using the private tensor library.

No graph, node registry, HTTP service, or external ComfyUI installation is used.
The conditioning and Turbo helpers retain their upstream license notices.
"""
import gc
import math
from pathlib import Path
import shutil
import sys
import tempfile
from fractions import Fraction

from lora_guard import apply_lora
from inference_core import vae_output_context, NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png

LIGHTX_8 = "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors"
LIGHTX_4_768P = "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors"
LEGACY_FRAMES = "minimax_h3_turbo_4step_ema_ckpt850.safetensors"


def turbo_defaults(filename, mode):
    """Match the existing application's reviewed H3 Turbo preset rules."""
    name = Path(filename).name.lower()
    steps = 8 if name == LIGHTX_8 else 4 if name == LIGHTX_4_768P or (name == LEGACY_FRAMES and mode == "frames") else 6
    return {"steps": steps, "videoShift": 6 if name == LIGHTX_4_768P else 12,
            "fixedCanvas": (1344, 768) if name == LIGHTX_4_768P else None,
            "kind": "standard" if mode == "reference" or "lightx" in name or "comfy" in name else "larry"}


def capabilities():
    return {"id": "h3", "label": "MiniMax H3", "textToVideo": True, "imageToVideo": True,
            "video": True, "audio": True, "loras": True, "turbo": True, "maxReferenceImages": 9,
            "fps": 24, "maxSeconds": 15, "masks": False, "regions": False}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Video parameters must be an object.")
    allowed = {"engine", "prompt", "width", "height", "frames", "seconds", "seed", "steps", "mode", "models", "modelFiles",
               "firstImagePath", "lastImagePath", "images", "videos", "audios", "turbo", "turboLora", "turboLowVram",
               "loras", "outputPath", "previewPath", "jobId", "refImageSize", "fps", "fourK"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported H3 parameters: " + ", ".join(sorted(set(params) - allowed)))
    if params.get("fps", 24) != 24:
        raise NativeError("invalid_params", "MiniMax H3 generates at 24 fps.")
    if params.get("fourK"):
        raise NativeError("unsupported_feature", "Native H3 4K regeneration is not available yet; upscale the completed video separately.")
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    width = number(params.get("width", 768), "width", 256, 2048, True)
    height = number(params.get("height", 768), "height", 256, 2048, True)
    if width % 32 or height % 32 or width * height > 2048 * 1152:
        raise NativeError("invalid_params", "H3 dimensions must be multiples of 32 and at most 2.36 megapixels.")
    seconds = number(params.get("seconds", 5), "seconds", 0.2, 15)
    frames = number(params.get("frames", round(seconds * 24)), "frames", 5, 362, True)
    frames += (5 - frames) % 17
    mode = params.get("mode", "frames")
    if mode not in ("frames", "reference"):
        raise NativeError("invalid_params", "Choose frames or reference video mode.")
    models = params.get("models", params.get("modelFiles"))
    if not isinstance(models, dict):
        raise NativeError("model_missing", "Select the H3 diffusion model, text encoder, and both VAEs.")
    models = dict(models)
    if "diffusion" not in models:
        models["diffusion"] = models.get("diffusionModel")
    files = {key: absolute_file(models.get(key), key, ".safetensors") for key in ("diffusion", "textEncoder", "videoVae", "audioVae")}
    images = params.get("images", [])
    if not isinstance(images, list) or len(images) > (9 if mode == "reference" else 2):
        raise NativeError("invalid_params", "Frames mode accepts two images; reference mode accepts up to nine.")
    images = [absolute_file(x, "Reference image") for x in images]
    first = params.get("firstImagePath") or (images[0] if mode == "frames" and images else None)
    last = params.get("lastImagePath") or (images[1] if mode == "frames" and len(images) > 1 else None)
    first = absolute_file(first, "First frame") if first else None
    last = absolute_file(last, "Last frame") if last else None
    media = {}
    for kind in ("videos", "audios"):
        entries = params.get(kind, [])
        if not isinstance(entries, list) or len(entries) > 3:
            raise NativeError("invalid_params", "Provide up to three reference " + kind + ".")
        media[kind] = []
        for item in entries:
            item = {"path": item} if isinstance(item, str) else item
            if not isinstance(item, dict) or set(item) - {"path", "trimStart", "trimEnd"}:
                raise NativeError("invalid_params", "References require a file path and optional trim times.")
            start = number(item.get("trimStart", 0), "trimStart", 0, 86400)
            end = number(item.get("trimEnd", start + 15), "trimEnd", 0, 86400)
            if end <= start or end - start > 15:
                raise NativeError("invalid_params", "Reference clips must have a positive duration of at most 15 seconds.")
            media[kind].append({"path": absolute_file(item.get("path"), "Reference media"), "trimStart": start, "trimEnd": end})
    if mode == "frames" and (media["videos"] or media["audios"]):
        raise NativeError("unsupported_feature", "Audio and video references require the Ref2VA model and reference mode.")
    if mode == "reference" and (not images and not media["videos"] and not media["audios"] or len(images) + len(media["videos"]) + len(media["audios"]) > 12):
        raise NativeError("invalid_params", "Reference mode requires one to twelve reference files.")
    adapters = []
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 12:
        raise NativeError("invalid_params", "Provide up to twelve LoRAs.")
    for item in loras:
        if not isinstance(item, dict) or set(item) - {"path", "strength", "on"}:
            raise NativeError("invalid_params", "Each LoRA requires a path and strength.")
        if item.get("on", True) is not False:
            adapters.append({"path": absolute_file(item.get("path"), "LoRA", ".safetensors"), "strength": number(item.get("strength", 1), "LoRA strength", -4, 4)})
    turbo = params.get("turbo", False)
    low_vram = params.get("turboLowVram", False)
    if not isinstance(turbo, bool) or not isinstance(low_vram, bool):
        raise NativeError("invalid_params", "Turbo settings must be booleans.")
    adapter = params.get("turboLora")
    turbo_steps = 6
    if turbo:
        if not isinstance(adapter, dict) or set(adapter) - {"path", "strength", "kind"}:
            raise NativeError("model_missing", "Select a compatible H3 Turbo LoRA.")
        file = absolute_file(adapter.get("path"), "Turbo LoRA", ".safetensors")
        defaults = turbo_defaults(file, mode)
        turbo_steps = defaults["steps"]
        if defaults["fixedCanvas"] and (width, height) != defaults["fixedCanvas"]:
            raise NativeError("invalid_params", "The LightX2V 4-step 768p Turbo adapter requires a 1344 × 768 canvas.")
        kind = adapter.get("kind", defaults["kind"])
        if kind not in ("larry", "standard"):
            raise NativeError("invalid_params", "Unsupported Turbo adapter format.")
        if mode == "reference" and kind != "standard":
            raise NativeError("unsupported_model", "H3 reference mode requires a standard-format reference Turbo LoRA.")
        adapter = {"path": file, "strength": number(adapter.get("strength", 1), "Turbo strength", 0.8, 1.2), "kind": kind}
        if any(x["path"] == file for x in adapters):
            raise NativeError("invalid_params", "Do not apply the Turbo adapter twice.")
    else:
        adapter = None
    return {"engine": "h3", "prompt": prompt.strip(), "width": width, "height": height, "frames": frames, "fps": 24,
            "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True),
            "steps": number(params.get("steps", turbo_steps if turbo else 20), "steps", 1, 100, True), "mode": mode,
            "models": files, "images": images, "firstImagePath": first, "lastImagePath": last, **media,
            "turbo": turbo, "turboLora": adapter, "turboLowVram": low_vram, "loras": adapters,
            "refImageSize": "max" if params.get("refImageSize") == "max" else "match",
            "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params.get("previewPath")) if params.get("previewPath") else None}


def load_image(path):
    import numpy as np
    import torch
    from PIL import Image, ImageOps
    with Image.open(path) as image:
        pixels = np.array(ImageOps.exif_transpose(image).convert("RGB"), dtype=np.float32) / 255
    return torch.from_numpy(pixels).unsqueeze(0)


def load_reference_media(item, cancel, video=False):
    import av
    import numpy as np
    import torch
    frames, audio = [], []
    start, end = item["trimStart"], item["trimEnd"]
    if video:
        with av.open(item["path"]) as container:
            if not container.streams.video:
                raise NativeError("invalid_media", "The reference file has no video stream.")
            next_time = start
            for frame in container.decode(video=0):
                check_cancel(cancel)
                time = float(frame.time or 0)
                if time >= end or len(frames) >= 360:
                    break
                if time + 1e-6 >= next_time:
                    # Bound decoded reference memory before accumulating frames.
                    ratio = min(1.0, math.sqrt((768 * 1344) / (frame.width * frame.height)))
                    resized = frame.reformat(width=max(32, round(frame.width * ratio / 32) * 32),
                                             height=max(32, round(frame.height * ratio / 32) * 32), format="rgb24")
                    pixels = resized.to_ndarray()
                    while next_time <= time + 1e-6 and len(frames) < 360:
                        frames.append(pixels)
                        next_time += 1 / 24
    with av.open(item["path"]) as container:
        if container.streams.audio:
            resampler = av.AudioResampler(format="fltp", layout="stereo", rate=32000)
            for frame in container.decode(audio=0):
                check_cancel(cancel)
                time = float(frame.time or 0)
                if time >= end:
                    break
                for converted in resampler.resample(frame):
                    samples = converted.to_ndarray()
                    offset = max(0, round((start - time) * 32000))
                    limit = min(samples.shape[-1], round((end - time) * 32000))
                    if limit > offset:
                        audio.append(samples[:, offset:limit])
    audio_result = {"waveform": torch.from_numpy(np.concatenate(audio, axis=1)).unsqueeze(0), "sample_rate": 32000} if audio else None
    if video and len(frames) < 5:
        raise NativeError("invalid_media", "Reference video needs at least five frames.")
    if not video and not audio_result:
        raise NativeError("invalid_media", "The reference file has no audio in the selected time range.")
    return (torch.from_numpy(np.stack(frames).astype(np.float32) / 255), audio_result) if video else audio_result


def encode_video(images, waveform, sample_rate, params, cancel):
    import av
    import numpy as np
    from PIL import Image
    target = Path(params["outputPath"])
    temporary = None
    created = False
    try:
        with tempfile.NamedTemporaryFile(prefix=".mix-h3-", suffix=".mp4", dir=target.parent, delete=False) as stream:
            temporary = Path(stream.name)
        pixels = images.detach().float().cpu().clamp(0, 1)
        samples = waveform[0].detach().float().cpu().clamp(-1, 1).numpy()
        samples = np.ascontiguousarray(samples[:, :round(len(pixels) * sample_rate / 24)], dtype=np.float32)
        with av.open(str(temporary), mode="w", format="mp4", options={"movflags": "+faststart"}) as container:
            video_stream = container.add_stream("libx264", rate=24)
            video_stream.width, video_stream.height = int(pixels.shape[2]), int(pixels.shape[1])
            video_stream.pix_fmt = "yuv420p"
            video_stream.options = {"crf": "16", "preset": "medium"}
            audio_stream = container.add_stream("aac", rate=sample_rate)
            audio_stream.layout = "stereo" if samples.shape[0] == 2 else "mono"
            for index, image in enumerate(pixels):
                check_cancel(cancel)
                frame = av.VideoFrame.from_ndarray((image.numpy() * 255).astype(np.uint8), format="rgb24")
                frame.pts, frame.time_base = index, Fraction(1, 24)
                for packet in video_stream.encode(frame):
                    container.mux(packet)
            for packet in video_stream.encode():
                container.mux(packet)
            for offset in range(0, samples.shape[1], 1024):
                check_cancel(cancel)
                frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(samples[:, offset:offset + 1024]), format="fltp", layout=audio_stream.layout.name)
                frame.sample_rate, frame.pts, frame.time_base = sample_rate, offset, Fraction(1, sample_rate)
                for packet in audio_stream.encode(frame):
                    container.mux(packet)
            for packet in audio_stream.encode():
                container.mux(packet)
        check_cancel(cancel)
        with target.open("xb") as output, temporary.open("rb") as source:
            created = True
            shutil.copyfileobj(source, output)
        preview = params.get("previewPath")
        if preview:
            image = Image.fromarray((pixels[0].numpy() * 255).astype(np.uint8))
            save_png(image, preview, {"backend": "native", "engine": params.get("engine", "h3"), "seed": params["seed"], "prompt": params["prompt"]}, cancel)
        return {"path": str(target), "previewPath": preview, "width": int(pixels.shape[2]), "height": int(pixels.shape[1]),
                "frames": len(pixels), "fps": 24, "duration": len(pixels) / 24, "seed": params["seed"], "hasAudio": True}
    except BaseException:
        if created:
            target.unlink(missing_ok=True)
        raise
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


class H3Backend:
    def __init__(self):
        self.loaded = None
        self.key = None

    def reset(self):
        self.loaded, self.key = None, None
        gc.collect()
        management = sys.modules.get("comfy.model_management")
        if management:
            management.unload_all_models()
            management.soft_empty_cache()

    def generate(self, params, cancel, progress):
        bootstrap()
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.samplers
        import comfy.utils
        from h3_conditioning import condition_frames, condition_references, sigma_shift
        check_cancel(cancel)
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "MiniMax H3 requires an NVIDIA CUDA GPU.")
        files = params["models"]
        key = tuple(files[k] for k in ("diffusion", "textEncoder", "videoVae", "audioVae"))
        if key != self.key:
            self.reset()
            progress("loading-diffusion", 0, params["steps"])
            model = comfy.sd.load_diffusion_model(files["diffusion"])
            check_cancel(cancel)
            progress("loading-text-encoder", 0, params["steps"])
            clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.MINIMAX)
            check_cancel(cancel)
            video_vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["videoVae"], safe_load=True))
            audio_vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["audioVae"], safe_load=True))
            self.loaded, self.key = (model, clip, video_vae, audio_vae), key
        model, clip, video_vae, audio_vae = self.loaded
        if params["turbo"]:
            adapter = params["turboLora"]
            if adapter["kind"] == "larry":
                from h3_turbo import apply_turbo
                model = apply_turbo(model, adapter["path"], adapter["strength"], params["turboLowVram"])
            else:
                model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                     comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
            shift = turbo_defaults(adapter["path"], params["mode"])["videoShift"]
            model = sigma_shift(model, shift, 3)
        for adapter in params["loras"]:
            check_cancel(cancel)
            model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                 comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
        with torch.no_grad():
            check_cancel(cancel)
            progress("encoding-prompt", 0, params["steps"])
            if params["mode"] == "reference":
                refs = {"ref_images": {str(i): load_image(x) for i, x in enumerate(params["images"])}, "ref_videos": {}, "ref_video_audios": {},
                        "ref_audios": {str(i): load_reference_media(x, cancel) for i, x in enumerate(params["audios"])}}
                for i, item in enumerate(params["videos"]):
                    frames, soundtrack = load_reference_media(item, cancel, video=True)
                    refs["ref_videos"]["ref_video_" + str(i)] = frames
                    if soundtrack:
                        refs["ref_video_audios"]["ref_video_audio_" + str(i)] = soundtrack
                positive, latent = condition_references(clip, params["prompt"], params["width"], params["height"], params["frames"],
                                                       params["refImageSize"], video_vae, audio_vae, **refs)
            else:
                first = load_image(params["firstImagePath"]) if params["firstImagePath"] else None
                last = load_image(params["lastImagePath"]) if params["lastImagePath"] else None
                positive, latent = condition_frames(clip, video_vae, params["prompt"], params["width"], params["height"], params["frames"], first, last)
            check_cancel(cancel)
            noise = comfy.sample.prepare_noise(latent["samples"], params["seed"])
            sigmas = comfy.samplers.calculate_sigmas(model.get_model_object("model_sampling"), "simple", params["steps"])
            sampler = comfy.samplers.sampler_object("euler" if params["turbo"] else "res_multistep")

            def callback(step, _x0, _x, total):
                check_cancel(cancel)
                progress("generating", step + 1, total)

            progress("generating", 0, params["steps"])
            samples = comfy.sample.sample_custom(model, noise, 1, sampler, sigmas, positive, [], latent["samples"], callback=callback,
                                                 disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("decoding-video", params["steps"], params["steps"])
            video_latent, audio_latent = samples.unbind()
            with vae_output_context(video_vae):
                images = video_vae.decode(video_latent)
            if images.ndim == 5:
                images = images.reshape(-1, *images.shape[-3:])
            check_cancel(cancel)
            progress("decoding-audio", params["steps"], params["steps"])
            waveform = audio_vae.decode(audio_latent).movedim(-1, 1)
            waveform /= (torch.std(waveform, dim=[1, 2], keepdim=True) * 5).clamp(min=1)
            sample_rate = int(getattr(audio_vae, "audio_sample_rate_output", getattr(audio_vae, "audio_sample_rate", 32000)))
            progress("saving", params["steps"], params["steps"])
            return encode_video(images, waveform, sample_rate, params, cancel)
