# Native curated inference worker

This worker owns model loading and sampling for **Krea 2**, **Qwen Image Edit 2511**, **MiniMax H3**, **LTX 2.5**, **Wan 2.2**, and image/video upscaling. It does not start a ComfyUI application, HTTP server, graph executor, or custom-node registry. These engines reuse the open-source tensor inference library from ComfyUI, shipped privately and attributed under GPL-3.0-or-later. They load existing safetensors directly; users do not need a separately installed ComfyUI application. The optional **FLUX.2 Klein 4B** adapter runs Diffusers directly.

Set `MIX_NATIVE_CORE_PATH` to the verified private inference-library directory provisioned by the desktop installer. The bootstrap requires `comfy/` and `node_helpers.py` there and does not discover an external application. `NATIVE_RUNTIME.inferenceCore` in `desktop/native-runtime-manager.cjs` pins the source archive, revision, size, and SHA-256. The installed library retains `LICENSE` and `SOURCE.json`.

Krea 2 supports text-to-image, one-image VAE image-to-image, masked edits, canvas expansion, ordinary LoRAs, and an optional Turbo LoRA for raw weights. Turbo defaults to eight Euler/beta steps with CFG 1; raw defaults to twelve steps with CFG 1. Qwen Edit accepts one to three source images, a Fast preset using its four-step Lightning LoRA, and a Quality preset using 20 steps and CFG 4. Both editors encode the intact source for masks, apply a noise mask, and composite the result back to preserve unselected pixels. Masks preserve the source dimensions, currently limited to 256–2048 pixels per side and two megapixels. Both editors support expansion with source preservation and optional feathering. Regional captions, per-region adapters and reference guidance are supported as described below. Depth guides and Krea identity-reference editing are not yet implemented. H3 supports first/last frames and image, video, and audio references with native generated audio, plus standard and Larry Turbo adapter formats. Each reference clip is trimmed to at most 15 seconds; up to nine images, three videos, and three audio clips are allowed within twelve total references. Existing model files are read-only; imported model locations are resolved by the server's model library.

Upscaling supports Spandrel neural models, Lanczos resizing, and SeedVR2 restoration. SeedVR2 uses explicit model and VAE paths plus the bundled, hash-verified official positive/negative conditioning tensors. It runs one Euler/simple step with tiled VAE encode/decode; no extra model weights are downloaded. Existing 3B FP16 and 7B sharp mixed FP8 weights have both passed real Windows GPU inference with the pinned private runtime.

The inference environment targets Python 3.12 and NVIDIA CUDA GPUs with native bfloat16 support. MPS and CPU generation are explicitly unsupported in this first release. The protocol and validation tests use Python's standard library and run without a GPU or installed inference packages. Pixel and poster tests additionally use Pillow.

## Reproducible dependencies and models

`requirements.txt` pins the inference packages, with transitive dependencies and hashes in `requirements-windows.lock`. The desktop installer selects the official CUDA 12.6 or CUDA 13 PyTorch wheel before installing these requirements. Krea 2 and H3 accept explicit model role paths and do not automatically download models. The optional Klein `model-manifest.json` pins revision `e7b7dc27f91deacad38e78976d1f2b499d76a294`, including sizes and SHA-256 or Git blob SHA-1 hashes. Its selected Diffusers snapshot is **15,980,151,320 bytes**, excluding duplicate weights and example images.

`download-model` is the only command that downloads model files. It calls Hugging Face `snapshot_download` with the fixed repository, revision, and file allowlist, then validates every downloaded file. Partial downloads remain in the Hugging Face cache for resumption. Generation requires a local `modelPath` and loads it with `local_files_only=True` and `use_safetensors=True`. Its model index must name the curated built-in pipeline components. Arbitrary custom pipeline code is not loaded.

The official model is ungated and identified as Apache 2.0 by its publisher. The downloaded snapshot retains `LICENSE.md` and `README.md`. The desktop distribution should retain its Python/package notices separately.

Sources verified on 2026-10-21:

- [Official Klein 4B model](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B)
- [Pinned model revision](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/tree/e7b7dc27f91deacad38e78976d1f2b499d76a294)
- [Diffusers 0.41.0 Flux2 API](https://huggingface.co/docs/diffusers/v0.41.0/api/pipelines/flux2)
- [PyTorch CUDA 12.6 wheels](https://download.pytorch.org/whl/cu126/torch/)
- [PyTorch CUDA 13 wheels](https://download.pytorch.org/whl/cu130/torch/)
- [Diffusers package metadata](https://pypi.org/pypi/diffusers/0.41.0/json)
- [Wan 2.2 upstream implementation](https://github.com/Wan-Video/Wan2.2)
- [Official repackaged Wan 2.2 model families](https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged)

## Process protocol

Launch the configured private Python with `-I -u /absolute/path/native-engine/worker.py`. The worker resolves its manifest relative to `__file__`, so isolated Python mode is supported. Write one UTF-8 JSON object per stdin line. Stdout contains only JSON lines; diagnostics and third-party logs go to stderr. The worker emits this startup event without an ID:

```json
{"type":"ready","protocolVersion":1,"backend":"native","engine":"curated"}
```

Every command has a nonempty string `id`, an `action`, and optional `params`. Every response for that command repeats its `id` at the top level. `result` and `error` are terminal events. `progress` is not terminal. Commands are limited to one megabyte. There is one active generation or model-download job per worker. A second job receives `code: "busy"`.

| Action | Parameters | Terminal result fields |
| --- | --- | --- |
| `capabilities` | None | `backend`, `protocolVersion`, `engines`, `devices`, `pythonReady`, `missingPackages`, `pythonVersion`, `model` |
| `generate` | See below | `path`, actual `width`, actual `height`, `seed` |
| `download-model` | Absolute `cacheDir`; optional curated `modelId` and `engine: "klein4"` | `modelPath`, `modelId`, `revision` |
| `cancel` | `jobId` of the active generate/download command | `cancelled` boolean, `jobId` |
| `shutdown` | None | `shutdown: true`, followed by process exit after the active operation stops |

Krea 2 generation parameters use explicit local model roles:

```json
{"id":"krea-job","action":"generate","params":{"engine":"krea2","prompt":"A paper sailboat on a quiet lake","width":1024,"height":1024,"seed":123,"steps":8,"cfg":1,"turbo":true,"models":{"diffusion":"C:\\Models\\krea2_turbo_fp8_scaled.safetensors","textEncoder":"C:\\Models\\qwen3vl_4b.safetensors","vae":"C:\\Models\\qwen_image_vae.safetensors"},"loras":[],"outputPath":"C:\\Library\\images\\krea-job.png"}}
```

Krea 2 also accepts `negativePrompt`, `images` (one absolute source path), `denoise` from 0.05 to 1, `loras: [{"path": "absolute.safetensors", "strength": 1}]`, and optional `turboLora` with the same path/strength fields. All image dimensions are multiples of 16 from 256 to 2048. Existing outputs are never overwritten.

Qwen uses `engine: "qwen"`, `models: {diffusion,textEncoder,vae}`, one to three `images`, `prompt`, optional `negativePrompt`, `seed`, `loras`, and a PNG `outputPath`. `quality: "fast"` requires `lightningLora: {path,strength}` and fixes sampling at four steps with CFG 1. `quality: "quality"` uses twenty steps with CFG 4 and rejects the Lightning adapter. Optional `width` and `height` must be supplied together; otherwise the source selects the same aspect-ratio bucket used by the original editor. Ordinary Qwen LoRAs patch the diffusion model only.

Krea and Qwen masked edits use `maskPath` plus `maskExpand` from 6 to 32 pixels (default 14). The red channel defines the selection: white edits, black preserves, and gray blends. The frontend must bake inversion, brush alpha, and feathering into this uploaded mask. The worker applies tapered growth once, encodes the intact source, passes the grown mask to sampling, and composites with that same mask. Masked denoise defaults to 0.78; Krea requires at least 0.75. Masked output retains the source dimensions even when requested canvas dimensions differ. Qwen accepts masked denoise from 0.05 to 1 at the worker boundary; the product UI limits it to 0.25–1.

Canvas expansion supplies one source image, the target `width`/`height`, and `outpaint: {position,offsetX,offsetY,scale,feather,preserve}`. The source is placed within the requested canvas; Krea encodes a gray extension with a sampling mask, while Qwen uses a green extension as its editing reference. `preserve: true` composites the source back with the requested feathering. A normal edit mask and expansion are mutually exclusive; expansion may instead carry its own optional preserve mask. The measured 512-to-768-pixel expansion tests preserved every original pixel with feathering disabled; the feathered test preserved the interior outside the transition.

H3 uses `engine: "h3"`, `models: {diffusion,textEncoder,videoVae,audioVae}`, `mode: "frames" | "reference"`, `frames` or `seconds`, `images`, `videos`, `audios`, `turbo`, optional `turboLora: {path,strength,kind}`, `loras`, `outputPath` ending `.mp4`, and optional `previewPath` ending `.png`. Results include the actual video dimensions, frame count, frame rate, seed, and output paths. First/last-frame mode accepts up to two images; reference mode accepts image, video, and audio references. Unsupported controls fail explicitly.

Wan uses `engine: "wan"`, `mode: "i2v" | "t2v"`, `models: {high,low,textEncoder,vae}`, `quality: "fast" | "quality"`, `prompt`, optional `negativePrompt`, `width`, `height`, `frames`, `seed`, ordinary `loras`, MP4 `outputPath`, and optional PNG `previewPath`. I2V requires one image; T2V requires no image and its own matching expert pair. Fast requires separate `highLora` and `lowLora` path/strength objects at strength 1, using four total steps with CFG 1. Quality uses twenty total steps with CFG 3.5 and no acceleration LoRAs. Both presets split evenly between the high- and low-noise experts with Euler/simple and shift 5. The low stage continues the sampled latent without adding fresh noise. Dimensions are multiples of 16; frame counts are 4n+1 from 5 to 321 at 16 fps. Output is silent video. Audio input, last frames, frame interpolation and 4K processing are unsupported. Model readiness is checked independently for I2V and T2V; an incomplete pair never silently falls back to another family.

LTX 2.5 uses `engine: "ltx25"`, `models: {diffusion,textEncoder,videoVae,audioVae,upscaler}`, `prompt`, `negativePrompt`, `width`, `height`, `frames`, `seed`, zero to two first/last `images`, optional `audioPath`, ordinary `loras`, and MP4 `outputPath` plus PNG `previewPath`. The Fast distilled preset runs eight base steps, x2 latent upscaling and three refinement steps with CFG 1. Quality uses the dev diffusion model and full BF16 Gemma encoder, thirty guided base steps, and three refinement steps with top-level `distilledLora: {path,strength:0.8}`. The worker also accepts the older nested `models.distilledLora` form, but rejects supplying both. Quality guidance uses video/audio CFG 3/7, block-28 STG at strength 1, and modality guidance 3. Dimensions are multiples of 64, frame counts are 8n+1 from 25 to 481, and fps is 24. Existing 2.5 split INT8-convrot or BF16 files are loaded in place. Face ID and multishot are not yet supported.

LTX 2.5 Alpha Gen uses `engine: "ltx25_alpha"`, a profile-owned `videoPath`, `models: {diffusion,textEncoder,videoVae,audioVae,alphaLora}`, `seed`, eight `steps`, MP4 `outputPath`, and PNG `previewPath`. It requires the distilled BF16 transformer, BF16 Gemma 4 encoder, existing video/audio VAEs and Alpha Gen IC-LoRA; it does not substitute the regular Fast INT8 or Quality dev transformer. The worker decodes actual source geometry and timing, pads to the model lattice, uses the entire source as clean guidance, and crops the result back exactly. Inputs must have constant frame rate from 1–120 fps, even dimensions from 32 × 32 up to 1920 × 1088, and 2–145 frames. Output is a separate silent grayscale matte, preserving source resolution, frame count and rational frame rate. It does not replace the source or promise an embedded alpha channel. Cancellation removes incomplete owned outputs. This adapter needs no new Python packages or core revision.

Optional `enhance: true` rewrites Krea text-to-image prompts with the already selected text encoder. It does not accept an image input. Only a complete tagged final answer is accepted, with one retry for incomplete output. Results include `refinedPrompt`; reasoning text is never used as a generation prompt. Krea enhancement passed a real GPU render after normalization of the decoder's exact assistant-role header. H3 enhancement is unavailable because its curated encoder does not contain all generation layers. LTX enhancement is also unavailable: both the INT8 and BF16 Gemma generation paths produced invalid text in GPU acceptance, which the strict validator rejected. Their ordinary video-conditioning paths passed Fast and Quality generation.

Upscaling uses `engine: "upscale"`, `method: "neural" | "lanczos" | "seedvr2"`, `imagePath`, `scale`, `seed`, and a PNG `outputPath`. Neural models use `models: {model}`; SeedVR2 uses `models: {model,vae}`. Scale is 1–4. File paths and parameter ranges are validated before loading weights; decoded image dimensions and output limits are checked before sampling. Results include actual output dimensions and the selected method.

Video restoration uses `engine: "video_upscale"`, `method: "seedvr2"`, `videoPath`, `models: {model,vae}`, `scale`, `seed`, MP4 `outputPath`, and PNG `previewPath`. It processes temporal batches of nine frames with one overlap frame, preserving the source frame count and rate. Supported AAC, MP3, or ALAC soundtracks are remuxed without transcoding. Inputs are limited to 481 frames; outputs require even dimensions, no more than 4096 pixels per side or eight megapixels. Unsupported audio codecs fail explicitly. Generated files use exclusive writes and cancellation removes incomplete owned outputs.

RTX Video uses `engine: "video_rtx_upscale"`, `videoPath`, `scale` (default 2), optional `quality` (LOW/MEDIUM/HIGH/ULTRA; default ULTRA), MP4 `outputPath` and PNG `previewPath`. The pinned NVIDIA VFX 0.1.0.1 package is a separate managed-runtime dependency, with NVIDIA's proprietary notices retained in its installed distribution. The adapter streams frames through `nvvfx.VideoSuperRes`, copies SDK-owned CUDA output before reuse, and preserves supported encoded audio. No Comfy node imports or alternative-upscaler substitution occur. Its capability descriptor remains unavailable when the required SDK is absent. The installer verifies a real 640×360 to 1280×720 CUDA operation before activating an updated runtime.

Transparent exports use `engine: "video_alpha_export"`, `sourceVideoPath`, `mattePath`, `format: "prores" | "webm"`, corresponding MOV/WebM `outputPath`, and PNG `previewPath`. Color and grayscale matte must have the same rational frame rate and decoded frame count. The source can be 1–4× the matte resolution at the same aspect ratio. Streaming composition writes straight alpha as ProRes 4444 or VP9 alpha, then decodes the output to verify alpha samples and timing. MOV remuxes supported audio; WebM converts it to Opus. Outputs use exclusive writes and incomplete files are removed on failure or cancellation.

The Windows GPU acceptance restored a 22-frame H3 clip from 512×288 to 1024×576 at 24 fps. All 22 frames decoded, and the original AAC packet bytes, timestamps, sample rate, and stream duration matched exactly after remuxing. A single-image 512-to-1024-pixel SeedVR2 regression also passed after the temporal restoration refactor.

10Eros image animation uses `engine: "eros"`, `models: {checkpoint,textEncoder,dmdLora,upscaler}`, one or two `images`, optional `audioPath`, `sigmaPreset: "dmd" | "card" | "v5"`, `seed`, `width`, `height`, `frames`, MP4 `outputPath` and PNG `previewPath`. Its fixed two-stage schedule has 12 steps at 24 fps. Dimensions are multiples of 64; frame counts follow 8n+1 from 25 to 481. `imgCompression` defaults to 35. The checkpoint supplies diffusion, both VAEs and text connectors; existing Gemma 3 and DMD weights remain in place. Ordinary model `loras` are optional. Text-only generation, Enhance and custom sigma lists are unavailable.

Krea 2 also accepts up to eight `regions`, each with `id`, `description`, optional `refinedDescription`, normalized `x,y,w,h`, optional `lora: {path,strength}`, and optional `refImagePath`. `regionSettings` supplies seam/blend and reference-window controls. The application resolves model IDs and profile-owned input names into these worker paths; callers cannot supply arbitrary paths through the HTTP API. Regional captions provide soft composition guidance; spatial adapter deltas do not guarantee unchanged pixels elsewhere in the final image. Known text-fusion layers use area-weighted guidance; unsupported time/projection adapter targets and per-region Enhance fail explicitly. Regions cannot be combined with Expand. Saved gallery parameters retain model IDs and owned reference names for Reuse.

H3 Turbo strength is supplied on `turboLora.strength` from 0.8 to 1.2. The application-level `turboStrength` field is consumed while resolving the selected adapter and is never sent as an unknown top-level worker option.

Optional Klein generation:

```json
{"id":"job-123","action":"generate","params":{"engine":"klein4","prompt":"A paper sailboat on a quiet lake","width":1024,"height":1024,"seed":123,"steps":4,"images":[],"modelPath":"C:\\Mix Studio\\models\\snapshots\\revision","outputPath":"C:\\Mix Studio\\library\\images\\job-123.png"}}
```

`width` and `height` must be multiples of 16 from 256 to 2048. `seed` must be an integer from 0 to JavaScript's maximum safe integer; omitted seeds are randomized. `images` contains up to four existing absolute image paths. `modelPath` and `outputPath` are required absolute paths. The output's parent directory must exist, and the filename must end in `.png`. Existing files are never overwritten. The caller is responsible for restricting inputs and output locations to the correct user's permitted directories. The worker accepts `jobId` as an ignored transport field, `device: "cuda"`, and `cpuOffload: true` (the default). Enabling CPU offload reduces GPU memory pressure but still requires CUDA.

Progress and terminal events:

```json
{"id":"job-123","type":"progress","stage":"generating","step":2,"totalSteps":4}
{"id":"job-123","type":"result","path":"C:\\Mix Studio\\library\\images\\job-123.png","width":1024,"height":1024,"seed":123}
```

Generation stages include `initializing`, model loading, prompt/source encoding, `generating`, decoding, and `saving`; the precise stage strings depend on the engine. During sampling, `step` and `totalSteps` count denoising steps. Model download uses `downloading` and `verifying`, where these fields count files rather than steps or bytes. Model verification reads the pinned Klein weights once after download. Subsequent Klein generations validate file sizes and pipeline configuration without repeatedly hashing all weights.

Cancellation is handled while the main input loop remains responsive. A cancel command acknowledges its own ID; the original job ends with an error carrying `code: "cancelled"`. GPU cancellation occurs at a denoising-step boundary. Windows native DLL initialization occurs on the main thread before the first job, because some NumPy/SciPy builds deadlock when first imported from a background thread. Cancellation becomes available after this initialization. Model loading and downloads may finish an in-progress library call before noticing cancellation. The owner may terminate this dedicated worker after a grace period. Shutdown requests cancellation and exits when the operation unwinds; stdin EOF does the same.

`capabilities.pythonReady` only reports package availability and the Python version. It does not validate the GPU or prove generation quality. Actual inference validates CUDA availability and bfloat16 support. The tested environment is Windows with Python 3.12.15, PyTorch 2.14.1+cu130, the pinned inference core, and one RTX PRO 6000 Blackwell 96 GB GPU. Real inference has covered Krea Turbo/style LoRAs, masked editing and expansion, Qwen Fast/Quality editing, Qwen Fast masked editing and expansion, H3 mixed references with audio, LTX Fast/Quality with audio, Wan I2V Fast/Quality, and SeedVR2 3B/7B image restoration. Wan T2V was not GPU tested because the local high-noise T2V expert was absent. This evidence does not establish CUDA 12.6, lower-memory GPU, CPU, or macOS inference support. Broader hardware coverage and sustained memory-pressure testing remain release requirements.

## Tests

```sh
python3 -m unittest discover -s native-engine -p 'test_*.py' -v
```

Tests exercise the process protocol, input restrictions, model hashes, isolated subprocess startup, single-job enforcement, cancellation, shutdown, and the actual inference adapter with mocked tensor/pipeline modules. Pixel and poster tests use Pillow (installed by CI); they explicitly skip if Pillow is absent. Node tests also send real service and bridge payloads through the Python validators when Python is available. They never download weights or access production galleries.
