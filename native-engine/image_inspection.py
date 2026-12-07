"""Bounded CPU inspection of the same oriented first frame used by image edits."""
import io
import os
from pathlib import Path
import stat

from inference_core import NativeError

MAX_FILE_BYTES = 256 * 1024 * 1024
MAX_PIXELS = 64 * 1024 * 1024
MAX_READ_BYTES = 512 * 1024 * 1024
SUPPORTED_FORMATS = ("PNG", "JPEG", "WEBP", "GIF", "BMP", "TIFF", "AVIF", "ICO")


class BoundedReader(io.BufferedIOBase):
    """Do not expose fileno: native image codecs must obey this read budget too."""
    def __init__(self, stream, size, budget=MAX_READ_BYTES):
        self.stream, self.size, self.remaining = stream, size, budget

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.stream.tell()

    def seek(self, offset, whence=0):
        position = offset if whence == 0 else self.tell() + offset if whence == 1 else self.size + offset if whence == 2 else -1
        # Pillow format sniffers legitimately seek beyond a small file's EOF;
        # those reads return empty bytes without allocating the skipped range.
        if position < 0 or position > MAX_FILE_BYTES:
            raise NativeError("invalid_image", "The image contains an invalid file offset.")
        return self.stream.seek(position)

    def read(self, size=-1):
        available = max(0, self.size - self.tell())
        count = available if size is None or size < 0 else min(size, available)
        if count > self.remaining:
            raise NativeError("image_read_limit", "The image exceeds the safe inspection read limit.")
        result = self.stream.read(count)
        self.remaining -= len(result)
        return result

    def readinto(self, buffer):
        result = self.read(len(buffer))
        buffer[:len(result)] = result
        return len(result)


def inspect_image(params):
    if not isinstance(params, dict) or set(params) != {"path"}:
        raise NativeError("invalid_params", "Image inspection requires one local image path.")
    value = params["path"]
    if not isinstance(value, str) or not value or "\0" in value or not Path(value).is_absolute():
        raise NativeError("invalid_path", "Image inspection requires an absolute local path.")
    # The server has already resolved profile/private-folder ownership. Reject
    # leaf links and special files rather than following a replacement target.
    filename = Path(value)
    descriptor = None
    try:
        before = filename.lstat()
        if not stat.S_ISREG(before.st_mode) or filename.is_symlink():
            raise NativeError("invalid_image", "Choose a regular local image file.")
        if not 0 < before.st_size <= MAX_FILE_BYTES:
            raise NativeError("invalid_image", "Source images must be nonempty and at most 256 MiB.")
        descriptor = os.open(filename, os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0))
        opened = os.fstat(descriptor)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino, opened.st_size) != (before.st_dev, before.st_ino, before.st_size):
            raise NativeError("invalid_image", "The source image changed during inspection. Try again.")
        from PIL import Image, ImageOps
        with os.fdopen(descriptor, "rb") as stream:
            descriptor = None
            # Restrict to raster codecs; formats such as EPS must never launch
            # an external renderer from this metadata operation.
            with Image.open(BoundedReader(stream, opened.st_size), formats=SUPPORTED_FORMATS) as image:
                if image.width <= 0 or image.height <= 0 or image.width * image.height > MAX_PIXELS:
                    raise NativeError("invalid_image", "Source image exceeds the 64-megapixel input limit.")
                image_format = image.format
                # This also handles TIFF's decoder-level orientation. Swapping
                # dimensions from EXIF alone would rotate some TIFFs twice.
                ImageOps.exif_transpose(image, in_place=True)
                if image.width <= 0 or image.height <= 0 or image.width * image.height > MAX_PIXELS:
                    raise NativeError("invalid_image", "Source image exceeds the 64-megapixel input limit.")
                after = os.fstat(stream.fileno())
                if (opened.st_size, opened.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                    raise NativeError("invalid_image", "The source image changed during inspection. Try again.")
                return {"width": image.width, "height": image.height, "format": image_format}
    except NativeError:
        raise
    except Exception as error:
        # Do not reflect local paths, EXIF contents, or decoder diagnostics into
        # browser-visible errors. There is no fallback to guessed dimensions.
        raise NativeError("invalid_image", "The source image could not be decoded. Choose a supported, complete image.") from error
    finally:
        if descriptor is not None:
            os.close(descriptor)
