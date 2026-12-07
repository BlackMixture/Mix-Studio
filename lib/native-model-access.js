'use strict';

// The model catalog is bundled with the application. Credentials are only
// useful at its pinned Hugging Face URLs; signed CDN URLs carry their own access.
const MODEL_REPOSITORIES = new Set([
  'Comfy-Org/Krea-2', 'Comfy-Org/MiniMax-H3', 'Comfy-Org/SeedVR2',
  'Comfy-Org/Qwen-Image-2.1', 'Comfy-Org/Qwen-Image-Edit_ComfyUI', 'Comfy-Org/Qwen-Image_ComfyUI',
  'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'lightx2v/Qwen-Image-Edit-2511-Lightning',
  'Lightricks/LTX-2.5', 'Lightricks/LTX-2.5-22b-IC-LoRA-Alpha-Gen', 'Lightricks/LTX-2.3',
  'TenStrip/LTX2.3-10Eros', 'TenStrip/LTX2.3_DMD_Lora',
  'Comfy-Org/SCAIL-2', 'Comfy-Org/sam3.1', 'Comfy-Org/Wan_2.1_ComfyUI_repackaged',
  'lightx2v/Wan2.1-I2V-14B-480P-StepDistill-CfgDistill-Lightx2v',
  'conradlocke/krea2-identity-edit', 'black-forest-labs/FLUX.2-klein-9b-fp8', 'black-forest-labs/FLUX.2-klein-4B',
  'Comfy-Org/flux2-klein-9B', 'Comfy-Org/vae-text-encorder-for-flux-klein-4b', 'Comfy-Org/flux2-dev',
  'Comfy-Org/Real-ESRGAN_repackaged', 'depth-anything/DA3-LARGE-1.1', 'Patil/Krea-2-depth-controlnet',
  'Lightricks/LTX-2.3-fp8', 'Comfy-Org/ltx-2', 'Comfy-Org/ltx-2.3', 'Alissonerdx/LTX-Best-Face-ID',
]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
function accessError(message, code = 'model_download_access') {
  return Object.assign(new Error(message), { code, status: 409 });
}
function validateAccess(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw accessError('Enter a Hugging Face read token or clear this session’s access.');
  const keys = Object.keys(input);
  if (keys.length === 1 && input.clear === true) return '';
  if (keys.length === 1 && typeof input.token === 'string' && /^hf_[A-Za-z0-9]{9,253}$/.test(input.token)) return input.token;
  throw accessError('Enter a valid Hugging Face read token containing 12 to 256 characters.');
}
function allowedRedirect(url) {
  return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443')
    && (url.hostname === 'huggingface.co' || /^(?:[a-z0-9-]+\.)+(?:hf\.co|huggingface\.co)$/.test(url.hostname));
}
async function fetchModel(asset, request, { token = '', fetch: fetchImpl = fetch } = {}) {
  const initial = new URL(asset.url);
  if (initial.origin !== 'https://huggingface.co' || !MODEL_REPOSITORIES.has(asset.repo)
    || asset.url !== `https://huggingface.co/${asset.repo}/resolve/${asset.revision}/${asset.file}`) {
    throw accessError('The model source is not in the verified catalog.', 'model_download_source');
  }
  let current = initial;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const headers = { 'Accept-Encoding': 'identity' };
    if (request.headers?.Range) headers.Range = request.headers.Range;
    if (redirects === 0 && token) headers.Authorization = `Bearer ${token}`;
    const response = await fetchImpl(current.href, { ...request, headers, redirect: 'manual', credentials: 'omit' });
    if (!REDIRECTS.has(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel?.();
    let next;
    try { next = new URL(location || '', current); } catch { /* Invalid source redirects fail below. */ }
    if (!location || !next || !allowedRedirect(next) || redirects === 5) {
      throw accessError('The model source returned an unsupported redirect. Retry from the official source.', 'model_download_redirect');
    }
    // Authorize only the exact bundled source URL. No redirect, even one back
    // to Hugging Face, receives the token. Signed CDN URLs carry their own access.
    current = next;
  }
}
function safeDownloadError(error, token = '') {
  // Fetch implementations and proxies can echo request details in exceptions.
  // Expose only known, authored errors; never raw transport text or signed URLs.
  const code = /^model_download_[a-z_]+$/.test(error?.code || '') ? error.code : 'model_download_failed';
  let message = code === 'model_download_failed' ? 'The model download failed. Review and retry to resume any partial download.'
    : String(error?.message || 'The model download failed.');
  if (token) message = message.split(token).join('[redacted]');
  message = message.replace(/hf_[A-Za-z0-9]+/g, '[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return { code, message };
}

module.exports = { MODEL_REPOSITORIES, validateAccess, fetchModel, safeDownloadError };
