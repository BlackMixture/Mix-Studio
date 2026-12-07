'use strict';

// Billing links and recovery keys are owner credentials. Keep browser requests
// on the app's actual address, including its private mobile listener, rather
// than accepting arbitrary Host headers that can be used for DNS rebinding.
function licenseRequestError(req, { mobileUrl = '', ownerHasPin = false, loopback = false } = {}) {
  let incoming;
  try {
    incoming = new URL('http://' + req.headers.host);
    if (incoming.username || incoming.password || incoming.pathname !== '/' || incoming.search || incoming.hash) throw Error();
  } catch { return { code: 'license_origin', error: 'Open License from Mix Studio preferences.' }; }
  let mobile;
  try { mobile = new URL(mobileUrl); } catch { /* Mobile access may be off. */ }
  const normalize = value => String(value || '').replace(/^\[|\]$/g, '').replace(/^::ffff:/, '').toLowerCase();
  const local = normalize(req.socket?.localAddress);
  const host = normalize(incoming.hostname);
  const knownHost = ['localhost', '127.0.0.1', '::1', local].filter(Boolean).includes(host)
    || mobile?.host === incoming.host;
  const origin = req.headers.origin;
  if (!knownHost || (origin !== undefined && origin !== incoming.origin && origin !== (mobile?.host === incoming.host ? mobile.origin : ''))
    || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
    return { code: 'license_origin', error: 'Open License from Mix Studio preferences.' };
  }
  if (req.method === 'POST') {
    if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      return { code: 'license_request', error: 'Send a JSON license request.' };
    }
    if (!loopback && !ownerHasPin) {
      return { code: 'license_owner_pin', error: 'Set an owner PIN on the computer before managing its license from another device.' };
    }
  }
  return null;
}
module.exports = { licenseRequestError };
