'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const APK_NAME = 'Mix-Studio-android.apk';
const MAX_APK_BYTES = 32 * 1024 * 1024;
function normalizeOrigin(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Phone access unavailable');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid phone origin');
  return url.origin;
}
function validateManifest(value) {
  if (!value || value.applicationId !== 'studio.mix.android' || value.file !== APK_NAME
    || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(value.versionName || '')
    || !Number.isSafeInteger(value.versionCode) || value.versionCode < 1
    || !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > MAX_APK_BYTES
    || !/^[a-f0-9]{64}$/.test(value.sha256 || '') || !/^[a-f0-9]{64}$/.test(value.signerSha256 || '')
    || !Number.isInteger(value.minSdk) || value.minSdk < 26 || value.minSdk > 36) throw new Error('Invalid Android companion manifest');
  return Object.fromEntries(['applicationId','file','versionName','versionCode','bytes','sha256','signerSha256','minSdk'].map(key => [key,value[key]]));
}
function readCompanion(directory) {
  if (!directory) return null;
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) return null;
    const manifestPath=path.join(directory,'companion.json'), apkPath=path.join(directory,APK_NAME);
    for (const file of [manifestPath,apkPath]) { const stat=fs.lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink()) return null; }
    if (fs.statSync(manifestPath).size > 8192) return null;
    const manifest=validateManifest(JSON.parse(fs.readFileSync(manifestPath,'utf8'))), stat=fs.statSync(apkPath);
    if (stat.size !== manifest.bytes || crypto.createHash('sha256').update(fs.readFileSync(apkPath)).digest('hex') !== manifest.sha256) return null;
    return { manifest, apkPath };
  } catch { return null; }
}
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
function handoffPage(origin, manifest) {
  const encoded=encodeURIComponent(origin), custom='mixstudio://connect?server='+encoded;
  const intent='intent://connect?server='+encoded+'#Intent;scheme=mixstudio;package=studio.mix.android;S.browser_fallback_url='+encodeURIComponent(origin+'/phone')+';end';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mix Studio on your phone</title><style>
  *{box-sizing:border-box}body{margin:0;background:#111113;color:#f4f4f5;font:17px/1.55 system-ui,sans-serif}main{max-width:560px;margin:auto;padding:48px 24px}h1{font-size:36px;line-height:1.12;letter-spacing:-1px;margin:18px 0}p{color:#b9b9c3}a{color:inherit;text-decoration:none;display:block;padding:14px 20px;border-radius:14px;background:#29292f;margin:12px 0;text-align:center;font-weight:650}.primary{background:#c0afff;color:#17131e}a:focus-visible{outline:3px solid #fff;outline-offset:3px}details{margin:24px 0;color:#b9b9c3}summary{cursor:pointer}code{overflow-wrap:anywhere;font-size:12px}small{font-size:13px}.brand{color:#c0afff;font-size:14px;font-weight:750;letter-spacing:2px}.address{padding:14px;border:1px solid #36363e;border-radius:12px;overflow-wrap:anywhere;font-size:14px}.step{margin-top:30px}footer{margin-top:32px;font-size:13px;color:#aaa}
  </style><main><div class="brand">MIX STUDIO</div><h1>Your Studio.<br>On your phone.</h1><p>Create with your computer's models and use the same Library. Nothing needs to be copied to your phone.</p><p class="address">${escapeHtml(origin)}</p><a class="primary" href="${escapeHtml(intent)}">Open Mix Studio</a><p><small>Already installed? Open the app, then tap Connect to confirm this computer. Keep Tailscale connected on both devices.</small></p>
  ${manifest ? `<div class="step"><strong>First time here?</strong><a href="/phone/companion.apk" download="Mix-Studio-${escapeHtml(manifest.versionName)}-android.apk" type="application/vnd.android.package-archive">Download Android app · ${escapeHtml(manifest.versionName)}</a><p><small>Open the downloaded file and follow Android's installation prompt. Then return here and choose Open Mix Studio. Existing installations update in place when signed by the same publisher.</small></p><details><summary>Download details</summary><p><small>${manifest.bytes.toLocaleString('en-US')} bytes · Android ${manifest.minSdk === 26 ? '8' : 'API '+manifest.minSdk}+<br>SHA-256</small><br><code>${manifest.sha256}</code></p></details></div>` : `<p>The Android installer is not included in this desktop build. Install the signed companion APK provided with your release, then return here.</p>`}
  <details><summary>Having trouble opening the app?</summary><a href="${escapeHtml(custom)}">Open with Android</a><p>Or open Mix Studio manually, choose Connect to computer, and paste the address above.</p></details><footer>Sign in to your Studio profile after connecting. This link contains no password or profile session. Android controls installation and may ask you to allow installs from your browser.</footer></main></html>`;
}
function createMobileHandoff({companionDir, getOrigin}) {
  // Immutable release resources are validated once per handler instance. Never expose arbitrary paths.
  const companion=readCompanion(companionDir);
  return async function handle(req,res) {
    let url; try { url=new URL(req.url,'http://localhost'); } catch { return false; }
    if (!['/phone','/phone/','/phone/companion.json','/phone/companion.apk'].includes(url.pathname)) return false;
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');res.setHeader('X-Frame-Options','DENY');
    if (!['GET','HEAD'].includes(req.method)) {res.writeHead(405,{Allow:'GET, HEAD'});res.end();return true;}
    let origin; try {origin=normalizeOrigin(getOrigin());} catch {res.writeHead(503,{'Content-Type':'text/plain; charset=utf-8'});res.end(req.method==='HEAD'?'':'Open Studio and enable Phone access first.');return true;}
    if (url.pathname.endsWith('.json')) {
      const body=JSON.stringify(companion ? {available:true,...companion.manifest} : {available:false});
      res.writeHead(200,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)});res.end(req.method==='HEAD'?undefined:body);return true;
    }
    if (url.pathname.endsWith('.apk')) {
      if (!companion) {res.writeHead(404);res.end();return true;}
      const stat=fs.lstatSync(companion.apkPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size!==companion.manifest.bytes) {res.writeHead(503);res.end();return true;}
      res.writeHead(200,{'Content-Type':'application/vnd.android.package-archive','Content-Length':companion.manifest.bytes,'Content-Disposition':`attachment; filename="Mix-Studio-${companion.manifest.versionName}-android.apk"`});
      if (req.method==='HEAD') res.end(); else {try {await pipeline(fs.createReadStream(companion.apkPath),res);} catch {res.destroy();}}return true;
    }
    const body=handoffPage(origin,companion?.manifest);
    const style=body.match(/<style>([\s\S]*?)<\/style>/)[1];
    res.setHeader('Content-Security-Policy',`default-src 'none'; style-src 'sha256-${crypto.createHash('sha256').update(style).digest('base64')}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Length':Buffer.byteLength(body)});res.end(req.method==='HEAD'?undefined:body);return true;
  };
}
module.exports={APK_NAME,MAX_APK_BYTES,normalizeOrigin,validateManifest,readCompanion,handoffPage,createMobileHandoff};
