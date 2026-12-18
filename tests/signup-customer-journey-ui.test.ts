import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiKeysRouter } from "../src/dashboard/routes/api-keys.js";
import { createMemoryApiKeyStore, trialFieldsForNewKey } from "../src/lib/api-key-store.js";
import type { BillingClient, CheckoutSessionCompletion } from "../src/lib/billing.js";
import { createPublicCheckoutRouter, createAnnualAvailabilityRouter } from "../src/routes/billing.js";

const html = readFileSync(new URL("../public/signup.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1]).find((source) => source.includes('const API = ""'))!;
const token = (user = "fixture-owner") => "eyJhbGciOiJub25lIn0." + Buffer.from(JSON.stringify({
  sub: user, email: "fixture@example.test", exp: Math.floor(Date.now() / 1000) + 3600,
})).toString("base64url") + ".fixture";

function element(hidden = false) {
  const classes = new Set<string>();
  return {
    hidden, textContent: "", innerHTML: "", value: "", href: "", disabled: false,
    className: "", children: [] as unknown[], style: {},
    classList: {
      add: (name: string) => classes.add(name),
      toggle(name: string, on?: boolean) {
        const enabled = on ?? !classes.has(name);
        if (enabled) classes.add(name); else classes.delete(name);
        return enabled;
      },
      contains: (name: string) => classes.has(name),
    },
    focused: false, attributes: {} as Record<string, string>,
    append(...children: unknown[]) { this.children.push(...children); },
    replaceChildren(...children: unknown[]) { this.children = [...children]; },
    setAttribute(name: string, value: string) { this.attributes[name] = String(value); },
    focus() { this.focused = true; },
  };
}
type FakeElement = ReturnType<typeof element>;
function pickerRadios(page: { get(id: string): FakeElement }): FakeElement[] {
  return (page.get("checkout-key-options").children as FakeElement[])
    .map((label) => (label.children as FakeElement[]).find((child) => (child as unknown as { type?: string }).type === "radio")!)
    .filter(Boolean);
}
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  const el = node as FakeElement;
  return [el.textContent, ...(el.children ?? []).map(textOf)].join(" ");
}

type FetchCall = { path: string; init: RequestInit };
function browser(search = "", saved: Map<string, string> = new Map(), fetchImpl?: typeof fetch, timeoutImpl: (...args: any[]) => any = () => 0) {
  const elements = new Map<string, ReturnType<typeof element>>();
  for (const match of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    elements.set(match[1], element(/\bhidden\b/.test(match[0])));
  }
  const get = (id: string) => elements.get(id)!;
  const location = { origin: "https://socialfanout.test", pathname: "/signup.html", search, href: "", replace(value: string) { this.href = value; } };
  const storage = (data: Map<string, string>) => ({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, String(value)),
    removeItem: (key: string) => data.delete(key),
  });
  const body = element();
  const calls: FetchCall[] = [];
  const alerts: string[] = [];
  const popups: Array<{ name: string; location: { href: string }; closed: boolean; close: () => void }> = [];
  const copied: string[] = [];
  const window = {
    location, open(_url: string, name: string) {
      const popup = { name, location: { href: "" }, closed: false, close() { this.closed = true; } };
      popups.push(popup);
      return popup;
    },
  };
  const document = {
    body, getElementById: get,
    querySelector: () => get("copy-button"),
    querySelectorAll(selector: string) {
      return [1, 2, 3].map((id) => get((selector === ".panel" ? "panel" : "step") + id));
    },
    createElement: () => element(), createTextNode: (text: string) => text,
  };
  elements.set("copy-button", element());
  const api = new Function("window", "document", "localStorage", "sessionStorage", "navigator", "fetch", "location", "alert", "atob", "setTimeout", script + `
    return { refreshAnnualAvailability, selectCadence, goCheckout, provisionKey, connectPlatform, copyKey, selectPlan, updateSignupPlanCopy, selectConfirmedKeyForDashboard };
  `)(window, document, storage(saved), storage(new Map()), {
    sendBeacon() { return true; },
    clipboard: { async writeText(value: string) { copied.push(value); } },
  }, async (path: string, init: RequestInit = {}) => {
    calls.push({ path, init });
    if (!fetchImpl) throw new Error("Unexpected HTTP request: " + path);
    return fetchImpl(path, init);
  }, location, (message: string) => alerts.push(message),
  (text: string) => Buffer.from(text, "base64").toString(), timeoutImpl) as {
    refreshAnnualAvailability(): Promise<unknown>; selectCadence(cadence: string): void;
    goCheckout(): Promise<void>; provisionKey(id: string): Promise<boolean>;
    connectPlatform(id: string): Promise<void>; copyKey(): Promise<void>;
    selectPlan(id: string, promotion?: string): void; updateSignupPlanCopy(): void;
    selectConfirmedKeyForDashboard(): void;
  };
  return { ...api, get, saved, location, calls, alerts, popups, copied, body };
}

async function fixture() {
  const store = createMemoryApiKeyStore();
  let completion: CheckoutSessionCompletion | undefined;
  const checkoutCalls: Array<Record<string, unknown>> = [];
  const validToken = token();
  const secondToken = token("second-owner");
  const sessions = new Map([[validToken, "fixture-owner"], [secondToken, "second-owner"]]);
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== "https://auth.fixture.test/auth/v1/user") throw new Error("External request forbidden");
    const user = sessions.get((new Headers(init?.headers).get("Authorization") ?? "").replace(/^Bearer /, ""));
    return user
      ? Response.json({ id: user, email: "fixture@example.test" })
      : Response.json({}, { status: 401 });
  }));
  const billing: BillingClient & { retrieveSubscription(id: string): Promise<Record<string, unknown>> } = {
    async createCheckoutSession(input) {
      checkoutCalls.push({ ...input });
      completion = {
        id: "cs_fixture", status: "complete", paymentStatus: "paid",
        apiKeyId: input.apiKeyId, userId: input.userId,
        customerId: "cus_fixture", subscriptionId: "sub_fixture", plan: input.plan ?? "builder",
      };
      return { id: "cs_fixture", url: "https://checkout.stripe.test/fixture" };
    },
    async retrieveCheckoutSession() { if (!completion) throw new Error("No checkout"); return completion; },
    async retrieveSubscription(id) {
      if (id !== "sub_fixture" || !completion) throw new Error("Unexpected fixture subscription");
      return { id, customer: "cus_fixture", status: "active", metadata: { plan: completion.plan } };
    },
    async createPortalSession() { throw new Error("Portal forbidden"); },
    verifyWebhook() { throw new Error("Webhook forbidden"); },
  };
  const app = express();
  app.use(express.json());
  const options = { apiKeyStore: store, supabaseUrl: "https://auth.fixture.test", supabaseServiceRoleKey: "fixture-service-role" };
  app.use("/dashboard/api/api-keys", createApiKeysRouter(options));
  app.use(createAnnualAvailabilityRouter({ billingClient: billing }));
  app.use(createPublicCheckoutRouter({ ...options, billingClient: billing }));
  app.get("/v1/providers", (_req, res) => res.json({ providers: [
    { id: "meta", readiness: { sellableToday: true } },
    { id: "bluesky", readiness: { sellableToday: true } },
    { id: "discord", readiness: { sellableToday: true } },
    { id: "youtube", readiness: { sellableToday: false } },
  ] }));
  app.get("/v1/connections/meta/start", (_req, res) => res.json({ authorizationUrl: "https://socialfanout.test/v1/oauth/authorize?state=sfoauth_fixture" }));
  const fetchImpl: typeof fetch = async (path, init = {}) => {
    const method = (init.method || "GET").toLowerCase();
    if (!String(path).startsWith("/")) throw new Error("External UI request forbidden");
    let outgoing = method === "post" ? request(app).post(String(path)) : request(app).get(String(path));
    for (const [key, value] of new Headers(init.headers)) outgoing = outgoing.set(key, value);
    if (init.body) outgoing = outgoing.send(String(init.body));
    const response = await outgoing;
    return Response.json(response.body, { status: response.status });
  };
  return { store, validToken, secondToken, checkoutCalls, fetchImpl, billing };
}

afterEach(() => vi.unstubAllGlobals());

describe("customer signup script with offline HTTP routes", () => {
  it.each([
    ["", "$5.99", undefined],
    ["?plan=builder", "$5.99", undefined],
    // RIDEORDIE is retired: dropped from the link and never sent to Stripe.
    ["?plan=builder&promo=RIDEORDIE", "$5.99", undefined],
    ["?plan=pro&promo=RIDEORDIE", "$7.99", undefined],
    ["?plan=pro", "$7.99", undefined],
    // Other promotion codes still pass through to Checkout.
    ["?plan=builder&promo=sample20", "$5.99", "SAMPLE20"],
  ])("aligns displayed price and the owned-key checkout contract: %s", async (search, price, promotion) => {
    const server = await fixture();
    const page = browser(search, new Map([["spa_sb_token", server.validToken]]), server.fetchImpl);
    expect(page.calls).toHaveLength(0);
    expect(page.get("email").value).toBe("fixture@example.test");
    expect(page.get("checkout-button").textContent).toContain(price + "/month");
    if (search) expect(page.get("signup-heading").textContent).toContain(price);
    await Promise.all([page.goCheckout(), page.goCheckout()]);
    expect(page.get("err1").textContent).toBe("");
    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0]).toMatchObject({ userId: "fixture-owner", plan: search.includes("plan=pro") ? "pro" : "builder" });
    expect(server.checkoutCalls[0].promotionCode).toBe(promotion);
    const checkoutRequest = page.calls.find((call) => call.path.endsWith("/v1/billing/checkout"));
    expect(String(checkoutRequest?.init.body)).not.toContain("RIDEORDIE");
    const created = await server.store.getOwnedRecord("fixture-owner", String(server.checkoutCalls[0].apiKeyId));
    expect(created?.billing?.plan).toBe("free");
    expect(created?.billing?.trialStartedAt).toBeTruthy();
    expect(Date.parse(created!.billing!.trialExpiresAt!) - Date.parse(created!.billing!.trialStartedAt!)).toBe(7 * 24 * 60 * 60 * 1000);
    expect(page.location.href).toBe("https://checkout.stripe.test/fixture");
  });

  it("shows list prices on the plan cards and never sends RIDEORDIE to Stripe, even when handed it directly", async () => {
    expect(html).not.toContain('id="builder-price"');
    expect(html).toMatch(/id="plan-builder"[\s\S]*?<div class="price" id="price-builder">\$5\.99<span>\/mo<\/span><\/div>/);
    expect(html).toMatch(/id="plan-pro"[\s\S]*?<div class="price" id="price-pro">\$7\.99<span>\/mo<\/span><\/div>/);
    expect(html).toContain('<input type="hidden" id="promo-code" value="" />');
    expect(html).not.toContain("selectPlan('builder', 'RIDEORDIE')");
    // The trial starts at /start; the UTC-month platform-type note is gone.
    expect(html).toMatch(/<a class="btn btn-primary" href="\/start">\s*Start your 7-day trial →\s*<\/a>/);
    expect(html).not.toContain("reserves it for the");
    for (const plan of ["builder", "pro"] as const) {
      const server = await fixture();
      const page = browser("", new Map([["spa_sb_token", server.validToken]]), server.fetchImpl);
      page.selectPlan(plan, "RIDEORDIE");
      expect(page.get("checkout-button").textContent).toContain(
        plan === "pro" ? "Pro $7.99/month" : "Builder $5.99/month",
      );
      await page.goCheckout();
      expect(server.checkoutCalls).toHaveLength(1);
      expect(server.checkoutCalls[0]).toMatchObject({ plan });
      expect(server.checkoutCalls[0].promotionCode).toBeUndefined();
    }
  });

  it("preserves paid intent through sign-in without submitting checkout on auth return", async () => {
    const page = browser("?plan=pro");
    page.get("email").value = "fixture@example.test";
    await page.goCheckout();
    expect(page.calls).toHaveLength(0);
    const login = new URL(page.location.href, page.location.origin);
    expect(login.pathname).toBe("/login.html");
    expect(login.searchParams.get("next")).toBe("/signup.html?plan=pro&resumeCheckout=1");
    const resumed = browser("?plan=pro&resumeCheckout=1", new Map([["spa_sb_token", token()]]));
    expect(resumed.calls).toHaveLength(0);
    expect(resumed.get("checkout-button").textContent).toContain("Pro $7.99/month");
  });

  it("fulfills the same Free key, reveals only its matching secret, and starts the owned OAuth handoff", async () => {
    const server = await fixture();
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("?plan=builder&promo=RIDEORDIE", saved, server.fetchImpl);
    await page.goCheckout();
    const id = saved.get("pf_pending_api_key_id")!;
    const key = saved.get("pf_pending_key")!;
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect((await server.store.getOwnedRecord("fixture-owner", id))?.billing?.plan).toBe("builder");
    expect(await server.store.list()).toHaveLength(1);
    expect(page.get("key-value").textContent).toBe(key);
    expect(page.get("key-display").hidden).toBe(false);
    await page.copyKey();
    expect(page.copied).toEqual([key]);
    expect(page.get("platform-grid").innerHTML).toContain("Bluesky · App Password");
    expect(page.get("platform-grid").innerHTML).not.toContain("YouTube");
    await page.connectPlatform("meta");
    const start = page.calls.at(-1)!;
    expect(start.path).toBe("/v1/connections/meta/start?returnTo=/dashboard");
    expect(start.init.headers).toMatchObject({ "x-api-key": key, Authorization: "Bearer " + server.validToken });
    expect(page.popups[0]).toMatchObject({ name: "oauth_meta", location: { href: expect.stringContaining("/v1/oauth/authorize?state=") } });
  });

  it.each(["copy", "connect"])("clears the old secret when the account changes before %s", async (action) => {
    const server = await fixture();
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("", saved, server.fetchImpl);
    await page.goCheckout();
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect(page.get("key-display").hidden).toBe(false);
    saved.set("spa_sb_token", token("another-owner"));
    if (action === "copy") await page.copyKey();
    else await page.connectPlatform("meta");
    expect(page.copied).toEqual([]);
    expect(page.popups).toEqual([]);
    expect(page.get("key-display").hidden).toBe(true);
    expect(page.get("key-value").textContent).toBe("");
    expect(page.get("connection-setup").hidden).toBe(true);
    expect(saved.get("spa_key")).toBeUndefined();
    expect(saved.get("pf_pending_key")).toBeUndefined();
  });

  it.each(["dashboard", "bluesky", "discord"])("reasserts the confirmed key immediately before %s handoff after another tab selects a different key", async (target) => {
    const server = await fixture();
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("", saved, server.fetchImpl);
    await page.goCheckout();
    const id = saved.get("pf_pending_api_key_id")!;
    saved.delete("pf_pending_key");
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    saved.set("spa_key", "id:other-key");
    saved.set("pf_pending_key", "spk_other_local_fixture");
    saved.set("pf_pending_api_key_id", "other-key");
    saved.set("pf_pending_user_id", "fixture-owner");
    if (target === "dashboard") page.selectConfirmedKeyForDashboard();
    else await page.connectPlatform(target);
    expect(saved.get("spa_key")).toBe("id:" + id);
    expect(saved.get("pf_pending_key")).toBeUndefined();
  });

  it.each(["missing-secret", "wrong-owner", "wrong-key", "wrong-session"])("recovers dashboard setup without disclosing an unrelated cached secret: %s", async (condition) => {
    const server = await fixture();
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("", saved, server.fetchImpl);
    await page.goCheckout();
    const id = saved.get("pf_pending_api_key_id")!;
    if (condition === "missing-secret") saved.delete("pf_pending_key");
    if (condition === "wrong-owner") saved.set("pf_pending_user_id", "other-owner");
    if (condition === "wrong-key") saved.set("pf_pending_api_key_id", "other-key");
    if (condition === "wrong-session") saved.set("pf_pending_checkout_session", "other-session");
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect(page.get("key-display").hidden).toBe(true);
    expect(page.get("checkout-heading").textContent).toBe("Checkout confirmed");
    expect(page.get("connection-setup").hidden).toBe(false);
    expect(saved.get("spa_key")).toBe("id:" + id);
    expect(saved.get("pf_pending_key")).toBeUndefined();
    await page.copyKey();
    expect(page.copied).toEqual([]);
    await page.connectPlatform("meta");
    expect(page.calls.at(-1)!.init.headers).toMatchObject({ "x-api-key": "id:" + id, Authorization: "Bearer " + server.validToken });
    const before = page.calls.length;
    await page.connectPlatform("bluesky");
    expect(page.location.href).toBe("/dashboard?setup=bluesky");
    await page.connectPlatform("discord");
    expect(page.calls).toHaveLength(before);
    expect(page.location.href).toBe("/dashboard?setup=discord");
  });

  it("shows a retryable confirmation failure and never loads providers or exposes a stale key", async () => {
    let complete = false;
    const page = browser("", new Map([["spa_sb_token", token()], ["pf_pending_key", "unrelated-fixture-secret"]]), async () => complete
      ? Response.json({ ok: true, apiKey: { id: "paid-key" }, billing: { sessionId: "cs_fixture", status: "active" } })
      : Response.json({ ok: false, error: { message: "Checkout is not complete yet." } }, { status: 409 }));
    expect(await page.provisionKey("cs_fixture")).toBe(false);
    expect(page.get("checkout-heading").textContent).toBe("Checkout needs confirmation");
    expect(page.get("checkout-retry").hidden).toBe(false);
    expect(page.get("key-display").hidden).toBe(true);
    expect(page.get("connection-setup").hidden).toBe(true);
    expect(page.calls.map((call) => call.path)).toEqual(["/v1/billing/provision"]);
    await page.connectPlatform("meta");
    expect(page.popups).toHaveLength(0);
    complete = true;
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect(page.get("checkout-retry").hidden).toBe(true);
  });

  it("explains a superseded older checkout without a retry, error, providers, or stale key", async () => {
    const message = "This key is already on another subscription. Your key and billing were not changed.";
    const page = browser("", new Map([["spa_sb_token", token()], ["pf_pending_key", "unrelated-fixture-secret"]]), async () =>
      Response.json({ ok: false, error: { code: "checkout_superseded", message } }, { status: 409 }));
    expect(await page.provisionKey("cs_older")).toBe(false);
    expect(page.get("checkout-heading").textContent).toBe("Your key is already on another subscription");
    expect(page.get("checkout-status").textContent).toBe(message + " Open your dashboard to see your key and current plan.");
    expect(page.get("checkout-retry").hidden).toBe(true);
    expect(page.get("err3").textContent).toBe("");
    expect(page.get("err3").classList.contains("show")).toBe(false);
    expect(page.get("key-display").hidden).toBe(true);
    expect(page.get("connection-setup").hidden).toBe(true);
    expect(page.calls.map((call) => call.path)).toEqual(["/v1/billing/provision"]);
    expect(html).toMatch(/<a href="\/dashboard" class="btn btn-primary"[^>]*>Open Dashboard/);
  });

  it("sends a live duplicate checkout to support without offering a retry", async () => {
    const message = "This checkout's subscription has not ended, but this key is already on another subscription. Contact support; nothing on your key was changed.";
    const page = browser("", new Map([["spa_sb_token", token()]]), async () =>
      Response.json({ ok: false, error: { code: "checkout_conflict", message } }, { status: 409 }));
    expect(await page.provisionKey("cs_duplicate")).toBe(false);
    expect(page.get("checkout-heading").textContent).toBe("Checkout needs support");
    expect(page.get("checkout-status").textContent).toBe(message);
    expect(page.get("err3").textContent).toBe("Email hello@socialfanout.com and we will sort out this checkout.");
    expect(page.get("err3").classList.contains("show")).toBe(true);
    expect(page.get("checkout-retry").hidden).toBe(true);
    expect(page.get("key-display").hidden).toBe(true);
    expect(page.get("connection-setup").hidden).toBe(true);
  });

  it("does not reveal the confirmed key if the signed-in account changes while confirmation is in flight", async () => {
    let resolve!: (response: Response) => void;
    const saved = new Map([["spa_sb_token", token()]]);
    const page = browser("", saved, () => new Promise((done) => { resolve = done; }));
    const pending = page.provisionKey("cs_fixture");
    saved.set("spa_sb_token", token("another-owner"));
    resolve(Response.json({ ok: true, apiKey: { id: "paid-key" }, billing: { sessionId: "cs_fixture" } }));
    expect(await pending).toBe(false);
    expect(page.get("connection-setup").hidden).toBe(true);
    expect(saved.get("spa_key")).toBeUndefined();
  });

  it.each(["canceled", "unpaid", "past_due", undefined])("keeps a historical receipt separate from current inactive or unknown access: %s", async (status) => {
    const page = browser("", new Map([["spa_sb_token", token()]]), async () => Response.json({
      ok: true, apiKey: { id: "paid-key" }, billing: { sessionId: "cs_fixture", status },
    }));
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect(page.saved.get("spa_key")).toBe("id:paid-key");
    expect(page.get("checkout-heading").textContent).toBe("Checkout confirmed");
    expect(page.get("checkout-status").textContent).not.toContain("Continue connecting and publishing");
    expect(page.get("connection-setup").hidden).toBe(true);
    expect(page.calls.map((call) => call.path)).toEqual(["/v1/billing/provision"]);
    await page.connectPlatform("meta");
    expect(page.popups).toEqual([]);
  });

  it.each([true, false])("allows past-due setup only during an unexpired grace period: %s", async (valid) => {
    const graceUntil = new Date(Date.now() + (valid ? 3600000 : -3600000)).toISOString();
    const page = browser("", new Map([["spa_sb_token", token()]]), async (path) => Response.json(String(path) === "/v1/providers"
      ? { providers: [{ id: "meta", readiness: { sellableToday: true } }] }
      : { ok: true, apiKey: { id: "paid-key" }, billing: { sessionId: "cs_fixture", status: "past_due", graceUntil } }));
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect(page.get("connection-setup").hidden).toBe(!valid);
    if (valid) expect(page.get("err3").textContent).toContain(graceUntil);
    else expect(page.get("checkout-status").textContent).toContain("current publishing access is inactive");
  });
});

describe("signed-in paid checkout upgrades the key the customer already uses", () => {
  async function freeKey(
    store: Awaited<ReturnType<typeof fixture>>["store"],
    name: string,
    options: { trial?: boolean; ref?: string; owner?: string } = {},
  ) {
    const now = new Date().toISOString();
    return store.create(name, options.owner ?? "fixture-owner", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: now,
        ...(options.trial ? trialFieldsForNewKey(now) : {}),
      },
      ...(options.ref ? { attribution: { ref: options.ref } } : {}),
    });
  }

  it("uses the single existing Free key in place, keeps no plaintext, and says the same key is now on Builder", async () => {
    const server = await fixture();
    const existing = await freeKey(server.store, "Agent key", { trial: true, ref: "launch-post" });
    await server.store.recordPublishSuccess(existing.id, "bluesky");
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("?plan=builder&promo=RIDEORDIE&ref=g1-402", saved, server.fetchImpl);

    await page.goCheckout();

    expect(page.get("err1").textContent).toBe("");
    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0]).toMatchObject({ apiKeyId: existing.id, userId: "fixture-owner", plan: "builder" });
    expect(await server.store.list("fixture-owner")).toHaveLength(1);
    expect(page.calls.some((call) => call.path.includes(existing.id))).toBe(false);
    expect(page.location.href).toBe("https://checkout.stripe.test/fixture");
    expect(page.location.href).not.toContain(existing.id);
    expect(saved.get("pf_pending_key")).toBeUndefined();
    expect(saved.get("pf_pending_key_existing")).toBe("1");
    expect(saved.get("pf_pending_key_unused")).toBeUndefined();
    expect(saved.get("pf_pending_api_key_id")).toBe(existing.id);
    expect(saved.get("pf_pending_user_id")).toBe("fixture-owner");
    expect(saved.get("pf_pending_checkout_session")).toBe("cs_fixture");
    expect(page.get("checkout-key-picker").hidden).toBe(true);
    expect(page.get("checkout-key-summary").hidden).toBe(false);
    expect(page.get("checkout-key-summary").textContent).toBe(
      `Upgrading your key Agent key (${existing.keyPrefix}…). Its connected accounts stay connected.`,
    );

    expect(await page.provisionKey("cs_fixture")).toBe(true);
    const upgraded = await server.store.getOwnedRecord("fixture-owner", existing.id);
    expect(upgraded?.billing).toMatchObject({ plan: "builder", source: "stripe", checkoutSessionId: "cs_fixture" });
    expect(upgraded?.billing.trialExpiresAt).toBeUndefined();
    expect(page.get("checkout-heading").textContent).toBe("Checkout confirmed");
    expect(page.get("checkout-status").textContent).toBe(
      `Your key Agent key (${existing.keyPrefix}…) is now on Builder. Keep using it — your connected accounts stay connected.`,
    );
    expect(page.get("checkout-status").textContent).not.toMatch(/new key|save your api key/i);
    expect(page.get("key-display").hidden).toBe(true);
    expect(page.get("key-warning").hidden).toBe(true);
    expect(page.get("key-value").textContent).toBe("");
    expect(saved.get("spa_key")).toBe("id:" + existing.id);
    expect(page.get("connection-setup").hidden).toBe(false);
  });

  it.each([
    ["openTrialBannerUpgrade", "g1-trial-banner", "trial_banner_upgrade_clicked"],
    ["openActivationUpgrade", "activation", "activation_upgrade_clicked"],
  ])("opens paid plans from %s and upgrades the selected workspace only after confirmation", async (handler, ref, event) => {
    const dashboard = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
    const start = dashboard.indexOf("function " + handler + "()");
    const end = dashboard.indexOf("\n      }", start);
    const location = { href: "" };
    const record = vi.fn();
    new Function("location", "recordActivationEvent", "activationConnections", "selectedActivationConnections",
      dashboard.slice(start, end + "\n      }".length) + "\n" + handler + "();")(location, record, () => [], () => []);
    expect(record).toHaveBeenCalledWith(event, expect.any(Object));
    const target = new URL(location.href, "https://socialfanout.test");
    expect(target.pathname).toBe("/signup");
    expect(target.searchParams.get("ref")).toBe(ref);

    const server = await fixture();
    const trial = await freeKey(server.store, "Publishing workspace", { trial: true });
    const other = await freeKey(server.store, "Other workspace");
    const saved = new Map([["spa_sb_token", server.validToken], ["spa_key", "id:" + trial.id]]);
    const page = browser(target.search, saved, server.fetchImpl);
    expect(page.body.classList.contains("paid-intent")).toBe(true);
    expect(page.get("signup-subhead").textContent).not.toMatch(/create your account/i);
    expect(page.get("plan-builder").classList.contains("selected")).toBe(true);
    expect(server.checkoutCalls).toHaveLength(0);

    page.selectPlan("pro");
    await page.goCheckout();
    const checked = pickerRadios(page).filter((radio) => (radio as FakeElement & { checked: boolean }).checked);
    expect(checked.map((radio) => radio.value)).toEqual([trial.id]);
    expect(server.checkoutCalls).toHaveLength(0);
    await page.goCheckout();
    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0]).toMatchObject({ apiKeyId: trial.id, plan: "pro" });
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect((await server.store.getOwnedRecord("fixture-owner", trial.id))?.billing?.plan).toBe("pro");
    expect((await server.store.getOwnedRecord("fixture-owner", other.id))?.billing?.plan).toBe("free");
    expect(await server.store.list("fixture-owner")).toHaveLength(2);
  });

  it("shows an accessible picker for several Free keys, preselects the dashboard key, and checks out only the chosen key", async () => {
    const server = await fixture();
    const first = await freeKey(server.store, "Production bot", { trial: true });
    const second = await freeKey(server.store, "Checkout key");
    const third = await freeKey(server.store, "Staging");
    const saved = new Map([["spa_sb_token", server.validToken], ["spa_key", "id:" + third.id]]);
    const page = browser("?plan=builder&promo=RIDEORDIE", saved, server.fetchImpl);

    await page.goCheckout();

    expect(server.checkoutCalls).toHaveLength(0);
    expect(page.location.href).toBe("");
    expect(page.get("checkout-key-picker").hidden).toBe(false);
    expect(page.get("panel2").classList.contains("active")).toBe(false);
    expect(page.get("checkout-button").textContent).toContain("Upgrade selected key");
    const radios = pickerRadios(page);
    expect(radios.map((radio) => radio.value)).toEqual(expect.arrayContaining([first.id, second.id, third.id]));
    expect(radios).toHaveLength(3);
    const checked = radios.filter((radio) => (radio as unknown as { checked?: boolean }).checked);
    expect(checked.map((radio) => radio.value)).toEqual([third.id]);
    expect(checked[0].focused).toBe(true);
    const labels = (page.get("checkout-key-options").children as unknown[]).map(textOf).join("\n");
    expect(labels).toContain("Production bot");
    expect(labels).toContain(first.keyPrefix + "…");
    expect(labels).toMatch(/Created [A-Z][a-z]{2} \d{1,2}, \d{4}/);
    expect(labels).not.toContain(first.id);

    (radios.find((radio) => radio.value === first.id) as unknown as { checked: boolean }).checked = true;
    (radios.find((radio) => radio.value === third.id) as unknown as { checked: boolean }).checked = false;
    await page.goCheckout();

    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0].apiKeyId).toBe(first.id);
    expect(await server.store.list("fixture-owner")).toHaveLength(3);
    expect(saved.get("pf_pending_key_existing")).toBe("1");
    expect(saved.get("pf_pending_key")).toBeUndefined();
    expect(page.location.href).toBe("https://checkout.stripe.test/fixture");
  });

  it("preselects the most recently used Free key when the dashboard has no selection", async () => {
    const server = await fixture();
    const idle = await freeKey(server.store, "Idle");
    const used = await freeKey(server.store, "Publishing");
    await server.store.recordPublishSuccess(used.id, "bluesky");
    const page = browser("?plan=builder", new Map([["spa_sb_token", server.validToken]]), server.fetchImpl);

    await page.goCheckout();

    const checked = pickerRadios(page).filter((radio) => (radio as unknown as { checked?: boolean }).checked);
    expect(checked.map((radio) => radio.value)).toEqual([used.id]);
    expect(idle.id).not.toBe(used.id);
  });

  it("keeps creating a Checkout key when the account has no active Free key", async () => {
    const server = await fixture();
    const revoked = await freeKey(server.store, "Old key");
    await server.store.revoke(revoked.id, "fixture-owner");
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("?plan=builder", saved, server.fetchImpl);

    await page.goCheckout();

    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0].apiKeyId).not.toBe(revoked.id);
    const [created] = await server.store.list("fixture-owner");
    expect(created).toMatchObject({ id: server.checkoutCalls[0].apiKeyId, name: "Checkout key" });
    expect(saved.get("pf_pending_key")).toMatch(/^spk_/);
    expect(saved.get("pf_pending_key_existing")).toBeUndefined();
  });

  it("does not offer another account's Free key", async () => {
    const server = await fixture();
    const foreign = await freeKey(server.store, "Someone else", { owner: "other-owner" });
    const page = browser("?plan=builder", new Map([["spa_sb_token", server.validToken]]), server.fetchImpl);

    await page.goCheckout();

    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0].apiKeyId).not.toBe(foreign.id);
    expect((await server.store.getOwnedRecord("other-owner", foreign.id))?.billing.plan).toBe("free");
  });

  it.each([
    ["active", "You already pay for Builder on key Paid bot"],
    ["past_due", "Your Builder subscription on key Paid bot"],
  ] as const)("stops before Stripe when the account already has a %s paid key, even with a Free key left over", async (status, copy) => {
    const server = await fixture();
    const paid = await server.store.create("Paid bot", "fixture-owner", { billing: {
      plan: "builder", status, source: "stripe", updatedAt: new Date().toISOString(),
      stripeCustomerId: "cus_paid", stripeSubscriptionId: "sub_paid", checkoutSessionId: "cs_paid",
    } });
    await freeKey(server.store, "Leftover Free key");
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("?plan=pro", saved, server.fetchImpl);

    await page.goCheckout();

    expect(server.checkoutCalls).toHaveLength(0);
    expect(page.calls.map((call) => call.path)).toEqual(["/dashboard/api/api-keys"]);
    expect(await server.store.list("fixture-owner")).toHaveLength(2);
    expect(page.location.href).toBe("");
    expect(page.get("panel2").classList.contains("active")).toBe(false);
    expect(page.get("checkout-key-picker").hidden).toBe(true);
    const notice = page.get("checkout-existing-plan");
    expect(notice.hidden).toBe(false);
    const text = textOf(notice);
    expect(text).toContain(copy + ` (${paid.keyPrefix}…)`);
    expect(text).toContain("Manage billing in your dashboard");
    expect(text).toContain("No new checkout was started");
    expect((notice.children as FakeElement[]).some((child) => typeof child === "object" && child.href === "/dashboard")).toBe(true);
    expect(saved.get("pf_pending_key_existing")).toBeUndefined();
    expect(saved.get("pf_pending_api_key_id")).toBeUndefined();
    expect(page.get("checkout-button").disabled).toBe(false);
  });

  it("re-subscribes the same key after its subscription was canceled instead of minting another", async () => {
    const server = await fixture();
    const canceled = await server.store.create("Agent key", "fixture-owner", { billing: {
      plan: "builder", status: "canceled", source: "stripe", updatedAt: new Date().toISOString(),
      stripeCustomerId: "cus_old", stripeSubscriptionId: "sub_old", checkoutSessionId: "cs_old",
    } });
    await server.store.recordPublishSuccess(canceled.id, "bluesky");
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("?plan=builder&promo=RIDEORDIE", saved, server.fetchImpl);

    await page.goCheckout();

    expect(page.get("checkout-existing-plan").hidden).toBe(true);
    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0].apiKeyId).toBe(canceled.id);
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    expect(await server.store.list("fixture-owner")).toHaveLength(1);
    expect((await server.store.getOwnedRecord("fixture-owner", canceled.id))?.billing).toMatchObject({
      plan: "builder", status: "active", source: "stripe",
      checkoutSessionId: "cs_fixture", stripeCustomerId: "cus_fixture", stripeSubscriptionId: "sub_fixture",
    });
    expect(page.get("checkout-status").textContent).toBe(
      `Your key Agent key (${canceled.keyPrefix}…) is now on Builder. Keep using it — your connected accounts stay connected.`,
    );
  });

  it("does not promise connections for an upgraded key with no publishes and says where its secret is", async () => {
    const server = await fixture();
    const unused = await freeKey(server.store, "Checkout key");
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("?plan=builder", saved, server.fetchImpl);

    await page.goCheckout();

    expect(server.checkoutCalls[0].apiKeyId).toBe(unused.id);
    expect(saved.get("pf_pending_key_unused")).toBe("1");
    expect(page.get("checkout-key-summary").textContent).toBe(
      `Upgrading your key Checkout key (${unused.keyPrefix}…). No new key is created.`,
    );
    expect(await page.provisionKey("cs_fixture")).toBe(true);
    const status = page.get("checkout-status").textContent;
    expect(status).toBe(
      `Your key Checkout key (${unused.keyPrefix}…) is now on Builder. This page can't show its secret. Use the copy from your key email, or create a new key in your dashboard — new keys share your paid plan.`,
    );
    expect(page.get("key-display").hidden).toBe(true);
  });

  it("keeps the dashboard's plaintext selection of the upgraded key instead of switching to id selection", async () => {
    const server = await fixture();
    const existing = await freeKey(server.store, "Agent key");
    await server.store.recordPublishSuccess(existing.id, "bluesky");
    const saved = new Map([["spa_sb_token", server.validToken], ["spa_key", existing.key]]);
    const page = browser("?plan=builder", saved, server.fetchImpl);

    await page.goCheckout();
    expect(await page.provisionKey("cs_fixture")).toBe(true);

    expect(saved.get("spa_key")).toBe(existing.key);
    expect(page.get("key-display").hidden).toBe(true);
    expect(page.get("key-value").textContent).toBe("");
    page.selectConfirmedKeyForDashboard();
    expect(saved.get("spa_key")).toBe(existing.key);
    await page.connectPlatform("meta");
    expect(page.calls.at(-1)!.init.headers).toMatchObject({ "x-api-key": existing.key });
    await page.copyKey();
    expect(page.copied).toEqual([]);
  });

  it("drops the first account's picker when a different account signs in", async () => {
    const server = await fixture();
    await freeKey(server.store, "Owner one A");
    await freeKey(server.store, "Owner one B");
    const other = await freeKey(server.store, "Second owner key", { owner: "second-owner" });
    const saved = new Map([["spa_sb_token", server.validToken]]);
    const page = browser("?plan=builder", saved, server.fetchImpl);

    await page.goCheckout();
    expect(page.get("checkout-key-picker").hidden).toBe(false);
    expect(textOf(page.get("checkout-key-options"))).toContain("Owner one");

    saved.set("spa_sb_token", server.secondToken);
    await page.goCheckout();

    expect(page.get("checkout-key-picker").hidden).toBe(true);
    expect(page.get("checkout-key-options").children).toEqual([]);
    expect(server.checkoutCalls).toHaveLength(1);
    expect(server.checkoutCalls[0]).toMatchObject({ apiKeyId: other.id, userId: "second-owner" });
  });

  it("says it is checking keys while the key list loads, and the picker is described for screen readers", async () => {
    const server = await fixture();
    await freeKey(server.store, "Agent key");
    const seen: Array<{ text: string; busy?: string }> = [];
    let page!: ReturnType<typeof browser>;
    page = browser("?plan=builder", new Map([["spa_sb_token", server.validToken]]), (async (path: string, init?: RequestInit) => {
      if (path === "/dashboard/api/api-keys") {
        const button = page.get("checkout-button");
        seen.push({ text: button.textContent, busy: button.attributes["aria-busy"] });
      }
      return server.fetchImpl(path, init);
    }) as typeof fetch);

    await page.goCheckout();

    expect(seen).toEqual([{ text: "Checking your keys…", busy: "true" }]);
    expect(page.get("checkout-button").attributes["aria-busy"]).toBe("false");
    expect(page.get("checkout-button").textContent).toContain("Continue to secure checkout");
    expect(html).toMatch(/<fieldset[^>]*id="checkout-key-picker"[^>]*aria-describedby="checkout-key-help"/);
  });
});


const annualFixture = () => ({ available: true as const, currency: 'usd' as const,
  plans: { builder: { amount: 10001, offerId: 'a'.repeat(64) }, pro: { amount: 20002, offerId: 'b'.repeat(64) } },
  policy: { version: 'synthetic', renewal: 'year' as const, termsPath: '/terms' as const, cancellation: 'Synthetic cancellation terms.', refunds: 'Synthetic refund terms.' },
});
describe('gated annual signup flow', () => {
  it('hides annual when unavailable and never silently substitutes monthly for an annual return', async () => {
    const server = await fixture(); const page = browser('?plan=builder&cadence=year', new Map([['spa_sb_token', server.validToken]]), server.fetchImpl);
    await page.refreshAnnualAvailability();
    expect(page.get('annual-cadence').hidden).toBe(true); expect(page.get('checkout-button').disabled).toBe(true);
    await page.goCheckout(); expect(server.checkoutCalls).toHaveLength(0);
    page.selectCadence('month'); await page.goCheckout(); expect(server.checkoutCalls).toHaveLength(1); expect(server.checkoutCalls[0].cadence).toBeUndefined();
  });
  it('shows exact full approved annual totals and policies, clears promo, submits annual only once', async () => {
    const server = await fixture(); server.billing.getAnnualAvailability = async () => annualFixture();
    const page = browser('?plan=pro&promo=HELLO', new Map([['spa_sb_token', server.validToken]]), server.fetchImpl);
    await page.refreshAnnualAvailability(); expect(page.get('annual-cadence').hidden).toBe(false);
    page.selectCadence('year'); expect(page.get('promo-code').value).toBe('');
    expect(page.get('checkout-button').textContent).toContain('$200.02/year upfront');
    expect(page.get('annual-details').textContent).toContain('Renews yearly at $200.02 USD');
    expect(page.get('annual-policy').textContent).toContain('Synthetic refund terms.');
    await Promise.all([page.goCheckout(), page.goCheckout()]);
    expect(server.checkoutCalls).toHaveLength(1); expect(server.checkoutCalls[0]).toMatchObject({ plan: 'pro', cadence: 'year', annualOfferId: 'b'.repeat(64) });
    expect(server.checkoutCalls[0].promotionCode).toBeUndefined();
  });
  it('preserves yearly cadence through login next and requires a deliberate checkout after return', async () => {
    const server = await fixture(); server.billing.getAnnualAvailability = async () => annualFixture();
    const page = browser('?plan=builder&cadence=year&promo=HELLO', new Map(), server.fetchImpl);
    await page.refreshAnnualAvailability(); page.get('email').value = 'fixture@example.test'; await page.goCheckout();
    const login = new URL(page.location.href, page.location.origin); const next = login.searchParams.get('next')!;
    expect(next).toBe('/signup.html?plan=builder&cadence=year&resumeCheckout=1');
    const resumed = browser(new URL(next, page.location.origin).search, new Map([['spa_sb_token', server.validToken]]), server.fetchImpl);
    await resumed.refreshAnnualAvailability(); expect(server.checkoutCalls).toHaveLength(0);
    expect(resumed.get('checkout-button').textContent).toContain('$100.01/year upfront');
    await resumed.goCheckout(); expect(server.checkoutCalls).toHaveLength(1);
  });
  it('requires review again when price/policy offer changes before checkout', async () => {
    const server = await fixture(); let offer = annualFixture(); server.billing.getAnnualAvailability = async () => offer;
    const page = browser('?plan=builder&cadence=year', new Map([['spa_sb_token', server.validToken]]), server.fetchImpl);
    await page.refreshAnnualAvailability(); offer = { ...offer, plans: { ...offer.plans, builder: { amount: 10002, offerId: 'c'.repeat(64) } } };
    await page.goCheckout(); expect(server.checkoutCalls).toHaveLength(0); expect(page.get('err1').textContent).toContain('changed');
    expect(page.get('checkout-button').textContent).toContain('$100.02/year upfront');
    await page.goCheckout(); expect(server.checkoutCalls).toHaveLength(1);
  });
  it('leaves existing annual/monthly subscribers on Manage billing, never creates duplicate', async () => {
    const server = await fixture(); server.billing.getAnnualAvailability = async () => annualFixture();
    await server.store.create('Paid', 'fixture-owner', { billing: { plan: 'builder', source: 'stripe', status: 'active', stripeSubscriptionId: 'sub_existing' } });
    const page = browser('?plan=pro&cadence=year', new Map([['spa_sb_token', server.validToken]]), server.fetchImpl);
    await page.refreshAnnualAvailability(); await page.goCheckout(); expect(server.checkoutCalls).toHaveLength(0);
    expect(textOf(page.get('checkout-existing-plan'))).toContain('Manage billing');
  });
});


it('a stalled annual availability request unlocks explicit monthly fallback without a checkout', async () => {
  vi.useFakeTimers();
  try {
    const server = await fixture(); server.billing.getAnnualAvailability = async () => annualFixture();
    const page = browser('?plan=builder&cadence=year', new Map([['spa_sb_token', server.validToken]]), server.fetchImpl,
      (fn, delay) => delay === 0 ? 0 : setTimeout(fn, delay));
    await page.refreshAnnualAvailability();
    server.billing.getAnnualAvailability = () => new Promise(() => {});
    const pending = page.goCheckout();
    await vi.advanceTimersByTimeAsync(10001); await pending;
    expect(server.checkoutCalls).toHaveLength(0); expect(page.get('annual-use-monthly').hidden).toBe(false);
    page.selectCadence('month'); expect(page.get('checkout-button').disabled).toBe(false);
    expect(page.get('checkout-button').textContent).toContain('$5.99/month');
  } finally { vi.useRealTimers(); }
});


it("preserves readable price/cadence DOM without inserting HTML", () => {
  const page = browser();
  for (const [id, amount] of [["builder", "$5.99"], ["pro", "$7.99"]]) {
    const children = page.get("price-" + id).children;
    expect(children[0]).toBe(amount);
    expect((children[1] as FakeElement).textContent).toBe("/mo");
  }
});

it("returns existing customers to the selected offer without starting checkout", async () => {
  const server = await fixture();
  server.billing.getAnnualAvailability = async () => annualFixture();
  const undecided = browser();
  expect(undecided.get("account-link").href).toBe("/login.html");
  undecided.selectPlan("pro");
  expect(undecided.get("account-link").href).toContain("plan%3Dpro");
  const page = browser("?plan=builder&promo=sample20", new Map(), server.fetchImpl);
  const next = () => new URL(page.get("account-link").href, "https://socialfanout.test").searchParams.get("next");
  expect(next()).toBe("/signup.html?plan=builder&promo=SAMPLE20&resumeCheckout=1");
  await page.refreshAnnualAvailability();
  page.selectPlan("pro");
  page.selectCadence("year");
  expect(next()).toBe("/signup.html?plan=pro&cadence=year&resumeCheckout=1");
  expect(server.checkoutCalls).toHaveLength(0);
  const signedIn = browser("?plan=pro", new Map([["spa_sb_token", server.validToken]]), server.fetchImpl);
  expect(signedIn.get("account-link").href).toBe("/dashboard");
});
