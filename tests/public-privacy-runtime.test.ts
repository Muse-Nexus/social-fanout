import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
const privacy = readFileSync("public/consented-ga4.js", "utf8");
const attribution = readFileSync("public/attribution.js", "utf8");
const signup = readFileSync("public/signup.html", "utf8");
const signupMeasurement = signup.slice(signup.indexOf("function signupBeacon("), signup.indexOf("function selectPlan("));
const key = "socialfanout_optional_measurement_consent_v3";
class Element {
  id = "";
  textContent = "";
  src = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: Element[] = [];
  events = new Map<string, () => void>();
  parent?: Element;
  classList = { contains: () => false };
  appendChild(child: Element) { child.parent = this; this.children.push(child); }
  addEventListener(name: string, action: () => void) { this.events.set(name, action); }
  setAttribute() {}
  focus() {}
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  querySelector() { return this.children[0]; }
}
function harness(initial: "granted" | "denied" | null = null) {
  const storage = new Map<string, string>();
  if (initial) storage.set(key, JSON.stringify({ choice: initial, at: Date.now() }));
  const body = new Element(); const head = new Element();
  const listeners = new Map<string, () => void>();
  const browserEvents = new Map<string, () => void>();
  let blockWrites = false; let reloads = 0; let beacons = 0;
  const all = (root: Element): Element[] => [root, ...root.children.flatMap(all)];
  const localStorage = {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => { if (blockWrites) throw Error("blocked"); storage.set(name, value); },
    removeItem: (name: string) => { if (blockWrites) throw Error("blocked"); storage.delete(name); },
  };
  const window: Record<string, unknown> = {
    localStorage,
    location: { href: "https://socialfanout.com/?utm_source=test", origin: "https://socialfanout.com", hostname: "socialfanout.com", pathname: "/", search: "?utm_source=test", reload: () => reloads++ },
    addEventListener: (name: string, handler: () => void) => browserEvents.set(name, handler),
    dispatchEvent: (event: Event) => browserEvents.get(event.type)?.(),
  };
  const document = { body, head, cookie: "", title: "Social Fanout", referrer: "", readyState: "loading", createElement: () => new Element(), getElementById: (id: string) => id === "promo-code" ? { value: "" } : [...all(body), ...all(head)].find(e => e.id === id) ?? null, addEventListener: (name: string, handler: () => void) => listeners.set(name, handler) };
  const context = { window, document, localStorage, location: window.location, Date, URL, URLSearchParams, Event, Blob, navigator: { sendBeacon: () => { beacons++; return true; } } };
  runInNewContext(privacy, context);
  listeners.get("DOMContentLoaded")?.();
  runInNewContext(attribution, context);
  const click = (label: string) => { const button = all(body).find(e => e.textContent === label); if (!button) throw Error("Missing " + label); button.events.get("click")?.(); };
  function openSignup() {
    const checkoutClick = runInNewContext(
      'const selectedPlan = "builder";' + signupMeasurement + '; () => signupBeacon("signup_checkout_click")',
      context,
    ) as () => void;
    listeners.get("DOMContentLoaded")?.();
    return checkoutClick;
  }
  return { storage, window, click, head, openSignup, block: () => { blockWrites = true; }, reloads: () => reloads, beacons: () => beacons };
}
describe("optional measurement runtime", () => {
  it.each([null, "denied"] as const)("blocks Google, campaign storage and telemetry for %s", choice => {
    const h = harness(choice);
    expect(h.head.children).toHaveLength(0);
    (h.window.SFTelemetry as { beacon: (name: string) => void }).beacon("lp_view");
    expect(h.beacons()).toBe(0);
    expect(h.storage.has("sf_attribution_v1")).toBe(false);
  });
  it.each([null, "denied"] as const)("blocks signup views and checkout clicks for %s", choice => {
    const h = harness(choice);
    const clickCheckout = h.openSignup();
    clickCheckout();
    expect(h.beacons()).toBe(0);
  });
  it.each([null, "granted"] as const)("counts one signup view and each allowed checkout click for %s", choice => {
    const h = harness(choice);
    const clickCheckout = h.openSignup();
    if (choice === null) h.click("Accept optional");
    expect(h.beacons()).toBe(1);
    h.click("Cookie settings"); h.click("Accept optional");
    expect(h.beacons()).toBe(1);
    clickCheckout();
    expect(h.beacons()).toBe(2);
    h.click("Cookie settings"); h.click("Reject optional"); clickCheckout();
    expect(h.beacons()).toBe(2);
  });
  it.each([null, "granted"] as const)("records the current landing page once and discards any pre-consent clicks for %s", choice => {
    const h = harness(choice);
    const events = h.window.SFTelemetry as { beacon: (name: string, extra?: Record<string, string>) => void };
    events.beacon("lp_view", { variant: "inked-v1" });
    if (choice === null) {
      events.beacon("lp_cta_click");
      h.click("Reject optional");
      expect(h.beacons()).toBe(0);
      expect(h.storage.has("sf_attribution_v1")).toBe(false);
      h.click("Cookie settings"); h.click("Accept optional");
    }
    expect(h.beacons()).toBe(1);
    h.click("Cookie settings"); h.click("Accept optional");
    events.beacon("lp_view", { variant: "inked-v1" });
    expect(h.beacons()).toBe(1);
    events.beacon("lp_cta_click");
    expect(h.beacons()).toBe(2);
  });
  it("enables only after explicit acceptance and clears storage on rejection", () => {
    const h = harness();
    h.click("Accept optional");
    expect(h.head.children).toHaveLength(1);
    (h.window.SFTelemetry as { beacon: (name: string) => void }).beacon("lp_view");
    expect(h.beacons()).toBe(1);
    expect(h.storage.has("sf_attribution_v1")).toBe(true);
    h.click("Cookie settings"); h.click("Reject optional");
    expect(h.storage.has("sf_attribution_v1")).toBe(false);
    expect(h.window["ga-disable-G-4T157CM4K3"]).toBe(true);
    expect(h.reloads()).toBe(1);
  });
  it("keeps withdrawal authoritative when saved grant cannot be changed or removed", () => {
    const h = harness("granted");
    h.block(); h.click("Cookie settings"); h.click("Reject optional");
    expect(h.window["ga-disable-G-4T157CM4K3"]).toBe(true);
    expect((h.window.SFConsent as { allowed: () => boolean }).allowed()).toBe(false);
    expect(h.reloads()).toBe(0);
    (h.window.SFTelemetry as { beacon: (name: string) => void }).beacon("lp_view");
    expect(h.beacons()).toBe(0);
  });
});
