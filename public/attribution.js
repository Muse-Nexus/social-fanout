(function () {
  "use strict";

  var STORAGE_KEY = "sf_attribution_v1";
  var QUERY_KEYS = [
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "oppref",
    "gclid",
    "gbraid",
    "wbraid",
    "fbclid",
    "msclkid",
    "li_fat_id",
    "ttclid",
    "ref",
  ];
  var MAX_VALUE_LENGTH = 500;

  function clean(value) {
    return typeof value === "string"
      ? value.trim().slice(0, MAX_VALUE_LENGTH)
      : "";
  }

  function readStored() {
    try {
      var parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch (error) {
      return {};
    }
  }

  function writeStored(value) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch (error) {
      // Attribution must never block signup in storage-restricted browsers.
    }
  }

  function referrerHost() {
    if (!document.referrer) return "";
    try {
      return new URL(document.referrer).hostname;
    } catch (error) {
      return "";
    }
  }

  function repairReviewedCampaignRef(attribution, params) {
    if (attribution.ref) return attribution;

    var plan = clean(params.get("plan")).toLowerCase();
    var promotion = clean(
      params.get("promo") ||
        params.get("coupon") ||
        params.get("promotionCode"),
    ).toUpperCase();
    var isReviewedRideOrDieClick =
      plan === "builder" &&
      promotion === "RIDEORDIE" &&
      clean(attribution.utm_source).toLowerCase() === "openai" &&
      clean(attribution.utm_medium).toLowerCase() === "cpc" &&
      clean(attribution.utm_campaign).toLowerCase() ===
        "ride_or_die_pilot" &&
      clean(attribution.utm_content).toLowerCase() ===
        "one_call_receipts" &&
      Boolean(clean(attribution.oppref));

    if (isReviewedRideOrDieClick) attribution.ref = "rod1";
    return attribution;
  }

  function permitted() {
    if (window.SFConsent) return window.SFConsent.allowed();
    try {
      var saved = JSON.parse(localStorage.getItem("socialfanout_optional_measurement_consent_v3") || "null");
      return !!saved && saved.choice === "granted" && Date.now() - saved.at < 180 * 86400000;
    } catch (_error) { return false; }
  }
  function capture() {
    if (!permitted()) return {};
    var stored = readStored();
    var params = new URLSearchParams(location.search);
    var incoming = {};

    QUERY_KEYS.forEach(function (key) {
      var value = clean(params.get(key));
      if (value) incoming[key] = value;
    });
    repairReviewedCampaignRef(incoming, params);

    var hasIncoming = Object.keys(incoming).length > 0;
    // A fresh tagged visit becomes the latest-touch campaign. Do not blend a
    // new source with stale campaign fields from an older visit.
    var attribution = hasIncoming
      ? Object.assign({}, incoming)
      : Object.assign({}, stored);

    if (hasIncoming || !attribution.landing_path) {
      attribution.landing_path = clean(location.pathname);
    }
    if (hasIncoming || !attribution.referrer_host) {
      var host = clean(referrerHost());
      if (host && host !== location.hostname) {
        attribution.referrer_host = host;
      } else if (hasIncoming) {
        delete attribution.referrer_host;
      }
    }

    if (Object.keys(attribution).length > 0) writeStored(attribution);
    return attribution;
  }

  // Signup CTAs bake in organic/seo defaults so untagged visitors stay
  // attributable. A paid or tagged visitor must not inherit those defaults:
  // their captured campaign params win over the page's hardcoded values.
  // (Fixes the bug where every paid click was relabelled organic at /signup.)
  function decorateSignupLinks(attribution) {
    if (typeof document.querySelectorAll !== "function") return;
    var links = document.querySelectorAll(
      'a[href^="/start"], a[href*="socialfanout.com/start"], a[href^="/signup"], a[href*="socialfanout.com/signup"], a[href^="/login.html?mode=signup"], a[href*="socialfanout.com/login.html?mode=signup"]',
    );
    Array.prototype.forEach.call(links, function (link) {
      var url;
      try {
        url = new URL(link.getAttribute("href"), location.origin || undefined);
      } catch (error) {
        return;
      }
      var changed = false;
      QUERY_KEYS.forEach(function (key) {
        if (attribution[key] && url.searchParams.get(key) !== attribution[key]) {
          url.searchParams.set(key, attribution[key]);
          changed = true;
        }
      });
      // Only attribution keys are overwritten; plan/promo intent is preserved.
      if (changed) {
        link.setAttribute("href", url.pathname + url.search + url.hash);
      }
    });
  }

  // Fire-and-forget page telemetry into POST /v1/events (allowlisted names,
  // bounded payloads server-side). Never throws, never blocks the page.
  var pendingLandingView = null;
  var landingViewRecorded = false;
  function beacon(name, extra) {
    if (/^\/(dashboard|auth|login)(\/|\.|$)/.test(location.pathname)) return;
    if (name === "lp_view") {
      if (landingViewRecorded) return;
      if (!permitted()) {
        // Only remember this document's static page variant. Attribution is
        // read when consent is granted. Clicks before consent are discarded.
        pendingLandingView = { variant: extra && extra.variant };
        return;
      }
      pendingLandingView = null;
      landingViewRecorded = true;
    } else if (!permitted()) return;
    try {
      var payload = { name: name, path: clean(location.pathname) };
      if (extra) {
        for (var key in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, key)) {
            payload[key] = extra[key];
          }
        }
      }
      payload.attribution = capture();
      var json = JSON.stringify(payload);
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.sendBeacon === "function" &&
        typeof Blob !== "undefined"
      ) {
        navigator.sendBeacon(
          "/v1/events",
          new Blob([json], { type: "application/json" }),
        );
      } else if (typeof fetch === "function") {
        fetch("/v1/events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: json,
          keepalive: true,
        }).catch(function () {});
      }
    } catch (error) {
      // Telemetry must never break the page.
    }
  }

  window.SFAttribution = {
    capture: capture,
    get: function () {
      return capture();
    },
  };
  window.SFTelemetry = { beacon: beacon };

  function onConsentChange() {
    decorateSignupLinks(capture());
    if (pendingLandingView && permitted()) beacon("lp_view", pendingLandingView);
  }
  if (typeof window.addEventListener === "function") window.addEventListener("sf-consent-change", onConsentChange);
  var initialAttribution = capture();
  function whenReady(fn) {
    if (
      typeof document.addEventListener === "function" &&
      document.readyState === "loading"
    ) {
      document.addEventListener("DOMContentLoaded", fn);
    } else {
      fn();
    }
  }
  whenReady(function () {
    decorateSignupLinks(initialAttribution);
  });
})();
