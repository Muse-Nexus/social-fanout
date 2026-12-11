import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publicHeatmapConfig } from "../src/lib/public-heatmaps.js";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";
const token = "phc_" + "a".repeat(40);
const script = readFileSync("public/consented-heatmaps.js", "utf8");
async function harness(options: { path?: string; consent?: boolean; gpc?: boolean; dnt?: string; enabled?: boolean; delayConfig?: boolean } = {}) {
  let consent = options.consent ?? true;
  let enabled = options.enabled ?? true;
  let resolveConfig: (value: unknown) => void = () => {};
  const events = new Map<string, () => void>();
  const tags: Record<string, any>[] = [];
  let config: Record<string, any> | undefined;
  const sdk = { set_config: vi.fn(), opt_in_capturing: vi.fn(), opt_out_capturing: vi.fn(), heatmaps: { getAndClearBuffer: vi.fn() }, capture: vi.fn() };
  const fetch = vi.fn((url: string, _init?: any) => url.startsWith("https://us.i.posthog.com/") ? new Promise(() => {}) : options.delayConfig ? new Promise(resolve => { resolveConfig = resolve; }) : Promise.resolve({ ok: true, json: async () => ({ enabled, token, region: "us" }) }));
  const window = {
    location: { origin: "https://socialfanout.com", pathname: options.path ?? "/", href: "https://socialfanout.com/?email=private@example.com#secret" },
    SFConsent: { allowed: () => consent }, navigator: { globalPrivacyControl: options.gpc, doNotTrack: options.dnt },
    AbortController, setTimeout, clearTimeout, fetch, addEventListener: (name: string, fn: () => void) => events.set(name, fn),
    posthog: { init: vi.fn((_token: string, settings: Record<string, any>) => { config = settings; return sdk; }) },
  };
  const document = { createElement: () => ({ remove: vi.fn() }), head: { appendChild: (tag: Record<string, any>) => tags.push(tag) } };
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  runInNewContext(script, { window, document, URL, Set, Number, Object, Array });
  await flush();
  return { window, sdk, tags, fetch, config: () => config!, flush,
    load: () => tags.at(-1)?.onload(),
    change: (value: boolean) => { consent = value; events.get("sf-consent-change")?.(); },
    enableConfig: (value: boolean) => { enabled = value; },
    fire: (name: string) => events.get(name)?.(),
    resolve: () => resolveConfig({ ok: true, json: async () => ({ enabled: true, token, region: "us" }) }),
  };
}
describe("public-only free coordinate heatmaps", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("fails closed for missing, secret, invalid or disabled configuration", () => {
    expect(publicHeatmapConfig({})).toEqual({ enabled: false });
    const env = { POSTHOG_PUBLIC_HEATMAPS_ENABLED: "true", POSTHOG_PUBLIC_PROJECT_TOKEN: token, POSTHOG_PUBLIC_REGION: "us" };
    expect(publicHeatmapConfig(env)).toEqual({ enabled: true, token, region: "us" });
    for (const patch of [{ POSTHOG_PUBLIC_PROJECT_TOKEN: "phx_personal_secret" }, { POSTHOG_PUBLIC_REGION: "evil.example" }, { POSTHOG_PUBLIC_HEATMAPS_ENABLED: "false" }]) expect(publicHeatmapConfig({ ...env, ...patch })).toEqual({ enabled: false });
  });
  it("serves only public configuration and denies signed-in requests", async () => {
    vi.stubEnv("POSTHOG_PUBLIC_HEATMAPS_ENABLED", "true");
    vi.stubEnv("POSTHOG_PUBLIC_PROJECT_TOKEN", token);
    vi.stubEnv("POSTHOG_PUBLIC_REGION", "us");
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
    const response = await request(app).get("/analytics/heatmaps-config").expect(200);
    expect(response.body).toEqual({ enabled: true, token, region: "us" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect((await request(app).get("/analytics/heatmaps-config").set("Cookie", "pf_sb_token=anything")).body).toEqual({ enabled: false });
  });
  it.each(["/signup", "/login", "/dashboard", "/dashboard/setup", "/oauth/callback", "/secret", "/faq"])("never loads on %s", async path => {
    const h = await harness({ path }); expect(h.fetch).not.toHaveBeenCalled(); expect(h.tags).toHaveLength(0);
  });
  it.each([{ consent: false }, { gpc: true }, { dnt: "1" }])("does not request configuration without permission: %o", async options => {
    const h = await harness(options); expect(h.fetch).not.toHaveBeenCalled();
  });
  it("loads the pinned SDK only after configuration and disables every paid/content feature", async () => {
    const h = await harness();
    expect(h.tags[0].src).toBe("https://us-assets.i.posthog.com/static/1.434.18/array.js");
    expect(h.tags[0].referrerPolicy).toBe("no-referrer");
    expect(h.tags[0].crossOrigin).toBe("anonymous");
    expect(h.tags[0].integrity).toBe("sha384-TjGa0/IjTKIjOv00e5wrYF9EWtdULiZ9dDP7uQoadjd8JnOXhTLmbfNtG7a/8STe");
    h.load();
    expect(h.config()).toMatchObject({ capture_heatmaps: true, autocapture: false, capture_pageview: false, capture_pageleave: false, disable_session_recording: true, capture_exceptions: false, capture_performance: false, advanced_disable_flags: true, disable_persistence: true, persistence: "memory", person_profiles: "never", mask_all_text: true, mask_all_element_attributes: true, disable_external_dependency_loading: true });
  });
  it("keeps only valid coordinates, canonical allowlisted URLs and anonymous UUIDs", async () => {
    const h = await harness(); h.load();
    const payload = { event: "$$heatmap", $set: { email: "private@example.com" }, properties: {
      token, email: "private@example.com", $referrer: "secret", $current_url: "secret", distinct_id: "12345678-1234-1234-1234-123456789abc", $session_id: "customer@example.com", $viewport_width: 1200,
      $heatmap_data: { "https://socialfanout.com/?email=private@example.com#secret": [{ x: 12, y: 34, type: "click", target_fixed: false, text: "private" }, { x: "secret", y: 0, type: "click" }], "https://socialfanout.com/dashboard": [{ x: 1, y: 2, type: "click" }], "https://evil.example/": [{ x: 1, y: 2, type: "click" }] },
    } };
    expect(h.config().before_send(payload)).toBeNull();
    const result = JSON.parse(h.fetch.mock.calls.at(-1)![1].body);
    expect(result.properties.token).toBe(token);
    expect(result.properties.$heatmap_data).toEqual({ "https://socialfanout.com/": [{ x: 12, y: 34, type: "click", target_fixed: false }] });
    expect(JSON.stringify(result)).not.toMatch(/private|secret|customer|dashboard|evil|email|referrer|\$set/);
    expect(result.properties.$viewport_width).toBe(1200);
    for (const event of ["$pageview", "$pageleave", "$autocapture", "$snapshot", "$identify", "$exception"]) expect(h.config().before_send({ event, properties: {} })).toBeNull();
    h.window.location.pathname = "/dashboard";
    expect(h.config().before_send(payload)).toBeNull();
  });
  it("stops when withdrawn after load and on BFCache restore with no consent", async () => {
    const h = await harness(); h.load(); h.change(false);
    expect(h.sdk.set_config).toHaveBeenLastCalledWith({ capture_heatmaps: false });
    expect(h.sdk.opt_out_capturing).not.toHaveBeenCalled(); // no PostHog consent storage
    h.fire("pageshow"); expect(h.sdk.opt_in_capturing).not.toHaveBeenCalled();
  });
  it("does not initialize if withdrawal races with config or SDK loading", async () => {
    const configRace = await harness({ delayConfig: true });
    configRace.change(false); configRace.resolve(); await configRace.flush();
    expect(configRace.tags).toHaveLength(0);
    const sdkRace = await harness(); sdkRace.change(false); sdkRace.load();
    expect(sdkRace.window.posthog.init).not.toHaveBeenCalled();
  });
  it("recovers when accept-deny-accept races with SDK loading", async () => {
    const h = await harness(); h.change(false); h.change(true); h.load();
    await h.flush(); h.load();
    expect(h.window.posthog.init).toHaveBeenCalledTimes(1);
  });
  it("does not initialize or restart on a hidden page when its configuration arrives late", async () => {
    const h = await harness({ delayConfig: true });
    h.fire("pagehide"); h.resolve(); await h.flush();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.tags).toHaveLength(0);
    h.fire("pageshow"); h.resolve(); await h.flush();
    expect(h.tags).toHaveLength(1);
  });
  it("aborts pending delivery on withdrawal and never queues retries on regrant", async () => {
    const h = await harness(); h.load();
    const payload = { event: "$$heatmap", properties: { distinct_id: "12345678-1234-1234-1234-123456789abc", $heatmap_data: { "https://socialfanout.com/": [{ x: 1, y: 2, type: "click" }] } } };
    h.config().before_send(payload);
    const outbound = h.fetch.mock.calls.at(-1)![1];
    expect(outbound.signal.aborted).toBe(false);
    expect(outbound).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer", keepalive: true });
    h.change(false); expect(outbound.signal.aborted).toBe(true);
    const deliveries = () => h.fetch.mock.calls.filter(([url]) => url.startsWith("https://")).length;
    const count = deliveries();
    h.change(true); await h.flush(); expect(deliveries()).toBe(count);
    h.window.location.pathname = "/dashboard"; h.config().before_send(payload);
    expect(deliveries()).toBe(count);
  });
  it("flushes a quick visit on navigation and checks the signed-in status before restoring", async () => {
    const h = await harness(); h.load();
    const buffer = { "https://socialfanout.com/": [{ x: 20, y: 35, type: "click" }] };
    h.sdk.heatmaps.getAndClearBuffer.mockReturnValue(buffer);
    h.sdk.capture.mockImplementation((event, properties) => h.config().before_send({
      event, properties: { ...properties, distinct_id: "12345678-1234-1234-1234-123456789abc" },
    }));
    h.fire("pagehide");
    const request = h.fetch.mock.calls.at(-1)![1];
    expect(request.keepalive).toBe(true);
    expect(request.signal.aborted).toBe(false);
    h.enableConfig(false);
    h.fire("pageshow"); await h.flush();
    expect(h.sdk.set_config).toHaveBeenLastCalledWith({ capture_heatmaps: false });
    expect(request.signal.aborted).toBe(true);
  });
  it("keeps old grants out and limits provider CSP changes to measured pages", () => {
    const consent = readFileSync("public/consented-ga4.js", "utf8");
    expect(consent).toContain("socialfanout_optional_measurement_consent_v3");
    expect(consent).not.toContain("socialfanout_optional_measurement_consent_v2");
    for (const file of ["index", "agents", "compare"]) expect(readFileSync(`public/${file}.html`, "utf8")).toContain("https://us-assets.i.posthog.com");
    for (const file of ["signup", "login", "privacy"]) expect(readFileSync(`public/${file}.html`, "utf8")).not.toContain("https://us-assets.i.posthog.com");
  });
});
