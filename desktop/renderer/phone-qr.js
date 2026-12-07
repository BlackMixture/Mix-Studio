'use strict';
// Local, credential-free QR rendering; the encoder is the pinned MIT Nayuki library.
function renderPhoneQr(canvas, origin) {
  canvas.hidden = true;
  try {
    const address = new URL(origin);
    if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password || address.pathname !== '/' || address.search || address.hash) return;
    const qr = qrcodegen.QrCode.encodeText(address.origin + '/phone', qrcodegen.QrCode.Ecc.MEDIUM);
    const scale = 6, quiet = 4;
    canvas.width = canvas.height = (qr.size + quiet * 2) * scale;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#111';
    for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (qr.getModule(x, y)) context.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
    canvas.hidden = false;
  } catch { /* The existing copy-address action remains available. */ }
}
