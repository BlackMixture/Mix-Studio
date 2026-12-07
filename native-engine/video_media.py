"""Bounded streaming video I/O shared by standalone finishing operations."""
from fractions import Fraction
from pathlib import Path
import tempfile

from inference_core import NativeError, check_cancel


class VideoReader:
    def __init__(self, path, cancel, max_frames=481):
        import av
        self.container = av.open(path)
        self.cancel, self.max_frames = cancel, max_frames
        self.count, self.size, self.origin, self.rotation = 0, None, None, None
        try:
            if not self.container.streams.video:
                raise NativeError("invalid_media", "The file has no video stream.")
            self.stream = self.container.streams.video[0]
            rate = self.stream.average_rate or self.stream.guessed_rate
            if not rate or not 1 <= float(rate) <= 120:
                raise NativeError("invalid_media", "Choose a constant-frame-rate video from 1 to 120 fps.")
            self.fps = Fraction(rate)
            self.audio = list(self.container.streams.audio)
        except BaseException:
            self.container.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.container.close()

    def frames(self):
        from PIL import Image
        for frame in self.container.decode(video=0):
            check_cancel(self.cancel)
            if self.count >= self.max_frames:
                raise NativeError("invalid_media", "Video finishing supports up to %d frames." % self.max_frames)
            if frame.pts is None or not frame.time_base:
                raise NativeError("invalid_media", "The video is missing frame timestamps.")
            timestamp = Fraction(frame.pts) * frame.time_base
            if self.origin is None:
                self.origin = timestamp
            # Container time bases can quantize a rational frame rate by one tick.
            if abs(timestamp - self.origin - self.count / self.fps) > min(frame.time_base, 1 / self.fps / 4):
                raise NativeError("invalid_media", "Variable-frame-rate video must be converted to constant frame rate first.")
            image = frame.to_image().convert("RGB")
            rotation = float(getattr(frame, "rotation", 0) or 0) % 360
            if rotation not in (0, 90, 180, 270):
                image.close()
                raise NativeError("invalid_media", "The video has an unsupported display rotation.")
            if self.rotation is not None and self.rotation != rotation:
                image.close()
                raise NativeError("invalid_media", "Video display rotation changed midstream.")
            self.rotation = rotation
            if rotation:
                rotated = image.transpose({90: Image.Transpose.ROTATE_90, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_270}[rotation])
                image.close()
                image = rotated
            width, height = image.size
            if width < 2 or height < 2 or width % 2 or height % 2 or max(width, height) > 4096 or width * height > 8388608:
                image.close()
                raise NativeError("invalid_media", "Video dimensions must be even, at most 4096 per side and eight megapixels.")
            if self.size is not None and image.size != self.size:
                image.close()
                raise NativeError("invalid_media", "Video dimensions changed midstream.")
            self.size = image.size
            self.count += 1
            yield image
        if not self.count:
            raise NativeError("invalid_media", "The video has no decoded frames.")


def remux_audio(output, path, streams, origin, cancel):
    """Copy encoded packets and their relative timing without resampling."""
    import av
    if not streams:
        return
    with av.open(path) as source:
        for packet in source.demux(*source.streams.audio):
            check_cancel(cancel)
            if packet.dts is None or packet.stream.index not in streams:
                continue
            offset = round(origin / packet.time_base)
            packet.dts -= offset
            if packet.pts is not None:
                packet.pts -= offset
            packet.stream = streams[packet.stream.index]
            output.mux(packet)


def transcode_opus(output, path, streams, origin, cancel):
    """WebM cannot contain AAC; preserve the soundtrack through Opus encoding."""
    import av
    if not streams:
        return
    with av.open(path) as source:
        for input_stream in source.streams.audio:
            target = streams[input_stream.index]
            resampler = av.AudioResampler(format="fltp", layout=target.layout.name, rate=48000)
            for frame in source.decode(input_stream):
                check_cancel(cancel)
                if frame.pts is None or not frame.time_base:
                    raise NativeError("invalid_media", "The soundtrack is missing timestamps.")
                frame.pts -= round(origin / frame.time_base)
                for converted in resampler.resample(frame):
                    for packet in target.encode(converted):
                        output.mux(packet)
            for converted in resampler.resample(None):
                check_cancel(cancel)
                for packet in target.encode(converted):
                    output.mux(packet)
            for packet in target.encode(None):
                output.mux(packet)
            # Decode a separate container for each track; seeking could discard
            # priming/delay information and accidentally skip another track.
            if len(streams) > 1:
                raise NativeError("unsupported_audio", "WebM export currently supports one soundtrack.")


class OutputTransaction:
    """Publish only completed outputs and never replace an existing file."""
    def __init__(self, target, preview, prefix):
        self.target, self.preview = Path(target), Path(preview)
        self.created, self.preview_created = False, False
        with tempfile.NamedTemporaryFile(prefix=prefix, suffix=self.target.suffix, dir=self.target.parent, delete=False) as stream:
            self.temporary = Path(stream.name)

    def __enter__(self):
        return self

    def publish(self, cancel):
        check_cancel(cancel)
        with self.target.open("xb") as destination, self.temporary.open("rb") as source:
            self.created = True
            while True:
                check_cancel(cancel)
                block = source.read(1024 * 1024)
                if not block:
                    break
                destination.write(block)
        check_cancel(cancel)

    def __exit__(self, error_type, *_args):
        if error_type:
            if self.created:
                self.target.unlink(missing_ok=True)
            if self.preview_created:
                self.preview.unlink(missing_ok=True)
        self.temporary.unlink(missing_ok=True)
