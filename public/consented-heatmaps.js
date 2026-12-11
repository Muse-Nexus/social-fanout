(function () {
  "use strict";
  var PATHS = new Set(["/", "/agents", "/compare"]);
  var sdk = null;
  var projectToken = null;
  var loading = false;
  var collecting = false;
  var pageActive = true;
  var generation = 0;
  var ingestEndpoint = null;
  var pending = new Set();
  // The SDK's retry queue does not recheck consent. Use its coordinate collector,
  // but deliver sanitized events ourselves with abortable fetch and no retries.
  function sendHeatmap(properties) {
    if (!collecting || !allowed() || !ingestEndpoint || !properties.distinct_id || pending.size >= 4) return;
    var body = JSON.stringify({ api_key: projectToken, event: "$$heatmap", distinct_id: properties.distinct_id, properties: properties });
    var controller = new window.AbortController();
    var current = generation;
    pending.add(controller);
    var timer = window.setTimeout(function () { controller.abort(); }, 10000);
    if (current !== generation || !allowed()) { controller.abort(); pending.delete(controller); window.clearTimeout(timer); return; }
    window.fetch(ingestEndpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      credentials: "omit", referrerPolicy: "no-referrer", keepalive: body.length <= 60000,
      signal: controller.signal,
      body: body,
    }).catch(function () { /* Optional delivery is best effort; never queue retries. */ })
      .finally(function () { window.clearTimeout(timer); pending.delete(controller); });
  }
  function page() {
    var path = window.location.pathname.replace(/\/$/, "") || "/";
    return window.location.origin === "https://socialfanout.com" && PATHS.has(path)
      ? window.location.origin + path : null;
  }
  function allowed() {
    return pageActive && !!page() && !!window.SFConsent && window.SFConsent.allowed() &&
      !(window.navigator && (window.navigator.globalPrivacyControl === true || window.navigator.doNotTrack === "1"));
  }
  // Build a minimal payload rather than attempting to blacklist future SDK fields.
  // Heatmap coordinates are free to ingest; all billable event types are rejected.
  function beforeSend(event) {
    if (!allowed() || !event || event.event !== "$$heatmap") return null;
    var source = event.properties || {};
    var heatmap = {};
    Object.keys(source.$heatmap_data || {}).forEach(function (url) {
      try {
        var parsed = new URL(url);
        var path = parsed.pathname.replace(/\/$/, "") || "/";
        if (parsed.origin !== "https://socialfanout.com" || !PATHS.has(path)) return;
        var points = source.$heatmap_data[url];
        if (!Array.isArray(points)) return;
        var clean = points.slice(0, 1000).filter(function (p) {
          return p && Number.isFinite(p.x) && Number.isFinite(p.y) &&
            ["click", "mousemove", "deadclick", "rageclick"].includes(p.type);
        }).map(function (p) { return { x: p.x, y: p.y, type: p.type, target_fixed: p.target_fixed === true }; });
        if (clean.length) {
          var key = parsed.origin + path;
          heatmap[key] = (heatmap[key] || []).concat(clean).slice(0, 1000);
        }
      } catch (_error) { /* Invalid URL data is discarded. */ }
    });
    if (!Object.keys(heatmap).length) return null;
    var properties = { token: projectToken, $heatmap_data: heatmap, $current_url: page(), $host: "socialfanout.com", $pathname: new URL(page()).pathname, $process_person_profile: false, $geoip_disable: true };
    ["distinct_id", "$session_id", "$window_id"].forEach(function (key) {
      // Only SDK-created anonymous UUIDs; never user IDs or arbitrary text.
      if (typeof source[key] === "string" && /^[0-9a-f-]{32,36}$/i.test(source[key])) properties[key] = source[key];
    });
    ["$viewport_width", "$viewport_height", "$screen_width", "$screen_height"].forEach(function (key) {
      if (Number.isFinite(source[key])) properties[key] = source[key];
    });
    sendHeatmap(properties);
    return null; // Never let the SDK retain or retry a captured request.
  }
  function pause() {
    generation++;
    collecting = false;
    if (sdk) sdk.set_config({ capture_heatmaps: false });
  }
  function stop() {
    pause();
    pending.forEach(function (controller) { controller.abort(); });
    pending.clear();
  }
  function leave() {
    if (allowed() && collecting && sdk && sdk.heatmaps) {
      var buffer = sdk.heatmaps.getAndClearBuffer();
      if (buffer) sdk.capture("$$heatmap", { $heatmap_data: buffer });
    }
    if (allowed()) pause(); else stop();
    pageActive = false;
  }
  function start() {
    if (!allowed() || typeof window.AbortController !== "function") { stop(); return; }
    if (loading) return;
    loading = true;
    var current = ++generation;
    window.fetch("/analytics/heatmaps-config", { credentials: "same-origin", cache: "no-store" })
      .then(function (response) { if (!response.ok) throw Error("configuration unavailable"); return response.json(); })
      .then(function (config) {
        if (current !== generation) { loading = false; if (allowed()) start(); return; }
        if (!allowed() || !config.enabled ||
            !/^phc_[a-zA-Z0-9]{20,100}$/.test(config.token || "") || !["us", "eu"].includes(config.region)) { loading = false; stop(); return; }
        // Revalidate the signed-in cookie before resuming a restored page.
        if (sdk) {
          loading = false;
          var sameProject = projectToken === config.token && ingestEndpoint === "https://" + config.region + ".i.posthog.com/i/v0/e/";
          collecting = sameProject;
          sdk.set_config({ capture_heatmaps: sameProject });
          return;
        }
        var tag = document.createElement("script");
        tag.id = "sf-posthog-sdk";
        tag.async = true;
        tag.crossOrigin = "anonymous";
        tag.integrity = "sha384-TjGa0/IjTKIjOv00e5wrYF9EWtdULiZ9dDP7uQoadjd8JnOXhTLmbfNtG7a/8STe";
        tag.referrerPolicy = "no-referrer";
        tag.src = "https://" + config.region + "-assets.i.posthog.com/static/1.434.18/array.js";
        tag.onload = function () {
          loading = false;
          if (current !== generation) { tag.remove(); if (allowed()) start(); return; }
          if (!allowed() || !window.posthog) return;
          projectToken = config.token;
          ingestEndpoint = "https://" + config.region + ".i.posthog.com/i/v0/e/";
          collecting = true;
          sdk = window.posthog.init(config.token, {
            api_host: "https://" + config.region + ".i.posthog.com",
            ui_host: "https://" + config.region + ".posthog.com",
            autocapture: false, capture_pageview: false, capture_pageleave: false,
            capture_heatmaps: true, capture_dead_clicks: false, capture_exceptions: false,
            capture_performance: false, disable_session_recording: true,
            disable_surveys: true, disable_product_tours: true, disable_conversations: true,
            disable_web_experiments: true, opt_in_site_apps: false,
            disable_external_dependency_loading: true, request_batching: false,
            advanced_disable_flags: true, advanced_disable_feature_flags: true,
            advanced_disable_feature_flags_on_first_load: true,
            person_profiles: "never", persistence: "memory", disable_persistence: true,
            mask_all_text: true, mask_all_element_attributes: true,
            save_referrer: false, store_google: false, save_campaign_params: false,
            disable_capture_url_hashes: true, respect_dnt: true,
            custom_campaign_params: [], before_send: beforeSend,
            get_current_url: page,
          });
        };
        tag.onerror = function () { loading = false; tag.remove(); };
        document.head.appendChild(tag);
      }).catch(function () { loading = false; stop(); });
  }
  window.addEventListener("sf-consent-change", start);
  window.addEventListener("pagehide", leave);
  window.addEventListener("pageshow", function () { pageActive = true; start(); });
  start();
})();
