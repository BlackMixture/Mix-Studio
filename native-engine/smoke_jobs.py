"""Run an explicit offline job manifest against a private native worker.

All paths are supplied by the acceptance operator. No discovery, model downloads,
application restarts, or external state changes are performed by this driver.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time


def audio_evidence(path):
    """Compare encoded soundtrack bytes and timestamps without transcoding."""
    import av
    tracks = []
    with av.open(str(path)) as container:
        for stream in container.streams.audio:
            digest = hashlib.sha256()
            packets = []
            for packet in container.demux(stream):
                if packet.dts is None:
                    continue
                digest.update(bytes(packet))
                packets.append({"pts": packet.pts, "dts": packet.dts,
                                "duration": packet.duration, "bytes": packet.size})
            tracks.append({"codec": stream.codec_context.name, "sampleRate": stream.codec_context.sample_rate,
                           "timeBase": str(stream.time_base), "duration": stream.duration,
                           "packets": packets, "packetBytesSha256": digest.hexdigest()})
    return tracks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest")
    args = parser.parse_args()
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8-sig"))
    root = Path(manifest["root"])
    environment = dict(os.environ, MIX_NATIVE_CORE_PATH=manifest["core"], HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
    for name in ("PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV"):
        environment.pop(name, None)
    logs = (root / "worker-stderr.log").open("x", encoding="utf-8")
    stream = (root / "events.jsonl").open("x", encoding="utf-8")
    process = subprocess.Popen([manifest["python"], "-I", "-u", str(root / "native-engine" / "worker.py")],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=logs, text=True, encoding="utf-8", env=environment)
    events = queue.Queue()
    def read():
        for line in process.stdout:
            stream.write(line); stream.flush(); events.put(json.loads(line))
        events.put({"type": "exit", "code": process.poll()})
    threading.Thread(target=read, daemon=True).start()
    result = {"startedAt": time.time(), "workerPid": process.pid, "python": manifest["python"],
              "core": manifest["core"], "jobs": [], "downloads": False, "installedPreviewChanged": False}
    def save():
        (root / "results.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    def send(identifier, action, params=None):
        process.stdin.write(json.dumps({"id": identifier, "action": action, "params": params or {}}) + "\n")
        process.stdin.flush()
    try:
        if events.get(timeout=90).get("type") != "ready":
            raise RuntimeError("Worker did not become ready.")
        for command in manifest["jobs"]:
            record = {**command, "startedAt": time.time()}; result["jobs"].append(record); save()
            send(command["id"], "generate", command["params"])
            cancel_sent = False
            while True:
                event = events.get(timeout=900)
                if event.get("type") == "exit":
                    raise RuntimeError("Worker exited: " + str(event))
                if event.get("id") != command["id"]:
                    continue
                record["latestEvent"] = event; save()
                if command.get("cancelAtStage") and command["cancelAtStage"] == event.get("stage") and not cancel_sent:
                    send(command["id"] + "-cancel", "cancel", {"jobId": command["id"]})
                    cancel_sent = True
                if event["type"] not in ("result", "error"):
                    continue
                record["elapsedSeconds"] = round(time.time() - record["startedAt"], 3)
                if event["type"] == "result":
                    file = Path(event["path"])
                    record["bytes"] = file.stat().st_size
                    record["sha256"] = hashlib.sha256(file.read_bytes()).hexdigest()
                    if command.get("preservation"):
                        from PIL import Image, ImageChops
                        info = command["preservation"]
                        with Image.open(info["source"]) as original, Image.open(file) as generated:
                            left, top, inset = info["left"], info["top"], info.get("inset", 0)
                            width, height = original.size
                            expected = original.convert("RGB").crop((inset, inset, width-inset, height-inset))
                            actual = generated.convert("RGB").crop((left+inset, top+inset, left+width-inset, top+height-inset))
                            differences = ImageChops.difference(expected, actual)
                            changed = sum(any(pixel) for pixel in differences.getdata())
                            background = tuple(info["borderColor"])
                            pixels = generated.convert("RGB")
                            border = [pixels.getpixel((x, y)) for y in range(pixels.height) for x in range(pixels.width)
                                      if x < left or x >= left+width or y < top or y >= top+height]
                            record["preservationMetrics"] = {"interiorChangedPixels": changed,
                                "interiorComparedPixels": expected.width * expected.height,
                                "borderChangedPixels": sum(pixel != background for pixel in border),
                                "borderPixels": len(border), "actualDimensions": list(generated.size)}
                            expected.close(); actual.close(); differences.close(); pixels.close()
                    if file.suffix == ".mp4":
                        import av
                        with av.open(str(file)) as container:
                            record["streams"] = [{"type": s.type, "codec": s.codec_context.name, "frames": s.frames,
                                "width": getattr(s.codec_context, "width", None), "height": getattr(s.codec_context, "height", None),
                                "sampleRate": getattr(s.codec_context, "sample_rate", None)} for s in container.streams]
                        with av.open(str(file)) as container:
                            record["decodedVideoFrames"] = sum(1 for _ in container.decode(video=0))
                        if command["params"].get("engine") == "video_upscale":
                            record["sourceAudio"] = audio_evidence(command["params"]["videoPath"])
                            record["outputAudio"] = audio_evidence(file)
                            record["audioPreservedExactly"] = record["sourceAudio"] == record["outputAudio"]
                if cancel_sent:
                    record["cancelledWithoutOutput"] = event.get("code") == "cancelled" and not Path(command["params"]["outputPath"]).exists()
                save(); break
            if record["latestEvent"]["type"] == "error" and not record.get("cancelledWithoutOutput"):
                break
    except BaseException as error:
        result["error"] = str(error)
    finally:
        try:
            send("finish", "shutdown"); process.wait(timeout=90)
        except BaseException:
            process.kill(); process.wait()
        result["workerExitCode"] = process.returncode; result["finishedAt"] = time.time(); save()
        logs.close(); stream.close()


if __name__ == "__main__":
    main()
