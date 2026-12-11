import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { CheckoutBindingConflictError, createMemoryApiKeyStore, type ApiKeyBillingStatus, type ApiKeyBillingUpdate, type StripeCheckoutFulfillment } from "../src/lib/api-key-store.js";
import { createMemoryBillingEventStore } from "../src/lib/billing-event-store.js";
import { createStripeBillingClient } from "../src/lib/billing.js";
import { CHECKOUT_BINDING_CONFLICT_RAISES, createSupabaseApiKeyStore } from "../src/lib/supabase-api-key-store.js";
import { createTestAdapter } from "./helpers.js";

const secret = "whsec_offline_lifecycle_fixture";
const customer = "cus_fixture";
const subscription = "sub_fixture";
const DAY_SECONDS = 24 * 60 * 60;

function harness() {
  const store = createMemoryApiKeyStore();
  const events = createMemoryBillingEventStore();
  const state = { current: { id: subscription, customer, status: "active" } as Record<string, unknown> };
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.stripe.com");
    expect(url.pathname).toMatch(/^\/v1\/subscriptions\/sub_/);
    expect(url.searchParams.get("expand[]")).toBe("latest_invoice");
    expect(init?.method ?? "GET").toBe("GET");
    return Response.json(state.current);
  });
  const client = createStripeBillingClient({ stripeWebhookSecret: secret, stripeSecretKey: "sk_test_offline_fixture", stripeProPriceId: "price_pro" }, fetchImpl);
  const app = createApp({ apiKeys: [], adapter: createTestAdapter(), apiKeyStore: store,
    billingEventStore: events,
    billingClient: client,
  });
  async function key(id = subscription) {
    return store.create("Synthetic lifecycle key", "fixture_owner", { billing: {
      plan: "builder", status: "active", source: "stripe", stripeCustomerId: customer, stripeSubscriptionId: id,
    } });
  }
  async function event(type: string, object: Record<string, unknown>, created = 2000, id = `evt_${Math.random().toString(36).slice(2)}`) {
    const body = JSON.stringify({ id, type, created, data: { object } });
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
    return request(app).post("/v1/billing/webhook").set("stripe-signature", `t=${t},v1=${sig}`).set("content-type", "application/json").send(body);
  }
  return { store, events, state, fetchImpl, key, event, client };
}

// Canceled billing never grants paid access. The key itself stays on Free, so
// an in-place upgrade never strands its connections, but Free pauses
// publishing until a new plan.
async function expectFreeLimitsOnly(store: ReturnType<typeof createMemoryApiKeyStore>, id: string) {
  expect(await store.checkPublishAttempt(id, "threads")).toMatchObject({
    ok: false,
    status: 402,
    code: "plan_limit_exceeded",
    message: "Your subscription has ended. Choose a plan to keep publishing.",
    entitlements: { plan: "free", monthlyPublishLimit: 0, platformTypeLimit: 0, engagement: false },
  });
}

describe("Stripe lifecycle reconciliation from current subscription state", () => {
  it.each([false,true])("settles once across completed/async success ordering (async first=%s)", async asyncFirst => {
    const h=harness(),key=await h.store.create("Async", "fixture_owner", {billing:{plan:"free"}});
    const obj={id:"cs_order",status:"complete",payment_status:"paid",customer,subscription,metadata:{product:"social_publisher_api",fulfillment_version:"owned_key_v1",api_key_id:key.id,user_id:"fixture_owner",plan:"builder"}};
    const types=asyncFirst?["checkout.session.async_payment_succeeded","checkout.session.completed"]:["checkout.session.completed","checkout.session.async_payment_succeeded"];
    let total=0;for(const [i,type] of types.entries()){const r=await h.event(type,{...obj,payment_status:type==="checkout.session.completed"?"unpaid":"paid"},2000,`evt_order_${i}`);expect(r.status).toBe(200);total+=r.body.affectedApiKeys;}
    expect(total).toBe(1);expect((await h.event(types[0]!,{...obj,payment_status:types[0]==="checkout.session.completed"?"unpaid":"paid"},2000,"evt_order_0")).body.duplicate).toBe(true);
    expect((await h.store.lookup(key.key))?.billing.checkoutSessionId).toBe("cs_order");
  });
  it("acknowledges pending completion, then grants only on paid async success",async()=>{
    const h=harness(),key=await h.store.create("Pending", "fixture_owner", {billing:{plan:"free"}});
    const obj={id:"cs_pending",status:"complete",payment_status:"unpaid",customer,subscription,metadata:{product:"social_publisher_api",fulfillment_version:"owned_key_v1",api_key_id:key.id,user_id:"fixture_owner",plan:"builder"}};
    const pending=await h.event("checkout.session.completed",obj);expect(pending.status).toBe(200);expect(pending.body).toMatchObject({affectedApiKeys:0,ignored:"payment_pending"});expect(h.fetchImpl).not.toHaveBeenCalled();expect((await h.store.lookup(key.key))?.billing.plan).toBe("free");
    expect((await h.event("checkout.session.async_payment_failed",obj)).body.affectedApiKeys).toBe(0);
    expect((await h.event("checkout.session.async_payment_succeeded",{...obj,payment_status:"paid"})).body.affectedApiKeys).toBe(1);
  });
  it.each(["unpaid","no_payment_required"])("rejects async success without paid state: %s",async payment_status=>{
    const h=harness(),key=await h.store.create("Unpaid", "fixture_owner", {billing:{plan:"free"}});
    const r=await h.event("checkout.session.async_payment_succeeded",{id:"cs_unpaid",status:"complete",payment_status,customer,subscription,metadata:{product:"social_publisher_api",fulfillment_version:"owned_key_v1",api_key_id:key.id,user_id:"fixture_owner",plan:"builder"}});
    expect(r.status).toBe(500);expect((await h.store.lookup(key.key))?.billing.plan).toBe("free");expect(h.fetchImpl).not.toHaveBeenCalled();
  });
  it("keeps canceled access canceled after delayed async payment",async()=>{
    const h=harness(),key=await h.store.create("Canceled", "fixture_owner", {billing:{plan:"free"}});h.state.current.status="canceled";
    const r=await h.event("checkout.session.async_payment_succeeded",{id:"cs_canceled",status:"complete",payment_status:"paid",customer,subscription,metadata:{product:"social_publisher_api",fulfillment_version:"owned_key_v1",api_key_id:key.id,user_id:"fixture_owner",plan:"builder"}});
    expect(r.status).toBe(200);await expectFreeLimitsOnly(h.store,key.id);
  });
  it.each(["wrong_owner","revoked"])("rejects async checkout binding for %s",async mode=>{
    const h=harness(),key=await h.store.create("Bound", "fixture_owner", {billing:{plan:"free"}});if(mode==="revoked")await h.store.revoke(key.id,"fixture_owner");
    const r=await h.event("checkout.session.async_payment_succeeded",{id:"cs_bad_binding",status:"complete",payment_status:"paid",customer,subscription,metadata:{product:"social_publisher_api",fulfillment_version:"owned_key_v1",api_key_id:key.id,user_id:mode==="wrong_owner"?"attacker":"fixture_owner",plan:"pro"}});
    expect(r.status).toBe(500);expect((await h.store.getOwnedRecord("fixture_owner",key.id))?.billing.plan??"free").toBe("free");
  });
  it("uses current configured price mapping rather than stale checkout plan metadata",async()=>{
    const h=harness(),key=await h.store.create("Price", "fixture_owner", {billing:{plan:"free"}});h.state.current.items={data:[{price:{id:"price_pro"}}]};
    const r=await h.event("checkout.session.async_payment_succeeded",{id:"cs_price",status:"complete",payment_status:"paid",amount_total:899,currency:"usd",customer,subscription,metadata:{product:"social_publisher_api",fulfillment_version:"owned_key_v1",api_key_id:key.id,user_id:"fixture_owner",plan:"builder"}});
    expect(r.status).toBe(200);expect((await h.store.lookup(key.key))?.billing.plan).toBe("pro");
  });

  it("fulfills a confirmed asynchronous Checkout payment without a browser return", async () => {
    const h = harness();
    const key = await h.store.create("Async checkout", "fixture_owner", { billing: { plan: "free" } });
    h.state.current.items = { data: [{ price: { id: "price_pro" } }] };
    const response = await h.event("checkout.session.async_payment_succeeded", {
      id: "cs_async", status: "complete", payment_status: "paid", customer, subscription,
      metadata: { product: "social_publisher_api", fulfillment_version: "owned_key_v1", api_key_id: key.id, user_id: "fixture_owner", plan: "pro" },
    });
    expect(response.status).toBe(200);
    expect(response.body.affectedApiKeys).toBe(1);
    expect((await h.store.lookup(key.key))?.billing).toMatchObject({ plan: "pro", status: "active", checkoutSessionId: "cs_async" });
  });

  it("keeps a canceled key on Free, with publishing paused, after an older paid invoice arrives with a distinct event id", async () => {
    const h = harness();
    const key = await h.key();
    h.state.current.status = "canceled";
    expect((await h.event("customer.subscription.deleted", { id: subscription, customer, status: "canceled" }, 2000)).status).toBe(200);
    await expectFreeLimitsOnly(h.store, key.id);
    expect((await h.event("invoice.payment_succeeded", { id: "in_old", subscription, customer, paid: true }, 1000)).status).toBe(200);
    expect((await h.store.lookup(key.key))?.billing.status).toBe("canceled");
    await expectFreeLimitsOnly(h.store, key.id);
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not cancel or rebind another subscription sharing the customer", async () => {
    const h = harness();
    await h.key();
    const other = await h.key("sub_replacement");
    h.state.current.status = "canceled";
    const response = await h.event("customer.subscription.deleted", { id: subscription, customer, status: "canceled" });
    expect(response.body.affectedApiKeys).toBe(1);
    expect((await h.store.lookup(other.key))?.billing).toMatchObject({ status: "active", stripeSubscriptionId: "sub_replacement" });
  });

  it("ignores a former subscription when only the replacement is bound", async () => {
    const h = harness();
    const other = await h.key("sub_replacement");
    const response = await h.event("customer.subscription.deleted", { id: subscription, customer });
    expect(response.body.affectedApiKeys).toBe(0);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect((await h.store.lookup(other.key))?.billing.status).toBe("active");
  });

  it("uses current recovery and current price instead of an old payment-failure payload", async () => {
    const h = harness();
    const key = await h.key();
    h.state.current.items = { data: [{ price: { id: "price_pro" } }] };
    expect((await h.event("invoice.payment_failed", { id: "in_old", subscription, customer, metadata: { plan: "builder" } }, 1000)).status).toBe(200);
    expect((await h.store.lookup(key.key))?.billing).toMatchObject({ status: "active", plan: "pro" });
    expect((await h.store.lookup(key.key))?.billing.graceUntil).toBeUndefined();
  });

  it("accepts Basil parent subscription references and invoice.paid", async () => {
    const h = harness();
    const key = await h.key();
    h.state.current.status = "canceled";
    const response = await h.event("invoice.paid", { id: "in_parent", customer, parent: { type: "subscription_details", subscription_details: { subscription } } });
    expect(response.body.affectedApiKeys).toBe(1);
    expect((await h.store.lookup(key.key))?.billing.status).toBe("canceled");
  });

  it("does not apply a one-off invoice or another customer's reference", async () => {
    const h = harness();
    const key = await h.key();
    expect((await h.event("invoice.payment_failed", { id: "in_one_off", customer })).body.affectedApiKeys).toBe(0);
    expect((await h.event("invoice.payment_failed", { id: "in_wrong_customer", subscription, customer: "cus_other" })).body.affectedApiKeys).toBe(0);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect((await h.store.lookup(key.key))?.billing.status).toBe("active");
  });

  it("anchors the seven-day grace to the current invoice so delivery retries cannot extend it", async () => {
    const h = harness();
    const key = await h.key();
    const due = Math.floor(Date.now() / 1000) - 8 * DAY_SECONDS;
    h.state.current = { id: subscription, customer, status: "past_due", latest_invoice: { id: "in_due", created: due - DAY_SECONDS, due_date: due } };
    await h.event("invoice.payment_failed", { id: "in_due", subscription, customer }, due);
    const first = (await h.store.lookup(key.key))?.billing.graceUntil;
    await h.event("invoice.payment_failed", { id: "in_due", subscription, customer }, Math.floor(Date.now() / 1000));
    expect(first).toBe(new Date((due + 7 * DAY_SECONDS) * 1000).toISOString());
    expect((await h.store.lookup(key.key))?.billing.graceUntil).toBe(first);
    expect((await h.store.checkPublishAttempt(key.id, "threads")).ok).toBe(false);
  });

  it("allows the unexpired grace and clears it once Stripe reports recovery", async () => {
    const h = harness();
    const key = await h.key();
    const created = Math.floor(Date.now() / 1000) - DAY_SECONDS;
    h.state.current = { id: subscription, customer, status: "past_due", latest_invoice: { id: "in_due", created } };
    await h.event("invoice.payment_failed", { id: "in_due", subscription, customer });
    expect((await h.store.checkPublishAttempt(key.id, "threads")).ok).toBe(true);
    h.state.current.status = "active";
    await h.event("invoice.payment_succeeded", { id: "in_due", subscription, customer });
    expect((await h.store.lookup(key.key))?.billing.graceUntil).toBeUndefined();
  });

  it("leaves lookup failures retryable and does not grant access from the signed invoice", async () => {
    const h = harness();
    const key = await h.key();
    await h.store.updateBillingForStripeReference({ stripeSubscriptionId: subscription }, { status: "canceled" });
    h.fetchImpl.mockRejectedValueOnce(new Error("Synthetic Stripe outage"));
    const response = await h.event("invoice.payment_succeeded", { id: "in_failure", subscription, customer }, 2000, "evt_retry");
    expect(response.status).toBe(500);
    expect((await h.events.list())[0].status).toBe("failed");
    await expectFreeLimitsOnly(h.store, key.id);
    h.state.current.status = "canceled";
    expect((await h.event("invoice.payment_succeeded", { id: "in_failure", subscription, customer }, 2000, "evt_retry")).status).toBe(200);
    await expectFreeLimitsOnly(h.store, key.id);
  });

  it.each([{ id: "sub_wrong", customer }, { id: subscription, customer: "cus_wrong" }, { id: subscription, customer, status: "unknown" }])("rejects inconsistent current Stripe state %j", async (patch) => {
    const h = harness();
    const key = await h.key();
    Object.assign(h.state.current, patch);
    expect((await h.event("customer.subscription.updated", { id: subscription, customer })).status).toBe(500);
    expect((await h.store.lookup(key.key))?.billing.status).toBe("active");
  });

  it("reconciles a late paid checkout before acknowledging its valid receipt", async () => {
    const h = harness();
    const key = await h.store.create("New checkout", "fixture_owner", { billing: { plan: "free" } });
    h.state.current.status = "canceled";
    const response = await h.event("checkout.session.completed", {
      id: "cs_late", status: "complete", payment_status: "paid", customer, subscription,
      metadata: { product: "social_publisher_api", fulfillment_version: "owned_key_v1", api_key_id: key.id, user_id: "fixture_owner", plan: "builder" },
    });
    expect(response.status).toBe(200);
    expect((await h.store.lookup(key.key))?.billing).toMatchObject({ plan: "builder", status: "canceled", checkoutSessionId: "cs_late" });
    await expectFreeLimitsOnly(h.store, key.id);
  });

  it("makes no initial paid grant when current lookup fails before a delayed checkout", async () => {
    const h = harness();
    const key = await h.store.create("New checkout", "fixture_owner", { billing: { plan: "free" } });
    const fulfill = vi.spyOn(h.store, "fulfillStripeCheckout");
    h.fetchImpl.mockRejectedValueOnce(new Error("Synthetic current-state outage"));
    const response = await h.event("checkout.session.completed", {
      id: "cs_outage", status: "complete", payment_status: "paid", customer, subscription,
      metadata: { product: "social_publisher_api", fulfillment_version: "owned_key_v1", api_key_id: key.id, user_id: "fixture_owner", plan: "builder" },
    });
    expect(response.status).toBe(500);
    expect(fulfill).not.toHaveBeenCalled();
    expect((await h.store.lookup(key.key))?.billing).toMatchObject({ plan: "free", source: "dashboard" });
    expect((await h.store.lookup(key.key))?.billing.checkoutSessionId).toBeUndefined();
  });

  it("retains the verified canceled state when post-fulfillment reconciliation fails", async () => {
    const h = harness();
    const key = await h.store.create("New checkout", "fixture_owner", { billing: { plan: "free" } });
    h.fetchImpl.mockResolvedValueOnce(Response.json({ id: subscription, customer, status: "canceled" })).mockRejectedValueOnce(new Error("Synthetic second lookup outage"));
    const response = await h.event("checkout.session.completed", {
      id: "cs_canceled_outage", status: "complete", payment_status: "paid", customer, subscription,
      metadata: { product: "social_publisher_api", fulfillment_version: "owned_key_v1", api_key_id: key.id, user_id: "fixture_owner", plan: "builder" },
    });
    expect(response.status).toBe(500);
    expect((await h.store.lookup(key.key))?.billing).toMatchObject({ plan: "builder", status: "canceled" });
    await expectFreeLimitsOnly(h.store, key.id);
  });

  it("keeps a duplicate checkout receipt separate from later current plan and cancellation", async () => {
    const h = harness();
    const key = await h.store.create("New checkout", "fixture_owner", { billing: { plan: "free" } });
    h.state.current.items = { data: [{ price: { id: "price_pro" } }] };
    const object = { id: "cs_plan_change", status: "complete", payment_status: "paid", customer, subscription,
      metadata: { product: "social_publisher_api", fulfillment_version: "owned_key_v1", api_key_id: key.id, user_id: "fixture_owner", plan: "builder" } };
    expect((await h.event("checkout.session.completed", object, 1000, "evt_paid_plan")).status).toBe(200);
    h.state.current.status = "canceled";
    await h.event("customer.subscription.deleted", { id: subscription, customer }, 2000);
    // Call the store directly with the exact old verified receipt to exercise
    // receipt replay after a current-plan change independently of event dedupe.
    const result = await h.store.fulfillStripeCheckout({ apiKeyId: key.id, userId: "fixture_owner", checkoutSessionId: "cs_plan_change", plan: "builder", stripeCustomerId: customer, stripeSubscriptionId: subscription, currentBilling: { status: "active", plan: "builder" }, paidReceipt: { stripeEventId: "evt_paid_plan", paidAt: new Date(1000 * 1000).toISOString() } });
    expect(result.status).toBe("already_fulfilled");
    expect(result.record.billing).toMatchObject({ plan: "pro", status: "canceled" });
  });

  it("returns the persisted current plan/status on an authenticated delayed checkout return", async () => {
    const h = harness();
    const key = await h.store.create("Checkout return", "fixture_owner", { billing: { plan: "free" } });
    h.state.current = { id: subscription, customer, status: "canceled", items: { data: [{ price: { id: "price_pro" } }] } };
    vi.spyOn(h.client, "retrieveCheckoutSession").mockResolvedValue({ id: "cs_return", status: "complete", paymentStatus: "paid", customerId: customer, subscriptionId: subscription, userId: "fixture_owner", apiKeyId: key.id, plan: "builder" });
    const app = createApp({ apiKeys: [], adapter: createTestAdapter(), apiKeyStore: h.store, billingClient: h.client, publicConfig: { supabaseUrl: "https://offline.supabase.invalid" }, supabaseServiceRoleKey: "offline_fixture_only" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "fixture_owner" })));
    try {
      const response = await request(app).post("/v1/billing/provision").set("authorization", "Bearer eyJ.offline-fixture").send({ sessionId: "cs_return" });
      expect(response.status).toBe(201);
      expect(response.body.billing).toMatchObject({ plan: "pro", status: "canceled" });
      await expectFreeLimitsOnly(h.store, key.id);
    } finally { vi.unstubAllGlobals(); }
  });
});

// Mirrors the rebind rules of 20260925010000_rebind_canceled_checkout_key.sql
// (tests/billing-fulfillment-postgres.test.ts runs the same cases on Postgres).
describe("canceled-key rebinding in the local store", () => {
  const owner = "fixture_owner";
  async function rebindHarness() {
    const store = createMemoryApiKeyStore();
    const key = await store.create("Rebind key", owner, { billing: {
      plan: "free", status: "active", source: "dashboard", updatedAt: "2026-09-01T00:00:00.000Z",
    } });
    const checkout = (n: string, status: ApiKeyBillingStatus, paidAt: string | null) => ({
      apiKeyId: key.id, userId: owner, checkoutSessionId: `cs_${n}`, plan: "builder" as const,
      stripeCustomerId: `cus_${n}`, stripeSubscriptionId: `sub_${n}`,
      currentBilling: { status, plan: "builder" as const },
      ...(paidAt ? { paidReceipt: { stripeEventId: `evt_${n}`, paidAt } } : {}),
    });
    const cancel = (n: string, at: string) => store.updateBillingForStripeReference(
      { stripeSubscriptionId: `sub_${n}`, stripeCustomerId: `cus_${n}` }, { status: "canceled", updatedAt: at },
    );
    const billing = async () => (await store.getOwnedRecord(owner, key.id))!.billing;
    return { store, checkout, cancel, billing };
  }

  it("never rebinds a canceled key back to an older session whose subscription also ended", async () => {
    const h = await rebindHarness();
    expect((await h.store.fulfillStripeCheckout(h.checkout("a", "active", "2026-09-02T00:00:00.000Z"))).status).toBe("fulfilled");
    expect(await h.cancel("a", "2026-09-03T00:00:00.000Z")).toBe(1);
    expect((await h.store.fulfillStripeCheckout(h.checkout("b", "active", "2026-09-04T00:00:00.000Z"))).status).toBe("fulfilled");
    expect(await h.cancel("b", "2026-09-05T00:00:00.000Z")).toBe(1);
    const rebound = await h.billing();
    expect(rebound).toMatchObject({ status: "canceled", checkoutSessionId: "cs_b", stripeCustomerId: "cus_b", stripeSubscriptionId: "sub_b" });
    // Signed and browser replays of A, and even a later session whose
    // subscription is already canceled, have nothing live to bind.
    for (const replay of [
      h.checkout("a", "canceled", "2026-09-02T00:00:00.000Z"),
      h.checkout("a", "canceled", null),
      h.checkout("c", "canceled", "2026-09-06T00:00:00.000Z"),
    ]) {
      const result = await h.store.fulfillStripeCheckout(replay);
      expect(result.status).toBe("already_fulfilled");
      expect(result.record.billing).toEqual(rebound);
      expect(await h.billing()).toEqual(rebound);
    }
  });

  it("refuses a signed payment older than the key's billing and rebinds a newer one", async () => {
    const h = await rebindHarness();
    await h.store.fulfillStripeCheckout(h.checkout("a", "active", "2026-09-02T00:00:00.000Z"));
    await h.cancel("a", "2026-09-10T00:00:00.000Z");
    const prior = await h.billing();
    await expect(h.store.fulfillStripeCheckout(h.checkout("older", "active", "2026-09-09T00:00:00.000Z")))
      .rejects.toThrow("already bound to newer paid billing");
    expect(await h.billing()).toEqual(prior);
    expect((await h.store.fulfillStripeCheckout(h.checkout("newer", "active", "2026-09-11T00:00:00.000Z"))).status).toBe("fulfilled");
    expect(await h.billing()).toMatchObject({ status: "active", checkoutSessionId: "cs_newer", stripeSubscriptionId: "sub_newer" });
  });

  it("never rebinds without verified current Stripe billing, like the legacy RPC", async () => {
    const h = await rebindHarness();
    await h.store.fulfillStripeCheckout(h.checkout("a", "active", "2026-09-02T00:00:00.000Z"));
    await h.cancel("a", "2026-09-03T00:00:00.000Z");
    const prior = await h.billing();
    const { currentBilling: _unverified, ...legacy } = h.checkout("legacy", "active", null);
    await expect(h.store.fulfillStripeCheckout(legacy)).rejects.toThrow("already bound to a different paid session");
    expect(await h.billing()).toEqual(prior);
  });
});

function restHarness() {
  let row = {
    id: "key_fixture", user_id: "owner_fixture", revoked_at: null as string | null,
    billing: { plan: "builder", status: "active", source: "stripe", stripeSubscriptionId: subscription, stripeCustomerId: customer, updatedAt: "2026-01-01T00:00:00Z" } as Record<string, unknown>,
  };
  const patches: URL[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === "GET") return Response.json(row.revoked_at ? [] : [row]);
    expect(init?.method).toBe("PATCH");
    expect(new Headers(init?.headers).get("prefer")).toBe("return=representation");
    patches.push(url);
    const prior = JSON.parse(url.searchParams.get("billing")!.slice(3));
    if (row.revoked_at || url.searchParams.get("user_id") !== `eq.${row.user_id}` || !isDeepStrictEqual(prior, row.billing)) return Response.json([]);
    row = { ...row, ...JSON.parse(String(init?.body)) };
    return Response.json([row]);
  });
  const store = () => createSupabaseApiKeyStore({ url: "https://offline.supabase.invalid", serviceRoleKey: "offline_fixture_only", fetchImpl });
  return { store, row: () => row, patches, fetchImpl };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("production billing compare-and-swap contract", () => {
  const ref = { stripeSubscriptionId: subscription, stripeCustomerId: customer };

  it("sends current access and the historical paid receipt to the atomic current-state RPC", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        calls.push({ url: String(input), body: JSON.parse(String(init.body)) });
        return Response.json([{ status: "fulfilled", api_key_id: "key_fixture" }]);
      }
      return Response.json([{ id: "key_fixture", user_id: "owner_fixture", name: "Fixture", key_prefix: "spk_fixture", key_hash: "fixture", key_fingerprint: "fixture", revoked_at: null, created_at: "2026-01-01T00:00:00Z", billing: { plan: "pro", status: "canceled", source: "stripe", stripeSubscriptionId: subscription, stripeCustomerId: customer, checkoutSessionId: "cs_fixture", updatedAt: "2026-01-01T00:00:00Z" } }]);
    });
    const store = createSupabaseApiKeyStore({ url: "https://offline.supabase.invalid", serviceRoleKey: "offline_fixture_only", fetchImpl });
    const result = await store.fulfillStripeCheckout({ apiKeyId: "key_fixture", userId: "owner_fixture", checkoutSessionId: "cs_fixture", plan: "builder", stripeCustomerId: customer, stripeSubscriptionId: subscription, currentBilling: { status: "canceled", plan: "pro" }, paidReceipt: { stripeEventId: "evt_fixture", paidAt: "2026-01-01T00:00:00Z" } });
    expect(calls[0].url).toBe("https://offline.supabase.invalid/rest/v1/rpc/fulfill_social_fanout_checkout_current");
    expect(calls[0].body).toMatchObject({ p_plan: "builder", p_current_status: "canceled", p_current_plan: "pro", p_grace_until: null, p_stripe_event_id: "evt_fixture", p_paid_at: "2026-01-01T00:00:00Z" });
    expect(result.record.billing).toMatchObject({ plan: "pro", status: "canceled" });
  });

  it("rereads Stripe when an older in-flight snapshot loses to a newer cancellation in another worker", async () => {
    const h = restHarness();
    const ready = deferred();
    const release = deferred();
    let reads = 0;
    const stale = h.store().updateBillingForStripeReference(ref, async () => {
      reads += 1;
      if (reads === 1) { ready.resolve(); await release.promise; return { status: "active" }; }
      return { status: "canceled" };
    });
    await ready.promise;
    await h.store().updateBillingForStripeReference(ref, async () => ({ status: "canceled" }));
    release.resolve();
    await expect(stale).resolves.toBe(1);
    expect(reads).toBe(2);
    expect(h.row().billing.status).toBe("canceled");
    expect(h.patches).toHaveLength(3);
    expect(h.row().billing.stripeReconciliationVersion).toEqual(expect.any(String));
  });

  it("does not rebind a key transferred to a replacement subscription during lookup", async () => {
    const h = restHarness();
    let reads = 0;
    expect(await h.store().updateBillingForStripeReference(ref, async () => {
      reads += 1;
      h.row().billing = { ...h.row().billing, stripeSubscriptionId: "sub_replacement" };
      return { status: "canceled" };
    })).toBe(0);
    expect(reads).toBe(1);
    expect(h.row().billing).toMatchObject({ status: "active", stripeSubscriptionId: "sub_replacement" });
  });

  it("does not write a revoked key or a key whose owner changed during lookup", async () => {
    for (const change of ["revoked", "owner"]) {
      const h = restHarness();
      let reads = 0;
      const result = h.store().updateBillingForStripeReference(ref, async () => {
        reads += 1;
        if (change === "revoked") h.row().revoked_at = new Date().toISOString();
        else h.row().user_id = `owner_changed_${reads}`;
        return { status: "canceled" };
      });
      if (change === "revoked") await expect(result).resolves.toBe(0);
      else await expect(result).rejects.toThrow("conflicted");
      expect(h.row().billing.status).toBe("active");
    }
  });

  it("rejects a resolver attempting to replace the selected subscription", async () => {
    const h = restHarness();
    await expect(h.store().updateBillingForStripeReference(ref, async () => ({ stripeSubscriptionId: "sub_wrong" }))).rejects.toThrow("cannot replace");
    expect(h.patches).toHaveLength(0);
  });

  it("retries a conflicting same-value update because each successful reconciliation has a new version", async () => {
    const h = restHarness();
    const same: ApiKeyBillingUpdate = { status: "active", updatedAt: "2026-01-01T00:00:00Z" };
    await h.store().updateBillingForStripeReference(ref, same);
    const version = h.row().billing.stripeReconciliationVersion;
    await h.store().updateBillingForStripeReference(ref, same);
    expect(h.row().billing.stripeReconciliationVersion).not.toBe(version);
  });
});

// PostgREST answers a plpgsql `raise exception` (SQLSTATE P0001) with HTTP 400
// and this body. tests/billing-fulfillment-postgres.test.ts checks the real
// SQL raises produce exactly these codes and messages.
describe("Supabase checkout binding refusals", () => {
  const current: StripeCheckoutFulfillment = {
    apiKeyId: "key_fixture", userId: "owner_fixture", checkoutSessionId: "cs_old", plan: "builder",
    stripeCustomerId: "cus_old", stripeSubscriptionId: "sub_old",
    currentBilling: { status: "canceled", plan: "builder" },
    paidReceipt: { stripeEventId: "evt_old", paidAt: "2026-09-02T00:00:00Z" },
  };
  const { currentBilling: _legacyHasNoCurrentBilling, ...legacy } = current;
  function rpcFailure(status: number, body: string) {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    });
    const store = createSupabaseApiKeyStore({ url: "https://offline.supabase.invalid", serviceRoleKey: "offline_fixture_only", fetchImpl });
    return { store, calls };
  }
  const raise = (message: string, code = "P0001") => JSON.stringify({ code, details: null, hint: null, message });
  async function failure(promise: Promise<unknown>): Promise<Error> {
    const error = await promise.then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }

  it.each([
    ["current", current, "Checkout API key is already bound to different paid billing", "bound_to_other_session"],
    ["current", current, "Checkout API key is already bound to newer paid billing", "bound_to_newer_billing"],
    ["with_paid_receipt", legacy, "Checkout API key is already bound to a different paid session", "bound_to_other_session"],
  ] as const)("types the %s RPC raise %j", async (rpc, fulfillment, message, reason) => {
    const body = raise(message);
    const h = rpcFailure(400, body);
    const error = await failure(h.store.fulfillStripeCheckout(fulfillment));
    expect(error).toBeInstanceOf(CheckoutBindingConflictError);
    expect((error as CheckoutBindingConflictError).reason).toBe(reason);
    // Logs and failed webhook rows keep the exact previous message.
    expect(error.message).toBe(`Supabase POST rpc/fulfill_social_fanout_checkout_${rpc} failed: 400: ${body}`);
    expect(h.calls).toEqual([`POST /rest/v1/rpc/fulfill_social_fanout_checkout_${rpc}`]);
  });

  it("maps exactly the three known raises", () => {
    expect([...CHECKOUT_BINDING_CONFLICT_RAISES.keys()].sort()).toEqual([
      "Checkout API key is already bound to a different paid session",
      "Checkout API key is already bound to different paid billing",
      "Checkout API key is already bound to newer paid billing",
    ]);
  });

  it.each([
    ["another raise", 400, raise("Paid entitlement receipt conflicts with an existing receipt")],
    ["the identity raise", 400, raise("Checkout API key billing identity does not match")],
    ["a near-miss message", 400, raise("Checkout API key is already bound to different paid billing.")],
    ["a non-raise SQLSTATE", 400, raise("Checkout API key is already bound to different paid billing", "XX000")],
    ["a non-400 status", 409, raise("Checkout API key is already bound to different paid billing")],
    ["a lock timeout", 500, raise("canceling statement due to lock timeout", "55P03")],
    ["an unparseable body", 502, "<html>Bad gateway</html>"],
    ["a prototype key", 400, raise("constructor")],
  ])("passes %s through untyped", async (_name, status, body) => {
    const error = await failure(rpcFailure(status, body).store.fulfillStripeCheckout(current));
    expect(error).not.toBeInstanceOf(CheckoutBindingConflictError);
    expect(error.message).toBe(`Supabase POST rpc/fulfill_social_fanout_checkout_current failed: ${status}: ${body}`);
  });

  it("passes a network failure through unchanged", async () => {
    const offline = new TypeError("fetch failed");
    const store = createSupabaseApiKeyStore({ url: "https://offline.supabase.invalid", serviceRoleKey: "offline_fixture_only", fetchImpl: vi.fn(async () => { throw offline; }) });
    await expect(store.fulfillStripeCheckout(current)).rejects.toBe(offline);
  });
});
