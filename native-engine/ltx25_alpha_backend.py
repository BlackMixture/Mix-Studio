"""Native LTX 2.5 Alpha Gen: guided windows, no graph application.

Guide tensor construction is adapted from GPL-3.0-or-later ComfyUI d80736d2
comfy_extras/nodes_lt.py (LICENSE-INFERENCE-CORE.txt); no node is imported.
The Alpha preset follows Lightricks' published model card. Model weights retain
their own license. No Lightricks custom-node implementation is bundled here.
"""
from fractions import Fraction
import gc
import math
from pathlib import Path
import shutil
import sys
import tempfile

from inference_core import vae_output_context, NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png
from alpha_models import inspect_models, verify_patches

MODEL_KEYS = ("diffusion", "textEncoder", "videoVae", "audioVae", "alphaLora")
SIGMAS = (1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0)
STEPS = 8
MAX_SOURCE_FRAMES = 481
MAX_WINDOW_FRAMES = 145
MAX_SOURCE_SIDE = 4096
MAX_SOURCE_PIXELS = 8388608
SEGMENT_FRAMES = 121
SEGMENT_OVERLAP = 25
SEGMENT_STRIDE = SEGMENT_FRAMES - SEGMENT_OVERLAP


def capabilities():
    return {"id": "ltx25_alpha", "label": "LTX 2.5 Alpha Gen", "video": True,
            "alphaMatte": True, "videoToVideo": True, "audio": False, "steps": STEPS,
            "maxWidth": 1920, "maxHeight": 1088, "maxFrames": MAX_SOURCE_FRAMES, "recommendedFrames": 121,
            "maxWindowFrames": MAX_WINDOW_FRAMES, "segmented": True, "segmentFrames": SEGMENT_FRAMES,
            "segmentOverlapFrames": SEGMENT_OVERLAP,
            "adaptiveResize": True, "sourceMaxWidth": MAX_SOURCE_SIDE, "sourceMaxHeight": MAX_SOURCE_SIDE,
            "sourceMaxPixels": MAX_SOURCE_PIXELS,
            "alphaModelModes": ["configured", "int8"],
            "preservesDimensions": True, "preservesFrameRate": True, "preservesFrameCount": True,
            "masks": False, "loras": False, "prompt": False}


def validate(params):
    allowed = {"engine", "videoPath", "models", "seed", "steps", "outputPath", "previewPath", "jobId",
               "width", "height", "frames", "fps", "alphaModelMode"}
    if not isinstance(params, dict) or set(params) - allowed:
        raise NativeError("unsupported_params", "Alpha Gen takes one source video and a seed; prompts, masks and custom sampling are not supported.")
    if number(params.get("steps", STEPS), "Alpha Gen steps", STEPS, STEPS, True) != STEPS:
        raise NativeError("invalid_params", "Alpha Gen uses eight sampling steps.")
    mode = params.get("alphaModelMode", "configured")
    if mode not in ("configured", "int8"):
        raise NativeError("invalid_params", "Choose configured or INT8 Alpha models.")
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != set(MODEL_KEYS):
        raise NativeError("model_missing", "Select the distilled LTX 2.5 model and Gemma 4 encoder for the chosen Alpha mode, both VAEs, and Alpha Gen adapter.")
    # Gallery metadata is deliberately ignored: decode establishes the actual
    # dimensions, number of frames, orientation and constant frame rate.
    return {"engine": "ltx25_alpha", "alphaModelMode": mode, "videoPath": absolute_file(params.get("videoPath"), "Source video"),
            "models": {role: absolute_file(models[role], role, ".safetensors") for role in MODEL_KEYS},
            "seed": number(params.get("seed", 1234), "seed", 0, 2 ** 53 - 1, True), "steps": STEPS,
            "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params.get("previewPath"), ".png")}


def alpha_plan(width, height, frames, fps):
    number(width, "Decoded width", 32, 1920, True)
    number(height, "Decoded height", 32, 1088, True)
    number(frames, "Decoded frame count", 2, MAX_WINDOW_FRAMES, True)
    number(float(fps), "Decoded frame rate", 1, 120)
    if width % 2 or height % 2:
        raise NativeError("invalid_media", "Alpha matte MP4 needs even source dimensions. Resize this clip first.")
    return {"width": width, "height": height, "frames": frames, "fps": Fraction(fps),
            "paddedWidth": max(64, math.ceil(width / 32) * 32),
            "paddedHeight": max(64, math.ceil(height / 32) * 32),
            "paddedFrames": math.ceil((frames - 1) / 8) * 8 + 1}


def source_plan(width, height, frames, fps):
    number(frames, "Decoded frame count", 2, MAX_SOURCE_FRAMES, True)
    number(width, "Decoded source width", 32, MAX_SOURCE_SIDE, True)
    number(height, "Decoded source height", 32, MAX_SOURCE_SIDE, True)
    if width % 2 or height % 2 or width * height > MAX_SOURCE_PIXELS:
        raise NativeError("invalid_media", "Alpha matte needs even source dimensions, up to 4096 pixels per side and eight megapixels. Resize this clip first.")
    scale = min(1., 1920 / width, 1088 / height)
    work_width, work_height = math.floor(width * scale / 2) * 2, math.floor(height * scale / 2) * 2
    if min(work_width, work_height) < 32:
        raise NativeError("invalid_media", "This video's aspect ratio is too narrow for Alpha Gen. Crop or resize this clip first.")
    plan = alpha_plan(work_width, work_height, min(frames, MAX_WINDOW_FRAMES), fps)
    plan.update(frames=frames, paddedFrames=math.ceil((frames - 1) / 8) * 8 + 1,
                sourceWidth=width, sourceHeight=height)
    return plan


def segment_ranges(frames):
    number(frames, "Decoded frame count", 2, MAX_SOURCE_FRAMES, True)
    if frames <= MAX_WINDOW_FRAMES:
        return [(0, frames)]
    result = []
    start = 0
    while True:
        end = min(start + SEGMENT_FRAMES, frames)
        result.append((start, end))
        if end == frames:
            return result
        start += SEGMENT_STRIDE


def source_identity(path):
    info = Path(path).stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def _decoded_frames(path, cancel):
    """Validate decoded geometry and timing without accumulating RGB frames."""
    import av
    check_cancel(cancel)
    with av.open(path) as source:
        if not source.streams.video:
            raise NativeError("invalid_media", "The source has no video stream.")
        stream = source.streams.video[0]
        fps = stream.average_rate or stream.guessed_rate
        if not fps:
            raise NativeError("invalid_media", "The source has no reliable frame rate. Convert it to constant frame rate first.")
        number(float(fps), "Decoded frame rate", 1, 120)
        fps = Fraction(fps)
        previous = None
        size = None
        rotation = None
        count = 0
        for index, frame in enumerate(source.decode(video=0)):
            check_cancel(cancel)
            if index >= MAX_SOURCE_FRAMES:
                raise NativeError("invalid_media", "Alpha Gen supports up to 481 source frames. Trim or split this clip first.")
            if frame.pts is None or frame.time_base is None:
                raise NativeError("invalid_media", "The source has missing frame timestamps. Convert it to constant frame rate first.")
            timestamp = Fraction(frame.pts) * frame.time_base
            if previous is not None and abs(float(timestamp - previous - 1 / fps)) > max(0.002, 0.02 / float(fps)):
                raise NativeError("invalid_media", "Alpha Gen needs constant-frame-rate video for an aligned matte. Convert this clip first.")
            previous = timestamp
            angle = getattr(frame, "rotation", 0)
            if angle % 90:
                raise NativeError("invalid_media", "Normalize this clip's rotation before generating an aligned matte.")
            if rotation is not None and rotation != angle:
                raise NativeError("invalid_media", "The source orientation changes midstream.")
            rotation = angle
            dimensions = (frame.height, frame.width) if angle % 180 else (frame.width, frame.height)
            source_plan(*dimensions, max(2, index + 1), fps)
            if size is not None and size != dimensions:
                raise NativeError("invalid_media", "Alpha Gen needs a clip with a consistent resolution.")
            size = dimensions
            count = index + 1
            yield frame, fps, size, angle, index
        if size is None:
            raise NativeError("invalid_media", "The source contains no decoded video frames.")
        source_plan(*size, count, fps)


def _frame_image(frame, angle):
    from PIL import Image
    decoded = frame.to_image()
    try:
        image = decoded.convert("RGB")
    finally:
        decoded.close()
    if angle % 360:
        operation = {90: Image.Transpose.ROTATE_90, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_270}[angle % 360]
        rotated = image.transpose(operation)
        image.close()
        image = rotated
    return image


def _inference_image(frame, angle, plan):
    """Fit decoded pixels for inference only; the original asset is never written."""
    from PIL import Image
    image = _frame_image(frame, angle)
    if image.size == (plan["width"], plan["height"]):
        return image
    try:
        return image.resize((plan["width"], plan["height"]), Image.Resampling.LANCZOS)
    finally:
        image.close()


def decode_source(path, cancel, progress):
    """Keep the proven short path; long preflight retains at most 145 RGB frames."""
    images = []
    identity = source_identity(path)
    try:
        progress("inspecting-video", 0, 0)
        for frame, fps, size, angle, index in _decoded_frames(path, cancel):
            if index == MAX_WINDOW_FRAMES:
                for image in images:
                    image.close()
                images.clear()
            if index < MAX_WINDOW_FRAMES:
                images.append(_inference_image(frame, angle, source_plan(*size, max(2, index + 1), fps)))
            progress("inspecting-video", index + 1, 0)
        plan = source_plan(*size, index + 1, fps)
        if source_identity(path) != identity:
            raise NativeError("invalid_media", "The source video changed during inspection. Try again with an unchanged file.")
        plan["sourceIdentity"] = identity
        return images, plan
    except BaseException:
        for image in images:
            image.close()
        raise


def source_windows(path, plan, cancel):
    """Decode once more, retaining only a window and its reused overlap."""
    images = []
    identity = plan["sourceIdentity"]
    frames = _decoded_frames(path, cancel)
    try:
        if source_identity(path) != identity:
            raise NativeError("invalid_media", "The source video changed after inspection.")
        count = 0
        for frame, fps, size, angle, index in frames:
            count = index + 1
            if count > plan["frames"] or size != (plan.get("sourceWidth", plan["width"]), plan.get("sourceHeight", plan["height"])) or fps != plan["fps"]:
                raise NativeError("invalid_media", "The source video changed after inspection.")
            images.append(_inference_image(frame, angle, plan))
            if len(images) == SEGMENT_FRAMES or count == plan["frames"]:
                yield images, alpha_plan(plan["width"], plan["height"], len(images), fps)
                if count < plan["frames"]:
                    for image in images[:SEGMENT_STRIDE]:
                        image.close()
                    del images[:SEGMENT_STRIDE]
        if count != plan["frames"] or source_identity(path) != identity:
            raise NativeError("invalid_media", "The source video changed after inspection.")
    finally:
        frames.close()
        for image in images:
            image.close()


def prepare_pixels(images, plan, cancel):
    import numpy as np
    import torch
    pixels = torch.zeros((plan["paddedFrames"], plan["paddedHeight"], plan["paddedWidth"], 3), dtype=torch.float32)
    for index, image in enumerate(images):
        check_cancel(cancel)
        pixels[index, :plan["height"], :plan["width"]] = torch.from_numpy(np.array(image)).to(torch.float32).div_(255)
    for index in range(plan["frames"], plan["paddedFrames"]):
        pixels[index] = pixels[plan["frames"] - 1]
    check_cancel(cancel)
    return pixels


def append_source_guide(samples, guide, conditioning, scale_factors):
    """Append clean RGB reference tokens at matching frame-zero coordinates."""
    import torch
    from comfy.ldm.lightricks.symmetric_patchifier import SymmetricPatchifier, latent_to_pixel_coords
    if tuple(samples.shape) != tuple(guide.shape) or samples.shape[1] != 128:
        raise NativeError("unsupported_model", "The source VAE does not match the LTX 2.5 latent geometry.")
    _, coordinates = SymmetricPatchifier(1, start_end=True).patchify(guide)
    positions = latent_to_pixel_coords(coordinates, scale_factors, causal_fix=True)
    entry = {"pre_filter_count": math.prod(guide.shape[2:]), "strength": 1.0,
             "pixel_mask": None, "latent_shape": list(guide.shape[2:])}
    conditioned = [[tensor, {**metadata, "keyframe_idxs": positions, "guide_attention_entries": [entry]}]
                   for tensor, metadata in conditioning]
    mask_shape = (samples.shape[0], 1, samples.shape[2], 1, 1)
    mask = torch.cat((torch.ones(mask_shape, dtype=torch.float32, device=samples.device),
                      torch.zeros(mask_shape, dtype=torch.float32, device=samples.device)), dim=2)
    return torch.cat((samples, guide), dim=2), mask, conditioned


def gray_frames(images, plan, cancel):
    import numpy as np
    if images.ndim == 5:
        images = images.reshape(-1, *images.shape[-3:])
    if images.ndim != 4 or images.shape[0] < plan["frames"] or images.shape[1] < plan["height"] or images.shape[2] < plan["width"] or images.shape[3] < 3:
        raise NativeError("invalid_output", "Alpha Gen did not return enough frames at the expected resolution.")
    for index in range(plan["frames"]):
        check_cancel(cancel)
        pixels = images[index, :plan["height"], :plan["width"], :3].detach().float().cpu().clamp(0, 1).numpy()
        yield np.rint(np.dot(pixels, [0.299, 0.587, 0.114]) * 255).astype(np.uint8)


def blend_overlap(previous, current, index, count=SEGMENT_OVERLAP):
    import numpy as np
    if previous.shape != current.shape:
        raise NativeError("invalid_output", "Alpha segments returned different frame dimensions.")
    weight = (1 - math.cos(math.pi * index / (count - 1))) / 2
    return np.rint(previous.astype(np.float32) * (1 - weight) + current.astype(np.float32) * weight).clip(0, 255).astype(np.uint8)


def write_matte(images, plan, params, cancel, progress):
    return write_gray_matte(gray_frames(images, plan, cancel), plan, params, cancel, progress)


def write_gray_matte(frames, plan, params, cancel, progress):
    """Stream one grayscale file with exact source rational timestamps, silently."""
    import av
    import numpy as np
    from PIL import Image
    target = Path(params["outputPath"])
    temporary = None
    created = poster_created = False
    output_width, output_height = plan.get("sourceWidth", plan["width"]), plan.get("sourceHeight", plan["height"])
    try:
        check_cancel(cancel)
        with tempfile.NamedTemporaryFile(prefix=".mix-alpha-", suffix=".mp4", dir=target.parent, delete=False) as handle:
            temporary = Path(handle.name)
        with av.open(str(temporary), "w", format="mp4", options={"movflags": "+faststart"}) as container:
            video = container.add_stream("libx264", rate=plan["fps"])
            video.width, video.height, video.pix_fmt = output_width, output_height, "yuv420p"
            video.options = {"crf": "12", "preset": "medium"}
            count = 0
            for index, gray in enumerate(frames):
                check_cancel(cancel)
                if index >= plan["frames"]:
                    raise NativeError("invalid_output", "Alpha Gen returned too many frames.")
                if (output_width, output_height) != (plan["width"], plan["height"]):
                    # The matte remains aligned with the original source and its
                    # audio/export timeline. Bilinear avoids ringing at alpha edges.
                    with Image.fromarray(gray) as mask:
                        with mask.resize((output_width, output_height), Image.Resampling.BILINEAR) as resized:
                            gray = np.asarray(resized).copy()
                frame = av.VideoFrame.from_ndarray(gray, format="gray")
                frame.pts, frame.time_base = index, 1 / plan["fps"]
                for packet in video.encode(frame):
                    container.mux(packet)
                if index == 0:
                    poster = Image.fromarray(gray, mode="L")
                    try:
                        save_png(poster, params["previewPath"], {"backend": "native", "engine": "ltx25_alpha",
                                 "seed": params["seed"], "alphaMatte": True, "frames": plan["frames"], "fps": float(plan["fps"]),
                                 "alphaModelMode": params.get("alphaModelMode", "configured"),
                                 "alphaModelPrecision": params.get("alphaModelPrecision")}, cancel)
                        poster_created = True
                    finally:
                        poster.close()
                progress("saving", index + 1, plan["frames"])
                count = index + 1
            if count != plan["frames"]:
                raise NativeError("invalid_output", "Alpha Gen did not return the exact source frame count.")
            for packet in video.encode():
                container.mux(packet)
        check_cancel(cancel)
        with target.open("xb") as destination, temporary.open("rb") as source:
            created = True
            shutil.copyfileobj(source, destination)
        check_cancel(cancel)
        segments = len(segment_ranges(plan["frames"]))
        return {"path": str(target), "previewPath": params["previewPath"], "width": output_width, "height": output_height,
                "frames": plan["frames"], "fps": float(plan["fps"]), "duration": plan["frames"] / float(plan["fps"]),
                "seed": params["seed"], "hasAudio": False, "engine": "ltx25_alpha", "processed": "alpha", "alphaMatte": True,
                "alphaSegments": segments, "alphaWindowFrames": SEGMENT_FRAMES if segments > 1 else MAX_WINDOW_FRAMES,
                "alphaOverlapFrames": SEGMENT_OVERLAP if segments > 1 else 0,
                "alphaInferenceWidth": plan["width"], "alphaInferenceHeight": plan["height"],
                "alphaResized": (output_width, output_height) != (plan["width"], plan["height"])}
    except BaseException:
        if created:
            target.unlink(missing_ok=True)
        if poster_created:
            Path(params["previewPath"]).unlink(missing_ok=True)
        raise
    finally:
        close = getattr(frames, "close", None)
        if close:
            close()
        if temporary:
            temporary.unlink(missing_ok=True)


class LTX25AlphaBackend:
    def __init__(self):
        self.loaded = self.key = None
        self.precision = None

    def reset(self):
        self.loaded = self.key = None
        self.precision = None
        gc.collect()
        management = sys.modules.get("comfy.model_management")
        if management:
            management.unload_all_models()
            management.soft_empty_cache()

    def infer_window(self, images, plan, params, encoded, cancel, progress, segment=1, segments=1, release_images=False):
        import torch
        import comfy.sample
        import comfy.samplers
        import comfy.model_management as management
        from comfy.nested_tensor import NestedTensor
        model, _clip, video_vae, audio_vae = self.loaded
        offset, total = (segment - 1) * STEPS, segments * STEPS
        def report(stage, step):
            if segments > 1:
                progress(stage, offset + step, total, segment=segment, segments=segments)
            else:
                progress(stage, step, STEPS)
        conditioning = [[tensor, {**metadata, "frame_rate": float(plan["fps"])}] for tensor, metadata in encoded]
        report("encoding-video", 0)
        pixels = prepare_pixels(images, plan, cancel)
        if release_images:
            for image in images:
                image.close()
            images.clear()
        guide = video_vae.encode_tiled(pixels, tile_x=256, tile_y=256, overlap=64)
        del pixels
        check_cancel(cancel)
        latent = torch.zeros((1, 128, (plan["paddedFrames"] - 1) // 8 + 1, plan["paddedHeight"] // 32, plan["paddedWidth"] // 32),
                             device=management.intermediate_device())
        video, mask, conditioning = append_source_guide(latent, guide, conditioning, video_vae.downscale_index_formula)
        del guide, latent
        stage = audio_vae.first_stage_model
        audio = torch.zeros((1, audio_vae.latent_channels, stage.num_of_latents_from_frames(plan["paddedFrames"], float(plan["fps"])),
                             stage.latent_frequency_bins), device=management.intermediate_device())
        samples, masks = NestedTensor((video, audio)), NestedTensor((mask, torch.ones_like(audio)))
        noise = comfy.sample.prepare_noise(samples, params["seed"])
        def callback(step, _x0, _x, _total):
            check_cancel(cancel)
            report("generating", step + 1)
        check_cancel(cancel)
        report("generating", 0)
        result = comfy.sample.sample_custom(model, noise, 1.0, comfy.samplers.sampler_object("euler_ancestral"),
            torch.tensor(SIGMAS, dtype=torch.float32), conditioning, conditioning, samples, noise_mask=masks,
            callback=callback, disable_pbar=True, seed=params["seed"])
        sampled_video, _audio = result.unbind()
        frames = (plan["paddedFrames"] - 1) // 8 + 1
        sampled_video = sampled_video[:, :, :frames]
        check_cancel(cancel)
        report("decoding-video", STEPS)
        with vae_output_context(video_vae):
            decoded = video_vae.decode_tiled(sampled_video, tile_x=16, tile_y=16, overlap=2, tile_t=16, overlap_t=4)
        check_cancel(cancel)
        return decoded

    def segmented_grays(self, plan, params, encoded, cancel, progress):
        """Keep only one decoded model window and the previous 25 gray frames."""
        windows = source_windows(params["videoPath"], plan, cancel)
        pending = []
        ranges = segment_ranges(plan["frames"])
        try:
            segment = 0
            for segment, (images, window) in enumerate(windows, 1):
                check_cancel(cancel)
                if segment > len(ranges) or window["frames"] != ranges[segment - 1][1] - ranges[segment - 1][0]:
                    raise NativeError("invalid_media", "The source video changed after inspection.")
                decoded = self.infer_window(images, window, params, encoded, cancel, progress, segment, len(ranges))
                current = gray_frames(decoded, window, cancel)
                next_pending = []
                try:
                    for index, gray in enumerate(current):
                        if segment > 1 and index < SEGMENT_OVERLAP:
                            yield blend_overlap(pending[index], gray, index)
                        elif segment < len(ranges) and index >= window["frames"] - SEGMENT_OVERLAP:
                            next_pending.append(gray)
                        else:
                            yield gray
                finally:
                    current.close()
                    del decoded
                pending = next_pending
            if segment != len(ranges):
                raise NativeError("invalid_media", "The source video changed after inspection.")
        finally:
            windows.close()

    def generate(self, params, cancel, progress):
        # Reject malformed/oversized/non-CFR source before loading any models.
        images, plan = decode_source(params["videoPath"], cancel, progress)
        try:
            files = params["models"]
            mode = params.get("alphaModelMode", "configured")
            key = (*[files[role] for role in MODEL_KEYS], mode)
            actual_precision = inspect_models(files, mode) if self.key != key else self.precision
            check_cancel(cancel)
            bootstrap()
            import torch
            import comfy.sd
            import comfy.utils
            if not torch.cuda.is_available():
                raise NativeError("cuda_unavailable", "Alpha Gen requires an NVIDIA CUDA GPU.")
            check_cancel(cancel)
            if self.key != key:
                self.reset()
                progress("loading-diffusion", 0, STEPS)
                model = comfy.sd.load_diffusion_model(files["diffusion"])
                check_cancel(cancel)
                weights, metadata = comfy.utils.load_torch_file(files["alphaLora"], safe_load=True, return_metadata=True)
                if float((metadata or {}).get("reference_downscale_factor", 1)) != 1:
                    raise NativeError("unsupported_model", "Alpha Gen requires the full-resolution Alpha adapter.")
                model, _ = comfy.sd.load_lora_for_models(model, None, weights, 1.0, 0)
                verify_patches(model)
                del weights
                check_cancel(cancel)
                progress("loading-text-encoder", 0, STEPS)
                clip = comfy.sd.load_clip([files["textEncoder"]], clip_type=comfy.sd.CLIPType.LTXV)
                vaes = []
                for role in ("videoVae", "audioVae"):
                    check_cancel(cancel)
                    progress("loading-vae", len(vaes), 2)
                    weights, metadata = comfy.utils.load_torch_file(files[role], safe_load=True, return_metadata=True)
                    vae = comfy.sd.VAE(sd=weights, metadata=metadata)
                    vae.throw_exception_if_invalid()
                    vaes.append(vae)
                self.loaded, self.key, self.precision = (model, clip, *vaes), key, actual_precision
            _model, clip, _video_vae, _audio_vae = self.loaded
            params = {**params, "alphaModelMode": mode, "alphaModelPrecision": actual_precision}
            with torch.no_grad():
                check_cancel(cancel)
                progress("encoding-prompt", 0, STEPS)
                encoded = clip.encode_from_tokens_scheduled(clip.tokenize(""), show_pbar=False)
                if plan["frames"] > MAX_WINDOW_FRAMES:
                    result = write_gray_matte(self.segmented_grays(plan, params, encoded, cancel, progress), plan, params, cancel, progress)
                else:
                    decoded = self.infer_window(images, plan, params, encoded, cancel, progress, release_images=True)
                    result = write_matte(decoded, plan, params, cancel, progress)
                return {**result, "alphaModelMode": mode, "alphaModelPrecision": actual_precision}
        finally:
            for image in images:
                image.close()
