# Desktop app

Mix Studio also ships as a Windows desktop app: one installer, its own window, and a choice of generation setup on first launch.

Status: **preview**. Version 1.4.0-alpha.11. The installer is unsigned.

## What a person gets

On first launch they pick one of three setups. They can change it later in Settings.

| Setup | What it includes | What it installs |
| --- | --- | --- |
| Mix Studio (built-in engine) | Krea 2, Qwen Image 2.1 and Qwen Edit, MiniMax H3, LTX 2.5, 10Eros, Wan 2.2, SCAIL (Direct), LTX Face ID, SeedVR2 and neural upscaling, RIFE, alpha video, Smart mode, Krea 2 Edit and Remix, Flux Klein 9B and 4B editing | A private Python and PyTorch. No ComfyUI. |
| ComfyUI compatibility | Every Mix Studio workflow, including Director, LTX 2.3, Wan Animate 2 and photo to 3D | A private ComfyUI and the nodes each workflow needs. |
| Use an existing setup | Every workflow your ComfyUI supports | Nothing. Connects to your ComfyUI folder or server. |

Models are not bundled. People add folders they already have or download from Models & storage.

Not in the built-in engine yet: LTX 2.3, LTX video edit, Wan Animate 2, Director, photo to 3D, camera motion guide videos (camera move chips work and are written into the prompt), the 4K switch (Finish has an RTX 2x upscale instead), H3 long context and SCAIL chunked and Infinity modes. Image batches are queued as separate images. The goal is for the built-in engine to cover all of these so the app does not rely on ComfyUI. Until then, ComfyUI compatibility is the fallback.

### Smart mode in the built-in engine

Smart mode runs without ComfyUI. Turn it on in Preferences, then use the Smart tab.

- **Planning.** The selected Krea 2 text encoder (Qwen3-VL 4B) writes the production plan on the GPU. No cloud provider is needed. A plan takes about two to three minutes on an RTX 6000. If a Prompt AI provider is connected in Preferences, Smart mode uses that instead, which is faster and plans better.
- **References.** Krea 2 makes each reference sheet.
- **Clips.** MiniMax H3 reference mode renders each clip from those sheets.

The built-in planner is a small model. It follows a short brief well, but expect simpler plans than a large model writes, and review the plan before approving it. You can attach up to two of your own reference images. The planner looks at them and Krea 2 Edit builds the reference sheets from them, so this needs the Identity Edit LoRA (see below). Voice input works the same as elsewhere in Mix Studio: it needs an OpenAI API key in Preferences.

The code is in `native-engine/smart_plan_backend.py` (the worker backend), `lib/native-smart-planner.js` (the job) and the Smart routes in `server.js`.

### Prompt help without a provider

With no Prompt AI provider chosen in Preferences, the Krea 2 text encoder answers prompt-writing requests on the GPU: the prompt assistant (revise a prompt), turning an image into a prompt, and writing a motion prompt from an image. Each takes a few seconds once the encoder is loaded. Enhance and Auto Motion during a generation use it too, for video, Qwen and Krea 2 image guides. The prompt is written first, then the encoder is unloaded and the job runs, so expect roughly an extra minute. Because of that, Enhance starts off for video, edits, Qwen Image 2.1 and Krea 2 image guides when only the built-in encoder is available. Klein, Krea 2 Edit and Krea 2 Remix use your prompt as written. An external provider (Ollama, LM Studio, OpenAI or Gemini) is still faster and writes better prompts.

Models can download a neural upscaler (RealESRGAN x4plus), the Smart Select model (SAM 3.1 Multiplex) the Krea 2 depth guide models (Depth Anything 3 Large and the depth control LoRA) and the LTX Face ID set (about 44 GB). RIFE Smooth still uses a file you already have, because RIFE 4.9 is only published as a `.pth` file and downloads are safetensors only.

### Krea 2 Edit in the built-in engine

Krea 2 Edit keeps one or two reference images recognisable while the prompt changes the scene. It needs the Identity Edit LoRA (`krea2_identity_edit_v1_2.safetensors`). Mix Studio finds it by name in your model folders, or downloads it from Models and storage. The output takes the shape of the first reference at about 1.3 megapixels unless the aspect override is on. Masks, Expand, regions and negative prompts stay with plain Krea 2.

The engine uses the nodes from [comfyui-krea2edit](https://github.com/lbouaraba/comfyui-krea2edit) (Apache 2.0), included unmodified as `native-engine/krea2edit_nodes.py`. The notice is in `third-party/krea2edit`.

Krea 2 Remix is built in too. Up to four reference images steer a fresh image, with no extra model to download. It uses the conditioning code from [ComfyUI-Conditioning-Rebalance](https://github.com/nova452/ComfyUI-Conditioning-Rebalance) (Apache 2.0), included unmodified in `native-engine/krea2_rebalance`, with its notice in `third-party/conditioning-rebalance`.

Style guidance in Create is built in as well: one style image steers a picture generated from noise. It uses [ComfyUI-Krea2-StyleTransfer](https://github.com/jieg9341-lab/ComfyUI-Krea2-StyleTransfer) (MIT) as `native-engine/krea2_style_nodes.py`, with one small change so it works with the newer inference core. The notice is in `third-party/krea2-style-transfer`.

### Flux Klein editing in the built-in engine

Klein 9B and 4B edit one to three reference images in four steps. Each needs three files, which Mix Studio finds in your model folders or downloads from Models and storage (Klein 9B is gated on Hugging Face, so it needs accepted terms and a read token): the Klein model (`flux-2-klein-9b-fp8.safetensors` or `flux-2-klein-4b.safetensors`), the matching Qwen3 encoder (`qwen_3_8b` for 9B, `qwen_3_4b` for 4B) and `flux2-vae.safetensors`. The camera angle tool works with Klein, and sequential edits (each step edits the last result) work with Klein, Qwen Edit, Krea 2 Edit and Krea 2 Remix. Painted masks work with Klein: only the painted area is redrawn. Expand is not built in for Klein yet. Use Krea 2 or Qwen Edit for that.

## Run from source

```
npm ci
npm run desktop
```

`npm run desktop:smoke` opens the launcher, saves a screenshot to the profile folder and exits. Set `MIX_DESKTOP_USER_DATA` to a scratch folder so a test run never touches your real profile:

```
set MIX_DESKTOP_USER_DATA=C:\Temp\mix-desktop-test
npm run desktop
```

`npm start` still runs the browser version exactly as before. The desktop files are additive.

## Build the installer

```
npm run dist:win
```

Output: `dist-desktop/MixStudio-Setup-<version>.exe` (about 195 MB). `npm run dist:dir` builds the unpacked app only, which is faster for checking.

The app id is `com.blackmixture.mixstudio`. Keep it: a new installer upgrades an existing install in place because the id matches.

The Desktop build workflow in GitHub Actions builds the same installer and attaches it to the run.

### Line endings matter

The built-in engine checks `native-engine/requirements.txt` against a digest in its lock file. `.gitattributes` keeps those files LF on every computer. If setup ever says "The required components do not match this application", the build was made from files with rewritten line endings. `test/desktop-packaging.test.js` catches this.

### Windows path length

ComfyUI's bundled Python has files about 190 characters deep, and Windows will not load a library past 260 characters in total. The setup therefore installs into short folders (`runtime\versions\v-xxxxxxxx`) and refuses a storage location that is too deep before downloading anything. Keep new folder names in `desktop/runtime-manager.cjs` short. The built-in engine has about 20 characters of headroom under a default profile.

## Layout

| Path | Role |
| --- | --- |
| `desktop/` | Electron shell: launcher window, setup, updates, phone QR. Packed into `app.asar`. |
| `server.js`, `lib/`, `public/`, `installer/` | The same server and interface as the browser version. Copied to `resources/backend`. |
| `native-engine/` | Python worker for the built-in engine. Copied to `resources/backend/native-engine`. |
| `companion/` | The Android companion APK and its checksum. |
| `third-party/` | Notices and source for bundled tools. |

When packaged, the shell starts `resources/backend/server.js` on a local port. From source it starts the server in the repository root.

## Releasing

Before a public release:

1. **Sign the installer.** Unsigned builds trigger a Windows SmartScreen warning, and in-app updates stay off until `desktop/build-info.json` has `updatesEnabled: true` and a `publisher`. This needs a code-signing certificate.
2. Set the version in `package.json`, `release.json` and `desktop/build-info.json` together. A test checks they agree.
3. `release.json` also drives the browser version's update notice. Merging a prerelease version to `main` would show it to everyone on the main channel, so merge when the version is one you want announced.
4. Build, install on a clean Windows account, and run each setup once.

## Recovered code

The desktop source was not in the repository. It was recovered on 2026-12-06 from the installed 1.4.0-alpha.10 build. What that means:

- Code, engine and assets are byte-for-byte what shipped in alpha.10.
- The original build configuration and desktop unit tests were not in the installed app. The build configuration was re-created and verified against the installed layout. Shell unit tests still need to be rewritten.
- The Android companion is included only as the built APK. Its source is still missing.