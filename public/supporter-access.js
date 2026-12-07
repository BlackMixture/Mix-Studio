(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixSupporter = api.mount(root);
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  const title = value => String(value || '').replace(/-/g, ' ').replace(/^./, letter => letter.toUpperCase());
  function safeLink(value, hosts, pathname) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.includes(url.hostname)
        && (!pathname || url.pathname === pathname) ? url.href : '';
    } catch { return ''; }
  }
  const patreonAuthorizeLink = value => safeLink(value, ['www.patreon.com'], '/oauth2/authorize');
  // Turns the server's status into exactly what the panel shows. Kept pure so it can be tested without a browser.
  function describe(value = {}) {
    value = value && typeof value === 'object' ? value : {};
    const state = ['off', 'free', 'active', 'expired', 'unavailable'].includes(value.state) ? value.state : 'unavailable';
    const owner = value.owner === true, enabled = value.enabled === true;
    const until = value.validUntil ? new Date(value.validUntil) : null;
    const date = until && Number.isFinite(until.getTime()) ? until.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
    const features = (Array.isArray(value.features) ? value.features : []).filter(feature => feature && typeof feature.label === 'string')
      .map(feature => ({ id: String(feature.id || ''), label: feature.label, description: String(feature.description || ''),
        tier: title(feature.tier), unlocked: feature.unlocked === true }));
    const source = value.source === 'patreon' ? 'Patreon' : value.source === 'key' ? 'Supporter key' : '';
    const label = { off: 'Everything is included', free: 'Supporter extras are locked', active: `${title(value.tier) || 'Supporter'} access is active`,
      expired: 'Supporter access has expired', unavailable: 'Supporter access is unavailable' }[state];
    const detail = state === 'active' ? [source, value.source === 'patreon' ? 'Checked with Patreon daily' : date ? `Valid until ${date}` : 'No expiry'].filter(Boolean).join(' · ')
      : state === 'expired' ? (value.source === 'patreon' ? 'Reconnect Patreon to restore it.' : 'Enter the current key from Patreon.')
        : state === 'free' ? 'Unlock them with a supporter key or your Patreon account.' : '';
    return { state, label, detail, owner, enabled, features, visible: enabled && features.length > 0,
      summary: state === 'active' ? `${title(value.tier) || 'Supporter'} · ${source}` : state === 'free' || state === 'expired' ? 'Unlock supporter extras' : 'Supporter extras',
      message: owner ? String(value.message || '') : enabled ? 'Ask the owner of this computer to manage supporter access.' : '',
      canRedeemKey: owner && value.canRedeemKey === true,
      canConnectPatreon: owner && value.canConnectPatreon === true && value.source !== 'patreon',
      pendingPatreon: owner && value.pendingPatreon === true,
      canSignOut: owner && value.connected === true,
      supportUrl: safeLink(value.supportUrl, ['www.patreon.com', 'patreon.com']) };
  }
  function mount(win) {
    const doc = win.document, el = id => doc.getElementById(id);
    const sheet = el('supporterSheet'), entry = el('settingsSupporter');
    if (!sheet || !entry) return { open() {}, refresh() {} };
    const panel = el('supporterPanel');
    let snapshot = null, busy = false, error = '', notice = '', returnFocus = null, revision = 0, poll = null;
    const text = (id, value) => { el(id).textContent = value || ''; };
    const visible = () => sheet.classList.contains('show');
    function stopPolling() { if (poll) { win.clearInterval(poll); poll = null; } }
    function render() {
      const view = describe(snapshot || {});
      entry.hidden = !view.visible;
      text('settingsSupporterSummary', view.summary);
      text('supporterState', snapshot ? view.label : error ? 'Status unavailable' : 'Checking…');
      text('supporterDetail', view.detail); el('supporterDetail').hidden = !view.detail;
      text('supporterMessage', view.message); el('supporterMessage').hidden = !view.message;
      text('supporterError', error); el('supporterError').hidden = !error;
      text('supporterNotice', notice); el('supporterNotice').hidden = !notice;
      const list = el('supporterFeatures'); list.replaceChildren();
      for (const feature of view.features) {
        const item = doc.createElement('li'), name = doc.createElement('strong'), note = doc.createElement('small'), badge = doc.createElement('span');
        name.textContent = feature.label; note.textContent = feature.description;
        badge.textContent = feature.unlocked ? 'Unlocked' : `${feature.tier} tier`; badge.className = feature.unlocked ? 'supporter-badge is-unlocked' : 'supporter-badge';
        item.append(name, badge, note); list.append(item);
      }
      el('supporterOwner').hidden = !snapshot || !view.owner;
      el('supporterKeyForm').hidden = !view.canRedeemKey || view.state === 'active';
      el('supporterPatreon').hidden = !view.canConnectPatreon || view.pendingPatreon || view.state === 'active';
      el('supporterPending').hidden = !view.pendingPatreon;
      el('supporterSignOut').hidden = !view.canSignOut;
      const join = el('supporterJoin'); join.hidden = !view.supportUrl || view.state === 'active';
      if (view.supportUrl) join.href = view.supportUrl; else join.removeAttribute('href');
      for (const id of ['supporterRedeem', 'supporterPatreon', 'supporterCheck', 'supporterCancel', 'supporterSignOut']) el(id).disabled = busy;
      if (!view.pendingPatreon) { stopPolling(); el('supporterPatreonLink').hidden = true; }
    }
    async function request(path, body) {
      const response = await win.fetch(path, body === undefined ? undefined
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const value = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(typeof value.error === 'string' ? value.error : 'Could not update supporter access. Try again.'), { code: value.code });
      return value;
    }
    async function refresh() {
      const token = ++revision;
      try { const value = await request('/api/supporter'); if (token === revision) { snapshot = value; error = ''; } }
      catch (failure) { if (token === revision) { snapshot = null; error = visible() ? failure.message : ''; } }
      if (token === revision) render();
    }
    async function action(kind, body = {}, { quiet = false } = {}) {
      if (busy) return null;
      const token = ++revision; busy = true; if (!quiet) { error = ''; notice = ''; } render();
      try {
        const result = await request(`/api/supporter/${kind}`, body);
        if (token !== revision) return null;
        if (result && typeof result.state === 'string') snapshot = result;
        return result;
      } catch (failure) {
        if (token === revision && !(quiet && failure.code === 'patreon_pending')) error = failure.message;
        if (token === revision && failure.code !== 'patreon_pending') { busy = false; await refresh(); }
        return null;
      } finally { if (token === revision) { busy = false; render(); } }
    }
    async function connectPatreon() {
      const result = await action('patreon/start');
      const url = patreonAuthorizeLink(result?.url);
      if (!url) { if (result) { error = 'Patreon could not be opened safely.'; render(); } return; }
      const link = el('supporterPatreonLink'); link.href = url; link.hidden = false;
      win.open(url, '_blank', 'noopener');
      notice = 'Finish connecting in your browser. This panel updates when you are done.';
      await refresh();
      stopPolling();
      let attempts = 0;
      poll = win.setInterval(async () => {
        if (!visible() || ++attempts > 100) { stopPolling(); return; }
        const status = await action('patreon/claim', {}, { quiet: true });
        if (status?.state === 'active') { stopPolling(); notice = 'Patreon connected. Supporter extras are unlocked.'; render(); }
      }, 3000);
    }
    function close() {
      stopPolling(); sheet.classList.remove('show'); el('supporterKey').value = ''; error = ''; notice = '';
      win.syncSheetScrollLock?.(); render();
      if (returnFocus?.isConnected && !returnFocus.closest('[inert]')) returnFocus.focus({ preventScroll: true });
      returnFocus = null;
    }
    async function open() {
      if (!visible()) returnFocus = doc.activeElement;
      sheet.classList.add('show'); win.syncSheetScrollLock?.();
      el('supporterClose').focus({ preventScroll: true });
      await refresh();
    }
    entry.addEventListener('click', open);
    el('supporterClose').addEventListener('click', close);
    el('supporterDone').addEventListener('click', close);
    sheet.addEventListener('click', event => { if (event.target === sheet) close(); });
    sheet.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key !== 'Tab') return;
      const controls = [...panel.querySelectorAll('button, input, a[href]')].filter(node => !node.disabled && !node.hidden && node.offsetParent !== null);
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
    el('supporterKeyForm').addEventListener('submit', async event => {
      event.preventDefault();
      const key = el('supporterKey').value.trim();
      if (!key) { error = 'Paste your supporter key.'; render(); el('supporterKey').focus(); return; }
      const status = await action('key', { key });
      if (status?.state === 'active') { el('supporterKey').value = ''; notice = 'Supporter extras are unlocked. Thank you for supporting Black Mixture.'; render(); }
    });
    el('supporterPatreon').addEventListener('click', connectPatreon);
    el('supporterCheck').addEventListener('click', async () => {
      const status = await action('patreon/claim');
      if (status?.state === 'active') { notice = 'Patreon connected. Supporter extras are unlocked.'; render(); }
    });
    el('supporterCancel').addEventListener('click', () => action('patreon/cancel'));
    el('supporterSignOut').addEventListener('click', async () => { if (await action('sign-out')) { notice = 'Supporter access was removed from this computer.'; render(); } });
    render(); void refresh();
    return { open, refresh, describe };
  }
  return { describe, mount, patreonAuthorizeLink };
});