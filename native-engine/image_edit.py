"""Image and mask preparation shared by native image editors.

Mask semantics match the existing studio: red/gray 255 edits, 0 preserves.
The UI bakes brush alpha, inversion and feathering into the uploaded mask.
The tapered growth matches ComfyUI GrowMask's repeated cross dilation, without
importing its node layer (upstream d80736d2aa63d318bbe60417e75dd1d49d532eaf).
"""
from inference_core import NativeError, absolute_file, check_cancel, number


def mask_options(params, images, minimum_denoise=0.05):
    if params.get("mask"):
        raise NativeError("unsupported_feature", "Provide a local maskPath, not an inline mask.")
    mask = params.get("maskPath")
    if not mask:
        if "maskExpand" in params:
            raise NativeError("invalid_params", "Mask expansion requires a source image and mask.")
        return {}
    if not images:
        raise NativeError("invalid_params", "A mask requires one source image.")
    return {"maskPath": absolute_file(mask, "Edit mask"),
            "maskExpand": number(params.get("maskExpand", 14), "maskExpand", 6, 32, True),
            "denoise": number(params.get("denoise", 0.78), "masked denoise", minimum_denoise, 1)}


def read_rgb(filename):
    from PIL import Image, ImageOps
    try:
        with Image.open(filename) as original:
            if original.width * original.height > 64 * 1024 * 1024:
                raise NativeError("invalid_image", "Source image exceeds the 64-megapixel input limit.")
            return ImageOps.exif_transpose(original).convert("RGB")
    except (OSError, ValueError) as error:
        raise NativeError("invalid_image", "The source image could not be read.") from error


def load_mask(filename, size, expand, cancel):
    from PIL import Image, ImageChops, ImageOps
    check_cancel(cancel)
    try:
        with Image.open(filename) as original:
            if original.width * original.height > 64 * 1024 * 1024:
                raise NativeError("invalid_image", "Edit mask exceeds the input size limit.")
            # Intentionally ignore alpha here, as LoadImage IMAGE + ImageToMask
            # red does. Applying alpha again would change already-baked masks.
            mask = ImageOps.exif_transpose(original).convert("RGB").getchannel("R")
    except (OSError, ValueError) as error:
        raise NativeError("invalid_image", "The edit mask could not be read.") from error
    if mask.size != size:
        resized = mask.resize(size, Image.Resampling.BILINEAR)
        mask.close()
        mask = resized
    if mask.getextrema()[1] == 0:
        mask.close()
        raise NativeError("empty_mask", "Paint an area to edit before generating.")
    for _ in range(expand):
        check_cancel(cancel)
        grown = mask.copy()
        for dx, dy in ((0, -1), (-1, 0), (1, 0), (0, 1)):
            shifted = Image.new("L", size, 0)
            shifted.paste(mask, (dx, dy))
            combined = ImageChops.lighter(grown, shifted)
            grown.close()
            shifted.close()
            grown = combined
        mask.close()
        mask = grown
    return mask


def source_and_mask(params, cancel):
    from PIL import Image, ImageOps
    if params.get("outpaint"):
        from outpaint import prepare
        return prepare(params, cancel)
    if not params["images"]:
        return None, None
    check_cancel(cancel)
    source = read_rgb(params["images"][0])
    try:
        if params.get("maskPath"):
            width, height = source.size
            if min(width, height) < 256 or max(width, height) > 2048 or width * height > 2097152:
                raise NativeError("invalid_image", "Masked native edits preserve source size. Resize the source to 256–2048 pixels per side and at most two megapixels first.")
            return source, load_mask(params["maskPath"], source.size, params["maskExpand"], cancel)
        resized = ImageOps.fit(source, (params["width"], params["height"]), method=Image.Resampling.LANCZOS)
        source.close()
        return resized, None
    except BaseException:
        source.close()
        raise


def composite_masked(generated, source, mask):
    from PIL import Image
    if generated.size != source.size:
        resized = generated.resize(source.size, Image.Resampling.BILINEAR)
        generated.close()
        generated = resized
    result = Image.composite(generated, source, mask)
    generated.close()
    return result


def localized_prompt(prompt):
    return prompt.rstrip() + ". Localized edit only. Preserve the exact surrounding scene, camera perspective, depth, lighting direction, shadows, reflections, material texture, and color balance. Seamlessly integrate the requested change with the adjacent pixels."
