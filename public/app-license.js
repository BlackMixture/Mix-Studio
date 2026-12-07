(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixAppLicense = api.mount(root);
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  const plans = { weekly: 'Weekly', monthly: 'Monthly', lifetime: 'Lifetime' };
  function safeLink(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !url.port
        && ['checkout.stripe.com', 'billing.stripe.com'].includes(url.hostname) ? url.href : '';
    } catch { return ''; }
  }
  function describe(value = {}) {
    value = value && typeof value === 'object' ? value : {};
    const state = ['preview', 'active', 'expired', 'needs_license', 'unavailable'].includes(value.state) ? value.state : 'unavailable';
    const label = { preview: 'Preview access', active: 'Active', expired: 'License expired', needs_license: 'License needed', unavailable: 'Status unavailable' }[state];
    const owner = value.owner === true;
    const enabled = value.enabled === true;
    const until = value.validUntil ? new Date(value.validUntil) : null;
    const date = until && Number.isFinite(until.getTime()) ? until.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
    const plan = plans[value.plan] || '';
    const summary = state === 'active' ? [plan, value.plan !== 'lifetime' && date ? `Access until ${date}` : ''].filter(Boolean).join(' · ') : label;
    return { state, label, summary: summary || label, owner, enabled,
      message: owner ? String(value.message || (state === 'preview' ? 'Preview access is enabled.' : '')) : 'Ask the owner to manage the license for this computer.',
      canActivate: owner && enabled,
      canManage: owner && enabled && value.canManage === true,
      canCopy: owner && enabled && (value.hasKey === true || state === 'active'),
      pendingCheckout: owner && !!value.pendingCheckout,
      plans: Object.entries(plans).map(([id, label]) => {
        const remote = (Array.isArray(value.plans) ? value.plans : []).find(plan => plan.id === id);
        const price = typeof remote?.priceText === 'string' ? remote.priceText.trim() : '';
        return { id, label, price, billing: id === 'weekly' ? 'Renews weekly' : id === 'monthly' ? 'Renews monthly' : 'One-time payment',
          available: owner && enabled && value.canPurchase === true && remote?.available === true && !!price };
      }),
    };
  }
  function mount(win) {
    const doc = win.document, el = id => doc.getElementById(id);
    const sheet = el('appLicenseSheet'), entry = el('settingsLicense');
    if (!sheet || !entry) return { open() {}, refresh() {} };
    const panel = el('appLicensePanel'), settings = el('settingsSheet'), system = el('settingsPaneSystem');
    let snapshot = null, busy = false, opened = false, revision = 0, snapshotProfile = '', returnFocus = null, error = '', notice = '', settingsVisible = false, activationState = '';
    const profile = () => win.localStorage.getItem('ks-profile-id') || '';
    const visible = () => sheet.classList.contains('show');
    const text = (id, value) => { el(id).textContent = value || ''; };
    function clearLink() { el('appLicenseExternal').hidden = true; el('appLicenseExternal').removeAttribute('href'); }
    function clearPrivate() {
      snapshot = null; snapshotProfile = ''; error = ''; notice = ''; clearLink();
      el('appLicenseKey').value = ''; el('appLicenseConfirm').hidden = true;
    }
    function render() {
      const view = describe(snapshot || {});
      // Free builds have no plans to show, so the License entry appears only when licensing is switched on.
      entry.hidden = !(snapshot && view.enabled);
      text('settingsLicenseSummary', snapshot ? view.summary : 'Plans and activation');
      text('appLicenseState', snapshot ? view.label : error ? 'Status unavailable' : 'Checking…');
      el('appLicenseState').dataset.state = view.state;
      text('appLicenseSummary', snapshot ? view.summary : '');
      el('appLicenseSummary').hidden = !snapshot || view.summary === view.label;
      text('appLicenseMessage', snapshot ? view.message : '');
      el('appLicenseMessage').hidden = !snapshot || !view.message;
      text('appLicenseError', error); el('appLicenseError').hidden = !error;
      text('appLicenseNotice', notice); el('appLicenseNotice').hidden = !notice;
      el('appLicenseOwner').hidden = !snapshot || !view.owner;
      const showPlans = view.state !== 'active' || snapshot?.canPurchase === true;
      el('appLicensePlans').hidden = !showPlans; el('appLicensePlanNote').hidden = !showPlans;
      for (const plan of view.plans) {
        text(`appLicensePrice-${plan.id}`, plan.price || 'Unavailable');
        const button = el(`appLicensePlan-${plan.id}`);
        button.disabled = busy || !plan.available;
        button.setAttribute('aria-label', `${plan.label} plan${plan.price ? `, ${plan.price}` : ', not available yet'}, ${plan.billing.toLowerCase()}`);
      }
      el('appLicenseActivation').hidden = !view.canActivate;
      el('appLicenseActivationDetails').hidden = !view.canActivate;
      text('appLicenseActivationTitle', view.state === 'active' ? 'Use another license key' : 'Already have a license?');
      if (activationState !== view.state) { el('appLicenseActivationDetails').open = view.state !== 'active'; activationState = view.state; }
      el('appLicenseKey').disabled = busy || !view.canActivate;
      el('appLicenseActivate').disabled = busy || !view.canActivate;
      el('appLicenseRefresh').disabled = busy;
      el('appLicenseRefresh').textContent = busy ? 'Checking…' : view.pendingCheckout ? 'Check activation' : 'Refresh status';
      el('appLicenseRefresh').hidden = !view.owner;
      el('appLicenseManage').hidden = !view.canManage;
      el('appLicenseManage').disabled = busy;
      el('appLicenseCopy').hidden = !view.canCopy;
      el('appLicenseCopy').disabled = busy;
      el('appLicenseDeactivate').hidden = !view.canCopy;
      el('appLicenseDeactivate').disabled = busy;
      el('appLicenseCancelCheckout').hidden = !view.pendingCheckout;
      el('appLicenseCancelCheckout').disabled = busy;
      el('appLicenseDeactivateConfirm').disabled = busy;
      el('appLicenseConfirmCancel').disabled = busy;
      el('appLicensePending').hidden = !view.pendingCheckout;
      panel.setAttribute('aria-busy', String(busy));
      if (!view.owner) { clearLink(); el('appLicenseKey').value = ''; el('appLicenseConfirm').hidden = true; }
    }
    async function request(path, options) {
      const response = await win.fetch(path, options);
      const value = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof value.error === 'string' ? value.error : value.error?.message || 'Could not update the license. Try again.');
      return value;
    }
    async function refresh(refreshPrices = false) {
      if (busy) return;
      const token = ++revision, identity = profile();
      if (snapshotProfile && snapshotProfile !== identity) clearPrivate();
      busy = true; error = ''; render();
      try {
        let value = await request('/api/license');
        if (token !== revision || identity !== profile()) return;
        if (refreshPrices && value.owner === true) {
          value = await request('/api/license/plans');
        }
        if (token !== revision || identity !== profile()) return;
        snapshot = value; snapshotProfile = identity;
      } catch (failure) {
        if (token !== revision || identity !== profile()) return;
        snapshot = null; error = failure.message;
      } finally { if (token === revision) { busy = false; if (identity !== profile()) clearPrivate(); render(); } }
    }
    async function action(kind, data = {}, resultKind = 'status') {
      const identity = profile();
      if (snapshotProfile !== identity) { ++revision; busy = false; clearPrivate(); render(); await refresh(); return; }
      if (busy || !describe(snapshot).owner || !visible()) return;
      const view = describe(snapshot);
      if (kind === 'activate' && !view.canActivate || kind === 'manage' && !view.canManage
        || ['copy-key', 'deactivate'].includes(kind) && !view.canCopy
        || kind === 'checkout' && !view.plans.some(plan => plan.id === data.plan && plan.available)
        || kind === 'cancel-checkout' && !view.pendingCheckout) return;
      const token = ++revision;
      busy = true; error = ''; notice = ''; clearLink(); render();
      try {
        const result = await request(`/api/license/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        if (token !== revision || identity !== profile() || !visible()) return;
        if (resultKind === 'link') {
          const url = safeLink(result.url);
          if (!url) throw new Error('The billing link could not be verified. Try again.');
          const link = el('appLicenseExternal');
          link.href = url; link.textContent = kind === 'manage' ? 'Open billing' : 'Open checkout'; link.hidden = false;
          if (kind === 'checkout') snapshot = { ...snapshot, pendingCheckout: true };
          notice = kind === 'manage' ? 'Open billing to manage your plan.' : 'Review the price and billing terms in checkout before paying.';
          link.focus({ preventScroll: true });
        } else if (resultKind === 'key') {
          if (typeof result.licenseKey !== 'string' || !result.licenseKey) throw new Error('No license key is available to copy.');
          if (!win.navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable. Open Mix Studio on the desktop to copy your key.');
          await win.navigator.clipboard.writeText(result.licenseKey);
          if (token !== revision || identity !== profile()) return;
          notice = 'License key copied.';
        } else {
          snapshot = result; snapshotProfile = identity;
          el('appLicenseKey').value = ''; el('appLicenseConfirm').hidden = true;
          if (kind === 'activate') notice = 'License updated.';
        }
      } catch (failure) {
        if (token === revision && identity === profile()) error = failure.message;
      } finally { if (token === revision) { busy = false; if (identity !== profile()) clearPrivate(); render(); } }
    }
    function close() {
      ++revision; busy = false; opened = false; sheet.classList.remove('show');
      clearPrivate(); render(); win.syncSheetScrollLock?.();
      if (returnFocus?.isConnected && !returnFocus.closest('[inert]')) returnFocus.focus({ preventScroll: true });
      returnFocus = null;
    }
    async function open() {
      if (!opened) { returnFocus = doc.activeElement; opened = true; }
      sheet.classList.add('show'); win.syncSheetScrollLock?.();
      el('appLicenseClose').focus({ preventScroll: true });
      await refresh(true);
    }
    entry.addEventListener('click', open);
    el('appLicenseClose').addEventListener('click', close);
    el('appLicenseDone').addEventListener('click', close);
    sheet.addEventListener('click', event => { if (event.target === sheet) close(); });
    sheet.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key !== 'Tab') return;
      const controls = [...panel.querySelectorAll('button, input, a[href], summary')].filter(node => !node.disabled && !node.hidden && node.offsetParent !== null);
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
    for (const id of Object.keys(plans)) el(`appLicensePlan-${id}`).addEventListener('click', () => action('checkout', { plan: id }, 'link'));
    el('appLicenseActivation').addEventListener('submit', event => {
      event.preventDefault(); const licenseKey = el('appLicenseKey').value.trim();
      if (!licenseKey) { error = 'Enter your license key.'; render(); el('appLicenseKey').focus(); return; }
      void action('activate', { licenseKey });
    });
    el('appLicenseRefresh').addEventListener('click', () => action('refresh'));
    el('appLicenseManage').addEventListener('click', () => action('manage', {}, 'link'));
    el('appLicenseCopy').addEventListener('click', () => action('copy-key', {}, 'key'));
    el('appLicenseCancelCheckout').addEventListener('click', () => action('cancel-checkout'));
    el('appLicenseDeactivate').addEventListener('click', () => { if (describe(snapshot).canCopy && !busy) el('appLicenseConfirm').hidden = false; });
    el('appLicenseConfirmCancel').addEventListener('click', () => { el('appLicenseConfirm').hidden = true; });
    el('appLicenseDeactivateConfirm').addEventListener('click', () => action('deactivate'));
    win.addEventListener('storage', event => {
      if (event.key !== 'ks-profile-id') return;
      ++revision; busy = false; clearPrivate(); render(); if (visible()) void refresh();
    });
    const observer = new win.MutationObserver(() => {
      if (opened && !visible()) { close(); return; }
      const active = settings?.classList.contains('show') && !system?.hidden;
      if (active && !settingsVisible && !visible()) void refresh();
      settingsVisible = active;
    });
    for (const target of [sheet, settings, system]) if (target) observer.observe(target, { attributes: true, attributeFilter: ['class', 'hidden'] });
    render(); void refresh();
    return { open, refresh, close, dispose() { observer.disconnect(); ++revision; clearPrivate(); } };
  }
  return { describe, safeLink, mount };
});
