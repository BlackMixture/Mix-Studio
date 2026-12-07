"""Bounded canvas expansion using the image editors' native conditioning.

Geometry follows Mix Studio's existing Expand controls. Model inputs are
temporary in-memory canvases; existing user images are never modified.
"""
import math

from inference_core import NativeError, check_cancel, number


def validate_options(value, images, width, height):
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) - {"position", "offsetX", "offsetY", "scale", "feather", "preserve"}:
        raise NativeError("invalid_params", "Choose supported Expand controls.")
    if len(images) != 1 or width is None or height is None:
        raise NativeError("invalid_params", "Expand needs one source image and output dimensions.")
    position = value.get("position", "center")
    if position not in ("start", "center", "end") or not isinstance(value.get("preserve", True), bool):
        raise NativeError("invalid_params", "Choose a valid source position and preserve setting.")
    return {"position": position, "preserve": value.get("preserve", True),
            "offsetX": None if value.get("offsetX") is None else number(value["offsetX"], "Horizontal position", 0, 1),
            "offsetY": None if value.get("offsetY") is None else number(value["offsetY"], "Vertical position", 0, 1),
            "scale": number(value.get("scale", 100), "Image size", 45, 100),
            "feather": number(value.get("feather", 12), "Preserve feather", 0, 25)}


def plan(source_width, source_height, width, height, options):
    factor = options["scale"] / 100
    ratio = width / height
    horizontal = ratio >= source_width / source_height
    if options["preserve"]:
        if horizontal:
            height = max(256, math.ceil(source_height / factor / 16) * 16)
            width = max(256, math.ceil(height * ratio / 16) * 16)
        else:
            width = max(256, math.ceil(source_width / factor / 16) * 16)
            height = max(256, math.ceil(width / ratio / 16) * 16)
        resized_width, resized_height = source_width, source_height
    else:
        fitted = min(width / source_width, height / source_height) * factor
        resized_width = max(1, math.floor(source_width * fitted + 0.5))
        resized_height = max(1, math.floor(source_height * fitted + 0.5))
    if min(width, height) < 256 or max(width, height) > 2048 or width * height > 2097152:
        raise NativeError("invalid_image", "Native Expand supports canvases up to 2048 pixels per side and two megapixels. Reduce the source size or turn off Native preserve.")
    if resized_width > width or resized_height > height or (resized_width == width and resized_height == height):
        raise NativeError("invalid_image", "Choose a ratio or image size that adds canvas beyond the source.")
    placement = {"start": 0, "center": 0.5, "end": 1}[options["position"]]
    x = options["offsetX"] if options["offsetX"] is not None else placement if horizontal else 0.5
    y = options["offsetY"] if options["offsetY"] is not None else placement if not horizontal else 0.5
    left = math.floor((width - resized_width) * x + 0.5)
    top = math.floor((height - resized_height) * y + 0.5)
    return {"finalWidth": width, "finalHeight": height, "sourceWidth": resized_width, "sourceHeight": resized_height,
            "axis": "horizontal" if horizontal else "vertical", "padding": {"left": left, "top": top,
            "right": width - resized_width - left, "bottom": height - resized_height - top}, **options}


def prepare(params, cancel):
    from PIL import Image, ImageOps
    from image_edit import read_rgb, load_mask
    check_cancel(cancel)
    original = read_rgb(params["images"][0])
    try:
        geometry = plan(*original.size, params["width"], params["height"], params["outpaint"])
        width, height = geometry["finalWidth"], geometry["finalHeight"]
        size = geometry["sourceWidth"], geometry["sourceHeight"]
        source = original.resize(size, Image.Resampling.LANCZOS) if original.size != size else original.copy()
        try:
            canvas = Image.new("RGB", (width, height), (0, 255, 0) if params["engine"] in ("qwen", "klein") else (127, 127, 127))
            padding = geometry["padding"]
            canvas.paste(source, (padding["left"], padding["top"]))
            if params.get("maskPath"):
                keep = load_mask(params["maskPath"], size, 0, cancel)
            else:
                keep = Image.new("L", size, 255)
                seam = min(384, round(min(size) * geometry["feather"] / 100))
                if seam:
                    x_weights = [min(1, (x + 1) / seam if padding["left"] else 1, (size[0]-x) / seam if padding["right"] else 1) for x in range(size[0])]
                    y_weights = [min(1, (y + 1) / seam if padding["top"] else 1, (size[1]-y) / seam if padding["bottom"] else 1) for y in range(size[1])]
                    keep.putdata([round(255 * min(x, y)) for y in y_weights for x in x_weights])
            placed = Image.new("L", (width, height), 0)
            placed.paste(keep, (padding["left"], padding["top"]))
            keep.close()
            mask = ImageOps.invert(placed)
            placed.close()
            params["width"], params["height"] = width, height
            params["outpaintGeometry"] = geometry
            return canvas, mask
        finally:
            source.close()
    finally:
        original.close()


def prompt(text, engine):
    instruction = "Remove the green area and replace it by naturally extending the surrounding image" if engine in ("qwen", "klein") else "Naturally extend the image into the new canvas"
    return instruction + ". Preserve the original subject, composition, perspective, lighting, materials, and color continuity. " + text
