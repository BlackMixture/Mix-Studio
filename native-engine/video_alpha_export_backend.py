"""Straight-alpha video and binary-alpha GIF exports, with decoded readback."""
from fractions import Fraction
from contextlib import ExitStack
from itertools import zip_longest
from pathlib import Path

from inference_core import NativeError, absolute_file, check_cancel, output_file, save_png
from video_media import OutputTransaction, VideoReader, remux_audio, transcode_opus


def capabilities():
    formats = {"prores": False, "webm": False, "gif": False}
    try:
        import av
        for name, codec in (("prores", "prores_ks"), ("webm", "libvpx-vp9")):
            try:
                av.Codec(codec, "w")
                if name == "webm":
                    av.Codec("libvpx-vp9", "r")
                    av.Codec("libopus", "w")
                formats[name] = True
            except Exception:
                pass
    except ImportError:
        pass
    try:
        import av
        from PIL import GifImagePlugin
        formats["gif"] = callable(GifImagePlugin.getdata) and callable(GifImagePlugin.getheader)
    except ImportError:
        pass
    return {"id": "video_alpha_export", "label": "Transparent video export", "video": True,
            "transparent": True, "available": any(formats.values()), "formats": formats,
            "maxFrames": 481, "preservesAudio": True,
            "gif": {"alphaThreshold": 128, "maxFps": 50, "preservesAudio": False, "timingQuantumMs": 10,
                    "sizes": ["compact", "original"], "defaultSize": "compact", "compactMaxEdge": 512}}


def validate(params):
    allowed = {"engine", "sourceVideoPath", "mattePath", "format", "quality", "gifSize", "outputPath", "previewPath", "jobId", "width", "height", "frames", "fps"}
    if not isinstance(params, dict) or set(params) - allowed:
        raise NativeError("invalid_params", "Choose supported transparent export options.")
    format_name = params.get("format", "prores")
    if format_name not in ("prores", "webm", "gif"):
        raise NativeError("invalid_params", "Choose ProRes 4444 MOV, VP9 alpha WebM, or transparent GIF.")
    quality = params.get("quality", "share")
    if (format_name == "webm" and quality not in ("share", "high")) or (format_name != "webm" and "quality" in params):
        raise NativeError("invalid_params", "Choose Share or High quality for WebM; GIF and ProRes use their fixed format settings.")
    gif_size = params.get("gifSize", "compact")
    if (format_name == "gif" and gif_size not in ("compact", "original")) or (format_name != "gif" and "gifSize" in params):
        raise NativeError("invalid_params", "Choose Compact or Original resolution for GIF.")
    return {"engine": "video_alpha_export", "format": format_name,
            **({"quality": quality} if format_name == "webm" else {}),
            **({"gifSize": gif_size} if format_name == "gif" else {}),
            "sourceVideoPath": absolute_file(params.get("sourceVideoPath"), "Source video"),
            "mattePath": absolute_file(params.get("mattePath"), "Alpha matte"),
            "outputPath": output_file(params.get("outputPath"), {"prores": ".mov", "webm": ".webm", "gif": ".gif"}[format_name]),
            "previewPath": output_file(params.get("previewPath"), ".png")}


def combine_frame(color, matte):
    """The matte is white=opaque, black=transparent; RGB remains unassociated."""
    from PIL import Image, ImageChops
    if color.width * matte.height != color.height * matte.width:
        raise NativeError("invalid_media", "The color video and matte must have the same aspect ratio.")
    ratio = color.width / matte.width
    if not 1 <= ratio <= 4:
        raise NativeError("invalid_media", "The matte must match the color video or its original resolution before upscaling (up to 4x).")
    red, green, blue = matte.split()
    try:
        if ImageChops.difference(red, green).getextrema()[1] > 2 or ImageChops.difference(red, blue).getextrema()[1] > 2:
            raise NativeError("invalid_media", "Choose a grayscale alpha matte, not a color video.")
    finally:
        red.close(); green.close(); blue.close()
    alpha = matte.convert("L")
    try:
        if alpha.size != color.size:
            resized = alpha.resize(color.size, Image.Resampling.LANCZOS)
            alpha.close()
            alpha = resized
        rgba = color.convert("RGBA")
        rgba.putalpha(alpha)
        return rgba
    finally:
        alpha.close()


def alpha_signature(image):
    """A bounded per-frame reference verifies that the encoder kept the alpha."""
    from PIL import Image
    alpha = image.getchannel("A")
    try:
        sample = alpha.resize((min(64, alpha.width), min(64, alpha.height)), Image.Resampling.NEAREST)
        try:
            return {"size": sample.size, "values": sample.tobytes(), "range": alpha.getextrema()}
        finally:
            sample.close()
    finally:
        alpha.close()


def gif_duration(index, fps):
    """Round cumulative frame boundaries, avoiding accumulating 24/30fps drift."""
    def ticks(frame):
        boundary = Fraction(frame * 100, 1) / fps
        return (boundary.numerator * 2 + boundary.denominator) // (2 * boundary.denominator)
    return (ticks(index + 1) - ticks(index)) * 10


def gif_frame(rgba):
    """Keep 255 color entries plus a dedicated transparent entry at alpha <128."""
    from PIL import Image
    with rgba.getchannel("A") as alpha:
        with alpha.point([255 if value < 128 else 0 for value in range(256)]) as transparent:
            with rgba.convert("RGB") as rgb:
                # Invisible source detail must not consume the color palette.
                rgb.paste((0, 0, 0), mask=transparent)
                indexed = rgb.quantize(colors=255, method=Image.Quantize.MEDIANCUT)
            palette = indexed.getpalette() or []
            indexed.putpalette((palette[:765] + [0] * 768)[:768])
            indexed.paste(255, mask=transparent)
    indexed.info["transparency"] = 255
    return indexed


def gif_dimensions(size, preset):
    scale = min(1, 512 / max(size)) if preset == "compact" else 1
    return tuple(max(1, round(value * scale)) for value in size)


def verify_gif(path, expected, size, fps, cancel):
    """Pillow decodes one frame at a time, including disposal and local palettes."""
    from PIL import Image
    count = 0
    with Image.open(path) as image:
        if image.format != "GIF" or image.size != size or image.info.get("loop") != 0:
            raise NativeError("invalid_output", "The GIF export has invalid dimensions or animation metadata.")
        while True:
            check_cancel(cancel)
            try:
                image.seek(count)
            except EOFError:
                break
            if count >= len(expected) or image.size != size:
                raise NativeError("invalid_output", "GIF export changed the frame count or dimensions.")
            if image.info.get("duration") != gif_duration(count, fps):
                raise NativeError("invalid_output", "GIF export changed its rounded frame timing.")
            with image.convert("RGBA") as rgba:
                if alpha_signature(rgba) != expected[count]:
                    raise NativeError("invalid_output", "The GIF transparency did not match the thresholded matte.")
            count += 1
    if count != len(expected):
        raise NativeError("invalid_output", "GIF export changed the source frame count.")


def export_gif(params, cancel, progress):
    """Bounded memory: one source/matte/palette frame, never an append_images list."""
    from PIL import GifImagePlugin
    signatures, durations, size = [], [], None
    progress("inspecting-video", 0, 0)
    with OutputTransaction(params["outputPath"], params["previewPath"], ".mix-alpha-export-") as transaction, \
         VideoReader(params["sourceVideoPath"], cancel) as source, VideoReader(params["mattePath"], cancel) as matte:
        if source.fps != matte.fps:
            raise NativeError("invalid_media", "The color video and matte must have identical frame rates.")
        if source.fps > 50:
            raise NativeError("invalid_media", "GIF export supports up to 50 fps for reliable playback. Choose WebM or ProRes for this video.")
        with transaction.temporary.open("wb") as output:
            for color, alpha in zip_longest(source.frames(), matte.frames()):
                try:
                    check_cancel(cancel)
                    if color is None or alpha is None:
                        raise NativeError("invalid_media", "The color video and matte must have identical decoded frame counts.")
                    rgba = combine_frame(color, alpha)
                    size = gif_dimensions(rgba.size, params.get("gifSize", "compact"))
                    if rgba.size != size:
                        from PIL import Image
                        resized = rgba.resize(size, Image.Resampling.LANCZOS)
                        rgba.close(); rgba = resized
                    with rgba, gif_frame(rgba) as indexed:
                        check_cancel(cancel)
                        with indexed.convert("RGBA") as binary:
                            signatures.append(alpha_signature(binary))
                            if len(signatures) == 1:
                                save_png(binary, params["previewPath"], {"engine": "video_alpha_export", "transparent": True,
                                         "format": "gif", "gifSize": params.get("gifSize", "compact"), "alphaThreshold": 128, "seed": 0}, cancel)
                                transaction.preview_created = True
                                # RGBA conversion can leave Pillow's core palette
                                # in RGBA mode. GIF requires exactly RGB triplets.
                                indexed.putpalette(indexed.getpalette("RGB"))
                                header, _ = GifImagePlugin.getheader(indexed, info={"loop": 0, "transparency": 255,
                                                                        "background": 255, "optimize": False})
                                for block in header: output.write(block)
                        duration = gif_duration(len(signatures) - 1, source.fps)
                        durations.append(duration)
                        # Full frames with disposal=2 prevent old opaque pixels from
                        # surviving when the next matte makes that area transparent.
                        for block in GifImagePlugin.getdata(indexed, duration=duration, disposal=2, transparency=255,
                                                           include_color_table=True, optimize=False):
                            check_cancel(cancel)
                            output.write(block)
                        progress("exporting-alpha", len(signatures), source.stream.frames or 0)
                finally:
                    if color is not None: color.close()
                    if alpha is not None: alpha.close()
            output.write(b";")
        progress("verifying-alpha", 0, len(signatures))
        verify_gif(transaction.temporary, signatures, size, source.fps, cancel)
        transaction.publish(cancel)
        duration = sum(durations) / 1000
        return {"path": params["outputPath"], "previewPath": params["previewPath"],
                "width": size[0], "height": size[1], "sourceWidth": source.size[0], "sourceHeight": source.size[1], "frames": len(signatures),
                "fps": len(signatures) / duration, "duration": duration, "sourceFps": float(source.fps),
                "hasAudio": False, "audioTranscoded": False, "transparent": True, "format": "gif",
                "alphaThreshold": 128, "transparencyMode": "binary", "timingQuantumMs": 10, "gifSize": params.get("gifSize", "compact"),
                "engine": "video_alpha_export"}


def alpha_error(actual, expected):
    """Compare every pixel; sparse hair/edge errors must survive verification."""
    import numpy as np
    differences = np.abs(actual.astype(np.int16) - expected.astype(np.int16))
    return {"max": int(differences.max()), "sum": int(differences.sum()), "pixels": differences.size,
            "over16": int(np.count_nonzero(differences > 16)),
            "over32": int(np.count_nonzero(differences > 32))}


def check_alpha_error(error, format_name, quality):
    """Bound opacity loss and codec ringing separately, including thin details.

    Full-frame mean limits are below 0.8%/0.4% of alpha's range. Sparse edge
    ringing may exceed 16 levels, but cannot erase a line or affect a sizeable
    area. High additionally caps every pixel at 32; Share allows a few isolated
    pixels up to 40, with a stricter clip-wide tail check in verify_alpha.
    """
    pixels = error["pixels"]
    maximum, mean = (2, 2) if format_name == "prores" else (32, 1) if quality == "high" else (40, 2)
    invalid = error["max"] > maximum or error["sum"] / pixels > mean
    if format_name == "webm":
        invalid |= error["over16"] / pixels > (0.000025 if quality == "high" else 0.0001)
        invalid |= error["over32"] / pixels > (0 if quality == "high" else 0.00001)
    if invalid:
        raise NativeError("alpha_quality", "The compressed alpha channel did not preserve the matte closely enough. Choose ProRes for higher alpha fidelity.")


def verify_alpha(path, format_name, expected, size, fps, cancel, quality="share", matte_path=None):
    """Read the entire alpha against a second streamed matte, never retaining frames.

    Use libvpx explicitly: FFmpeg's native VP9 decoder can discard alpha. The
    small expected signatures remain useful for existing fixtures; production
    always supplies matte_path so narrow structures are checked at full size.
    """
    import av
    import numpy as np
    from PIL import Image
    count, largest_error, total_error, samples, over16, over32 = 0, 0, 0, 0, 0, 0
    with ExitStack() as stack:
        source = stack.enter_context(av.open(str(path)))
        matte = stack.enter_context(VideoReader(matte_path, cancel)) if matte_path else None
        if matte and matte.fps != fps:
            raise NativeError("invalid_media", "The matte frame rate changed during export.")
        matte_frames = matte.frames() if matte else None
        if not source.streams.video:
            raise NativeError("invalid_output", "The transparent export has no video stream.")
        stream = source.streams.video[0]
        decoder = None
        if format_name == "webm":
            decoder = av.CodecContext.create("libvpx-vp9", "r")
            decoder.extradata = stream.codec_context.extradata
        def decoded():
            if decoder is None:
                yield from source.decode(video=0)
            else:
                for packet in source.demux(stream):
                    yield from decoder.decode(packet)
        origin = None
        for frame in decoded():
            check_cancel(cancel)
            if count >= len(expected) or (frame.width, frame.height) != size:
                raise NativeError("invalid_output", "Transparent export changed the frame count or dimensions.")
            if not any(component.is_alpha for component in frame.format.components):
                raise NativeError("invalid_output", "The encoder did not preserve an alpha channel.")
            timestamp = Fraction(frame.pts) * frame.time_base if frame.pts is not None and frame.time_base else None
            if timestamp is None:
                raise NativeError("invalid_output", "Transparent export lost its frame timestamps.")
            if origin is None:
                origin = timestamp
            if abs(timestamp - origin - count / fps) > min(frame.time_base, 1 / fps / 4):
                raise NativeError("invalid_output", "Transparent export changed the source frame timing.")
            # RGBA ndarray is needed because VideoFrame.to_image() returns RGB.
            pixels = frame.to_ndarray(format="rgba")
            if matte_frames is not None:
                reference = next(matte_frames, None)
                if reference is None:
                    raise NativeError("invalid_media", "The matte frame count changed during export.")
                with reference, reference.convert("L") as opacity:
                    with opacity.resize(size, Image.Resampling.LANCZOS) as resized:
                        error = alpha_error(pixels[:, :, 3], np.asarray(resized))
            else:
                with Image.fromarray(pixels, "RGBA") as image:
                    actual = alpha_signature(image)
                wanted = expected[count]
                error = alpha_error(np.frombuffer(actual["values"], dtype=np.uint8), np.frombuffer(wanted["values"], dtype=np.uint8))
            check_alpha_error(error, format_name, quality)
            largest_error = max(largest_error, error["max"])
            total_error += error["sum"]; samples += error["pixels"]
            over16 += error["over16"]; over32 += error["over32"]
            count += 1
        if matte_frames is not None:
            extra = next(matte_frames, None)
            if extra is not None:
                extra.close()
                raise NativeError("invalid_media", "The matte frame count changed during export.")
    if count != len(expected):
        raise NativeError("invalid_output", "Transparent export changed the source frame count.")
    if format_name == "webm" and over32 / samples > (0 if quality == "high" else 0.000001):
        raise NativeError("alpha_quality", "The compressed alpha channel did not preserve fine edges closely enough. Choose ProRes for higher alpha fidelity.")
    return {"alphaMaxError": largest_error, "alphaMeanError": total_error / samples,
            "alphaErrorOver16": over16 / samples, "alphaErrorOver32": over32 / samples}


class VideoAlphaExportBackend:
    def reset(self):
        pass

    def generate(self, params, cancel, progress):
        check_cancel(cancel)
        format_name = params["format"]
        if not capabilities()["formats"][format_name]:
            raise NativeError("codec_missing", "This runtime does not contain the selected transparent export codec.")
        if format_name == "gif":
            return export_gif(params, cancel, progress)
        attempts = (20, 12) if params.get("quality") == "high" else (28, 20)
        if format_name != "webm":
            return self._export_video(params, cancel, progress, None)
        for attempt, crf in enumerate(attempts):
            check_cancel(cancel)
            try:
                result = self._export_video(params, cancel, progress, crf)
                return {**result, "codecCrf": crf, "alphaQualityRetried": attempt > 0}
            except NativeError as error:
                if error.code != "alpha_quality" or attempt == len(attempts) - 1:
                    raise
                check_cancel(cancel)
                progress("retrying-alpha-quality", 0, 0)

    def _export_video(self, params, cancel, progress, crf):
        import av
        import numpy as np
        format_name = params["format"]
        signatures = []
        progress("inspecting-video", 0, 0)
        with OutputTransaction(params["outputPath"], params["previewPath"], ".mix-alpha-export-") as transaction, \
             VideoReader(params["sourceVideoPath"], cancel) as source, VideoReader(params["mattePath"], cancel) as matte:
            if source.fps != matte.fps:
                raise NativeError("invalid_media", "The color video and matte must have identical frame rates.")
            if len(source.audio) > 1:
                raise NativeError("unsupported_audio", "Transparent export currently supports one soundtrack.")
            if format_name == "prores" and any(s.codec_context.name not in ("aac", "mp3", "alac", "pcm_s16le", "pcm_s24le") for s in source.audio):
                raise NativeError("unsupported_audio", "This soundtrack cannot be copied into MOV; choose WebM to transcode it to Opus.")
            with av.open(str(transaction.temporary), "w", format="mov" if format_name == "prores" else "webm") as output:
                video = None
                if format_name == "prores":
                    audio_map = {s.index: output.add_stream_from_template(s) for s in source.audio}
                else:
                    audio_map = {}
                    for s in source.audio:
                        audio = output.add_stream("libopus", rate=48000)
                        audio.layout = s.codec_context.layout.name
                        audio.bit_rate = 192000
                        audio_map[s.index] = audio
                for color, alpha in zip_longest(source.frames(), matte.frames()):
                    try:
                        check_cancel(cancel)
                        if color is None or alpha is None:
                            raise NativeError("invalid_media", "The color video and matte must have identical decoded frame counts.")
                        rgba = combine_frame(color, alpha)
                        try:
                            if video is None:
                                video = output.add_stream("prores_ks" if format_name == "prores" else "libvpx-vp9", rate=source.fps)
                                video.width, video.height = color.size
                                video.pix_fmt = "yuva444p10le" if format_name == "prores" else "yuva420p"
                                video.options = ({"profile": "4", "alpha_bits": "16", "vendor": "apl0"} if format_name == "prores" else
                                                 {"crf": str(crf), "b": "0", "row-mt": "1",
                                                  "auto-alt-ref": "0", "deadline": "good", "cpu-used": "4"})
                                if format_name == "webm":
                                    video.bit_rate = 0
                                    video.metadata["alpha_mode"] = "1"
                                save_png(rgba, params["previewPath"], {"engine": "video_alpha_export", "transparent": True, "format": format_name, "seed": 0}, cancel)
                                transaction.preview_created = True
                            frame = av.VideoFrame.from_ndarray(np.asarray(rgba), format="rgba")
                            frame.pts, frame.time_base = len(signatures), 1 / source.fps
                            signatures.append(alpha_signature(rgba))
                            for packet in video.encode(frame):
                                output.mux(packet)
                            progress("exporting-alpha", len(signatures), source.stream.frames or 0)
                        finally:
                            rgba.close()
                    finally:
                        if color is not None: color.close()
                        if alpha is not None: alpha.close()
                for packet in video.encode(None):
                    output.mux(packet)
                progress("preserving-audio", 0, 0)
                if format_name == "prores":
                    remux_audio(output, params["sourceVideoPath"], audio_map, source.origin, cancel)
                else:
                    transcode_opus(output, params["sourceVideoPath"], audio_map, source.origin, cancel)
            progress("verifying-alpha", 0, len(signatures))
            alpha_quality = verify_alpha(transaction.temporary, format_name, signatures, source.size, source.fps, cancel,
                                         params.get("quality", "share"), params["mattePath"])
            transaction.publish(cancel)
            return {"path": params["outputPath"], "previewPath": params["previewPath"],
                    "width": source.size[0], "height": source.size[1], "frames": len(signatures),
                    "fps": float(source.fps), "duration": len(signatures) / float(source.fps),
                    "hasAudio": bool(source.audio), "transparent": True, "format": format_name,
                    "audioTranscoded": bool(source.audio) and format_name == "webm",
                    **alpha_quality, **({"quality": params.get("quality", "share")} if format_name == "webm" else {}), "engine": "video_alpha_export"}
