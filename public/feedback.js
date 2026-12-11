/* Explicit, private product feedback. Never collects screenshots, keys or page contents. */
(() => {
  'use strict';
  if (document.getElementById('sf-feedback')) return;
  const trigger = document.createElement('button');
  trigger.type = 'button'; trigger.className = 'sf-feedback-tab';
  trigger.textContent = 'Feedback'; trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-controls', 'sf-feedback');
  const dialog = document.createElement('dialog');
  dialog.id = 'sf-feedback'; dialog.className = 'sf-feedback';
  dialog.setAttribute('aria-labelledby', 'sf-feedback-title');
  dialog.innerHTML = `<header><div><span class="sf-feedback-eyebrow">Help shape Social Fanout</span><h2 id="sf-feedback-title">How’s it going?</h2></div><button type="button" class="sf-feedback-close" aria-label="Close feedback">×</button></header>
    <p>Found a bug? Have an idea? Tell us what would make this better.</p>
    <form><label for="sf-feedback-category">What’s on your mind?</label><select id="sf-feedback-category" name="category"><option value="bug">Something isn’t working</option><option value="idea">I have an idea</option><option value="other">Something else</option></select>
    <label for="sf-feedback-message">Your feedback</label><textarea id="sf-feedback-message" name="message" required maxlength="4000" rows="6" placeholder="What happened, and what did you expect?"></textarea>
    <label for="sf-feedback-contact">Reply email <span>(optional)</span></label><input id="sf-feedback-contact" name="contactEmail" type="email" maxlength="254" autocomplete="email" placeholder="Only if you’d like us to follow up">
    <label class="sf-feedback-check"><input name="includePage" type="checkbox"> Include this section’s name</label>
    <p class="sf-feedback-privacy">Only what you enter here, your account ID, and the optional section name are saved privately for product feedback. No screenshots, posts, API keys or browsing details are attached. Please don’t include passwords or sensitive information.</p>
    <p class="sf-feedback-auth">Sign in before sending. In setup, close this drawer and choose a network to connect. Your draft stays here while this page is open.</p>
    <button type="submit" class="sf-feedback-send">Send feedback</button>
    <p class="sf-feedback-status" role="status" aria-live="polite" tabindex="-1"></p></form>`;
  // A reserved row on narrow screens keeps the trigger out of publishing hit targets.
  const triggerSlot = document.createElement('div');
  triggerSlot.className = 'sf-feedback-trigger-slot';
  triggerSlot.append(trigger);
  const appHeader = document.querySelector('.topbar');
  if (appHeader) appHeader.insertAdjacentElement('afterend', triggerSlot);
  else document.body.prepend(triggerSlot);
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const message = form.elements.message;
  const status = dialog.querySelector('.sf-feedback-status');
  const send = dialog.querySelector('.sf-feedback-send');
  const authNote = dialog.querySelector('.sf-feedback-auth');
  let previousFocus; let pending = false; let attempt; let generation = 0; let activeController;
  const session = () => { try { return localStorage.getItem('spa_sb_token') || ''; } catch { return ''; } };
  // JWT subject is used only to clear local UI drafts, NEVER to authorize a request.
  const identity = () => {
    try { const part = session().split('.')[1]; const value = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))); return typeof value.sub === 'string' ? value.sub : null; } catch { return null; }
  };
  let draftOwner = identity();
  const syncIdentity = () => {
    const next = identity();
    if (draftOwner && draftOwner !== next) {
      generation++; activeController?.abort(); pending = false; attempt = undefined;
      form.reset(); status.textContent = ''; send.disabled = false;
      form.querySelectorAll('input, textarea, select').forEach(field => { field.disabled = false; });
    }
    draftOwner = next;
    authNote.hidden = Boolean(session());
  };
  window.addEventListener('storage', event => { if (event.key === 'spa_sb_token' || event.key === null) syncIdentity(); });
  window.addEventListener('focus', syncIdentity);
  document.addEventListener('visibilitychange', syncIdentity);
  setInterval(syncIdentity, 500);
  const section = () => {
    if (location.pathname.startsWith('/dashboard/setup')) return 'setup';
    const candidate = location.hash.replace(/^#\/?/, '').split(/[/?&]/)[0];
    return ['publishing', 'posts', 'inbox', 'connections', 'keys', 'settings'].includes(candidate) ? candidate : 'other';
  };
  const close = () => { dialog.close(); if (previousFocus?.isConnected) previousFocus.focus(); };
  trigger.addEventListener('click', () => {
    syncIdentity();
    previousFocus = document.activeElement;
    authNote.hidden = Boolean(session());
    dialog.showModal();
    if (!pending) message.focus();
  });
  dialog.querySelector('.sf-feedback-close').addEventListener('click', close);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const stops = Array.from(dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'))
      .filter(element => element.getClientRects().length > 0);
    const first = stops[0]; const last = stops[stops.length - 1];
    if (!first) { event.preventDefault(); return; }
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
      event.preventDefault(); first.focus();
    }
  });
  dialog.addEventListener('click', event => { if (event.target === dialog) {
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
  } });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    syncIdentity();
    if (pending || !form.reportValidity()) return;
    const token = session();
    if (!token) { status.textContent = 'Sign in first, then send your feedback. Nothing has been sent.'; authNote.hidden = false; return; }
    const payload = { category: form.elements.category.value, message: message.value.trim() };
    const contact = form.elements.contactEmail.value.trim();
    if (contact) payload.contactEmail = contact;
    if (form.elements.includePage.checked) payload.page = section();
    if (!payload.message) { message.focus(); return; }
    const signature = JSON.stringify(payload);
    // Reuse the receipt ID after timeout/retry, never silently duplicate a saved message.
    if (!attempt || attempt.signature !== signature) {
      if (!globalThis.crypto?.randomUUID) { status.textContent = 'Feedback needs a secure browser connection. Nothing was sent.'; return; }
      attempt = { id: crypto.randomUUID(), signature };
    }
    pending = true; send.disabled = true;
    const fields = Array.from(form.querySelectorAll('input, textarea, select'));
    fields.forEach(field => { field.disabled = true; });
    status.textContent = 'Sending…';
    const requestGeneration = generation;
    const receiptId = attempt.id;
    const controller = new AbortController(); activeController = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/v1/feedback', { method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: receiptId, ...payload }) });
      const receipt = await response.json();
      syncIdentity();
      if (generation !== requestGeneration) return;
      if (!response.ok || receipt.ok !== true || receipt.id !== receiptId) {
        status.textContent = response.status === 401 ? 'Please sign in again before sending. Your draft is still here.' : response.status === 429 ? 'Feedback limit reached. Please try again in an hour; your draft is still here.' : 'We couldn’t confirm delivery. Your draft is still here. Retrying this unchanged message won’t create a duplicate.';
        return;
      }
      status.textContent = `Thanks — your feedback is saved. Receipt: ${receipt.id}`;
      form.reset(); attempt = undefined;
    } catch { syncIdentity(); if (generation !== requestGeneration) return; status.textContent = 'We couldn’t confirm delivery. Your draft is still here. Retry the same message safely when you’re connected.'; }
    finally { clearTimeout(timeout); if (generation === requestGeneration) { pending = false; send.disabled = false; activeController = undefined; fields.forEach(field => { field.disabled = false; }); } }
  });
})();
