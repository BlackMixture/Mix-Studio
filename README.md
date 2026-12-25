<p align="center">
  <img src="docs/download/mix-studio-logo.svg" width="72" alt="" />
</p>
<h1 align="center">
  <img src="docs/download/mix-studio-wordmark.svg" width="390" alt="Mix Studio" />
</h1>

<p align="center"><strong>The cleanest, responsive AI workspace.</strong><br />Run curated image and video workflows from your desktop or phone. Built on ComfyUI.</p>

<p align="center">
  <a href="https://blackmixture.github.io/Mix-Studio/"><img alt="Download for Windows" src="https://img.shields.io/badge/Download-Windows-4285F4?style=flat-square&amp;logo=windows11&amp;logoColor=white" /></a>
  <a href="https://blackmixture.github.io/Mix-Studio/install_MixStudio.command"><img alt="Download for macOS" src="https://img.shields.io/badge/Download-macOS-111111?style=flat-square&amp;logo=apple&amp;logoColor=white" /></a>
  <a href="docs/installation-and-operations.md#linux-setup-nvidia-or-amd-rocm"><img alt="Linux setup guide" src="https://img.shields.io/badge/Setup-Linux-FCC624?style=flat-square&amp;logo=linux&amp;logoColor=111111" /></a>
  <a href="https://github.com/BlackMixture/Mix-Studio/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/BlackMixture/Mix-Studio?style=flat-square&amp;label=release" /></a>
  <a href="https://github.com/BlackMixture/Mix-Studio/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/BlackMixture/Mix-Studio?style=flat-square&amp;logo=github" /></a>
  <a href="LICENSE"><img alt="GPLv3 license" src="https://img.shields.io/badge/license-GPLv3-34A853?style=flat-square" /></a>
</p>

![Mix Studio Create workspace running a curated Krea 2 workflow](docs/download/mix-studio-create.webp)

Mix Studio is a local web interface that builds and submits ComfyUI API graphs for image generation, regional prompting, image editing, video generation, motion transfer, and upscaling. Its curated model families include Krea 2, Flux 2 Klein, Qwen Image 2.1, Qwen Image Edit, MiniMax H3, LTX 2.3, LTX 2.5, Wan 2.2, 10Eros, and SCAIL 2, plus Wan Animate 2.

Krea 2 editing includes Identity Edit v1.2 and the multi-reference **Krea 2 Remix** workflow, with an advanced Reference boost control for stronger identity and subject guidance.

- **Create from anywhere:** use the same touch-friendly workspace on the generation computer, a phone on the same Wi-Fi, or privately through Tailscale.
- **Keep the power of ComfyUI:** reuse your installation, models, custom nodes, queue, and recovery outputs.
- **Choose where prompts go.** Your gallery stays local. Remote prompt providers can receive prompts and images.
- **Skip the node graph rebuilds:** work through focused controls while Mix Studio assembles the graph for each job.

## What’s new since September

[Mix Studio 1.3.1](https://github.com/BlackMixture/Mix-Studio/releases/tag/v1.3.1) adds [OpenAI-compatible prompt servers](docs/installation-and-operations.md#choose-a-prompt-model), a destination check for image references and [memory troubleshooting](docs/installation-and-operations.md#system-memory-ram-and-windows-crashes). Compare keeps your zoom and divider position. Mobile Highlights shows the full frame.

[Watch the 30-second demo](https://github.com/BlackMixture/Mix-Studio/releases/download/v1.3.1/Mix-Studio-Community-Christmas.mp4) · [Changes since v1.3.0](CHANGELOG.md#131---2026-12-25)

## Quick setup

1. Open the **[Mix Studio download page](https://blackmixture.github.io/Mix-Studio/)** and choose the Windows or macOS installer, or follow the linked Linux setup.
2. Open the `.bat` on Windows, run `zsh ~/Downloads/install_MixStudio.command` on macOS, or clone the repository and run `./start-mixstudio.sh` on Linux.
3. Mix Studio opens in your browser, detects an existing ComfyUI installation, and guides you through the files required by the workflows you choose.

Windows with NVIDIA supports the full curated workflow set. Linux with NVIDIA is supported through an existing source-based ComfyUI environment or an explicitly configured user service. Apple Silicon macOS uses a Metal-compatible subset with official BF16 LTX 2.3 weights. The curated LTX 2.5 and MiniMax H3 routes use NVIDIA-specific INT8 ConvRot or NVFP4/AWQ weights, so they are unavailable on Apple Metal and AMD ROCm for now. AMD ROCm on Windows or Linux is experimental and requires a working ROCm-enabled ComfyUI/PyTorch environment; Mix Studio detects AMD telemetry, keeps compatible FP8 routes, and replaces NVIDIA-only SeedVR2 attention modes with SDPA. The lowest discrete-GPU guided route is a 4 GB offloaded edit workflow; 16 GB VRAM is the practical image recommendation and 24 GB is recommended for larger video workflows.

For manual Git setup, detailed VRAM guidance, shared-model discovery, phone access, troubleshooting, and uninstall behavior, see **[Installation and operations](docs/installation-and-operations.md)**. Do not use GitHub's **Download ZIP** if you want in-app updates.

Prefer a built-in engine? [Mix Studio Standalone for Windows](https://www.patreon.com/posts/179332370) is an unsigned beta for paid Patreon members. [Reuse existing models and continue an edit](docs/installation-and-operations.md#trying-standalone-on-windows).

## Features

| Workspace | Highlights |
| --- | --- |
| **Create** | Krea 2 Turbo and Raw, Qwen Image 2.1, exact resolution and seed controls, batching, LoRAs, prompt enhancement, reference, style, and depth guidance. |
| **Region** | Aspect-correct boxes with independent prompts, LoRA stacks, and reference images combined into one coherent generation. |
| **Edit** | Qwen Image 2.1 whole-image editing, Flux 2 Klein, Qwen Image Edit, Krea 2 Identity Edit, and Krea 2 Remix with multiple inputs, `@Image` tokens, masks, inpainting, outpainting, and source preservation. |
| **Video** | MiniMax H3 text, first/last-frame, reference-to-video, user LoRA stacks, and experimental long-context generation; LTX 2.5 text/frame generation with synchronized audio and two-stage refinement; plus LTX 2.3, Director, Face ID lipsync, LTX Edit, 10Eros, Wan 2.2, Wan Animate 2 character animation, and SCAIL 2 motion transfer. |
| **3D (experimental)** | Photo → H3 orbit video → Gaussian splat, local COLMAP/Brush setup, interactive viewing with subject centering and visible-range controls, Library access, and PLY export. |
| **Upscale** | SeedVR2 and Ultimate SD Upscale with synchronized zoom, pan, and an interactive before-and-after reveal. |
| **Library** | Searchable images, videos, and uploads with profiles, folders, groups, reusable settings, metadata, recoverable trash, and ZIP export. |

The optional [photo-to-3D workflow](docs/gaussian-splats.md) is experimental: generated backgrounds may contain inconsistent geometry or floaters.

Mix Studio also includes thumbnail-based Visual Presets, installable prompt preset packs, LoRA presets and **Strength Hunt**, guided Generation setup, live queue progress and cancellation, automatic database backups, and a responsive desktop and phone interface.

## Showcase

Everything below was generated locally in Mix Studio. More examples, including autoplaying video, are on the **[showcase and download page](https://blackmixture.github.io/Mix-Studio/)**.

### Regional prompting

Each box can carry its own prompt, LoRA stack, and reference image. Mix Studio resolves the regions into one generation.

![Animated region map showing ocean, island, snow-biome, and lava-volcano bounding boxes before the final generation](docs/download/media/region-island-map.gif)

### Outpainting

A square generation continued into a seamless 21:9 interior.

![Outpainted cabin, square to widescreen](docs/download/media/outpaint-wide.jpg)

### Multi-reference editing

Add up to three Edit inputs, then type `@` to insert a specific image as a prompt token. Here, `@Image 1` supplies the character, `@Image 2` the jacket, and `@Image 3` the forest.

![Mix Studio Edit workspace with three reference images addressed by @Image prompt tokens](docs/download/media/edit-reference-mentions.png)

### Video and motion

- [SCAIL 2 motion transfer: hand motion drives a fantasy scene](docs/download/media/scail-hand-fantasy.mp4)
- [LTX 2.3 Face ID lipsync: reference image and voice recording](docs/download/media/lipsync-talking.mp4)
- [LTX 2.3 image-to-video with generated audio](docs/download/media/ltx-shark.mp4)

## Inside the app

The desktop workspace and touch layout expose the same projects, controls, and Library.

### Create

Krea 2 generation with prompt, LoRA, resolution, queue, and recent-output controls.

![Create workspace with prompt, generation stage, and recent work](docs/download/mix-studio-create.png)

### Region

Aspect-correct boxes with independent prompts, LoRA stacks, and optional references.

![Region editor with three color-coded prompt boxes on the canvas](docs/download/mix-studio-region.png)

### Edit

Flux 2 Klein, Qwen Image Edit, Krea 2 Identity Edit, and Krea 2 Remix in one workspace.

![Edit workspace showing a source-preserving image edit](docs/download/mix-studio-edit.png)

### Video

MiniMax H3, LTX 2.5, LTX 2.3, Director, Face ID, LTX Edit, 10Eros, Wan 2.2, and SCAIL 2 controls. H3 Reference accepts images, videos, and audio. Wan Animate 2 transfers a performance to a character image and keeps the source audio.

![LTX 2.3 video workspace with motion prompt, last frame, and audio waveform](docs/download/mix-studio-video.png)

### SCAIL 2 motion transfer

Reference image, trimmed driving video, tracking, and chunk controls.

![SCAIL 2 motion-transfer workspace with driving video and creative direction](docs/download/mix-studio-scail.png)

### Library

Searchable generations and uploads with folders, groups, metadata, and reusable settings.

![Library grid with model and duration badges](docs/download/mix-studio-library.png)

### Focused result view

Inspect a result, navigate its group, review metadata, and send it into another workflow.

![Focused Library result with group thumbnails, metadata, and action controls](docs/download/mix-studio-lightbox.png)

### Upscale comparison

In **Library**, open an upscale or a same-shape edit with a saved source. Choose **Compare** and zoom in. Tap a view or press **A** for Original, **B** for the result, or **S** for Split. Your crop and divider position stay in place.

![Detail comparison viewer with reveal divider](docs/download/mix-studio-compare.png)

### Profiles

Separate local workspaces with optional PIN access.

![Profile picker for separate local workspaces](docs/download/mix-studio-profiles.png)

### Generation setup

ComfyUI connection, hardware guidance, discovered models, and dependency checks.

![Generation setup reporting dependency readiness](docs/download/mix-studio-dependencies.png)

## Updates

Choose **Update app** from the side menu when your Git checkout is clean and both queues are idle. Updates preserve your settings, profiles, and Library.

Read the release notes and replay Highlights in the **Updates inbox**. Stable updates use published GitHub releases.

For update requirements, recovery behavior, and the maintainer release process, see **[Installation and operations](docs/installation-and-operations.md#updating)**.

## Documentation

- **[Installation and operations](docs/installation-and-operations.md):** setup, hardware guidance, ComfyUI discovery, updates, phone access, repair, and uninstall.
- **[Technical reference](docs/technical-reference.md):** workflow behavior, required ComfyUI components, queue operation, and local data layout.
- **[Roadmap](ROADMAP.md):** deferred integrations and the conditions for revisiting them.
- **[Changelog](CHANGELOG.md):** user-facing release notes.
- **[Contributing](CONTRIBUTING.md):** development checks and workflow-submission requirements.

## Contributing

Bug reports, workflow proposals, and implementation pull requests are welcome. Start with **[CONTRIBUTING.md](CONTRIBUTING.md)**, then use [GitHub Discussions](https://github.com/BlackMixture/Mix-Studio/discussions) for a workflow review or [open a pull request](https://github.com/BlackMixture/Mix-Studio/pulls) when the integration is ready.

## License

Mix Studio is free and open source software licensed under the **[GNU General Public License v3.0](LICENSE)**.

The GPL applies to Mix Studio's source code and documentation unless a file says otherwise. ComfyUI, custom nodes, model weights, and other third-party components retain their own licenses and terms. Mix Studio does not claim ownership of media users create.

## Acknowledgments & Attribution

**ComfyUI:** Executes the API-format graphs built by the Mix Studio server.

**Model creators:** Black Forest Labs (Flux 2), MiniMax (H3), Lightricks (LTX 2.3 and LTX 2.5), Krea AI, and the Wan team provide the primary image and video model families used by the curated workflows.

**Community projects:** SCAIL 2, 10Eros, SeedVR2, Ultimate SD Upscale, Depth Anything V3, and the required ComfyUI custom-node projects provide specialized conditioning, tracking, sampling, and upscaling components.

**Hardware:** Dell provided the Dell Pro Max T2 Tower used for development and high-memory benchmarking. The test system contains an **NVIDIA RTX PRO 6000 Blackwell GPU with 96 GB VRAM**.

Qwen Image 2.1 supports Create and whole-image Edit with hardware-aware downloads. Its model weights use a research-only license. See the [Qwen setup, sampling, and license guide](docs/qwen-image-2.1.md).
