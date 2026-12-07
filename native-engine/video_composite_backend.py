"""CPU-only, bounded side-by-side driving-video and generated-result comparison."""
from fractions import Fraction

from inference_core import NativeError, absolute_file, check_cancel, number, output_file, save_png
from video_media import OutputTransaction, VideoReader, remux_audio

MAX_FRAMES = 481
SPACING = 8


def capabilities():
    available = False
    try:
        import av
        from PIL import Image
        av.Codec("libx264", "w")
        available = callable(Image.new)
    except Exception:
        pass
    return {"id": "video_composite", "label": "Side-by-side video", "available": available,
            "video": True, "cpuOnly": True, "maxFrames": MAX_FRAMES, "preservesAudio": True}


def validate(params):
    allowed = {"engine", "driveVideoPath", "sourceVideoPath", "driveStartSeconds", "outputPath", "previewPath", "jobId"}
    if not isinstance(params, dict) or set(params) - allowed:
        raise NativeError("invalid_params", "Choose a saved SCAIL result for a side-by-side comparison.")
    return {"engine": "video_composite", "driveVideoPath": absolute_file(params.get("driveVideoPath"), "Driving video"),
            "sourceVideoPath": absolute_file(params.get("sourceVideoPath"), "Generated video"),
            "driveStartSeconds": number(params.get("driveStartSeconds", 0), "Driving video start", 0, 86400),
            "outputPath": output_file(params.get("outputPath"), ".mp4"),
            "previewPath": output_file(params.get("previewPath"), ".png")}


def display_image(frame):
    """Use decoded orientation, never encoded-width/container rotation guesses."""
    from PIL import Image
    image = frame.to_image().convert("RGB")
    try:
        rotation = float(getattr(frame, "rotation", 0) or 0) % 360
        if rotation not in (0, 90, 180, 270):
            raise NativeError("invalid_media", "The driving video has an unsupported display rotation.")
        if rotation:
            rotated = image.transpose({90: Image.Transpose.ROTATE_90, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_270}[rotation])
            image.close()
            image = rotated
        if min(image.size) < 2 or max(image.size) > 4096 or image.width * image.height > 8388608:
            raise NativeError("invalid_media", "Driving video dimensions exceed the supported limit.")
        return image
    except BaseException:
        image.close()
        raise


class DriveSampler:
    """Seek once and keep only adjacent decoded frames, including VFR phone inputs."""
    def __init__(self, path, start, fps, cancel):
        import av
        self.container = av.open(path)
        self.cancel, self.current, self.next = cancel, None, None
        self.decoded, self.size, self.last_time = 0, None, None
        try:
            if not self.container.streams.video:
                raise NativeError("invalid_media", "The driving file has no video stream.")
            self.stream = self.container.streams.video[0]
            rate = self.stream.average_rate or self.stream.guessed_rate
            if not rate or not 1 <= float(rate) <= 240:
                raise NativeError("invalid_media", "The driving video must be from 1 to 240 fps.")
            self.rate, self.start = Fraction(rate), Fraction(str(start))
            # Reading the first timestamp establishes the actual playback origin.
            first = next(self.container.decode(video=0), None)
            if first is None or first.pts is None or not first.time_base:
                raise NativeError("invalid_media", "The driving video has no timestamped frames.")
            self.origin = Fraction(first.pts) * first.time_base
            self.container.seek(int((self.origin + self.start) / self.stream.time_base), stream=self.stream, backward=True, any_frame=False)
            self.iterator = iter(self.container.decode(video=0))
            # Bound even corrupt streams with endless/repeated timestamps. This
            # covers a maximum-length comparison at the highest input rate.
            self.decode_limit = int(MAX_FRAMES * 240 / fps) + 2048
            self.next = self._read()
        except BaseException:
            self.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()

    def close(self):
        for sample in (self.current, self.next):
            if sample:
                sample[2].close()
        self.current = self.next = None
        self.container.close()

    def _read(self):
        check_cancel(self.cancel)
        frame = next(self.iterator, None)
        if frame is None:
            return None
        self.decoded += 1
        if self.decoded > self.decode_limit or frame.pts is None or not frame.time_base:
            raise NativeError("invalid_media", "The driving video has invalid frame timestamps.")
        timestamp = Fraction(frame.pts) * frame.time_base - self.origin
        if self.last_time is not None and timestamp <= self.last_time:
            raise NativeError("invalid_media", "The driving video has non-increasing frame timestamps.")
        self.last_time = timestamp
        duration = Fraction(frame.duration) * frame.time_base if getattr(frame, "duration", 0) else 1 / self.rate
        image = display_image(frame)
        if self.size is not None and image.size != self.size:
            image.close()
            raise NativeError("invalid_media", "Driving video dimensions changed midstream.")
        self.size = image.size
        return timestamp, duration, image

    def sample(self, relative_time):
        target = self.start + relative_time
        while self.next is not None and self.next[0] <= target:
            if self.current:
                self.current[2].close()
            self.current, self.next = self.next, None
            self.next = self._read()
        if self.current is None:
            if self.next is None or self.next[0] - target > 1 / self.rate / 2:
                raise NativeError("invalid_media", "The driving video does not cover the selected trim.")
            return self.next[2]
        if self.next is None:
            if target >= self.current[0] + self.current[1]:
                raise NativeError("invalid_media", "The driving video ends before the generated result. Choose a shorter trim.")
            return self.current[2]
        return min((self.current, self.next), key=lambda sample: abs(sample[0] - target))[2]


def comparison_frame(drive, result):
    from PIL import Image
    height = result.height
    left_width = max(2, round(drive.width * height / drive.height / 2) * 2)
    width = left_width + SPACING + result.width
    if width > 8192 or width * height > 16777216:
        raise NativeError("invalid_media", "The side-by-side output exceeds 8192 pixels or sixteen megapixels.")
    canvas = Image.new("RGB", (width, height), "black")
    try:
        with drive.resize((left_width, height), Image.Resampling.LANCZOS) as left:
            canvas.paste(left, (0, 0))
        canvas.paste(result, (left_width + SPACING, 0))
        return canvas
    except BaseException:
        canvas.close()
        raise


class VideoCompositeBackend:
    def reset(self):
        pass

    def generate(self, params, cancel, progress):
        import av
        progress("compositing-video", 0, 0)
        count, width, height = 0, None, None
        with VideoReader(params["sourceVideoPath"], cancel, MAX_FRAMES) as source, \
                DriveSampler(params["driveVideoPath"], params["driveStartSeconds"], source.fps, cancel) as drive, \
                OutputTransaction(params["outputPath"], params["previewPath"], ".mix-comparison-") as transaction:
            if any(stream.codec_context.name not in ("aac", "mp3", "alac") for stream in source.audio):
                raise NativeError("unsupported_audio", "The generated soundtrack cannot be copied into MP4.")
            with av.open(str(transaction.temporary), "w", format="mp4", options={"movflags": "+faststart"}) as output:
                audio_map = {stream.index: output.add_stream_from_template(stream) for stream in source.audio}
                video = None
                for image in source.frames():
                    try:
                        with comparison_frame(drive.sample(Fraction(count, 1) / source.fps), image) as combined:
                            check_cancel(cancel)
                            if video is None:
                                width, height = combined.size
                                video = output.add_stream("libx264", rate=source.fps)
                                video.width, video.height, video.pix_fmt = width, height, "yuv420p"
                                video.codec_context.thread_count = 2
                                # No multi-frame encoder lookahead: comparison
                                # memory stays bounded at large source sizes.
                                video.options = {"crf": "16", "preset": "medium", "tune": "zerolatency"}
                            frame = av.VideoFrame.from_image(combined)
                            frame.pts, frame.time_base = count, 1 / source.fps
                            for packet in video.encode(frame):
                                output.mux(packet)
                            if count == 0:
                                save_png(combined, params["previewPath"], {"engine": "video_composite", "seed": 0}, cancel)
                                transaction.preview_created = True
                    finally:
                        image.close()
                    count += 1
                    progress("compositing-video", count, source.stream.frames or 0)
                for packet in video.encode(None):
                    output.mux(packet)
                progress("preserving-audio", count, count)
                remux_audio(output, params["sourceVideoPath"], audio_map, source.origin, cancel)
            progress("verifying-video", 0, count)
            with VideoReader(str(transaction.temporary), cancel, MAX_FRAMES) as encoded:
                # Composite width may exceed VideoReader's ordinary 4096 cap.
                # Bound composition itself and verify with direct frames below.
                for frame in encoded.container.decode(video=0):
                    check_cancel(cancel)
                    if frame.width != width or frame.height != height or frame.pts is None or not frame.time_base:
                        raise NativeError("invalid_output", "Comparison encoding changed its dimensions or timing.")
                    timestamp = Fraction(frame.pts) * frame.time_base
                    if encoded.origin is None:
                        encoded.origin = timestamp
                    if abs(timestamp - encoded.origin - encoded.count / source.fps) > min(frame.time_base, 1 / source.fps / 4):
                        raise NativeError("invalid_output", "Comparison encoding changed its frame timing.")
                    encoded.count += 1
                    if encoded.count > count:
                        raise NativeError("invalid_output", "Comparison encoding added frames.")
                if encoded.count != count or encoded.fps != source.fps:
                    raise NativeError("invalid_output", "Comparison encoding changed its frame count or rate.")
            transaction.publish(cancel)
            return {"path": params["outputPath"], "previewPath": params["previewPath"], "width": width, "height": height,
                    "frames": count, "fps": float(source.fps), "duration": count / float(source.fps),
                    "hasAudio": bool(source.audio), "preservedAudio": bool(source.audio), "spacing": SPACING,
                    "engine": "video_composite", "driveStartSeconds": params["driveStartSeconds"]}
