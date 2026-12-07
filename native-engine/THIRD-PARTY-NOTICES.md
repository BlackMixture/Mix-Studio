# Native inference dependencies

The standalone native worker uses model-loading, tensor, and sampling libraries.
It does not install or launch the ComfyUI application, graph executor, web server,
node registry, or custom-node loader.

## LTX Face ID overlap conditioning (pending GPU acceptance)

`faceid_conditioning.py` adapts only the single-reference overlap tensor helpers
from BFS Nodes at commit `298789326291aa514e710461c1d8e4ff77882f64`:
https://github.com/alisson-anjos/ComfyUI-BFSNodes/blob/298789326291aa514e710461c1d8e4ff77882f64/ltx_identity_overlap.py

The GPL-3.0 text is retained in `LICENSE-BFS.txt`. `faceid-source.json` records
the exact source hash; `faceid_overlap_upstream.py.txt` retains the original
corresponding source for review. The adapter removes application-node discovery,
optional ArcFace/projector execution, global debug output and permanent patch
lifetime. Its four reference hooks apply only while sampling an owned model and
restore in `finally`, including failure and cancellation. `faceid-core-oracle.py.txt`
contains the two pinned GPL-3.0-or-later inference-core helpers used by CPU oracle
tests. No new Python package, model download or model redistribution is added.

## RIFE video interpolation

`rife_arch.py` is adapted from the MIT-licensed architecture at
https://github.com/Fannovel16/ComfyUI-Frame-Interpolation/blob/26545cc2dd95bc3d27f056016300673bdeee78f5/vfi_models/rife/rife_arch.py
(upstream SHA-256 `1cb6a4ef8f38b12cbfc260df4f8656a92e5c89f0e764b8f2339beb411147311c`).
Its credited upstream projects are https://github.com/hzwer/Practical-RIFE and
https://github.com/HolyWu/vs-rife. MIT copyright/permission notices are bundled
in `LICENSE-RIFE.txt`; `rife-source.json` records the pin, hashes and modifications.
Only the PyTorch architecture is included. Node registration, model downloaders,
CuPy/Taichi backends and training setup are not used. The worker requires a
separately selected existing RIFE checkpoint and loads it with `weights_only=True`;
model weights are not redistributed or downloaded implicitly.

## ComfyUI inference library and H3 conditioning

Source: https://github.com/Comfy-Org/ComfyUI/tree/d80736d2aa63d318bbe60417e75dd1d49d532eaf

License: GPL-3.0-or-later. The license text is included in
`LICENSE-INFERENCE-CORE.txt`. Setup downloads the exact source archive, checks
SHA-256, and retains only `comfy/`, `node_helpers.py`, and `LICENSE` as the private
runtime library. `SOURCE.json` records the source revision and archive hash.
`h3_conditioning.py` is adapted from `comfy_extras/nodes_minimax_h3.py` at this
revision: node schemas and registrations are removed, and execution bodies are
ordinary Python functions. Its source is included in every application package.

`ltx25_backend.py` adapts tensor conditioning and latent upscaling from
`comfy_extras/nodes_lt.py`, `nodes_lt_audio.py`, `nodes_lt_upsampler.py`, and
`nodes_hunyuan.py` at the same pinned revision under GPL-3.0-or-later. Node
schemas, registrations, and the graph executor are excluded; the packaged
adapter calls the private tensor library directly.

`scail_backend.py` adapts SCAIL 2 mask/latent conditioning and SAM 3.1 tracking
from `comfy_extras/nodes_scail.py` and `comfy_extras/nodes_sam3.py` at that same
revision under GPL-3.0-or-later. It retains the trained identity palette,
left-to-right track ordering and 28-channel temporal mask packing. Node classes,
registration and application imports are excluded. SCAIL 2, SAM 3.1 and other
model weights remain separate, publisher-licensed user files; this adaptation
does not redistribute model weights or replace the publishers' access terms.

## Larryvrh H3 Turbo adapter

Source: https://github.com/Larryvrh/ComfyUI-MiniMax-H3-Turbo/tree/77bfa67575b14e3be6214f1747732e540c68b5dd

License: Apache-2.0, included in `LICENSE-H3-TURBO.txt`. `h3_turbo.py` retains the
low-rank projection and adaptive-normalization inference helpers, with a direct
file-path API. Node classes, registration, the legacy sampler, and diagnostic
hooks have been removed. `h3_silu_temb_grid.safetensors` is the upstream 5.5 MB
interpolation grid required for pruned-model Turbo adapters; it contains tensors,
not executable code.

Model weights are separately licensed by their publishers. Existing model files
are referenced in place. Selecting an existing checkpoint does not change its
license or grant redistribution rights. No user's model files are packaged.

## Regional Krea activation and reference guidance

Source: https://github.com/CliffNodes/Krea2-Multi-Character-Lora-Node-w-bounding-box-By-Fedor/tree/3c3541029b5de88f0e6eebce7ece7cb7d4f65b0f

License: MIT, included in `LICENSE-REGIONAL.txt`. `regional.py` adapts the
spatial LoRA/LoKr activation-delta and scheduled reference latent guidance
from `krea2_regional_multilora.py`, `krea2_regional_multilora_v3.py`, and
`krea2_reference_lock.py`. It uses explicit local files, validates supported
tensor targets, and removes hooks after each inference call. Application node
classes, registration, web widgets, and application-folder discovery are excluded.
Image-token adapters use the regional spatial mask. Known text-fusion attention
and MLP adapters use the mask's mean area, preserving their upstream contribution
without treating a long text sequence as image positions. This is soft regional
guidance; it does not guarantee unchanged pixels outside a box. Unsupported
time/projection targets are rejected rather than applied globally.

## 10Eros reference-token conditioning

Source: https://github.com/TenStrip/10S-Comfy-nodes/tree/257400c45394efb2fa53a0a8fe3b3e8ac7392548

License: MIT, declared by the upstream package and included in `LICENSE-10S.txt`.
`eros_backend.py` adapts its reference-token conditioning into instance-scoped
hooks that are removed after sampling. It implements the original three sigma
presets and two-stage DMD pipeline with direct tensor calls, without application
nodes or an external ComfyUI installation.

## SeedVR2 fixed conditioning

Source: https://github.com/ByteDance-Seed/SeedVR/tree/e4de8c24441a67e1b7df56abea10645059bb1185

License: Apache-2.0, included in `LICENSE-SEEDVR2.txt`. The official `pos_emb.pt`
and `neg_emb.pt` files are included as `seedvr2-positive.pt` and
`seedvr2-negative.pt` (approximately 1.2 MB total). These fixed prompt tensors
support older checkpoints without embedded conditioning. Their SHA-256 hashes
are checked before loading with PyTorch's restricted `weights_only=True` mode.
The direct adapter implements the pinned core's published one-step
Euler/simple, VAE-conditioned restoration procedure without loading graph nodes.

Spandrel provides supported image-upscaler architectures under its own installed
license. PyTorch, torchvision, PyAV, and the remaining Python dependencies retain
their package license files in the private environment. Exact versions and hashes
are recorded in the dependency lock and runtime manifest.

## NVIDIA RTX Video SDK

The Windows runtime separately downloads `nvidia-vfx` 0.1.0.1 from
https://pypi.nvidia.com/nvidia-vfx/ and verifies the exact wheel size and SHA-256
recorded in `desktop/native-runtime-manager.cjs`. The SDK is not included in the
Mix Studio application package. `video_rtx_backend.py` calls the public Python
API directly: https://docs.nvidia.com/maxine/vfx-python/latest/index.html.

The SDK is proprietary NVIDIA software. Its installed distribution retains
`NVIDIA-Software-License-Agreement-2025.05.05.pdf`, the AI product terms,
`NVIDIA-Open-Model-License-Agreements-24-10-2025.pdf`, and
`ThirdPartyLicenses_VFX_SDK.txt` under the distribution's `licenses/packaging`
directory. NVIDIA's agreement is available at
https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-software-license-agreement/.
Installing this dependency does not change the licenses of Mix Studio or
generation model files.

## Depth Guide preprocessing

`depth_guide.py` adapts nearest-patch resize and V2-style reciprocal-depth
normalization from PozzettiAndrea/ComfyUI-DepthAnythingV3, revision
`6b08cf418dff47430a72e07d0eec8fdb07d464b1` (MIT; see
`LICENSE-DA3-PREPROCESS.txt`). Source:
https://github.com/PozzettiAndrea/ComfyUI-DepthAnythingV3/tree/6b08cf418dff47430a72e07d0eec8fdb07d464b1

The DA3 network itself uses the pinned GPL inference library above. Krea
conditioning independently applies the Control LoRA tensor layout described at
https://huggingface.co/Patil/Krea-2-depth-controlnet; no unlicensed custom-node
implementation is redistributed. Existing model weights remain separate files
under their respective publisher licenses.
