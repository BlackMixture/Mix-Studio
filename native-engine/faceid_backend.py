"""Curated LTX 2.3 Face ID with scoped overlap conditioning, no graph runtime.

Original Mix Studio recipe: distilled1.1@0.6, BestFaceID@1, Gemma adapter@0.7,
eight euler_ancestral_cfg_pp steps, CFG1, source-phase2, no ArcFace/projector.
The preview capability follows isolated identity/audio and cancellation acceptance.
"""
import gc
from pathlib import Path
import sys

from inference_core import NativeError, absolute_file, bootstrap, check_cancel, number, output_file, vae_output_context

MODEL_KEYS = ("checkpoint", "textEncoder", "distilledLora", "faceLora", "gemmaLora")
SIGMAS = (1., .99375, .9875, .98125, .975, .909375, .725, .421875, 0.)
NEGATIVE = "pc game, console game, video game, cartoon, childish, ugly"


def capabilities():
    return {"id":"ltx_faceid", "label":"LTX Face ID", "available":True, "faceIdentity":True,
            "video":True, "audio":True, "audioConditioning":True, "loras":True,
            "maxReferenceImages":1, "fps":24, "steps":8, "maxFrames":481,
            "enhance":False, "twoStage":False, "masks":False, "regions":False}


def validate(params):
    if not isinstance(params, dict):
        raise NativeError("invalid_params", "Face ID parameters must be an object.")
    allowed = {"engine","prompt","negativePrompt","width","height","frames","fps","steps","cfg","seed",
               "images","audioPath","loras","models","outputPath","previewPath","jobId","enhance"}
    if set(params)-allowed:
        raise NativeError("unsupported_params", "Unsupported Face ID parameters: "+", ".join(sorted(set(params)-allowed)))
    if not isinstance(params.get("enhance", False), bool) or params.get("enhance", False):
        raise NativeError("unsupported_feature", "Native Face ID uses your supplied prompt; turn local Enhance off.")
    prompt, negative = params.get("prompt"), params.get("negativePrompt", "")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt)>16000:
        raise NativeError("invalid_params", "Enter a prompt containing 1 to 16000 characters.")
    if not isinstance(negative, str) or len(negative)>4000:
        raise NativeError("invalid_params", "The negative prompt must contain at most 4000 characters.")
    if number(params.get("fps",24),"fps",24,24)!=24 or number(params.get("steps",8),"steps",8,8,True)!=8 or number(params.get("cfg",1),"cfg",1,1)!=1:
        raise NativeError("invalid_params", "Face ID uses eight steps, CFG 1 and 24 fps.")
    width=number(params.get("width",1024),"width",256,2048,True)
    height=number(params.get("height",1024),"height",256,2048,True)
    if width%32 or height%32 or width*height>2048*1152:
        raise NativeError("invalid_params", "Face ID dimensions must be multiples of 32 and at most 2.36 megapixels.")
    frames=number(params.get("frames",121),"frames",25,481,True)
    if (frames-1)%8:raise NativeError("invalid_params", "Face ID frame counts must follow 8n + 1.")
    models=params.get("models")
    if not isinstance(models,dict) or set(models)!=set(MODEL_KEYS):
        raise NativeError("model_missing", "Select the LTX 2.3 checkpoint, Gemma 3 encoder, distilled 1.1, Face ID and Gemma adapters.")
    files={key:absolute_file(models[key],key,".safetensors") for key in MODEL_KEYS}
    images=params.get("images")
    if not isinstance(images,list) or len(images)!=1:
        raise NativeError("invalid_params", "Face ID requires exactly one reference image.")
    images=[absolute_file(images[0],"Reference face")]
    audio=absolute_file(params["audioPath"],"Recorded audio") if params.get("audioPath") else None
    if audio and Path(audio).stat().st_size>256*1024*1024:
        raise NativeError("invalid_media", "Choose an audio file smaller than 256 MiB.")
    loras=params.get("loras",[])
    if not isinstance(loras,list) or len(loras)>12:raise NativeError("invalid_params","Choose up to twelve model LoRAs.")
    seen={files[key] for key in ("distilledLora","faceLora","gemmaLora")};adapters=[]
    for entry in loras:
        if not isinstance(entry,dict) or set(entry)-{"path","strength","on"} or not isinstance(entry.get("on",True),bool):
            raise NativeError("invalid_params","Each LoRA requires a local path and strength.")
        if not entry.get("on",True):continue
        file=absolute_file(entry.get("path"),"LoRA",".safetensors")
        if file in seen:raise NativeError("invalid_params","Do not apply a Face ID or user adapter twice.")
        seen.add(file);adapters.append({"path":file,"strength":number(entry.get("strength",1),"LoRA strength",-4,4)})
    prompt=prompt.strip()
    if not prompt.lower().startswith("ref_t2v:"):prompt="ref_t2v: "+prompt
    return {"engine":"ltx_faceid","prompt":prompt,"negativePrompt":negative.strip(),"width":width,"height":height,
            "frames":frames,"fps":24,"steps":8,"cfg":1,"seed":number(params.get("seed",0),"seed",0,2**53-1,True),
            "images":images,"audioPath":audio,"models":files,"loras":adapters,
            "outputPath":output_file(params.get("outputPath"),".mp4"),
            "previewPath":output_file(params["previewPath"]) if params.get("previewPath") else None}


def reference_pixels(path, width, height):
    """Exact graph sequence: fit inside512 square/Lanczos/even, then BFS crop."""
    import numpy as np
    import torch
    import comfy.utils
    from PIL import Image, ImageOps
    from image_inspection import inspect_image
    inspect_image({"path":path})
    with Image.open(path) as source:
        image=ImageOps.exif_transpose(source).convert("RGB")
        ratio=min(512/image.width,512/image.height)
        size=tuple(max(2,round(side*ratio)//2*2) for side in image.size)
        resized=image.resize(size,Image.Resampling.LANCZOS)
        pixels=torch.from_numpy(np.array(resized,dtype=np.float32)/255).unsqueeze(0)
        resized.close();image.close()
    return comfy.utils.common_upscale(pixels.movedim(-1,1),width,height,"bilinear","center").movedim(1,-1)


def identity_audio(vae, path, frames, cancel):
    """Freeze the entire encoded recording, without synthesizing a short tail."""
    import av
    import math
    import numpy as np
    import torch
    from ltx25_backend import empty_audio
    if not path:
        audio=empty_audio(vae,frames)
        return audio,torch.ones_like(audio)
    rate=int(getattr(vae,"audio_sample_rate",44100));limit=math.ceil(frames*rate/24)
    pieces=[];count=0
    def append(frame):
        nonlocal count
        pixels=frame.to_ndarray()[:,:max(0,limit-count)]
        if pixels.shape[1]:pieces.append(pixels);count+=pixels.shape[1]
    with av.open(path) as container:
        if not container.streams.audio:raise NativeError("invalid_media","The recording has no audio stream.")
        resampler=av.AudioResampler(format="fltp",layout="stereo",rate=rate)
        for frame in container.decode(audio=0):
            check_cancel(cancel)
            for converted in resampler.resample(frame):append(converted)
            if count>=limit:break
        if count<limit:
            for converted in resampler.resample(None):append(converted)
    if not count:raise NativeError("invalid_media","The recording is empty.")
    waveform=torch.from_numpy(np.ascontiguousarray(np.concatenate(pieces,axis=1))).unsqueeze(0)
    check_cancel(cancel)
    audio=vae.encode(waveform.movedim(1,-1))
    check_cancel(cancel)
    return audio,torch.zeros_like(audio)


def patch_count(patcher):
    return sum(len(entries) for entries in patcher.patches.values())


def apply_required_adapter(model, clip, weights, model_strength, clip_strength, loader):
    before=patch_count(model) if model is not None else patch_count(clip.patcher)
    patched_model,patched_clip=loader(model,clip,weights,model_strength,clip_strength)
    after=patch_count(patched_model) if model is not None else patch_count(patched_clip.patcher)
    if after<=before:raise NativeError("lora_incompatible","The selected adapter has no matching Face ID pipeline weights.")
    return patched_model,patched_clip


class FaceIDBackend:
    def __init__(self):self.loaded=None;self.key=None

    def reset(self):
        self.loaded,self.key=None,None
        gc.collect()
        management=sys.modules.get("comfy.model_management")
        if management:management.unload_all_models();management.soft_empty_cache()

    def generate(self, params, cancel, progress):
        check_cancel(cancel)
        # Input validation/decode precedes loading any model.
        from image_inspection import inspect_image
        inspect_image({"path":params["images"][0]})
        bootstrap()
        import torch
        import comfy.sd
        import comfy.utils
        import comfy.sample
        import comfy.samplers
        import comfy.model_management as management
        from comfy.nested_tensor import NestedTensor
        from ltx25_backend import condition_values, decode_video
        from h3_backend import encode_video
        from faceid_conditioning import identity_overlap
        if not torch.cuda.is_available():raise NativeError("cuda_unavailable","Face ID requires an NVIDIA CUDA GPU.")
        files=params["models"]
        key=tuple((files[name],Path(files[name]).stat().st_size,Path(files[name]).stat().st_mtime_ns) for name in MODEL_KEYS)
        if key!=self.key:
            self.reset()
            try:
                progress("loading-diffusion",0,8)
                model,_,video_vae,_=comfy.sd.load_checkpoint_guess_config(files["checkpoint"],output_clip=False)
                video_vae.throw_exception_if_invalid();check_cancel(cancel)
                for name,strength in (("distilledLora",.6),("faceLora",1.)):
                    weights=comfy.utils.load_torch_file(files[name],safe_load=True)
                    model,_=apply_required_adapter(model,None,weights,strength,0,comfy.sd.load_lora_for_models)
                    del weights;check_cancel(cancel)
                progress("loading-text-encoder",0,8)
                clip=comfy.sd.load_clip([files["textEncoder"],files["checkpoint"]],clip_type=comfy.sd.CLIPType.LTXV)
                weights=comfy.utils.load_torch_file(files["gemmaLora"],safe_load=True)
                _,clip=apply_required_adapter(None,clip,weights,0,.7,comfy.sd.load_lora_for_models)
                del weights;check_cancel(cancel)
                progress("loading-audio-vae",0,8)
                weights,metadata=comfy.utils.load_torch_file(files["checkpoint"],safe_load=True,return_metadata=True)
                audio_weights=comfy.utils.state_dict_prefix_replace(weights,{"audio_vae.":"autoencoder.","vocoder.":"vocoder."},filter_keys=True)
                audio_vae=comfy.sd.VAE(sd=audio_weights,metadata=metadata)
                audio_vae.throw_exception_if_invalid();del weights,audio_weights
                check_cancel(cancel)
                self.loaded,self.key=(model,clip,video_vae,audio_vae),key
            except BaseException:self.reset();raise
        model,clip,video_vae,audio_vae=self.loaded
        for adapter in params["loras"]:
            check_cancel(cancel)
            if adapter["strength"]==0:continue
            weights=comfy.utils.load_torch_file(adapter["path"],safe_load=True)
            try:model,_=apply_required_adapter(model,None,weights,adapter["strength"],0,comfy.sd.load_lora_for_models)
            finally:del weights
        with torch.no_grad():
            progress("encoding-reference",0,8)
            reference=reference_pixels(params["images"][0],params["width"],params["height"])
            reference=video_vae.encode(reference[:,:,:,:3]);check_cancel(cancel)
            progress("encoding-prompt",0,8)
            positive=condition_values(clip.encode_from_tokens_scheduled(clip.tokenize(params["prompt"]),show_pbar=False),{"frame_rate":24})
            negative_text=(NEGATIVE+(", "+params["negativePrompt"] if params["negativePrompt"] else ""))[:4000]
            negative=condition_values(clip.encode_from_tokens_scheduled(clip.tokenize(negative_text),show_pbar=False),{"frame_rate":24})
            progress("encoding-audio",0,8)
            with vae_output_context(audio_vae):
                audio,audio_mask=identity_audio(audio_vae,params["audioPath"],params["frames"],cancel)
            video=torch.zeros((1,128,(params["frames"]-1)//8+1,params["height"]//32,params["width"]//32),device=management.intermediate_device())
            samples=NestedTensor((video,audio));masks=NestedTensor((torch.ones_like(video),audio_mask))
            noise=comfy.sample.prepare_noise(samples,params["seed"])
            def callback(step,_x0,_x,_total):
                check_cancel(cancel);progress("generating",step+1,8)
            progress("generating",0,8)
            with identity_overlap(model,reference,cancel) as guided:
                output=comfy.sample.sample_custom(guided,noise,1,comfy.samplers.sampler_object("euler_ancestral_cfg_pp"),
                    torch.tensor(SIGMAS,dtype=torch.float32),positive,negative,samples,noise_mask=masks,
                    callback=callback,disable_pbar=True,seed=params["seed"])
            check_cancel(cancel)
            video,audio=output.unbind()
            images=decode_video(video_vae,video,cancel,progress)
            if images.ndim==5:images=images.reshape(-1,*images.shape[-3:])
            if tuple(images.shape[:3])!=(params["frames"],params["height"],params["width"]):
                raise NativeError("output_mismatch","Face ID decoded an unexpected video size or frame count.")
            progress("decoding-audio",8,8)
            with vae_output_context(audio_vae):waveform=audio_vae.decode(audio).movedim(-1,1)
            check_cancel(cancel);progress("saving",8,8)
            result=encode_video(images,waveform,int(audio_vae.first_stage_model.output_sample_rate),params,cancel)
            result.update(engine="ltx_faceid",faceIdentity=True,audioConditioned=bool(params["audioPath"]))
            return result
