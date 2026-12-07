"""Temporal SeedVR2 video restoration with bounded batches and audio remuxing."""
from fractions import Fraction
from pathlib import Path
import shutil
import tempfile

from inference_core import NativeError, absolute_file, check_cancel, number, output_file, save_png
from seedvr2_backend import SeedVR2Backend


def capabilities():
    return {"id": "video_upscale", "label": "SeedVR2 video upscale", "video": True,
            "upscale": True, "methods": ["seedvr2"], "preservesAudio": True, "maxScale": 4}


def validate(params):
    if not isinstance(params, dict) or set(params) - {"engine", "method", "videoPath", "models", "scale", "seed", "outputPath", "previewPath", "jobId", "width", "height", "frames", "fps"}:
        raise NativeError("invalid_params", "Choose supported video upscale options.")
    if params.get("method", "seedvr2") != "seedvr2":
        raise NativeError("unsupported_feature", "Native video restoration currently uses SeedVR2.")
    models = params.get("models")
    if not isinstance(models, dict) or set(models) != {"model", "vae"}:
        raise NativeError("model_missing", "Select the SeedVR2 model and VAE.")
    return {"engine": "video_upscale", "method": "seedvr2",
            "videoPath": absolute_file(params.get("videoPath"), "Source video"),
            "models": {role: absolute_file(value, role, ".safetensors") for role, value in models.items()},
            "scale": number(params.get("scale", 2), "scale", 1, 4),
            "seed": number(params.get("seed", 0), "seed", 0, 2**53-1, True),
            "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params.get("previewPath"), ".png")}


def temporal_batches(iterator, size=9):
    """Yield overlapping 4n+1 batches; the caller owns and closes each image."""
    carry = None
    while True:
        batch = [carry] if carry is not None else []
        for _ in range(size - len(batch)):
            try:
                batch.append(next(iterator))
            except StopIteration:
                break
        if not batch or (carry is not None and len(batch) == 1):
            if carry is not None:
                carry.close()
            break
        final = len(batch) < size
        yield batch, final
        carry = None if final else batch[-1]
        if final:
            break


class VideoUpscaleBackend:
    def __init__(self):
        self.restorer = SeedVR2Backend()

    def reset(self):
        self.restorer.reset()

    def generate(self, params, cancel, progress):
        import av
        import numpy as np
        from PIL import Image
        check_cancel(cancel)
        target = Path(params["outputPath"])
        temporary = None
        created = poster_created = False
        held = None
        count = 0
        try:
            with tempfile.NamedTemporaryFile(prefix=".mix-video-upscale-", suffix=".mp4", dir=target.parent, delete=False) as stream:
                temporary = Path(stream.name)
            with av.open(params["videoPath"]) as source:
                if not source.streams.video:
                    raise NativeError("invalid_media", "The source has no video stream.")
                stream = source.streams.video[0]
                fps = stream.average_rate or stream.guessed_rate
                if not fps or not 1 <= float(fps) <= 60:
                    raise NativeError("invalid_media", "Choose a video with a frame rate from 1 to 60 fps.")
                fps = Fraction(fps)
                if stream.frames and stream.frames > 481:
                    raise NativeError("invalid_media", "Native video restoration currently supports up to 481 frames.")
                audio_streams = list(source.streams.audio)
                if any(part.codec_context.name not in ("aac", "mp3", "alac") for part in audio_streams):
                    raise NativeError("unsupported_audio", "This video soundtrack cannot be preserved in MP4. Use an AAC, MP3, or ALAC soundtrack.")
                decoded = 0
                dimensions = None
                def frames():
                    nonlocal decoded, dimensions
                    for frame in source.decode(video=0):
                        check_cancel(cancel)
                        decoded += 1
                        if decoded > 481:
                            raise NativeError("invalid_media", "Native video restoration currently supports up to 481 frames.")
                        size = (frame.width, frame.height)
                        if dimensions is not None and size != dimensions:
                            raise NativeError("invalid_media", "Video frame dimensions changed midstream.")
                        dimensions = size
                        yield frame.to_image().convert("RGB")
                with av.open(str(temporary), "w", format="mp4", options={"movflags": "+faststart"}) as output:
                    video = None
                    audio_map = {part.index: output.add_stream_from_template(part) for part in audio_streams}
                    def write(pixels):
                        nonlocal count, poster_created
                        check_cancel(cancel)
                        frame = av.VideoFrame.from_ndarray(pixels, format="rgb24")
                        frame.pts, frame.time_base = count, 1 / fps
                        for packet in video.encode(frame):
                            output.mux(packet)
                        if count == 0:
                            image = Image.fromarray(pixels)
                            try:
                                save_png(image, params["previewPath"], {"backend": "native", "engine": "video_upscale", "method": "seedvr2", "seed": params["seed"]}, cancel)
                                poster_created = True
                            finally:
                                image.close()
                        count += 1
                    for batch, final in temporal_batches(frames()):
                        try:
                            width = round(batch[0].width * params["scale"])
                            height = round(batch[0].height * params["scale"])
                            if width % 2 or height % 2 or max(width, height) > 4096 or width * height > 8388608:
                                raise NativeError("invalid_params", "Video upscale output must have even dimensions, up to 4096 per side and eight megapixels.")
                            if video is None:
                                video = output.add_stream("libx264", rate=fps)
                                video.width, video.height, video.pix_fmt = width, height, "yuv420p"
                                video.options = {"crf": "16", "preset": "medium"}
                            progress("restoring-video", count, stream.frames or 0)
                            # Each temporal batch uses the same seed and one
                            # shared overlap frame to avoid independent-frame noise.
                            restored = self.restorer.restore_images(batch, params, cancel,
                                lambda stage, _step, _total: progress(stage, count, stream.frames or 0))
                            if held is not None:
                                restored[0] = ((restored[0].astype(np.uint16) + held.astype(np.uint16)) // 2).astype(np.uint8)
                            for pixels in restored if final else restored[:-1]:
                                write(pixels)
                            held = None if final else restored[-1].copy()
                        finally:
                            for image in batch if final else batch[:-1]:
                                image.close()
                    if held is not None:
                        write(held)
                    if video is None or count != decoded:
                        raise NativeError("invalid_output", "Video restoration did not preserve the source frame count.")
                    for packet in video.encode():
                        output.mux(packet)
                    # Remux the original encoded soundtrack with its timestamps.
                    # No resampling or new audio generation is performed.
                    if audio_map:
                        with av.open(params["videoPath"]) as audio_source:
                            for packet in audio_source.demux(*audio_source.streams.audio):
                                check_cancel(cancel)
                                if packet.dts is None or packet.stream.index not in audio_map:
                                    continue
                                packet.stream = audio_map[packet.stream.index]
                                output.mux(packet)
                    progress("saving", count, count)
            check_cancel(cancel)
            with target.open("xb") as destination, temporary.open("rb") as source:
                created = True
                shutil.copyfileobj(source, destination)
            check_cancel(cancel)
            return {"path": str(target), "previewPath": params["previewPath"], "width": width, "height": height,
                    "frames": count, "fps": float(fps), "duration": count / float(fps), "hasAudio": bool(audio_streams),
                    "method": "seedvr2", "seed": params["seed"]}
        except BaseException:
            if created:
                target.unlink(missing_ok=True)
            if poster_created:
                Path(params["previewPath"]).unlink(missing_ok=True)
            raise
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
