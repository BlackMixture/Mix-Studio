"""Standalone NVIDIA RTX Video Super Resolution through NVIDIA's VFX SDK.

The separately installed, pinned nvidia-vfx wheel supplies the proprietary
runtime. No graph application, node implementation, or alternative upscaler is
loaded. API: https://docs.nvidia.com/maxine/vfx-python/latest/index.html
"""
import importlib.metadata
import sys

from inference_core import NativeError, absolute_file, check_cancel, number, output_file, save_png
from video_media import OutputTransaction, VideoReader, remux_audio

SDK_VERSION = "0.1.0.1"
QUALITIES = ("LOW", "MEDIUM", "HIGH", "ULTRA")


def capabilities():
    reason, version, available = "Install the NVIDIA RTX Video runtime in desktop setup.", None, False
    if sys.platform != "win32":
        reason = "RTX Video is currently supported by the Windows NVIDIA runtime."
    else:
        try:
            version = importlib.metadata.version("nvidia-vfx")
            if version != SDK_VERSION:
                reason = "Update the desktop engine to install the supported NVIDIA RTX Video runtime."
            else:
                import nvvfx
                if not hasattr(nvvfx, "VideoSuperRes"):
                    raise ImportError("VideoSuperRes is missing")
                available, reason = True, None
        except Exception:
            pass
    return {"id": "video_rtx_upscale", "label": "RTX Video Super Resolution", "video": True,
            "upscale": True, "available": available, "reason": reason, "sdkVersion": version,
            "scales": [2, 4], "qualities": list(QUALITIES), "preservesAudio": True, "maxFrames": 481}


def validate(params):
    allowed = {"engine", "videoPath", "scale", "quality", "outputPath", "previewPath", "jobId", "width", "height", "frames", "fps"}
    if not isinstance(params, dict) or set(params) - allowed:
        raise NativeError("invalid_params", "Choose supported RTX Video options.")
    quality = params.get("quality", "ULTRA")
    if quality not in QUALITIES:
        raise NativeError("invalid_params", "Choose an RTX Video quality from LOW, MEDIUM, HIGH, or ULTRA.")
    return {"engine": "video_rtx_upscale", "videoPath": absolute_file(params.get("videoPath"), "Source video"),
            "scale": number(params.get("scale", 2), "scale", 1, 4), "quality": quality,
            "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params.get("previewPath"), ".png")}


def dimensions(size, scale):
    width, height = (size[0] * scale, size[1] * scale)
    if int(width) != width or int(height) != height or int(width) % 2 or int(height) % 2 or max(width, height) > 4096 or width * height > 8388608:
        raise NativeError("invalid_params", "RTX output must have exact even dimensions, up to 4096 per side and eight megapixels.")
    return int(width), int(height)


def run_frame(effect, tensor):
    """The SDK owns its output buffer: synchronize and clone before reuse."""
    import torch
    torch.cuda.synchronize(tensor.device)
    output = torch.from_dlpack(effect.run(tensor).image).clone()
    torch.cuda.synchronize(tensor.device)
    if output.ndim != 3 or output.shape[0] != 3 or not torch.isfinite(output).all().item():
        raise NativeError("invalid_output", "NVIDIA RTX Video returned invalid pixels.")
    return output


def smoke_test():
    """Installer-only genuine CUDA/SDK operation; never downloads assets."""
    import torch
    import nvvfx
    if not torch.cuda.is_available():
        raise NativeError("cuda_unavailable", "NVIDIA RTX Video needs a supported NVIDIA GPU and driver.")
    # NVIDIA recommends a 360p minimum for VSR. A deterministic color ramp
    # catches SDK/driver failures that return black despite a successful call.
    row = torch.linspace(0.1, 0.9, 640, device="cuda", dtype=torch.float32)
    frame = row.expand(3, 360, 640).contiguous()
    with nvvfx.VideoSuperRes(nvvfx.effects.QualityLevel.HIGH) as effect:
        effect.output_width, effect.output_height = 1280, 720
        effect.load()
        pixels = run_frame(effect, frame)
        if tuple(pixels.shape) != (3, 720, 1280) or pixels.mean().item() < 0.1 or pixels.std().item() < 0.05:
            raise NativeError("rtx_unavailable", "NVIDIA RTX Video did not produce a valid test image with this driver.")
    return {"available": True, "sdkVersion": importlib.metadata.version("nvidia-vfx"), "width": 1280, "height": 720}


class VideoRTXBackend:
    def reset(self):
        pass

    def generate(self, params, cancel, progress):
        import av
        import numpy as np
        import torch
        from PIL import Image
        check_cancel(cancel)
        state = capabilities()
        if not state["available"]:
            raise NativeError("rtx_unavailable", state["reason"])
        import nvvfx
        if not torch.cuda.is_available():
            raise NativeError("cuda_unavailable", "NVIDIA RTX Video requires a supported NVIDIA GPU.")
        count = 0
        progress("inspecting-video", 0, 0)
        with OutputTransaction(params["outputPath"], params["previewPath"], ".mix-rtx-video-") as transaction, \
             VideoReader(params["videoPath"], cancel) as source:
            if any(s.codec_context.name not in ("aac", "mp3", "alac") for s in source.audio):
                raise NativeError("unsupported_audio", "RTX MP4 output requires an AAC, MP3, or ALAC soundtrack to preserve encoded audio.")
            with av.open(str(transaction.temporary), "w", format="mp4", options={"movflags": "+faststart"}) as output, \
                 nvvfx.VideoSuperRes(getattr(nvvfx.effects.QualityLevel, params["quality"])) as effect:
                audio_map = {s.index: output.add_stream_from_template(s) for s in source.audio}
                video = None
                for image in source.frames():
                    try:
                        check_cancel(cancel)
                        if video is None:
                            width, height = dimensions(image.size, params["scale"])
                            effect.output_width, effect.output_height = width, height
                            progress("loading-rtx", 0, 0)
                            effect.load()
                            check_cancel(cancel)
                            video = output.add_stream("libx264", rate=source.fps)
                            video.width, video.height, video.pix_fmt = width, height, "yuv420p"
                            video.options = {"crf": "16", "preset": "medium"}
                        tensor = torch.from_numpy(np.array(image, copy=True)).to(device="cuda", dtype=torch.float32).permute(2, 0, 1).div_(255).contiguous()
                        with torch.inference_mode():
                            restored = run_frame(effect, tensor)
                            if tuple(restored.shape) != (3, height, width):
                                raise NativeError("invalid_output", "NVIDIA RTX Video changed the requested dimensions.")
                            pixels = restored.clamp(0, 1).mul(255).round().to(dtype=torch.uint8).permute(1, 2, 0).cpu().numpy()
                        check_cancel(cancel)
                        frame = av.VideoFrame.from_ndarray(pixels, format="rgb24")
                        frame.pts, frame.time_base = count, 1 / source.fps
                        for packet in video.encode(frame):
                            output.mux(packet)
                        if count == 0:
                            poster = Image.fromarray(pixels)
                            try:
                                save_png(poster, params["previewPath"], {"engine": "video_rtx_upscale", "quality": params["quality"], "scale": params["scale"], "seed": 0}, cancel)
                                transaction.preview_created = True
                            finally:
                                poster.close()
                        count += 1
                        progress("upscaling-rtx", count, source.stream.frames or 0)
                    finally:
                        image.close()
                for packet in video.encode(None):
                    output.mux(packet)
                remux_audio(output, params["videoPath"], audio_map, source.origin, cancel)
            check_cancel(cancel)
            progress("verifying-video", 0, count)
            with VideoReader(str(transaction.temporary), cancel) as encoded:
                for checked in encoded.frames():
                    checked.close()
                if encoded.count != count or encoded.size != (width, height) or encoded.fps != source.fps:
                    raise NativeError("invalid_output", "RTX video encoding changed the frame count, dimensions, or frame rate.")
            transaction.publish(cancel)
            return {"path": params["outputPath"], "previewPath": params["previewPath"], "width": width, "height": height,
                    "frames": count, "fps": float(source.fps), "duration": count / float(source.fps),
                    "hasAudio": bool(source.audio), "engine": "video_rtx_upscale", "method": "rtx",
                    "scale": params["scale"], "quality": params["quality"], "sdkVersion": SDK_VERSION}
