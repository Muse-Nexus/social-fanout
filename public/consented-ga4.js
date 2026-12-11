(function () {
  "use strict";

  var MEASUREMENT_ID = "G-4T157CM4K3";
  var CONSENT_KEY = "socialfanout_optional_measurement_consent_v3";
  var GOOGLE_TAG_ID = "socialfanout-google-tag";
  var ALLOWED_PATHS = new Set([
    "/",
    "/agents",
    "/compare",
    "/faq",
    "/signup",
    "/social-publishing-api",
    "/social-fanout-vs-ayrshare",
    "/social-fanout-vs-blotato",
    "/social-fanout-vs-buffer",
    "/social-fanout-vs-hootsuite",
    "/social-fanout-vs-postiz",
  ]);
  var SAFE_QUERY_PARAMETERS = new Set([
    "gclid",
    "gbraid",
    "wbraid",
    "plan",
    "promo",
    "ref",
    "utm_campaign",
    "utm_content",
    "utm_medium",
    "utm_source",
    "utm_term",
    "v",
  ]);
  var DENIED_CONSENT = {
    ad_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
    analytics_storage: "denied",
    functionality_storage: "denied",
    personalization_storage: "denied",
    security_storage: "denied",
  };
  var volatileConsent = null;
  var localChoice = false;

  function canonicalPath(pathname) {
    if (pathname === "/") return pathname;
    return pathname.replace(/\/$/, "");
  }

  window.dataLayer = window.dataLayer || [];
  window.gtag =
    window.gtag ||
    function () {
      window.dataLayer.push(arguments);
    };
  window.gtag("consent", "default", DENIED_CONSENT);
  window["ga-disable-" + MEASUREMENT_ID] = true;

  // Measurement belongs to the hosted site. A copy of these pages served from
  // any other host must never report its visitors to this property.
  var hostedSite = /^(?:www\.)?socialfanout\.com$/.test(window.location.hostname || "");
  var analyticsPage = hostedSite && ALLOWED_PATHS.has(canonicalPath(window.location.pathname));
  var settingsOpen = false;

  function safePageLocation() {
    var source = new URL(window.location.href);
    var safe = new URL(source.pathname, source.origin);
    source.searchParams.forEach(function (value, key) {
      if (SAFE_QUERY_PARAMETERS.has(key.toLowerCase())) {
        safe.searchParams.append(key, value.slice(0, 200));
      }
    });
    return safe.toString();
  }

  function safePageReferrer() {
    if (!document.referrer) return "";
    try {
      var referrer = new URL(document.referrer);
      return referrer.origin === window.location.origin
        ? referrer.origin + referrer.pathname
        : referrer.origin + "/";
    } catch (_error) {
      return "";
    }
  }

  function readConsent() {
    if (localChoice) return volatileConsent;
    try {
      var saved = JSON.parse(window.localStorage.getItem(CONSENT_KEY) || "null");
      var value = saved && Date.now() - saved.at < 180 * 86400000 ? saved.choice : null;
      if (value === "granted" || value === "denied") {
        volatileConsent = value;
        return value;
      }
      return volatileConsent;
    } catch (_error) {
      return volatileConsent;
    }
  }

  function writeConsent(value) {
    volatileConsent = value;
    localChoice = true;
    try {
      if (value === null) window.localStorage.removeItem(CONSENT_KEY);
      else window.localStorage.setItem(CONSENT_KEY, JSON.stringify({ choice: value, at: Date.now() }));
    } catch (_error) {
      // A stale saved grant must not win on the next navigation if removal works.
      if (value === "denied") { try { window.localStorage.removeItem(CONSENT_KEY); } catch (_ignored) {} }
    }
  }

  function notifyConsent() {
    if (typeof window.dispatchEvent === "function") window.dispatchEvent(new Event("sf-consent-change"));
  }
  window.SFConsent = { allowed: function () { return readConsent() === "granted"; } };
  function clearOptionalStorage() {
    try { window.localStorage.removeItem("sf_attribution_v1"); } catch (_error) {}
    var hostname = window.location.hostname || "";
    var domains = ["", hostname, "." + hostname, ".socialfanout.com"];
    try { (document.cookie || "").split(";").forEach(function (cookie) {
      var name = cookie.trim().split("=")[0];
      if (!/^_ga(?:_|$)/.test(name) && name !== "sf_v") return;
      domains.forEach(function (domain) { document.cookie = name + "=; Max-Age=0; Path=/; SameSite=Lax" + (domain ? "; Domain=" + domain : ""); });
    });
    } catch (_error) {}
  }
  function denyAnalytics() {
    window["ga-disable-" + MEASUREMENT_ID] = true;
    window.gtag("consent", "update", DENIED_CONSENT);
    clearOptionalStorage();
  }

  function enableAnalytics() {
    if (!analyticsPage) return;
    window["ga-disable-" + MEASUREMENT_ID] = false;
    window.gtag(
      "consent",
      "update",
      Object.assign({}, DENIED_CONSENT, { analytics_storage: "granted" }),
    );

    if (!document.getElementById(GOOGLE_TAG_ID)) {
      var tag = document.createElement("script");
      tag.async = true;
      tag.id = GOOGLE_TAG_ID;
      tag.src = "https://www.googletagmanager.com/gtag/js?id=" + MEASUREMENT_ID;
      document.head.appendChild(tag);
    }

    if (typeof window.fetch === "function" && ["/", "/agents", "/compare"].includes(canonicalPath(window.location.pathname)) && !document.getElementById("sf-heatmaps-loader")) {
      var heatmaps = document.createElement("script");
      heatmaps.id = "sf-heatmaps-loader";
      heatmaps.src = "/consented-heatmaps.js";
      document.head.appendChild(heatmaps);
    }

    window.gtag("js", new Date());
    window.gtag("config", MEASUREMENT_ID, {
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      page_location: safePageLocation(),
      page_referrer: safePageReferrer(),
      send_page_view: false,
    });
    window.gtag("event", "page_view", {
      page_location: safePageLocation(),
      page_path: canonicalPath(window.location.pathname),
      page_referrer: safePageReferrer(),
      page_title: document.title.slice(0, 200),
    });
  }

  function makeButton(label, primary, onClick) {
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.style.cssText =
      "border-radius:999px;padding:12px 16px;min-height:44px;font:600 13px/1.2 Inter,system-ui,sans-serif;cursor:pointer;border:1px solid #a6a7a2;background:#000;color:#dfdedc;";
    button.addEventListener("click", onClick);
    return button;
  }

  function renderSettings() {
    var dashboardSlot = document.getElementById("dashboard-cookie-preferences");
    var container = dashboardSlot || document.body;
    var existing = document.getElementById("sf-analytics-consent");
    if (existing) existing.remove();

    var choice = readConsent();
    var panel = document.createElement("aside");
    panel.id = "sf-analytics-consent";
    panel.setAttribute("aria-label", "Cookie preferences");
    panel.style.cssText =
      "position:fixed;z-index:10000;left:12px;bottom:12px;max-width:620px;border:1px solid rgba(247,242,234,.2);background:rgba(10,8,32,.96);color:#f7f2ea;box-shadow:0 18px 60px rgba(0,0,0,.45);font-family:Inter,system-ui,sans-serif;";

    if (choice !== null && !settingsOpen) {
      panel.dataset.expanded = "false";
      panel.style.borderRadius = "999px";
      panel.style.padding = "0";
      panel.appendChild(
        makeButton("Cookie settings", false, function () {
          settingsOpen = true;
          renderSettings();
        }),
      );
      container.appendChild(panel);
      return;
    }

    panel.dataset.expanded = "true";
    panel.style.right = "12px";
    panel.style.margin = "0 auto";
    panel.style.borderRadius = "16px";
    panel.style.padding = "16px";

    var copy = document.createElement("p");
    copy.style.cssText =
      "margin:0 0 12px;font:400 13px/1.55 Inter,system-ui,sans-serif;color:#d8d2ca;";
    copy.textContent =
      "Essential storage keeps sign-in, security, publishing and your choices working. Optional measurement uses Google Analytics on public pages, PostHog click and pointer-position heatmaps on the homepage, agents and comparison pages, plus first-party page events and campaign attribution stored in this browser. It stays off unless you accept. We do not send form values, API keys, dashboard activity or customer content to analytics providers. PostHog session recordings are disabled. Advertising pixels stay off. Change or withdraw your choice here any time.";
    panel.appendChild(copy);

    // Keep the complete disclosure available without covering the entry flow.
    // Only presentation changes here; consent storage and actions are unchanged.
    if (dashboardSlot || document.body.classList.contains("inked")) {
      var disclosure = document.createElement("details");
      var summary = document.createElement("summary");
      summary.textContent = "Privacy details";
      var completeCopy = document.createElement("p");
      completeCopy.textContent = copy.textContent;
      copy.textContent = "Your cookie choices. Essential storage stays on. Optional analytics and campaign measurement stay off until you accept.";
      disclosure.appendChild(summary);
      disclosure.appendChild(completeCopy);
      panel.appendChild(disclosure);
    }

    var actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;";
    actions.appendChild(
      makeButton("Accept optional", false, function () {
        var previous = readConsent();
        writeConsent("granted");
        settingsOpen = false;
        if (previous !== "granted") enableAnalytics();
        notifyConsent();
        renderSettings();
      }),
    );
    actions.appendChild(
      makeButton("Reject optional", false, function () {
        var loaded = !!document.getElementById(GOOGLE_TAG_ID);
        writeConsent("denied");
        settingsOpen = false;
        denyAnalytics();
        notifyConsent();
        renderSettings();
        // A loaded third-party script cannot be unloaded. Reload only public
        // measurement pages after withdrawal, with denied consent persisted.
        if (loaded) {
          // Do not lose the current-page denial by reloading a stale saved grant.
          try {
            var saved = JSON.parse(window.localStorage.getItem(CONSENT_KEY) || "null");
            if (!saved || saved.choice === "denied") window.location.reload();
          } catch (_error) {}
        }
      }),
    );
    var policy = document.createElement("a");
    policy.href = "/privacy";
    policy.textContent = "Privacy policy";
    policy.style.cssText = "padding:12px;color:inherit;font-size:13px;";
    actions.appendChild(policy);
    panel.appendChild(actions);
    container.appendChild(panel);
    if (settingsOpen) actions.querySelector("button").focus();
  }

  if (typeof window.addEventListener === "function") window.addEventListener("storage", function (event) {
    if (event.key !== CONSENT_KEY && event.key !== null) return;
    localChoice = false;
    volatileConsent = null;
    if (readConsent() === "granted") enableAnalytics();
    else { var loaded = !!document.getElementById(GOOGLE_TAG_ID); denyAnalytics(); if (loaded) window.location.reload(); }
    notifyConsent();
    renderSettings();
  });
  var consent = readConsent();
  if (consent === "granted") enableAnalytics();
  else denyAnalytics();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderSettings, {
      once: true,
    });
  } else {
    renderSettings();
  }
})();
