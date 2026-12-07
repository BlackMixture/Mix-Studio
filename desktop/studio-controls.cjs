'use strict';

const { trustedStudioEvent } = require('./security.cjs');

// Only the main Studio frame can request native desktop actions. Check the
// signed profile cookie with the owned loopback server; renderer flags never
// grant access to local model paths or installation controls.
function createStudioAuthorization({ window, url, fetch: request = fetch, maintenance = () => false }) {
  let grant = null;
  function trusted(event) {
    if (!trustedStudioEvent(event, window(), url())) throw new Error('Desktop controls are only available from this Mix Studio window.');
  }
  async function cookie(event) {
    trusted(event);
    const expectedUrl = url(), expectedFrame = event.senderFrame;
    const cookies = await event.sender.session.cookies.get({ url: expectedUrl });
    trusted(event);
    if (url() !== expectedUrl || event.senderFrame !== expectedFrame) throw new Error('The Studio connection changed. Open settings again.');
    return cookies.filter((value) => value.name === 'ks_profile').map((value) => `${value.name}=${value.value}`).join('; ');
  }
  async function authorize(event, { allowMaintenance = false } = {}) {
    trusted(event);
    const expectedUrl = url(), expectedFrame = event.senderFrame;
    function unchanged() {
      trusted(event);
      if (url() !== expectedUrl || event.senderFrame !== expectedFrame) throw new Error('The Studio connection changed. Open settings again.');
    }
    const value = await cookie(event), origin = new URL(expectedUrl).origin;
    unchanged();
    if (allowMaintenance && maintenance() && grant?.sender === event.sender && grant.origin === origin && grant.cookie === value) return grant;
    const options = { headers: { cookie: value }, redirect: 'error', signal: AbortSignal.timeout(5000) };
    const [meResponse, profilesResponse] = await Promise.all([
      request(new URL('/api/me', origin), options), request(new URL('/api/profiles', origin), options),
    ]);
    if (!meResponse.ok || !profilesResponse.ok) throw new Error('Sign in to the owner profile to manage desktop settings.');
    const me = await meResponse.json(), profiles = await profilesResponse.json();
    if (!me.profile?.id || me.profile.id !== profiles.profiles?.[0]?.id) throw new Error('Switch to the owner profile to manage desktop settings.');
    if (value !== await cookie(event)) throw new Error('The active profile changed. Open settings again.');
    unchanged();
    grant = { sender: event.sender, origin, cookie: value, profileId: me.profile.id };
    return grant;
  }
  return { authorize };
}

module.exports = { createStudioAuthorization };
