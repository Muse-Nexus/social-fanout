/* Owner workspace enhancement. All account data remains in page memory. */
(() => {
  'use strict';
  const accountContinue = document.getElementById('owner-account-continue');
  const accountStatus = document.getElementById('owner-account-status');
  if (accountContinue && accountStatus && !accountContinue.disabled) {
    accountContinue.addEventListener('click', async () => {
      accountContinue.disabled = true;
      accountStatus.textContent = 'Checking owner access…';
      try {
        const response = await fetch('/admin/login/session', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
        if (response.ok) { window.location.assign('/admin'); return; }
        accountStatus.textContent = response.status === 401 ? 'Sign in to your Social Fanout account, then return here.' : response.status === 403 ? 'This account does not have owner access. Use the owner account or an owner access token.' : 'Account-based owner access is unavailable. You can use an owner access token below.';
      } catch {
        accountStatus.textContent = 'Could not check owner access. Please try again.';
      } finally {
        accountContinue.disabled = false;
      }
    });
  }
  const workspace = document.querySelector('[data-owner-private]');
  const status = document.getElementById('registration-watch');
  const refresh = document.getElementById('refresh-insights');
  if (!workspace || !status || !refresh) return;
  const openedAt = Date.parse(workspace.dataset.snapshotAt || '');
  const days = ['7', '30', '90'].includes(workspace.dataset.days) ? workspace.dataset.days : '30';
  const initialIds = new Set(Array.from(workspace.querySelectorAll('[data-registration-id]'), row => row.dataset.registrationId));
  const newIds = new Set();
  let timer;
  let stopped = !Number.isFinite(openedAt);
  let inFlight = false;
  refresh.hidden = false;
  refresh.addEventListener('click', () => window.location.reload());

  function announce(unavailable = false) {
    const total = newIds.size;
    const message = total ? `${total} new registration${total === 1 ? '' : 's'} found since this tab opened. Refresh to view.` : 'Watching for new registrations while this tab is open.';
    status.textContent = unavailable ? `${total ? message + ' ' : ''}Registration check unavailable. Showing the last successful snapshot.` : message;
  }

  function schedule() {
    window.clearTimeout(timer);
    if (!stopped && !document.hidden) timer = window.setTimeout(check, 60_000);
  }

  function clearPrivateData() {
    stopped = true;
    window.clearTimeout(timer);
    initialIds.clear();
    newIds.clear();
    workspace.replaceChildren();
    workspace.removeAttribute('data-snapshot-at');
  }

  function expire() {
    clearPrivateData();
    workspace.className = 'page session-expired';
    const heading = document.createElement('h1');
    heading.textContent = 'Owner session expired';
    const message = document.createElement('p');
    message.textContent = 'Sign in again to view private account data.';
    const link = document.createElement('a');
    link.href = '/admin';
    link.textContent = 'Sign in';
    workspace.append(heading, message, link);
    document.title = 'Session expired · Social Fanout';
    heading.tabIndex = -1;
    heading.focus();
  }

  async function check() {
    if (stopped || document.hidden || inFlight) return;
    inFlight = true;
    try {
      const response = await fetch(`/admin/api/insights?days=${days}`, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (stopped) return;
      if (response.status === 401) { expire(); return; }
      if (!response.ok) throw new Error('unavailable');
      const model = await response.json();
      if (stopped) return;
      if (model?.sources?.registrations?.status !== 'available' || !Array.isArray(model.registrations)) throw new Error('incomplete');
      for (const registration of model.registrations) {
        if (typeof registration?.id !== 'string' || typeof registration.createdAt !== 'string') throw new Error('invalid');
      }
      for (const registration of model.registrations) {
        if (Date.parse(registration.createdAt) > openedAt && !initialIds.has(registration.id)) newIds.add(registration.id);
      }
      announce();
    } catch {
      if (!stopped) announce(true);
    } finally {
      inFlight = false;
      schedule();
    }
  }

  document.addEventListener('visibilitychange', () => {
    window.clearTimeout(timer);
    if (!document.hidden) return check();
  });
  window.addEventListener('storage', event => {
    if (event.key === 'spa_sb_token' || event.key === null) expire();
  });
  window.addEventListener('pagehide', clearPrivateData);
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      clearPrivateData();
      window.location.reload();
    }
  });
  announce(stopped);
  schedule();
})();
