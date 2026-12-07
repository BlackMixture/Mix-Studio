"""Direct SCAIL 2 animation, using only the private pinned tensor runtime.

SAM tracking and mask/latent conditioning are adapted from ComfyUI revision
d80736d2aa63d318bbe60417e75dd1d49d532eaf (GPL-3.0-or-later), nodes_sam3.py
and nodes_scail.py. No node classes, graph registry or application are imported.
"""
from fractions import Fraction
from pathlib import Path
import gc
import math
import shutil
import tempfile

from lora_guard import apply_lora
from inference_core import vae_output_context, NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png
from krea2_backend import Krea2Backend
from wan_backend import patch_sampling

MODEL_KEYS = ("diffusion", "textEncoder", "vae", "sam", "clipVision")
DEFAULT_PROMPT = "The subject follows the motion and performance in the driving video."
NEGATIVE = "worst quality, blurry, jittery, distorted, deformed, extra limbs, fused fingers, static, low quality, watermark, text"
# These exact colors and their order are part of SCAIL 2's trained conditioning.
PALETTE = ((0., 0., 1.), (1., 0., 0.), (0., 1., 0.), (1., 0., 1.), (0., 1., 1.), (1., 1., 0.))


def capabilities():
    return {"id": "scail", "label": "SCAIL 2", "video": True, "imageToVideo": True,
            "textToVideo": False, "drivingVideo": True, "audio": True, "loras": True,
            "maxReferenceImages": 1, "modes": ["direct"], "maxFrames": 241,
            "frameRates": [16, 24], "masks": False, "regions": False}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "SCAIL parameters must be an object.")
    allowed = {"engine", "scailMode", "prompt", "negativePrompt", "width", "height", "frames", "fps",
               "steps", "cfg", "shift", "seed", "driveStartSeconds", "driveAudio", "images", "videoPath",
               "loras", "models", "lightxLora", "outputPath", "previewPath", "jobId"}
    if set(params) - allowed:
        raise NativeError("unsupported_params", "Unsupported SCAIL parameters: " + ", ".join(sorted(set(params) - allowed)))
    if params.get("scailMode", "direct") != "direct":
        raise NativeError("unsupported_feature", "Native SCAIL currently supports Direct mode. Chunked and Infinity are unavailable.")
    prompt, negative = params.get("prompt", ""), params.get("negativePrompt", "")
    if not isinstance(prompt, str) or len(prompt) > 16000 or not isinstance(negative, str) or len(negative) > 16000:
        raise NativeError("invalid_params", "Prompts must contain at most 16000 characters.")
    width = number(params.get("width", 768), "width", 256, 2048, True)
    height = number(params.get("height", 768), "height", 256, 2048, True)
    if width % 32 or height % 32 or width * height > 1048576:
        raise NativeError("invalid_params", "SCAIL dimensions must be multiples of 32 and at most one megapixel.")
    frames = number(params.get("frames", 81), "frames", 5, 241, True)
    if (frames - 1) % 4:
        raise NativeError("invalid_params", "SCAIL frame counts must follow 4n + 1.")
    fps = number(params.get("fps", 16), "fps", 16, 24, True)
    if fps not in (16, 24):
        raise NativeError("invalid_params", "SCAIL supports 16 or 24 fps.")
    for key, value in (("steps", 6), ("cfg", 1), ("shift", 5)):
        if number(params.get(key, value), key, 0, 100) != value:
            raise NativeError("invalid_params", "SCAIL Direct uses 6 steps, CFG 1 and shift 5.")
    if not isinstance(params.get("driveAudio", False), bool):
        raise NativeError("invalid_params", "driveAudio must be a boolean.")
    images = params.get("images")
    if not isinstance(images, list) or len(images) != 1:
        raise NativeError("invalid_params", "SCAIL needs one reference image and one driving video.")
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != set(MODEL_KEYS):
        raise NativeError("model_missing", "Select SCAIL 2, UMT5, Wan VAE, SAM 3.1 Multiplex and CLIP Vision H models.")
    def adapter(value):
        if not isinstance(value, dict) or set(value) - {"path", "strength"}:
            raise NativeError("invalid_params", "A SCAIL LoRA needs a local path and strength.")
        return {"path": absolute_file(value.get("path"), "LoRA", ".safetensors"),
                "strength": number(value.get("strength", 1), "LoRA strength", -2, 2)}
    acceleration = adapter(params.get("lightxLora"))
    if acceleration["strength"] != 1:
        raise NativeError("invalid_params", "SCAIL uses its Wan 2.1 LightX acceleration LoRA at strength 1.")
    loras = params.get("loras", [])
    if not isinstance(loras, list) or len(loras) > 8:
        raise NativeError("invalid_params", "Choose up to eight ordinary LoRAs.")
    loras = [adapter(item) for item in loras]
    paths = [acceleration["path"]] + [item["path"] for item in loras]
    if len(paths) != len(set(paths)):
        raise NativeError("invalid_params", "A SCAIL LoRA is selected twice.")
    return {"engine": "scail", "scailMode": "direct", "prompt": prompt.strip() or DEFAULT_PROMPT,
            "negativePrompt": negative, "width": width, "height": height, "frames": frames, "fps": fps,
            "steps": 6, "cfg": 1, "seed": number(params.get("seed", 0), "seed", 0, 2 ** 53 - 1, True),
            "driveStartSeconds": number(params.get("driveStartSeconds", 0), "driveStartSeconds", 0, 3600),
            "driveAudio": params.get("driveAudio", False), "images": [absolute_file(images[0], "Reference image")],
            "videoPath": absolute_file(params.get("videoPath"), "Driving video"),
            "models": {key: absolute_file(models[key], key, ".safetensors") for key in MODEL_KEYS},
            "lightxLora": acceleration, "loras": loras, "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params.get("previewPath"))}


def decode_drive(params, cancel, progress):
    """Resample decoded timestamps, keeping only the requested uint8 frame window."""
    import av
    import numpy as np
    from PIL import Image, ImageOps
    from ltx25_alpha_backend import _frame_image
    count, fps = params["frames"], params["fps"]
    start = params["driveStartSeconds"]
    frames, previous, previous_time, source_origin = [], None, None, 0.
    try:
        with av.open(params["videoPath"]) as container:
            stream = next(iter(container.streams.video), None)
            if stream is None:
                raise NativeError("invalid_video", "The driving file contains no video stream.")
            source_origin = float((stream.start_time or 0) * stream.time_base)
            rate = float(stream.average_rate or fps)
            if not math.isfinite(rate) or not 1 <= rate <= 240:
                raise NativeError("invalid_video", "The driving video has an unsupported frame rate.")
            if start:
                container.seek(max(0, int((source_origin + start) / stream.time_base)), stream=stream, backward=True)
            decoded = 0
            for frame in container.decode(stream):
                check_cancel(cancel)
                decoded += 1
                if decoded > 240 * (count / fps + 15):
                    raise NativeError("invalid_video", "The driving video could not be decoded within the selected window.")
                if frame.pts is None or frame.time_base is None:
                    raise NativeError("invalid_video", "The driving video is missing frame timestamps.")
                timestamp = float(frame.pts * frame.time_base) - source_origin
                if previous_time is not None and timestamp < previous_time - 1e-6:
                    raise NativeError("invalid_video", "The driving video has nonmonotonic timestamps.")
                if frame.width * frame.height > 16 * 1024 * 1024:
                    raise NativeError("invalid_video", "Resize the driving video to at most 16 megapixels first.")
                angle = float(getattr(frame, "rotation", 0) or 0)
                if not math.isfinite(angle) or angle % 90:
                    raise NativeError("invalid_video", "The driving video has an unsupported rotation.")
                with _frame_image(frame, int(angle)) as decoded_image:
                    with ImageOps.fit(decoded_image, (params["width"], params["height"]), method=Image.Resampling.LANCZOS) as resized:
                        current = np.asarray(resized).copy()
                target = start + len(frames) / fps
                while len(frames) < count and timestamp + 1e-7 >= target:
                    if previous is None and timestamp - target > max(1 / rate, 1 / fps):
                        raise NativeError("invalid_video", "The selected driving-video start is unavailable.")
                    chosen = previous if previous is not None and target - previous_time <= timestamp - target else current
                    frames.append(chosen)
                    progress("inspecting-video", len(frames), count)
                    target = start + len(frames) / fps
                previous, previous_time = current, timestamp
                if len(frames) == count:
                    break
            # The last decoded frame covers its normal display interval, but a
            # longer requested performance is never invented by looping/freezing.
            while previous is not None and len(frames) < count and start + len(frames) / fps < previous_time + 1 / rate - 1e-7:
                frames.append(previous)
            if len(frames) != count:
                raise NativeError("drive_too_short", "The driving video is shorter than the selected start and duration. Shorten the clip or choose an earlier start.")
        check_cancel(cancel)
        pixels = np.stack(frames)
        audio = decode_audio(params, source_origin, cancel) if params["driveAudio"] else None
        return pixels, audio
    except NativeError:
        raise
    except (OSError, ValueError, EOFError) as error:
        raise NativeError("invalid_video", "The driving video could not be decoded.") from error


def decode_audio(params, video_origin, cancel):
    import av
    import numpy as np
    rate = 48000
    duration = params["frames"] / params["fps"]
    start = video_origin + params["driveStartSeconds"]
    samples = round(duration * rate)
    waveform = np.zeros((2, samples), dtype=np.float32)
    present = False
    with av.open(params["videoPath"]) as container:
        stream = next(iter(container.streams.audio), None)
        if stream is None:
            return None
        if start > 0:
            container.seek(max(0, int(start / stream.time_base)), stream=stream, backward=True)
        resampler = av.AudioResampler(format="fltp", layout="stereo", rate=rate)
        def append(converted):
            nonlocal present
            for frame in converted:
                check_cancel(cancel)
                if frame.pts is None or frame.time_base is None:
                    raise NativeError("invalid_audio", "The driving audio is missing timestamps.")
                offset = round((float(frame.pts * frame.time_base) - start) * rate)
                data = frame.to_ndarray()
                left, right = max(0, offset), min(samples, offset + data.shape[-1])
                if right > left:
                    waveform[:, left:right] = data[:, left - offset:right - offset]
                    present = True
        for frame in container.decode(stream):
            check_cancel(cancel)
            if frame.pts is not None and float(frame.pts * frame.time_base) > start + duration + .1:
                break
            append(resampler.resample(frame))
        append(resampler.resample(None))
    return waveform if present else None


class Uint8Frames:
    """SAM's pinned tracker slices one frame at a time; avoid a full float copy."""
    def __init__(self, pixels):
        import torch
        self.pixels = pixels
        self.shape = (len(pixels), 3, pixels.shape[1], pixels.shape[2])
        self.device, self.dtype = torch.device("cpu"), torch.float32

    def __getitem__(self, index):
        import torch
        return torch.from_numpy(self.pixels[index]).movedim(-1, -3).float().div_(255)


def track(pixels, model, clip, cancel, progress, stage):
    import torch
    import comfy.model_management as management
    config = model.model.model_config.unet_config
    detector = model.model.diffusion_model
    if config.get("image_model") != "SAM31" or not callable(getattr(getattr(detector, "tracker", None), "track_video_with_detection", None)):
        raise NativeError("unsupported_model", "SCAIL requires the SAM 3.1 Multiplex checkpoint; ordinary SAM 3 or SAM 3.1 cannot track this motion.")
    check_cancel(cancel)
    conditioning = clip.encode_from_tokens_scheduled(clip.tokenize("human"), show_pbar=False)
    management.load_model_gpu(model)
    device, dtype = management.get_torch_device(), model.model.get_dtype()
    embedding, metadata = conditioning[0]
    embedding = embedding.to(device=device, dtype=dtype)
    mask = metadata.get("attention_mask")
    mask = mask.to(device) if mask is not None else torch.ones(embedding.shape[:2], dtype=torch.int64, device=device)
    class Progress:
        value = 0
        def update(self, amount):
            check_cancel(cancel)
            self.value += amount
            progress(stage, min(self.value, len(pixels)), len(pixels))
    progress(stage, 0, len(pixels))
    result = detector.forward_video(images=Uint8Frames(pixels), initial_masks=None, pbar=Progress(),
                                   text_prompts=[(embedding, mask)], new_det_thresh=.5, max_objects=4,
                                   detect_interval=1, target_device=device, target_dtype=dtype)
    check_cancel(cancel)
    result["orig_size"] = tuple(pixels.shape[1:3])
    packed = result.get("packed_masks")
    if packed is None or packed.shape[1] == 0:
        raise NativeError("subject_not_found", "SAM could not find a person in the %s. Choose a clearly visible human subject." % ("reference image" if stage == "tracking-reference" else "driving video"))
    if packed.shape[0] != len(pixels):
        raise NativeError("invalid_tracking", "The motion tracker returned an incomplete frame sequence.")
    # Keep packed CPU masks only, releasing the tracker GPU allocation before
    # loading the 14B generator. Packed masks are 1/8 the size of binary masks.
    result["packed_masks"] = packed.cpu()
    return result


def unpack_masks(packed):
    import torch
    bits = torch.tensor([1, 2, 4, 8, 16, 32, 64, 128], dtype=torch.uint8, device=packed.device)
    return (packed.unsqueeze(-1) & bits).bool().view(*packed.shape[:-1], -1)


def sorted_tracks(data, cancel):
    """Upstream first-appearance then left-to-right ordering, frame-bounded."""
    import torch
    packed = data["packed_masks"]
    count = packed.shape[1]
    keys = [(packed.shape[0], 0.) for _ in range(count)]
    unseen = set(range(count))
    for index in range(packed.shape[0]):
        check_cancel(cancel)
        masks = unpack_masks(packed[index]).float()
        for identity in list(unseen):
            area = masks[identity].sum().item()
            if area:
                x = torch.arange(masks.shape[-1], dtype=masks.dtype, device=masks.device)
                keys[identity] = (index, float((masks[identity] * x).sum().item() / area))
                unseen.remove(identity)
        if not unseen:
            break
    order = sorted(range(count), key=lambda identity: keys[identity])
    return {**data, "packed_masks": packed[:, order].contiguous()}


def binary_channels(rgb):
    """The trained white/red/green/blue/yellow/magenta/cyan channel order."""
    import torch
    import torch.nn.functional as functional
    mask = rgb.movedim(-1, 1).float()
    red, green, blue = [(mask[:, index:index + 1] > 225 / 255).float() for index in range(3)]
    channels = torch.cat((red * green * blue, red * (1-green) * (1-blue), (1-red) * green * (1-blue),
                          (1-red) * (1-green) * blue, red * green * (1-blue), red * (1-green) * blue,
                          (1-red) * green * blue), dim=1)
    return functional.interpolate(channels, size=((rgb.shape[1] + 7)//8, (rgb.shape[2] + 7)//8), mode="area")


def temporal_channels(channels):
    import torch
    if (channels.shape[0] - 1) % 4:
        raise NativeError("invalid_tracking", "SCAIL mask frames must follow 4n + 1.")
    padded = torch.cat((channels[:1].repeat(4, 1, 1, 1), channels[1:]), dim=0)
    return padded.reshape(1, (channels.shape[0]-1)//4+1, 28, channels.shape[-2], channels.shape[-1])


def colored_mask_latent(data, cancel, reference=False):
    """Render one full-size identity mask at a time, then retain only 7 channels."""
    import torch
    import torch.nn.functional as functional
    data = sorted_tracks(data, cancel)
    packed = data["packed_masks"]
    height, width = data["orig_size"]
    colors = torch.tensor(PALETTE[:packed.shape[1]], dtype=torch.float32)
    background = torch.tensor((1., 1., 1.) if reference else (0., 0., 0.))
    channels = []
    for index in range(packed.shape[0]):
        check_cancel(cancel)
        masks = unpack_masks(packed[index]).float()
        masks = functional.interpolate(masks[:, None], size=(height, width), mode="nearest")[:, 0] > .5
        rgb = torch.where(masks.any(dim=0)[..., None], colors[masks.to(torch.uint8).argmax(dim=0)], background)[None]
        if not reference:
            rgb = functional.interpolate(rgb.movedim(-1, 1), size=(height//2, width//2), mode="area").movedim(1, -1)
        channels.append(binary_channels(rgb))
    return temporal_channels(torch.cat(channels))


def condition(positive, negative, vae, reference, pose, drive_mask, ref_mask, vision, params, cancel):
    import torch
    import node_helpers
    import comfy.model_management as management
    latent = torch.zeros((1, 16, (params["frames"]-1)//4+1, params["height"]//8, params["width"]//8), device=management.intermediate_device())
    check_cancel(cancel)
    reference_latents = [vae.encode(reference)]
    check_cancel(cancel)
    pose_latent = vae.encode(pose)
    check_cancel(cancel)
    zeros = torch.zeros((1, latent.shape[2], 28, ref_mask.shape[-2], ref_mask.shape[-1]), dtype=ref_mask.dtype, device=ref_mask.device)
    values = {"ref_mask_flag": True, "clip_vision_output": vision, "driving_mask_28ch": drive_mask,
              "ref_mask_28ch": torch.cat((ref_mask, zeros), dim=1)}
    def attach(value):
        value = node_helpers.conditioning_set_values(value, {"reference_latents": reference_latents}, append=True)
        value = node_helpers.conditioning_set_values(value, values)
        return node_helpers.conditioning_set_values_with_timestep_range(value, {"pose_video_latent": pose_latent}, 0., 1.)
    return attach(positive), attach(negative), latent


def encode_video(images, audio, params, cancel):
    import av
    import numpy as np
    from PIL import Image
    target = Path(params["outputPath"])
    temporary = None
    created = preview_created = False
    try:
        if len(images) < params["frames"]:
            raise NativeError("invalid_output", "SCAIL returned fewer frames than requested.")
        with tempfile.NamedTemporaryFile(prefix=".mix-scail-", suffix=".mp4", dir=target.parent, delete=False) as stream:
            temporary = Path(stream.name)
        first = None
        with av.open(str(temporary), "w", format="mp4", options={"movflags": "+faststart"}) as container:
            video = container.add_stream("libx264", rate=params["fps"])
            video.width, video.height = params["width"], params["height"]
            video.pix_fmt, video.options = "yuv420p", {"crf": "16", "preset": "medium"}
            sound = container.add_stream("aac", rate=48000) if audio is not None else None
            if sound:
                sound.layout, sound.bit_rate = "stereo", 192000
            for index in range(params["frames"]):
                check_cancel(cancel)
                pixels = (images[index].detach().float().cpu().clamp(0, 1).numpy() * 255).astype(np.uint8)
                if pixels.shape[:2] != (params["height"], params["width"]):
                    raise NativeError("invalid_output", "SCAIL returned unexpected frame dimensions.")
                if first is None:
                    first = pixels
                frame = av.VideoFrame.from_ndarray(pixels, format="rgb24")
                frame.pts, frame.time_base = index, Fraction(1, params["fps"])
                for packet in video.encode(frame):
                    container.mux(packet)
            for packet in video.encode():
                container.mux(packet)
            if sound:
                for offset in range(0, audio.shape[1], 1024):
                    check_cancel(cancel)
                    frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(audio[:, offset:offset+1024]), format="fltp", layout="stereo")
                    frame.sample_rate, frame.pts, frame.time_base = 48000, offset, Fraction(1, 48000)
                    for packet in sound.encode(frame):
                        container.mux(packet)
                for packet in sound.encode():
                    container.mux(packet)
        check_cancel(cancel)
        with target.open("xb") as output, temporary.open("rb") as source:
            created = True
            shutil.copyfileobj(source, output)
        with Image.fromarray(first) as image:
            save_png(image, params["previewPath"], {"backend": "native", "engine": "scail", "scailMode": "direct",
                     "seed": params["seed"], "prompt": params["prompt"]}, cancel)
        preview_created = True
        check_cancel(cancel)
        return {"path": str(target), "previewPath": params["previewPath"], "width": params["width"], "height": params["height"],
                "frames": params["frames"], "fps": params["fps"], "duration": params["frames"]/params["fps"],
                "seed": params["seed"], "hasAudio": audio is not None, "engine": "scail", "scailMode": "direct"}
    except BaseException:
        if created:
            target.unlink(missing_ok=True)
        if preview_created:
            Path(params["previewPath"]).unlink(missing_ok=True)
        raise
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


class ScailBackend(Krea2Backend):
    def generate(self, params, cancel, progress):
        check_cancel(cancel)
        progress("inspecting-video", 0, params["frames"])
        pixels, audio = decode_drive(params, cancel, progress)
        bootstrap()
        import numpy as np
        import torch
        import comfy.sd
        import comfy.sample
        import comfy.clip_vision
        import comfy.model_sampling
        import comfy.model_management as management
        import comfy.utils
        from PIL import Image
        from image_edit import read_rgb
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "SCAIL generation requires an NVIDIA CUDA GPU.")
        with read_rgb(params["images"][0]) as original:
            with original.resize((params["width"], params["height"]), Image.Resampling.LANCZOS) as resized:
                reference_pixels = np.asarray(resized).copy()[None]
        files = params["models"]
        with torch.no_grad():
            progress("loading-tracker", 0, params["frames"])
            tracker = tracker_clip = None
            try:
                tracker, tracker_clip, _, _ = comfy.sd.load_checkpoint_guess_config(files["sam"], output_vae=False, output_clip=True, output_clipvision=False)
                if tracker is None or tracker_clip is None:
                    raise NativeError("unsupported_model", "The selected SAM checkpoint has no compatible detector and text encoder.")
                ref_tracks = track(reference_pixels, tracker, tracker_clip, cancel, progress, "tracking-reference")
                drive_tracks = track(pixels, tracker, tracker_clip, cancel, progress, "tracking-motion")
            finally:
                del tracker, tracker_clip
                management.unload_all_models()
                gc.collect()
                management.soft_empty_cache()
            ref_mask = colored_mask_latent(ref_tracks, cancel, reference=True)
            drive_mask = colored_mask_latent(drive_tracks, cancel)
            del ref_tracks, drive_tracks
            key = tuple(files[name] for name in ("diffusion", "textEncoder", "vae", "clipVision"))
            if key != self.key:
                self.reset()
                progress("loading-diffusion", 0, params["steps"])
                model = comfy.sd.load_diffusion_model(files["diffusion"])
                if model is None or model.model.model_config.unet_config.get("model_type") != "scail2":
                    raise NativeError("unsupported_model", "Select the SCAIL 2 diffusion checkpoint, not an ordinary Wan or SCAIL 1 model.")
                check_cancel(cancel)
                progress("loading-text-encoder", 0, params["steps"])
                clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.WAN)
                check_cancel(cancel)
                progress("loading-vae", 0, params["steps"])
                vae = comfy.sd.VAE(sd=comfy.utils.load_torch_file(files["vae"], safe_load=True))
                check_cancel(cancel)
                progress("loading-vision-encoder", 0, params["steps"])
                vision = comfy.clip_vision.load(files["clipVision"])
                if vision is None:
                    raise NativeError("unsupported_model", "Select a compatible CLIP Vision H model.")
                self.loaded, self.key = (model, clip, vae, vision), key
            model, clip, vae, vision = self.loaded
            for adapter in [params["lightxLora"]] + params["loras"]:
                check_cancel(cancel)
                if adapter["strength"]:
                    model, _ = apply_lora(model, None, adapter["path"], adapter["strength"], 0,
                                         comfy.utils.load_torch_file, comfy.sd.load_lora_for_models)
            model = patch_sampling(model, comfy.model_sampling)
            progress("encoding-prompt", 0, params["steps"])
            positive = clip.encode_from_tokens_scheduled(clip.tokenize(params["prompt"]), show_pbar=False)
            negative = clip.encode_from_tokens_scheduled(clip.tokenize(NEGATIVE + (", " + params["negativePrompt"] if params["negativePrompt"] else "")), show_pbar=False)
            check_cancel(cancel)
            reference = torch.from_numpy(reference_pixels).float().div_(255)
            vision_output = vision.encode_image(reference, crop=False)
            # Match the trained half-resolution pose input, but retain no full
            # float32 copy of the selected video. SAM saw each uint8 frame lazily.
            pose = torch.empty((params["frames"], params["height"]//2, params["width"]//2, 3), dtype=torch.float32)
            for index in range(len(pixels)):
                check_cancel(cancel)
                frame = torch.from_numpy(pixels[index:index+1]).movedim(-1, 1).float().div_(255)
                pose[index] = torch.nn.functional.interpolate(frame, size=(params["height"]//2, params["width"]//2), mode="area").movedim(1, -1)[0]
            del pixels, reference_pixels
            progress("encoding-motion", 0, params["steps"])
            positive, negative, latent = condition(positive, negative, vae, reference, pose, drive_mask, ref_mask, vision_output, params, cancel)
            del pose, reference, drive_mask, ref_mask
            check_cancel(cancel)
            progress("generating", 0, params["steps"])
            def callback(step, _denoised, _sample, total):
                check_cancel(cancel)
                progress("generating", step + 1, total)
            samples = comfy.sample.sample(model, comfy.sample.prepare_noise(latent, params["seed"]), 6, 1, "euler", "simple",
                                          positive, negative, latent, callback=callback, disable_pbar=True, seed=params["seed"])
            check_cancel(cancel)
            progress("decoding-video", 0, params["frames"])
            with vae_output_context(vae):
                images = vae.decode(samples)
            if images.ndim == 5:
                images = images.reshape(-1, *images.shape[-3:])
            check_cancel(cancel)
            progress("saving", 0, params["frames"])
            return encode_video(images, audio, params, cancel)
