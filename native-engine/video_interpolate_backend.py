"""Streaming RIFE 4.9 interpolation with preserved CFR duration and audio."""
from pathlib import Path, PurePosixPath
import stat
import zipfile

from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file, save_png
from video_media import OutputTransaction, VideoReader, remux_audio

MAX_SOURCE_FRAMES = 481


def check_checkpoint_archive(filename):
    """Bound storage before deserialization; never extract archive entries."""
    try:
        with zipfile.ZipFile(filename) as archive:
            entries = archive.infolist()
            if not 1 <= len(entries) <= 1000 or sum(entry.file_size for entry in entries) > 64 * 1024 * 1024:
                raise ValueError("oversized archive")
            names = set()
            for entry in entries:
                parts = PurePosixPath(entry.filename).parts
                if entry.filename in names or "\\" in entry.filename or not 2 <= len(parts) <= 3 or any(part in ("", ".", "..", "/") for part in parts) \
                        or entry.flag_bits & 1 or stat.S_ISLNK(entry.external_attr >> 16) or entry.file_size > 32 * 1024 * 1024:
                    raise ValueError("invalid archive record")
                names.add(entry.filename)
                record = "/".join(parts[1:])
                if record not in ("data.pkl", "byteorder", "version", ".data/serialization_id", ".format_version", ".storage_alignment") \
                        and not (len(parts) == 3 and parts[1] == "data" and parts[2].isdigit()):
                    raise ValueError("unexpected archive record")
            if not any(name.endswith("/data.pkl") for name in names): raise ValueError("missing checkpoint")
    except (zipfile.BadZipFile, ValueError, OSError) as error:
        raise NativeError("model_incompatible", "Choose an intact RIFE 4.9 PyTorch checkpoint of at most 64 MiB.") from error


def capabilities():
    return {"id": "video_interpolate", "label": "RIFE Smooth", "video": True, "available": True,
            "interpolation": True, "multipliers": [2, 4], "preservesAudio": True,
            "maxFrames": MAX_SOURCE_FRAMES, "maxSourceFps": 60, "maxSide": 2048}


def validate(params):
    allowed = {"engine", "videoPath", "models", "multiplier", "seed", "outputPath", "previewPath", "jobId", "width", "height", "frames", "fps"}
    if not isinstance(params, dict) or set(params) - allowed:
        raise NativeError("invalid_params", "Choose supported RIFE Smooth options.")
    multiplier = number(params.get("multiplier", 2), "multiplier", 2, 4, True)
    if multiplier not in (2, 4):
        raise NativeError("invalid_params", "RIFE Smooth supports 2× or 4× frame rates.")
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != {"rife"}:
        raise NativeError("model_missing", "Select the existing RIFE 4.9 model.")
    model = absolute_file(models["rife"], "RIFE model", ".pth")
    if Path(model).stat().st_size > 64 * 1024 * 1024:
        raise NativeError("model_incompatible", "Select the small RIFE 4.9 checkpoint.")
    return {"engine": "video_interpolate", "videoPath": absolute_file(params.get("videoPath"), "Source video"),
            "models": {"rife": model}, "multiplier": multiplier,
            "seed": number(params.get("seed", 0), "seed", 0, 2**53 - 1, True),
            "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params.get("previewPath"), ".png")}


def check_source(source, image):
    width, height = image.size
    if min(width, height) < 32 or max(width, height) > 2048 or width * height > 4194304:
        raise NativeError("invalid_media", "RIFE Smooth supports even dimensions from 32 to 2048 pixels per side and at most four megapixels. Resize the source explicitly first.")
    if not 1 <= source.fps <= 60:
        raise NativeError("invalid_media", "RIFE Smooth supports source frame rates from 1 to 60 fps.")
    if any(stream.codec_context.name not in ("aac", "mp3", "alac") for stream in source.audio):
        raise NativeError("unsupported_audio", "RIFE MP4 output requires AAC, MP3, or ALAC audio so the soundtrack can remain unchanged.")


def verify_output(filename, expected_count, size, fps, cancel):
    import av
    with av.open(filename) as container:
        stream = container.streams.video[0]
        if stream.average_rate != fps:
            raise NativeError("invalid_output", "RIFE output changed its frame rate.")
        count = 0
        for frame in container.decode(video=0):
            check_cancel(cancel)
            if (frame.width, frame.height) != size or frame.pts is None or frame.pts * frame.time_base != count / fps:
                raise NativeError("invalid_output", "RIFE output changed its dimensions or frame timing.")
            count += 1
            if count > expected_count:
                raise NativeError("invalid_output", "RIFE output contains too many frames.")
        if count != expected_count:
            raise NativeError("invalid_output", "RIFE output is missing frames.")


class VideoInterpolateBackend:
    def __init__(self):
        self.model = self.key = self.device = None

    def reset(self):
        import sys
        self.model = self.key = self.device = None
        module = sys.modules.get("rife_arch")
        if module is not None:
            module.backwarp_tenGrid.clear()
        if "torch" in sys.modules and sys.modules["torch"].cuda.is_available():
            sys.modules["torch"].cuda.empty_cache()

    def load_model(self, filename, cancel):
        bootstrap()
        import torch
        import comfy.model_management as management
        from rife_arch import IFNet
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "RIFE Smooth requires an NVIDIA CUDA GPU.")
        stat = Path(filename).stat()
        key = (filename, stat.st_size, stat.st_mtime_ns)
        if self.key == key:
            return
        self.reset()
        management.unload_all_models()
        check_cancel(cancel)
        check_checkpoint_archive(filename)
        # Never execute arbitrary checkpoint pickle code or allow automatic
        # downloads. RIFE 4.9 is the pinned 4.7 IFNet architecture.
        weights = torch.load(filename, map_location="cpu", weights_only=True)
        if not isinstance(weights, dict) or not weights or any(not isinstance(key, str) or not isinstance(value, torch.Tensor) for key, value in weights.items()):
            raise NativeError("model_incompatible", "Choose a tensor-only RIFE 4.9 checkpoint.")
        model = IFNet(arch_ver="4.7")
        try:
            model.load_state_dict(weights, strict=True)
        except (RuntimeError, TypeError, ValueError) as error:
            raise NativeError("model_incompatible", "The selected checkpoint does not match RIFE 4.9.") from error
        finally:
            del weights
        check_cancel(cancel)
        device = management.get_torch_device()
        model = model.eval().requires_grad_(False).to(device=device, dtype=torch.float32)
        check_cancel(cancel)
        self.model, self.device, self.key = model, device, key

    def interpolate(self, first, second, position):
        # Named arguments avoid the upstream wrapper's positional shift between
        # training/fastmode/ensemble. Never silently enable lower precision.
        return self.model(first, second, timestep=position, scale_list=[8, 4, 2, 1],
                          training=False, fastmode=True, ensemble=True)

    def generate(self, params, cancel, progress):
        import av
        import numpy as np
        import torch
        from PIL import Image
        first = second = None
        try:
            progress("inspecting-video", 0, 0)
            with OutputTransaction(params["outputPath"], params["previewPath"], ".mix-rife-") as transaction, \
                 VideoReader(params["videoPath"], cancel, MAX_SOURCE_FRAMES) as source:
                frames = source.frames()
                first = next(frames)
                check_source(source, first)
                if source.stream.frames and source.stream.frames > MAX_SOURCE_FRAMES:
                    raise NativeError("invalid_media", "RIFE Smooth supports up to 481 source frames.")
                try:
                    second = next(frames)
                except StopIteration:
                    raise NativeError("invalid_media", "RIFE Smooth needs at least two video frames.")
                check_cancel(cancel)
                progress("loading-rife", 0, 0)
                self.load_model(params["models"]["rife"], cancel)
                multiplier, output_count = params["multiplier"], 0
                fps, size = source.fps * multiplier, first.size
                with av.open(str(transaction.temporary), "w", format="mp4", options={"movflags": "+faststart"}) as output:
                    video = output.add_stream("libx264", rate=fps)
                    video.width, video.height, video.pix_fmt = *size, "yuv420p"
                    video.options = {"crf": "16", "preset": "medium"}
                    audio_map = {stream.index: output.add_stream_from_template(stream) for stream in source.audio}

                    def write(pixels):
                        nonlocal output_count
                        check_cancel(cancel)
                        frame = av.VideoFrame.from_ndarray(pixels, format="rgb24")
                        frame.pts, frame.time_base = output_count, 1 / fps
                        for packet in video.encode(frame):
                            output.mux(packet)
                        if output_count == 0:
                            poster = Image.fromarray(pixels)
                            try:
                                save_png(poster, params["previewPath"], {"engine": "video_interpolate", "seed": params["seed"], "multiplier": multiplier}, cancel)
                                transaction.preview_created = True
                            finally:
                                poster.close()
                        output_count += 1

                    with torch.inference_mode():
                        while second is not None:
                            check_cancel(cancel)
                            left = np.array(first, copy=True)
                            right = np.array(second, copy=True)
                            write(left)
                            a = torch.from_numpy(left).permute(2, 0, 1).unsqueeze(0).to(self.device, dtype=torch.float32).div_(255)
                            b = torch.from_numpy(right).permute(2, 0, 1).unsqueeze(0).to(self.device, dtype=torch.float32).div_(255)
                            try:
                                for index in range(1, multiplier):
                                    check_cancel(cancel)
                                    pixels = self.interpolate(a, b, index / multiplier)
                                    if pixels.shape != a.shape or not torch.isfinite(pixels).all().item():
                                        raise NativeError("invalid_output", "RIFE returned invalid frame pixels.")
                                    pixels = pixels.clamp(0, 1).mul(255).round().to(torch.uint8).squeeze(0).permute(1, 2, 0).cpu().numpy()
                                    write(pixels)
                            finally:
                                del a, b
                            progress("interpolating", source.count - 1, max(0, (source.stream.frames or 0) - 1))
                            first.close()
                            first, second = second, None
                            try:
                                second = next(frames)
                            except StopIteration:
                                pass
                        # Hold the final frame for one original-frame duration:
                        # N*m frames / (fps*m) exactly equals the source N/fps.
                        last = np.array(first, copy=True)
                        for _ in range(multiplier):
                            write(last)
                    for packet in video.encode(None):
                        output.mux(packet)
                    remux_audio(output, params["videoPath"], audio_map, source.origin, cancel)
                check_cancel(cancel)
                progress("verifying-video", 0, output_count)
                verify_output(str(transaction.temporary), source.count * multiplier, size, fps, cancel)
                transaction.publish(cancel)
                return {"path": params["outputPath"], "previewPath": params["previewPath"], "width": size[0], "height": size[1],
                        "frames": output_count, "fps": float(fps), "duration": source.count / float(source.fps), "hasAudio": bool(source.audio),
                        "seed": params["seed"], "engine": "video_interpolate", "method": "rife", "multiplier": multiplier,
                        "sourceFrames": source.count, "sourceFps": float(source.fps), "interpolationTailHoldFrames": multiplier - 1}
        except BaseException:
            self.reset()
            raise
        finally:
            if first is not None:
                first.close()
            if second is not None:
                second.close()
            # Warp grids are per-frame-size tensors, never an unbounded cache
            # across source videos. Keep only the small model for warm reuse.
            import sys
            module = sys.modules.get("rife_arch")
            if module is not None:
                module.backwarp_tenGrid.clear()
