import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import {
  createStripeBillingClient,
  type BillingClient,
} from "../src/lib/billing.js";
import {
  createMemoryXUsageStore,
  X_LINK_PACK_CREDITS,
} from "../src/lib/x-usage-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { runScheduledPublishTick } from "../src/lib/scheduled-publish.js";
import { createTestAdapter } from "./helpers.js";

// A plan that can publish: these tests are about X credits, not plan limits.
const BUILDER_BILLING = {
  plan: "builder",
  status: "active",
  source: "stripe",
} as const;

describe("X provider-cost allowance", () => {
  it("includes text-only X posts and requires credits for linked X posts", async () => {
    const store = createMemoryXUsageStore(
      () => new Date("2026-07-27T12:00:00.000Z"),
    );

    await expect(store.check("key_1", "No link here")).resolves.toMatchObject({
      ok: true,
      kind: "text",
    });
    await expect(
      store.check("key_1", "Read https://example.com"),
    ).resolves.toMatchObject({
      ok: false,
      code: "x_link_credits_required",
    });
    await expect(
      store.check("key_1", "See socialfanout.com for details"),
    ).resolves.toMatchObject({
      ok: false,
      code: "x_link_credits_required",
    });
  });

  it("does not double-consume one reservation and restores failed publishes", async () => {
    const store = createMemoryXUsageStore();
    await store.grantLinkPack({
      apiKeyId: "key_1",
      checkoutSessionId: "cs_1",
      stripeEventId: "evt_1",
      credits: 10,
    });
    const input = {
      apiKeyId: "key_1",
      reservationId: "job_1",
      text: "Read https://example.com",
    };

    await expect(store.reserve(input)).resolves.toMatchObject({
      ok: true,
      kind: "link",
      snapshot: { linkCreditsAvailable: 9 },
    });
    await expect(store.reserve(input)).resolves.toMatchObject({
      ok: true,
      snapshot: { linkCreditsAvailable: 9 },
    });
    await store.release("job_1");
    await expect(store.snapshot("key_1")).resolves.toMatchObject({
      linkCreditsAvailable: 10,
    });
  });

  it("grants each paid checkout session once", async () => {
    const store = createMemoryXUsageStore();
    const grant = {
      apiKeyId: "key_1",
      checkoutSessionId: "cs_paid",
      stripeEventId: "evt_paid",
      credits: 10,
    };
    await expect(store.grantLinkPack(grant)).resolves.toMatchObject({
      granted: true,
      creditsGranted: 10,
      snapshot: { linkCreditsAvailable: 10 },
    });
    await expect(
      store.grantLinkPack({ ...grant, stripeEventId: "evt_retry" }),
    ).resolves.toMatchObject({
      granted: false,
      creditsGranted: 0,
      snapshot: { linkCreditsAvailable: 10 },
    });
  });

  it("caps included text-only X posts at 100 per UTC month", async () => {
    const store = createMemoryXUsageStore(
      () => new Date("2026-07-27T12:00:00.000Z"),
    );
    for (let index = 0; index < 100; index += 1) {
      const reserved = await store.reserve({
        apiKeyId: "key_1",
        reservationId: `job_${index}`,
        text: "Text only",
      });
      expect(reserved.ok).toBe(true);
      await store.commit(`job_${index}`);
    }
    await expect(
      store.reserve({
        apiKeyId: "key_1",
        reservationId: "job_101",
        text: "Text only",
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: "x_text_limit_exceeded",
      snapshot: { textPublishesUsed: 100, textPublishesRemaining: 0 },
    });
  });

  it("blocks linked X at the API before calling the provider", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const key = await apiKeyStore.create("Customer", undefined, {
      billing: BUILDER_BILLING,
    });
    const publishPost = vi.fn(createTestAdapter().publishPost);
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: {
        ...createTestAdapter(),
        publishPost,
      },
      xUsageStore: createMemoryXUsageStore(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", key.key)
      .send({
        accountId: "x_account",
        platform: "twitter",
        text: "Ship it https://example.com",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(402);

    expect(response.body).toMatchObject({
      ok: false,
      error: { code: "x_link_credits_required" },
      purchase: {
        path: "/v1/billing/x-link-pack/checkout",
        credits: X_LINK_PACK_CREDITS,
        amount: 1000,
        currency: "usd",
      },
    });
    expect(publishPost).not.toHaveBeenCalled();
  });

  it("consumes one credit only after the X provider accepts", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const key = await apiKeyStore.create("Customer", undefined, {
      billing: BUILDER_BILLING,
    });
    const xUsageStore = createMemoryXUsageStore();
    await xUsageStore.grantLinkPack({
      apiKeyId: key.id,
      checkoutSessionId: "cs_paid",
      stripeEventId: "evt_paid",
      credits: 10,
    });
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
      xUsageStore,
    });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", key.key)
      .send({
        accountId: "x_account",
        platform: "twitter",
        text: "Ship it https://example.com",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    await expect(xUsageStore.snapshot(key.id)).resolves.toMatchObject({
      linkCreditsAvailable: 9,
      textPublishesUsed: 0,
    });
  });

  it("returns the reserved linked-post credit when X rejects the create", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const key = await apiKeyStore.create("Customer", undefined, {
      billing: BUILDER_BILLING,
    });
    const xUsageStore = createMemoryXUsageStore();
    await xUsageStore.grantLinkPack({
      apiKeyId: key.id,
      checkoutSessionId: "cs_paid_failure",
      stripeEventId: "evt_paid_failure",
      credits: 10,
    });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: {
        ...createTestAdapter(),
        async publishPost() {
          throw new Error("X rejected the create");
        },
      },
      xUsageStore,
    });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", key.key)
      .send({
        accountId: "x_account",
        platform: "twitter",
        text: "Ship it https://example.com",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(500);

    await expect(xUsageStore.snapshot(key.id)).resolves.toMatchObject({
      linkCreditsAvailable: 10,
    });
    consoleError.mockRestore();
  });

  it("fails a scheduled linked X post before dispatch when no credit remains", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    const publishPost = vi.spyOn(adapter, "publishPost");
    const job = await runtimeStore.createPendingPublish(
      {
        accountId: "x_account",
        platform: "twitter",
        text: "Read https://example.com",
        mediaUrls: [],
        scheduledAt: new Date(Date.now() - 60_000).toISOString(),
      },
      { apiKeyId: "key_customer" },
    );
    await runtimeStore.markPublishScheduled?.(job.id);

    const result = await runScheduledPublishTick({
      runtimeStore,
      adapter,
      xUsageStore: createMemoryXUsageStore(),
    });

    expect(result).toEqual({ dispatched: 0, failed: 1 });
    expect(publishPost).not.toHaveBeenCalled();
    expect((await runtimeStore.getJob?.(job.id))?.status).toBe("failed");
  });
});

describe("X Link Pack billing", () => {
  it("uses a hosted one-time Stripe Checkout Session without pinning payment methods", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body as URLSearchParams;
      expect(body.get("mode")).toBe("payment");
      expect(body.get("line_items[0][price]")).toBe("price_x_link_pack");
      expect(body.get("metadata[product]")).toBe(
        "social_fanout_x_link_pack",
      );
      expect(body.get("metadata[api_key_id]")).toBe("key_customer");
      expect(body.get("metadata[credits]")).toBe(
        String(X_LINK_PACK_CREDITS),
      );
      expect(body.get("customer")).toBe("cus_customer");
      expect(body.get("payment_method_types[0]")).toBeNull();
      return new Response(
        JSON.stringify({
          id: "cs_link_pack",
          url: "https://checkout.stripe.test/link-pack",
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const client = createStripeBillingClient(
      {
        stripeSecretKey: "sk_test",
        stripeXLinkPackPriceId: "price_x_link_pack",
        billingSuccessUrl: "https://socialfanout.com/dashboard?x_pack=success",
        billingCancelUrl: "https://socialfanout.com/dashboard?x_pack=cancelled",
      },
      fetchMock,
    );

    await expect(
      client.createXLinkPackCheckoutSession?.({
        apiKeyId: "key_customer",
        customerId: "cus_customer",
      }),
    ).resolves.toEqual({
      id: "cs_link_pack",
      url: "https://checkout.stripe.test/link-pack",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("creates one-time checkout for the authenticated durable key", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const key = await apiKeyStore.create("Customer", undefined, {
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeCustomerId: "cus_customer",
        updatedAt: "2026-07-27T12:00:00.000Z",
      },
    });
    const calls: unknown[] = [];
    const billingClient = testBillingClient(calls);
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
      billingClient,
      xUsageStore: createMemoryXUsageStore(),
    });

    const response = await request(app)
      .post("/v1/billing/x-link-pack/checkout")
      .set("x-api-key", key.key)
      .send({
        successUrl: "https://socialfanout.com/dashboard?x_pack=success",
        cancelUrl: "https://socialfanout.com/dashboard?x_pack=cancelled",
      })
      .expect(201);

    expect(response.body).toMatchObject({
      ok: true,
      pack: {
        credits: X_LINK_PACK_CREDITS,
        amount: 1000,
        currency: "usd",
      },
    });
    expect(calls).toEqual([
      {
        apiKeyId: key.id,
        customerId: "cus_customer",
        successUrl: "https://socialfanout.com/dashboard?x_pack=success",
        cancelUrl: "https://socialfanout.com/dashboard?x_pack=cancelled",
      },
    ]);
  });

  it.each([{amount_total:999},{currency:"eur"},{payment_status:"unpaid"},{credits:"10"}])("rejects an asynchronous X pack outside the paid contract %j",async patch=>{
    const apiKeyStore=createMemoryApiKeyStore();const key=await apiKeyStore.create("Pack",undefined,{billing:BUILDER_BILLING});const xUsageStore=createMemoryXUsageStore();
    const app=createApp({apiKeys:[],apiKeyStore,adapter:createTestAdapter(),billingClient:testBillingClient(),xUsageStore});
    const object={id:"cs_bad_pack",status:"complete",payment_status:"paid",amount_total:1000,currency:"usd",...patch,metadata:{product:"social_fanout_x_link_pack",api_key_id:key.id,credits:"credits" in patch?patch.credits:String(X_LINK_PACK_CREDITS)}};
    const response=await request(app).post("/v1/billing/webhook").set("stripe-signature","verified-in-test").set("content-type","application/json").send(JSON.stringify({id:"evt_bad_pack",type:"checkout.session.async_payment_succeeded",data:{object}}));
    expect(response.status).toBe(500);expect((await xUsageStore.snapshot(key.id)).linkCreditsAvailable).toBe(0);
  });

  it.each(["checkout.session.completed", "checkout.session.async_payment_succeeded"])("fulfills a paid signed Link Pack webhook without changing the plan: %s", async (eventType) => {
    const apiKeyStore = createMemoryApiKeyStore();
    const key = await apiKeyStore.create("Customer", undefined, {
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeCustomerId: "cus_customer",
        updatedAt: "2026-07-27T12:00:00.000Z",
      },
    });
    const xUsageStore = createMemoryXUsageStore();
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
      billingClient: testBillingClient(),
      xUsageStore,
    });
    const event = {
      id: "evt_link_pack",
      type: eventType,
      data: {
        object: {
          id: "cs_link_pack",
          payment_status: "paid",
          amount_total: 1000,
          currency: "usd",
          metadata: {
            product: "social_fanout_x_link_pack",
            api_key_id: key.id,
            credits: String(X_LINK_PACK_CREDITS),
          },
        },
      },
    };

    const response = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", "verified-in-test")
      .set("content-type", "application/json")
      .send(JSON.stringify(event))
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      affectedApiKeys: 0,
      grantedXLinkCredits: X_LINK_PACK_CREDITS,
    });
    await expect(xUsageStore.snapshot(key.id)).resolves.toMatchObject({
      linkCreditsAvailable: X_LINK_PACK_CREDITS,
    });
    const record = await apiKeyStore.lookup(key.key);
    expect(record?.billing.plan).toBe("builder");
  });
});

function testBillingClient(calls: unknown[] = []): BillingClient {
  return {
    async createCheckoutSession() {
      return { id: "cs_subscription", url: "https://checkout.test/sub" };
    },
    async createXLinkPackCheckoutSession(input) {
      calls.push(input);
      return { id: "cs_link_pack", url: "https://checkout.test/link-pack" };
    },
    async retrieveCheckoutSession(sessionId) {
      return { id: sessionId };
    },
    async createPortalSession() {
      return { id: "bps_1", url: "https://billing.test/session" };
    },
    verifyWebhook(payload) {
      return JSON.parse(payload.toString("utf8"));
    },
  };
}
