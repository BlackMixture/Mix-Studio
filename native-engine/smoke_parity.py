"""Explicit, offline GPU acceptance driver for an isolated preview directory.

Never discovers production installations or downloads models. The caller supplies
all input locations. Outputs and JSONL evidence are created exclusively in root.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import queue
import struct
import subprocess
import sys
import threading
import time
import wave


def main():
    parser = argparse.ArgumentParser()
    for name in ("root", "python", "core", "models", "source", "video"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    root, models = Path(args.root), Path(args.models)
    output = root / "outputs"
    output.mkdir(exist_ok=True)
    sys.path.insert(0, str(root / "native-engine"))
    from PIL import Image, ImageDraw, ImageChops
    from image_edit import load_mask
    with Image.open(args.source) as original:
        original.convert("RGB").resize((512, 512), Image.Resampling.LANCZOS).save(output / "source.png")
    mask = Image.new("L", (512, 512), 0)
    ImageDraw.Draw(mask).ellipse((150, 120, 365, 385), fill=255)
    mask.save(output / "mask.png")
    with wave.open(str(output / "tone.wav"), "wb") as stream:
        stream.setnchannels(1); stream.setsampwidth(2); stream.setframerate(32000)
        stream.writeframes(b"".join(struct.pack("<h", round(2500 * math.sin(index * 2 * math.pi * 440 / 32000))) for index in range(32000)))
    env = dict(os.environ, MIX_NATIVE_CORE_PATH=args.core, HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
    for name in ("PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV"):
        env.pop(name, None)
    events = (root / "events.jsonl").open("x", encoding="utf-8")
    logs = (root / "worker-stderr.log").open("x", encoding="utf-8")
    process = subprocess.Popen([args.python, "-I", "-u", str(root / "native-engine" / "worker.py")],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=logs, text=True, encoding="utf-8", env=env)
    received = queue.Queue()
    def read():
        for line in process.stdout:
            events.write(line); events.flush()
            received.put(json.loads(line))
        received.put({"type": "exit", "code": process.poll()})
    threading.Thread(target=read, daemon=True).start()
    results = {"python": args.python, "core": args.core, "source": args.source, "jobs": [], "workerPid": process.pid,
               "startedAt": time.time(), "downloads": False, "installedPreviewChanged": False}
    def save():
        (root / "results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    def send(identifier, action, params=None):
        process.stdin.write(json.dumps({"id": identifier, "action": action, "params": params or {}}) + "\n")
        process.stdin.flush()
    def run(identifier, params):
        start = time.time(); send(identifier, "generate", params)
        record = {"id": identifier, "params": params, "startedAt": start}
        results["jobs"].append(record); save()
        while True:
            event = received.get(timeout=900)
            if event.get("type") == "exit":
                raise RuntimeError("Worker exited: " + str(event))
            if event.get("id") != identifier:
                continue
            record["latestEvent"] = event; save()
            if event["type"] in ("result", "error"):
                record["elapsedSeconds"] = round(time.time() - start, 3)
                if event["type"] == "result":
                    path = Path(event["path"])
                    record["bytes"] = path.stat().st_size
                    record["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
                    if params.get("maskPath"):
                        grown = load_mask(params["maskPath"], (512, 512), params["maskExpand"], threading.Event())
                        with Image.open(output / "source.png") as before, Image.open(path) as after:
                            diffs = list(ImageChops.difference(before.convert("RGB"), after.convert("RGB")).getdata())
                            selected = list(grown.getdata())
                            record["maskMetrics"] = {
                                "outsideChangedPixels": sum(any(pixel) for pixel, value in zip(diffs, selected) if value == 0),
                                "insideChangedPixels": sum(any(pixel) for pixel, value in zip(diffs, selected) if value > 0),
                                "insidePixels": sum(value > 0 for value in selected),
                                "dimensions": list(after.size)}
                        grown.close()
                save(); return event
    try:
        ready = received.get(timeout=90)
        if ready.get("type") != "ready":
            raise RuntimeError("Worker did not become ready: " + str(ready))
        source = str(output / "source.png")
        shared = {"prompt": "Change the orange paper fox to vivid emerald green paper, preserving its folded shape and the pale blue table.",
                  "width": 512, "height": 512, "images": [source], "seed": 20261031}
        common_models = {"vae": str(models / "vae" / "qwen_image_vae.safetensors")}
        run("krea-mask", {**shared, "engine": "krea2", "turbo": True, "steps": 8, "cfg": 1,
                          "models": {**common_models, "diffusion": str(models / "diffusion_models" / "krea2_turbo_fp8_scaled.safetensors"),
                                     "textEncoder": str(models / "text_encoders" / "Huihui-Qwen3-VL-4B-Instruct-abliterated-fp8_scaled.safetensors")},
                          "maskPath": str(output / "mask.png"), "maskExpand": 14, "denoise": .78,
                          "outputPath": str(output / "krea-mask.png")})
        qwen = {**shared, "engine": "qwen", "quality": "fast", "models": {**common_models,
                 "diffusion": str(models / "unet" / "qwen_image_edit_2511_bf16.safetensors"),
                 "textEncoder": str(models / "text_encoders" / "qwen_2.5_vl_7b_fp8_scaled.safetensors")},
                 "lightningLora": {"path": str(models / "loras" / "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors"), "strength": 1}}
        fast = run("qwen-fast", {**qwen, "outputPath": str(output / "qwen-fast.png")})
        if fast["type"] == "result":
            run("qwen-mask", {**qwen, "maskPath": str(output / "mask.png"), "maskExpand": 14, "denoise": .78,
                              "outputPath": str(output / "qwen-mask.png")})
            quality = {key: value for key, value in qwen.items() if key != "lightningLora"}
            run("qwen-quality", {**quality, "quality": "quality", "outputPath": str(output / "qwen-quality.png")})
        run("h3-mixed-av", {"engine": "h3", "prompt": "The origami fox gently turns its head, with soft natural ambience and a sustained quiet musical tone.",
                            "mode": "reference", "width": 512, "height": 288, "frames": 22, "seed": 20261032,
                            "images": [source], "videos": [{"path": args.video, "trimStart": .1, "trimEnd": .8}],
                            "audios": [{"path": str(output / "tone.wav"), "trimStart": .1, "trimEnd": .8}],
                            "turbo": True, "steps": 6, "turboLora": {"path": str(models / "loras" / "minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy_resized_avg_rank_21_bf16.safetensors"), "strength": 1, "kind": "standard"},
                            "models": {"diffusion": str(models / "diffusion_models" / "minimax_h3_ref2va_pruned_int8_convrot.safetensors"),
                                       "textEncoder": str(models / "text_encoders" / "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
                                       "videoVae": str(models / "vae" / "minimax_h3_video_vae_fp16.safetensors"),
                                       "audioVae": str(models / "vae" / "minimax_h3_audio_vae_fp32.safetensors")},
                            "outputPath": str(output / "h3-mixed-av.mp4"), "previewPath": str(output / "h3-mixed-av.png")})
    except BaseException as error:
        results["error"] = str(error)
    finally:
        try:
            send("finish", "shutdown")
            process.wait(timeout=90)
        except BaseException:
            process.kill(); process.wait()
        results["finishedAt"] = time.time(); results["workerExitCode"] = process.returncode; save()
        logs.close(); events.close()


if __name__ == "__main__":
    main()
