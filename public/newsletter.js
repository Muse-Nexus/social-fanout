(function () {
  "use strict";
  var dialog = document.getElementById("newsletter-popup");
  var KEY = "socialfanout_newsletter_choice_v1";
  var suppressed = false;
  var subscribed = false;
  var timer;
  var DAY = 86400000;
  function isSuppressed() {
    if (suppressed) return true;
    try {
      var record = JSON.parse(window.localStorage.getItem(KEY) || "null");
      return !!record && typeof record.until === "number" && record.until > Date.now();
    } catch (_error) { return true; }
  }
  function remember(days) {
    suppressed = true;
    clearTimeout(timer);
    try { window.localStorage.setItem(KEY, JSON.stringify({ until: Date.now() + days * DAY })); } catch (_error) {}
  }
  function dismiss() {
    remember(subscribed ? 365 : 14);
    if (dialog && dialog.open) dialog.close();
  }
  function bindForm(id, prefix) {
    var form = document.getElementById(id);
    if (!form) return;
    var submitting = false;
    var receiptEmail;
    var receiptId;
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (submitting || !form.reportValidity()) return;
      var email = document.getElementById(prefix + "email").value.trim();
      var website = document.getElementById(prefix + "website").value;
      var consentEl = document.getElementById(prefix + "consent");
      if (website) return;
      if (!consentEl.checked) return;
      var status = document.getElementById(prefix + "status");
      var button = form.querySelector('button[type="submit"]');
      submitting = true;
      button.disabled = true;
      status.textContent = "Saving your signup…";
      var controller = new AbortController();
      var timeout = setTimeout(function () { controller.abort(); }, 15000);
      try {
        // The audience ledger saves every explicit newsletter opt-in. A separate
        // aggregate measurement receipt is optional and idempotent on retry.
        if (window.SFConsent?.allowed() && window.crypto?.randomUUID) {
          if (receiptEmail !== email || !receiptId) receiptId = window.crypto.randomUUID();
          receiptEmail = email;
        } else {
          receiptId = undefined;
          receiptEmail = undefined;
        }
        var response = await fetch("https://gdcfvscjmnfkfwsjpaxn.supabase.co/functions/v1/musenexus-lead", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            intent: "newsletter",
            submission_id: receiptId,
            email: email,
            site: "socialfanout",
            interest: "updates",
            topics: ["socialfanout.updates"],
            consent: true,
            consent_version: "2026-07-18.1",
            page: "/",
          }),
        });
        var receipt = await response.json();
        if (!response.ok || receipt.ok !== true) throw new Error("request failed");
        status.textContent = "You're on the list. Useful pings only.";
        receiptId = undefined;
        receiptEmail = undefined;
        form.reset();
        subscribed = true;
        remember(365);
      } catch (_error) {
        status.textContent = "We couldn't confirm your signup. Please try again in a moment.";
      } finally {
        clearTimeout(timeout);
        submitting = false;
        button.disabled = false;
      }
    });
  }
  // The updates list belongs to the hosted site. A copy of this page served
  // from any other host must not send its visitors' addresses there, so the
  // forms stay unbound (and say so) and the popup never opens.
  if (!/^(?:www\.)?socialfanout\.com$/.test(window.location.hostname || "")) {
    ["updates-", "popup-updates-"].forEach(function (prefix) {
      var form = document.getElementById(prefix + "form");
      if (!form) return;
      form.addEventListener("submit", function (event) {
        event.preventDefault();
        var status = document.getElementById(prefix + "status");
        if (status) status.textContent = "Updates signup is only available on socialfanout.com.";
      });
    });
    return;
  }
  bindForm("updates-form", "updates-");
  bindForm("popup-updates-form", "popup-updates-");
  if (!dialog || typeof dialog.showModal !== "function") return;
  dialog.querySelector(".newsletter-close").addEventListener("click", dismiss);
  dialog.querySelector(".newsletter-later").addEventListener("click", dismiss);
  dialog.addEventListener("cancel", function (event) { event.preventDefault(); dismiss(); });
  dialog.addEventListener("click", function (event) { if (event.target === dialog) { var rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss(); } });
  function maybeShow() {
    if (isSuppressed()) return;
    var active = document.activeElement;
    var privacyOpen = document.querySelector('#sf-analytics-consent[data-expanded="true"]');
    var typing = active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
    if (document.visibilityState === "hidden" || privacyOpen || typing || document.querySelector("dialog[open]")) {
      timer = setTimeout(maybeShow, 5000);
      return;
    }
    dialog.showModal();
  }
  if (!isSuppressed()) timer = setTimeout(maybeShow, 20000);
})();
