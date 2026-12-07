"""CPU-only comparison strips and contact sheets for already-owned images."""
from math import ceil, sqrt
from pathlib import Path

from inference_core import NativeError, check_cancel, output_file, save_png

MAX_PIXELS = 64 * 1024 * 1024
MAX_SIDE = 32768
GAP = 8


def validate(params):
    if not isinstance(params, dict) or set(params) - {"images", "layout", "outputPath"}:
        raise NativeError("invalid_params", "Choose supported image comparison options.")
    images = params.get("images")
    if not isinstance(images, list) or not 2 <= len(images) <= 16:
        raise NativeError("invalid_params", "Choose two to sixteen saved images.")
    paths = []
    for value in images:
        if not isinstance(value, str) or "\0" in value or not Path(value).is_absolute():
            raise NativeError("invalid_path", "Comparison images must be saved local files.")
        source = Path(value)
        if source.is_symlink() or not source.is_file() or not 0 < source.stat().st_size <= 256 * 1024 * 1024:
            raise NativeError("invalid_image", "A comparison image is missing or exceeds 256 MiB.")
        paths.append(str(source.resolve()))
    layout = params.get("layout", "strip")
    if layout not in ("strip", "grid"):
        raise NativeError("invalid_params", "Choose a comparison strip or contact sheet.")
    return {"images": paths, "layout": layout, "outputPath": output_file(params.get("outputPath"))}


def image_size(image):
    size = image.size
    if image.getexif().get(274) in (5, 6, 7, 8):
        size = size[::-1]
    if min(size) < 1 or max(size) > MAX_SIDE or size[0] * size[1] > MAX_PIXELS:
        raise NativeError("invalid_image", "Choose images no larger than 64 megapixels for a comparison.")
    return size


def layout_images(sizes, layout):
    """Match row heights, then row widths, as the existing ImageStitch flow does."""
    columns = ceil(sqrt(len(sizes))) if layout == "grid" else len(sizes)
    rows = []
    for start in range(0, len(sizes), columns):
        row = sizes[start:start + columns]
        height = row[0][1]
        widths = [max(1, round(width * height / h)) for width, h in row]
        rows.append((start, widths, height, sum(widths) + GAP * (len(row) - 1)))
    target_width = rows[0][3]
    positions, top = [], 0
    for start, widths, height, row_width in rows:
        # Each row is proportionally resized to the first row's width. Keep
        # cumulative boundaries to avoid rounding gaps between adjacent cells.
        scale = target_width / row_width
        row_height = max(1, round(height * scale))
        left = 0
        for offset, width in enumerate(widths):
            x, right = round(left * scale), round((left + width) * scale)
            positions.append((start + offset, x, top, max(1, right - x), row_height))
            left += width + GAP
        top += row_height + GAP
    size = (target_width, top - GAP)
    if max(size) > MAX_SIDE or size[0] * size[1] > MAX_PIXELS:
        raise NativeError("invalid_image", "This comparison would exceed 64 megapixels. Choose fewer or smaller images.")
    return size, positions


def compose(params, cancel, progress):
    from PIL import Image, ImageOps, UnidentifiedImageError
    check_cancel(cancel)
    sizes = []
    try:
        for index, file in enumerate(params["images"]):
            check_cancel(cancel)
            with Image.open(file) as image:
                if getattr(image, "n_frames", 1) != 1:
                    raise NativeError("invalid_image", "Choose still images for a comparison.")
                sizes.append(image_size(image))
            progress("loading-images", index + 1, len(params["images"]))
        size, positions = layout_images(sizes, params["layout"])
        with Image.new("RGB", size, "black") as canvas:
            for index, left, top, width, height in positions:
                check_cancel(cancel)
                with Image.open(params["images"][index]) as raw, ImageOps.exif_transpose(raw) as oriented:
                    if oriented.size != sizes[index]:
                        raise NativeError("invalid_image", "A source image changed while building the comparison.")
                    with oriented.convert("RGBA") as rgba, rgba.resize((width, height), Image.Resampling.LANCZOS) as resized:
                        canvas.paste(resized, (left, top), resized)
                progress("compositing-images", index + 1, len(params["images"]))
            check_cancel(cancel)
            progress("saving", 0, 0)
            save_png(canvas, params["outputPath"], {"engine": "image_composite", "layout": params["layout"], "count": len(sizes), "seed": 0}, cancel)
        return {"path": params["outputPath"], "width": size[0], "height": size[1], "count": len(sizes)}
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as error:
        raise NativeError("invalid_image", "A saved source image could not be read. Choose another image.") from error
