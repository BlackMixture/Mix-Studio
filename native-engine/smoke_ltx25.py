"""Offline LTX 2.5 GPU acceptance in an explicitly selected private directory."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time


def main():
    parser = argparse.ArgumentParser()
    for name in ("root", "python", "core", "models", "image", "audio"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    root, models = Path(args.root), Path(args.models)
    output = root / "outputs"
    output.mkdir(exist_ok=True)
    environment = dict(os.environ, MIX_NATIVE_CORE_PATH=args.core, HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
    for name in ("PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV"):
        environment.pop(name, None)
    event_file = (root / "events.jsonl").open("x", encoding="utf-8")
    log_file = (root / "worker-stderr.log").open("x", encoding="utf-8")
    process = subprocess.Popen([args.python, "-I", "-u", str(root / "native-engine" / "worker.py")],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log_file,
                               text=True, encoding="utf-8", env=environment)
    events = queue.Queue()
    def consume():
        for line in process.stdout:
            event_file.write(line); event_file.flush(); events.put(json.loads(line))
        events.put({"type": "exit", "code": process.poll()})
    threading.Thread(target=consume, daemon=True).start()
    results = {"python": args.python, "core": args.core, "jobs": [], "workerPid": process.pid,
               "startedAt": time.time(), "downloads": False, "installedPreviewChanged": False}
    def save():
        (root / "results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    def send(identifier, action, params=None):
        process.stdin.write(json.dumps({"id": identifier, "action": action, "params": params or {}}) + "\n")
        process.stdin.flush()
    def run(identifier, params):
        record = {"id": identifier, "params": params, "startedAt": time.time()}
        results["jobs"].append(record); save(); send(identifier, "generate", params)
        while True:
            event = events.get(timeout=900)
            if event.get("type") == "exit":
                raise RuntimeError("Worker exited: " + str(event))
            if event.get("id") != identifier:
                continue
            record["latestEvent"] = event; save()
            if event["type"] in ("result", "error"):
                record["elapsedSeconds"] = round(time.time() - record["startedAt"], 3)
                if event["type"] == "error":
                    save(); return False
                import av
                file = Path(event["path"])
                record["bytes"] = file.stat().st_size
                record["sha256"] = hashlib.sha256(file.read_bytes()).hexdigest()
                with av.open(str(file)) as container:
                    record["streams"] = [{"type": stream.type, "codec": stream.codec_context.name,
                                           "frames": stream.frames, "width": getattr(stream.codec_context, "width", None),
                                           "height": getattr(stream.codec_context, "height", None),
                                           "sampleRate": getattr(stream.codec_context, "sample_rate", None)} for stream in container.streams]
                with av.open(str(file)) as container:
                    record["decodedVideoFrames"] = sum(1 for _ in container.decode(video=0))
                save(); return True
    try:
        if events.get(timeout=90).get("type") != "ready":
            raise RuntimeError("Worker did not become ready.")
        shared = {"engine": "ltx25", "prompt": "A red origami fox sits on a pale blue table and gently turns its head. Soft natural daylight and quiet room ambience.",
                  "width": 256, "height": 256, "frames": 25, "fps": 24, "steps": 11, "seed": 20261101,
                  "models": {"diffusion": str(models / "diffusion_models" / "ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors"),
                             "textEncoder": str(models / "text_encoders" / "gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors"),
                             "videoVae": str(models / "vae" / "ltx-2.5-video-vae-bf16.safetensors"),
                             "audioVae": str(models / "vae" / "ltx-2.5-audio-vae-bf16.safetensors"),
                             "upscaler": str(models / "latent_upscale_models" / "ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors")}}
        for identifier, values in (("ltx25-t2v", {}), ("ltx25-i2v-audio", {"images": [args.image], "audioPath": args.audio}),
                                   ("ltx25-first-last", {"images": [args.image, args.image]})):
            params = {**shared, **values, "outputPath": str(output / (identifier + ".mp4")),
                      "previewPath": str(output / (identifier + ".png"))}
            if not run(identifier, params):
                break
    except BaseException as error:
        results["error"] = str(error)
    finally:
        try:
            send("finish", "shutdown"); process.wait(timeout=90)
        except BaseException:
            process.kill(); process.wait()
        results["finishedAt"] = time.time(); results["workerExitCode"] = process.returncode; save()
        log_file.close(); event_file.close()


if __name__ == "__main__":
    main()
