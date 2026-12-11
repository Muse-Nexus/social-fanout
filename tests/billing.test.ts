import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  CheckoutBindingConflictError,
  createFileApiKeyStore,
  createMemoryApiKeyStore,
  fingerprintApiKey,
  trialFieldsForNewKey,
} from "../src/lib/api-key-store.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import { createMemoryBillingEventStore } from "../src/lib/billing-event-store.js";
import type {
  BillingClient,
  CheckoutSessionCompletion,
} from "../src/lib/billing.js";
import {
  BillingInputError,
  BillingPlanChangeBlockedError,
  createStripeBillingClient,
} from "../src/lib/billing.js";
import {
  LEGACY_RIDE_OR_DIE_COUPON_ID,
  PREVIOUS_RIDE_OR_DIE_COUPON_ID,
  RETIRED_RIDE_OR_DIE_COUPON_ID,
  RIDE_OR_DIE_COUPON_ID,
} from "../src/lib/billing-promotions.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createTestAdapter } from "./helpers.js";

const apiKey = "test-key";

describe("billing routes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("creates a checkout session for an authenticated API key", async () => {
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ calls }),
    });

    const response = await request(app)
      .post("/v1/billing/checkout")
      .set("x-api-key", apiKey)
      .send({ customerEmail: "mark@example.com" })
      .expect(201);

    expect(response.body).toEqual({
      ok: true,
      session: {
        id: "cs_test_123",
        url: "https://checkout.stripe.test/session",
      },
    });
    expect(calls).toEqual([
      {
        kind: "checkout",
        customerEmail: "mark@example.com",
        successUrl: undefined,
        cancelUrl: undefined,
      },
    ]);
  });

  it("allows checkout without auth (public signup endpoint)", async () => {
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ calls }),
    });

    const res = await request(app)
      .post("/v1/billing/checkout")
      .send({ customerEmail: "new@example.com" })
      .expect(201);
    expect(res.body.ok).toBe(true);
  });

  it("requires and binds a customer-owned key when production account auth is configured", async () => {
    const calls: unknown[] = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const owned = await apiKeyStore.create("Checkout key", "user_checkout", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-08-11T00:00:00.000Z",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id: "user_checkout" })),
    );
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ calls }),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    await request(app)
      .post("/v1/billing/checkout")
      .send({ customerEmail: "new@example.com", apiKeyId: owned.id })
      .expect(401);

    await request(app)
      .post("/v1/billing/checkout")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({
        customerEmail: "new@example.com",
        apiKeyId: owned.id,
        successUrl: "https://attacker.example/success",
        cancelUrl: "https://attacker.example/cancel",
      })
      .expect(201);

    expect(calls).toEqual([
      {
        kind: "checkout",
        customerEmail: "new@example.com",
        apiKeyId: owned.id,
        userId: "user_checkout",
      },
    ]);
  });

  it("passes the selected paid plan into checkout", async () => {
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ calls }),
    });

    await request(app)
      .post("/v1/billing/checkout")
      .send({ customerEmail: "builder@example.com", plan: "builder" })
      .expect(201);

    expect(calls).toEqual([
      {
        kind: "checkout",
        customerEmail: "builder@example.com",
        plan: "builder",
        successUrl: undefined,
        cancelUrl: undefined,
      },
    ]);
  });

  it("preserves bounded campaign attribution through Stripe checkout", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchMock: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          id: "cs_test_123",
          url: "https://checkout.stripe.test/session",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const client = createStripeBillingClient(
      {
        stripeSecretKey: "sk_test_123",
        stripeBuilderPriceId: "price_builder",
        billingSuccessUrl: "https://socialfanout.com/signup?checkout=success",
        billingCancelUrl: "https://socialfanout.com/signup?checkout=cancelled",
      },
      fetchMock,
    );

    await client.createCheckoutSession({
      plan: "builder",
      customerEmail: "new@example.com",
      apiKeyId: "key_checkout",
      userId: "user_checkout",
      attribution: {
        utm_source: "openai",
        utm_campaign: "builder_launch",
        oppref: "gAAAAAb123",
      },
    });

    const checkoutBody = calls[0]?.init?.body;
    expect(checkoutBody).toBeInstanceOf(URLSearchParams);
    expect(
      (checkoutBody as URLSearchParams).get(
        "metadata[attribution_utm_source]",
      ),
    ).toBe("openai");
    expect(
      (checkoutBody as URLSearchParams).get(
        "metadata[attribution_utm_campaign]",
      ),
    ).toBe("builder_launch");
    expect(
      (checkoutBody as URLSearchParams).get("metadata[attribution_oppref]"),
    ).toBe("gAAAAAb123");
    expect(
      (checkoutBody as URLSearchParams).get(
        "subscription_data[metadata][attribution_oppref]",
      ),
    ).toBe("gAAAAAb123");
    expect((checkoutBody as URLSearchParams).get("metadata[api_key_id]")).toBe(
      "key_checkout",
    );
    expect((checkoutBody as URLSearchParams).get("metadata[user_id]")).toBe(
      "user_checkout",
    );
    expect(
      (checkoutBody as URLSearchParams).get("metadata[fulfillment_version]"),
    ).toBe("owned_key_v1");
  });

  it("passes an optional promotion code into checkout", async () => {
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ calls }),
    });

    await request(app)
      .post("/v1/billing/checkout")
      .send({
        customerEmail: "builder@example.com",
        plan: "builder",
        promotionCode: "legacy20",
      })
      .expect(201);

    expect(calls).toEqual([
      {
        kind: "checkout",
        customerEmail: "builder@example.com",
        plan: "builder",
        promotionCode: "LEGACY20",
        successUrl: undefined,
        cancelUrl: undefined,
      },
    ]);
  });

  it.each([
    ["builder", "promotionCode"],
    ["builder", "promoCode"],
    ["pro", "promoCode"],
    ["pro", "couponCode"],
  ] as const)(
    "keeps explicit %s checkout and drops the retired RIDEORDIE %s",
    async (plan, promotionField) => {
      const calls: unknown[] = [];
      const app = createApp({
        apiKeys: [apiKey],
        adapter: createTestAdapter(),
        billingClient: createBillingClient({ calls }),
      });

      await request(app)
        .post("/v1/billing/checkout")
        .send({
          customerEmail: `${plan}@example.com`,
          plan,
          [promotionField]: "rideordie",
        })
        .expect(201);

      expect(calls).toEqual([
        {
          kind: "checkout",
          customerEmail: `${plan}@example.com`,
          plan,
          successUrl: undefined,
          cancelUrl: undefined,
        },
      ]);
    },
  );

  it("treats omitted plan plus RIDEORDIE as the default checkout without the retired code", async () => {
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ calls }),
    });

    await request(app)
      .post("/v1/billing/checkout")
      .send({ customerEmail: "builder@example.com", couponCode: "rideordie" })
      .expect(201);

    expect(calls).toEqual([
      {
        kind: "checkout",
        customerEmail: "builder@example.com",
        successUrl: undefined,
        cancelUrl: undefined,
      },
    ]);
    expect(calls[0]).not.toHaveProperty("promotionCode");
  });

  it("keeps the OpenAI pilot attribution but no longer derives the rod1 ref once RIDEORDIE is dropped", async () => {
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ calls }),
    });

    await request(app)
      .post("/v1/billing/checkout")
      .send({
        customerEmail: "builder@example.com",
        plan: "builder",
        promotionCode: "RIDEORDIE",
        attribution: {
          utm_source: "openai",
          utm_medium: "cpc",
          utm_campaign: "ride_or_die_pilot",
          utm_content: "one_call_receipts",
          oppref: "gAAAAAb123",
        },
      })
      .expect(201);

    // rod1 labelled a checkout that carried the founder code. RIDEORDIE never
    // reaches Checkout now, so the click keeps its own UTMs and oppref only.
    expect(calls).toEqual([
      {
        kind: "checkout",
        customerEmail: "builder@example.com",
        plan: "builder",
        attribution: {
          utm_source: "openai",
          utm_medium: "cpc",
          utm_campaign: "ride_or_die_pilot",
          utm_content: "one_call_receipts",
          oppref: "gAAAAAb123",
        },
      },
    ]);
    expect(calls[0]).not.toHaveProperty("promotionCode");
  });

  it("rejects malformed promotion codes", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient(),
    });

    const response = await request(app)
      .post("/v1/billing/checkout")
      .send({ customerEmail: "new@example.com", promotionCode: "bad code" })
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "invalid_request",
        message:
          "promotionCode must contain only letters, numbers, or hyphens.",
      },
    });
  });

  it("maps inactive Stripe promotion codes to invalid checkout requests", async () => {
    const billingClient = createBillingClient();
    billingClient.createCheckoutSession = async () => {
      throw new BillingInputError("Promotion code is invalid or inactive.");
    };
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient,
    });

    const response = await request(app)
      .post("/v1/billing/checkout")
      .send({ customerEmail: "new@example.com", promotionCode: "LEGACY20" })
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "invalid_request",
        message: "Promotion code is invalid or inactive.",
      },
    });
  });

  it("resolves explicit promotion codes before creating Stripe checkout sessions", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchMock: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith("https://api.stripe.com/v1/promotion_codes")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "promo_legacy20",
                active: true,
                metadata: { product: "social_publisher_api" },
                max_redemptions: null,
                customer: null,
                promotion: { type: "coupon", coupon: "postfizz-20-forever" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url) === "https://api.stripe.com/v1/coupons/postfizz-20-forever") {
        return new Response(
          JSON.stringify({ id: "postfizz-20-forever", percent_off: 20, amount_off: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url) === "https://api.stripe.com/v1/checkout/sessions") {
        return new Response(
          JSON.stringify({
            id: "cs_test_123",
            url: "https://checkout.stripe.test/session",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };
    const client = createStripeBillingClient(
      {
        stripeSecretKey: "sk_test_123",
        stripeBuilderPriceId: "price_builder",
        billingSuccessUrl: "https://socialfanout.com/signup?checkout=success",
        billingCancelUrl: "https://socialfanout.com/signup?checkout=cancelled",
      },
      fetchMock,
    );

    await expect(
      client.createCheckoutSession({
        plan: "builder",
        customerEmail: "new@example.com",
        promotionCode: "LEGACY20",
      }),
    ).resolves.toEqual({
      id: "cs_test_123",
      url: "https://checkout.stripe.test/session",
    });

    expect(calls[0].url).toContain("/v1/promotion_codes?");
    expect(calls[0].url).toContain("code=LEGACY20");
    expect(calls[1].url).toBe("https://api.stripe.com/v1/coupons/postfizz-20-forever");
    const checkoutBody = calls[2].init?.body;
    expect(checkoutBody).toBeInstanceOf(URLSearchParams);
    expect(
      (checkoutBody as URLSearchParams).get("discounts[0][promotion_code]"),
    ).toBe("promo_legacy20");
    expect(
      (checkoutBody as URLSearchParams).get("allow_promotion_codes"),
    ).toBeNull();
  });

  it.each([
    ["bpc_socialfanout", "bpc_socialfanout"],
    [undefined, null],
  ] as const)(
    "opens the billing portal with configuration %s",
    async (configurationId, expected) => {
      const calls: { url: string; init: RequestInit | undefined }[] = [];
      const fetchMock: typeof fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({ id: "bps_123", url: "https://billing.stripe.test/p" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };
      const client = createStripeBillingClient(
        {
          stripeSecretKey: "sk_test_123",
          billingPortalReturnUrl: "https://socialfanout.com/dashboard/api-keys",
          ...(configurationId
            ? { billingPortalConfigurationId: configurationId }
            : {}),
        },
        fetchMock,
      );

      await expect(
        client.createPortalSession({ customerId: "cus_123" }),
      ).resolves.toEqual({ id: "bps_123", url: "https://billing.stripe.test/p" });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("https://api.stripe.com/v1/billing_portal/sessions");
      const body = calls[0].init?.body as URLSearchParams;
      expect(body.get("customer")).toBe("cus_123");
      expect(body.get("configuration")).toBe(expected);
    },
  );

  it.each([
    ["starter", "price_starter"],
    ["builder", "price_builder"],
    ["pro", "price_pro"],
  ] as const)(
    "defensively drops RIDEORDIE from direct Stripe-client %s checkout",
    async (plan, expectedPriceId) => {
      const calls: { url: string; init: RequestInit | undefined }[] = [];
      const fetchMock: typeof fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            id: "cs_test_123",
            url: "https://checkout.stripe.test/session",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };
      const client = createStripeBillingClient(
        {
          stripeSecretKey: "sk_test_123",
          stripeStarterPriceId: "price_starter",
          stripeBuilderPriceId: "price_builder",
          stripeProPriceId: "price_pro",
          billingSuccessUrl: "https://socialfanout.com/signup?checkout=success",
          billingCancelUrl: "https://socialfanout.com/signup?checkout=cancelled",
        },
        fetchMock,
      );

      await client.createCheckoutSession({ plan, promotionCode: "rideordie" });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(
        "https://api.stripe.com/v1/checkout/sessions",
      );
      const checkoutBody = calls[0]?.init?.body as URLSearchParams;
      expect(checkoutBody.get("line_items[0][price]")).toBe(expectedPriceId);
      expect(checkoutBody.get("discounts[0][promotion_code]")).toBeNull();
      expect(checkoutBody.get("metadata[promotion_code]")).toBeNull();
      expect(checkoutBody.get("allow_promotion_codes")).toBeNull();
    },
  );

  it("does not trust Builder metadata when a custom non-Builder price is supplied", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchMock: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          id: "cs_test_123",
          url: "https://checkout.stripe.test/session",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const client = createStripeBillingClient(
      {
        stripeSecretKey: "sk_test_123",
        stripeBuilderPriceId: "price_builder",
        billingSuccessUrl: "https://socialfanout.com/signup?checkout=success",
        billingCancelUrl: "https://socialfanout.com/signup?checkout=cancelled",
      },
      fetchMock,
    );

    await client.createCheckoutSession({
      plan: "builder",
      priceId: "price_not_builder",
      promotionCode: "RIDEORDIE",
    });

    expect(calls).toHaveLength(1);
    const checkoutBody = calls[0]?.init?.body as URLSearchParams;
    expect(checkoutBody.get("line_items[0][price]")).toBe("price_not_builder");
    expect(checkoutBody.get("discounts[0][promotion_code]")).toBeNull();
    expect(checkoutBody.get("allow_promotion_codes")).toBeNull();
  });

  it("blocks legacy RIDEORDIE plan changes before Stripe can preserve the discount", async () => {
    const cases: Array<{
      plan: "starter" | "pro";
      discountState: Record<string, unknown>;
    }> = [
      {
        plan: "starter",
        discountState: {
          discounts: [{ coupon: LEGACY_RIDE_OR_DIE_COUPON_ID }],
        },
      },
      {
        plan: "pro",
        discountState: {
          discounts: [{ coupon: { id: LEGACY_RIDE_OR_DIE_COUPON_ID } }],
        },
      },
      {
        plan: "starter",
        discountState: {
          discounts: [
            {
              source: {
                type: "coupon",
                coupon: LEGACY_RIDE_OR_DIE_COUPON_ID,
              },
            },
          ],
        },
      },
      {
        plan: "pro",
        discountState: {
          discounts: [
            {
              source: {
                type: "coupon",
                coupon: { id: LEGACY_RIDE_OR_DIE_COUPON_ID },
              },
            },
          ],
        },
      },
      {
        plan: "starter",
        discountState: {
          discount: { coupon: { id: LEGACY_RIDE_OR_DIE_COUPON_ID } },
        },
      },
      {
        plan: "starter",
        discountState: {
          discounts: [{ coupon: RETIRED_RIDE_OR_DIE_COUPON_ID }],
        },
      },
      {
        plan: "pro",
        discountState: {
          discounts: [{ coupon: PREVIOUS_RIDE_OR_DIE_COUPON_ID }],
        },
      },
    ];

    for (const testCase of cases) {
      const harness = createPlanChangeHarness(testCase.discountState);
      await expect(
        harness.client.changeSubscriptionPlan?.({
          subscriptionId: "sub_legacy",
          plan: testCase.plan,
        }),
      ).rejects.toBeInstanceOf(BillingPlanChangeBlockedError);
      expect(harness.calls).toHaveLength(1);
      expect(harness.calls[0]?.method).toBe("GET");
      expect(
        new URL(harness.calls[0]?.url ?? "https://invalid").searchParams.getAll(
          "expand[]",
        ),
      ).toContain("discounts");
    }
  });

  it("fails closed when Stripe omits or does not expand discount details", async () => {
    for (const discountState of [
      {},
      { discounts: null },
      { discounts: ["di_unexpanded"] },
      { discounts: [{ source: { type: "coupon" } }] },
    ]) {
      const harness = createPlanChangeHarness(discountState);
      await expect(
        harness.client.changeSubscriptionPlan?.({
          subscriptionId: "sub_unknown_discount",
          plan: "pro",
        }),
      ).rejects.toMatchObject({
        name: "BillingPlanChangeBlockedError",
        message: expect.stringContaining("No plan change was made"),
      });
      expect(harness.calls).toHaveLength(1);
      expect(harness.calls[0]?.method).toBe("GET");
    }
  });

  it.each([
    [
      "starter",
      { discounts: [{ coupon: "socialfanout-ride-or-die-builder-forever-v4" }] },
    ],
    [
      "pro",
      {
        discounts: [{
          source: {
            type: "coupon",
            coupon: { id: "socialfanout-ride-or-die-builder-forever-v4" },
          },
        }],
      },
    ],
  ] as const)(
    "refuses a v4 move to %s without changing Stripe or the key",
    async (plan, discountState) => {
      const harness = createPlanChangeHarness(discountState);
      const apiKeyStore = createMemoryApiKeyStore();
      const created = await apiKeyStore.create("v4 founder", "fixture-owner", {
        billing: {
          plan: "builder",
          status: "active",
          source: "stripe",
          stripeSubscriptionId: "sub_test",
          updatedAt: "2026-09-01T00:00:00.000Z",
        },
      });
      const before = structuredClone(await apiKeyStore.lookup(created.key));
      const app = createApp({
        apiKeys: [],
        adapter: createTestAdapter(),
        apiKeyStore,
        billingClient: harness.client,
      });

      const response = await request(app)
        .post("/v1/billing/change-plan")
        .set("x-api-key", created.key)
        .send({ plan })
        .expect(409);

      expect(response.body.error.code).toBe("plan_change_blocked");
      expect(harness.calls.map((call) => call.method)).toEqual(["GET"]);
      expect(await apiKeyStore.lookup(created.key)).toEqual(before);
    },
  );

  it("preserves ordinary non-Builder changes without rewriting discounts", async () => {
    for (const discountState of [
      { discounts: [] },
      { discounts: [{ coupon: "socialfanout-20-forever" }] },
      {
        discounts: [
          {
            source: {
              type: "coupon",
              coupon: { id: "socialfanout-25-forever" },
            },
          },
        ],
      },
    ]) {
      const harness = createPlanChangeHarness(discountState);
      await expect(
        harness.client.changeSubscriptionPlan?.({
          subscriptionId: "sub_ordinary",
          plan: "starter",
        }),
      ).resolves.toMatchObject({
        plan: "starter",
        currentPriceId: "price_starter",
      });
      expect(harness.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
      const updateBody = harness.calls[1]?.body;
      const updateKeys = [...(updateBody?.keys() ?? [])];
      expect(updateBody?.get("items[0][price]")).toBe("price_starter");
      expect(updateKeys).not.toContain("discounts[0][coupon]");
      expect(
        updateKeys.some((key) => key.startsWith("discount")),
      ).toBe(false);
    }
  });

  it("allows Builder changes even when legacy discount state is unknown", async () => {
    for (const discountState of [
      {
        discounts: [{ coupon: LEGACY_RIDE_OR_DIE_COUPON_ID }],
      },
      {
        discounts: [{
          source: {
            type: "coupon",
            coupon: { id: "socialfanout-ride-or-die-builder-forever-v4" },
          },
        }],
      },
      { discounts: ["di_unexpanded"] },
    ]) {
      const harness = createPlanChangeHarness(discountState);
      await expect(
        harness.client.changeSubscriptionPlan?.({
          subscriptionId: "sub_builder",
          plan: "builder",
        }),
      ).resolves.toMatchObject({
        plan: "builder",
        currentPriceId: "price_builder",
      });
      expect(harness.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
      expect(
        [...(harness.calls[1]?.body?.keys() ?? [])].some((key) =>
          key.startsWith("discount"),
        ),
      ).toBe(false);
    }
  });

  it("rejects unknown checkout plans", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient(),
    });

    const response = await request(app)
      .post("/v1/billing/checkout")
      .send({ customerEmail: "new@example.com", plan: "enterprise" })
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "invalid_request",
        message: "plan must be builder or pro.",
      },
    });
  });

  it("idempotently upgrades the customer-owned key from a verified completed Stripe checkout", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const checkoutKey = await apiKeyStore.create("Checkout key", "user_123", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-08-11T00:00:00.000Z",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ id: "user_123", email: "paid@example.com" }),
      ),
    );
    const events: AnalyticsEvent[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({
        checkoutSession: {
          id: "cs_test_complete",
          status: "complete",
          paymentStatus: "paid",
          customerId: "cus_123",
          customerEmail: "paid@example.com",
          subscriptionId: "sub_123",
          plan: "builder",
          apiKeyId: checkoutKey.id,
          userId: "user_123",
        },
      }),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    });

    const response = await request(app)
      .post("/v1/billing/provision")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ sessionId: "cs_test_complete" })
      .expect(201);

    expect(response.body.ok).toBe(true);
    expect(response.body.fulfillment).toBe("fulfilled");
    expect(response.body.apiKey).toEqual({
      id: checkoutKey.id,
      name: "Checkout key",
      keyPrefix: checkoutKey.keyPrefix,
    });
    expect(response.body.billing).toEqual({
      sessionId: "cs_test_complete",
      customerId: "cus_123",
      subscriptionId: "sub_123",
      plan: "builder",
      status: "active",
    });
    await expect(apiKeyStore.verify(checkoutKey.key)).resolves.toBe(true);
    const fulfilled = await apiKeyStore.lookup(checkoutKey.key);
    expect(fulfilled?.billing).toMatchObject({
      plan: "builder",
      status: "active",
      checkoutSessionId: "cs_test_complete",
      stripeSubscriptionId: "sub_123",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: "signup",
        apiKeyId: checkoutKey.id,
        apiKeyFingerprint: fingerprintApiKey(checkoutKey.key),
      }),
    );

    const replay = await request(app)
      .post("/v1/billing/provision")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ sessionId: "cs_test_complete" })
      .expect(200);
    expect(replay.body.fulfillment).toBe("already_fulfilled");
    expect(await apiKeyStore.list("user_123")).toHaveLength(1);
    expect(events.filter((event) => event.eventType === "signup")).toHaveLength(1);
  });

  it("attaches Stripe checkout provisioning to the signed-in dashboard user when available", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "user_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const apiKeyStore = createMemoryApiKeyStore();
    const checkoutKey = await apiKeyStore.create("Checkout key", "user_123", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-08-11T00:00:00.000Z",
      },
    });
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({
        checkoutSession: {
          id: "cs_test_user",
          status: "complete",
          paymentStatus: "paid",
          customerId: "cus_user",
          customerEmail: "paid@example.com",
          subscriptionId: "sub_user",
          plan: "builder",
          apiKeyId: checkoutKey.id,
          userId: "user_123",
        },
      }),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    const response = await request(app)
      .post("/v1/billing/provision")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ sessionId: "cs_test_user" })
      .expect(201);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://project.supabase.co/auth/v1/user",
      expect.objectContaining({
        headers: expect.objectContaining({
          apikey: "service-role-key",
          Authorization: "Bearer eyJ.supabase-session-token",
        }),
      }),
    );
    expect(response.body.apiKey).toEqual(
      expect.objectContaining({
        id: checkoutKey.id,
        keyPrefix: checkoutKey.keyPrefix,
      }),
    );
    expect((await apiKeyStore.lookup(checkoutKey.key))?.billing).toMatchObject({
      plan: "builder",
      status: "active",
      source: "stripe",
    });
  });

  it("fails closed for legacy checkout sessions that are not bound to an owner and key", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      providerRegistry: createProviderRegistry({ providers: [] }),
      billingClient: createBillingClient({
        checkoutSession: {
          id: "cs_test_public",
          status: "complete",
          paymentStatus: "paid",
          customerEmail: "public@example.com",
          plan: "starter",
        },
      }),
    });

    const response = await request(app)
      .post("/v1/billing/provision")
      .send({ sessionId: "cs_test_public" })
      .expect(409);

    expect(response.body).toMatchObject({
      ok: false,
      error: { code: "checkout_identity_missing" },
    });
  });

  it("does not sell the legacy Starter plan through new public checkout", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient(),
    });

    const response = await request(app)
      .post("/v1/billing/checkout")
      .send({ plan: "starter" })
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "legacy_plan",
        message:
          "Starter is supported for existing subscriptions only. Choose Builder or Pro for a new checkout.",
      },
    });
  });

  it("does not provision keys for incomplete Stripe checkout sessions", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({
        checkoutSession: {
          id: "cs_test_open",
          status: "open",
          paymentStatus: "unpaid",
        },
      }),
    });

    const response = await request(app)
      .post("/v1/billing/provision")
      .send({ sessionId: "cs_test_open" })
      .expect(409);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "checkout_incomplete",
        message: "Stripe checkout is not complete yet.",
      },
    });
  });

  it("creates a billing portal session", async () => {
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ calls }),
    });

    const response = await request(app)
      .post("/v1/billing/portal")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ customerId: "cus_123" })
      .expect(201);

    expect(response.body).toEqual({
      ok: true,
      session: {
        id: "bps_test_123",
        url: "https://billing.stripe.test/session",
      },
    });
    expect(calls).toEqual([
      { kind: "portal", customerId: "cus_123", returnUrl: undefined },
    ]);
  });

  it("creates a billing portal session for the authenticated Stripe key", async () => {
    const calls: unknown[] = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create(
      "Stripe builder customer",
      undefined,
      {
        billing: {
          plan: "builder",
          status: "active",
          source: "stripe",
          stripeCustomerId: "cus_attached",
          stripeSubscriptionId: "sub_attached",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      },
    );
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ calls }),
    });

    const response = await request(app)
      .post("/v1/billing/portal")
      .set("x-api-key", created.key)
      .send({ returnUrl: "https://socialfanout.com/dashboard" })
      .expect(201);

    expect(response.body.ok).toBe(true);
    expect(calls).toEqual([
      {
        kind: "portal",
        customerId: "cus_attached",
        returnUrl: "https://socialfanout.com/dashboard",
      },
    ]);
  });

  it("refuses a customer key that names a Stripe customer it does not own", async () => {
    const calls: unknown[] = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const freeKey = await apiKeyStore.create("Free customer", "user_free");
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ calls }),
    });

    const response = await request(app)
      .post("/v1/billing/portal")
      .set("x-api-key", freeKey.key)
      .send({ customerId: "cus_someone_else" })
      .expect(403);

    expect(response.body.error.code).toBe("forbidden");
    expect(calls).toEqual([]);
  });

  it("refuses a paid key that names a different Stripe customer", async () => {
    const calls: unknown[] = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const paidKey = await apiKeyStore.create("Paid customer", "user_paid", {
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeCustomerId: "cus_attached",
        stripeSubscriptionId: "sub_attached",
        updatedAt: "2026-09-25T00:00:00.000Z",
      },
    });
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ calls }),
    });

    const response = await request(app)
      .post("/v1/billing/portal")
      .set("x-api-key", paidKey.key)
      .send({ customerId: "cus_victim" })
      .expect(403);

    expect(response.body.error.code).toBe("forbidden");
    expect(calls).toEqual([]);
  });

  it("returns 400 for a persisted key with no stored Stripe customer", async () => {
    const calls: unknown[] = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const freeKey = await apiKeyStore.create("Free customer", "user_free");
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ calls }),
    });

    const response = await request(app)
      .post("/v1/billing/portal")
      .set("x-api-key", freeKey.key)
      .send({})
      .expect(400);

    expect(response.body.error.message).toBe(
      "No Stripe customer is associated with this API key.",
    );
    expect(calls).toEqual([]);
  });

  it("requires customerId for portal sessions", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient(),
    });

    const response = await request(app)
      .post("/v1/billing/portal")
      .set("x-api-key", apiKey)
      .send({})
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "invalid_request",
        message: "No Stripe customer is associated with this API key.",
      },
    });
  });

  it("accepts signed Stripe webhooks without API auth", async () => {
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_123",
        type: "checkout.session.completed",
        data: { object: {} },
      }),
    );
    const secret = "whsec_test";
    const signature = signPayload(payload, secret);
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ webhookSecret: secret }),
    });

    const response = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signature)
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      received: true,
      eventId: "evt_123",
      type: "checkout.session.completed",
      affectedApiKeys: 0,
    });
  });

  it("fulfills the bound customer key from the signed webhook without a browser return", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const fulfillStripeCheckout = vi.spyOn(
      apiKeyStore,
      "fulfillStripeCheckout",
    );
    const events: AnalyticsEvent[] = [];
    const checkoutKey = await apiKeyStore.create("Checkout key", "user_webhook", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-08-11T00:00:00.000Z",
      },
    });
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_owned_checkout",
        type: "checkout.session.completed",
        created: 1787191200,
        data: {
          object: {
            id: "cs_owned_checkout",
            status: "complete",
            payment_status: "paid",
            customer: "cus_owned",
            subscription: "sub_owned",
            customer_email: "webhook@example.com",
            metadata: {
              product: "social_publisher_api",
              plan: "builder",
              fulfillment_version: "owned_key_v1",
              api_key_id: checkoutKey.id,
              user_id: "user_webhook",
              attribution_utm_source: "g2",
              attribution_utm_medium: "directory",
              attribution_utm_campaign:
                "portfolio_listing_baseline_2026q3",
              attribution_utm_content: "socialfanout",
              attribution_ref: "g2-profile",
              attribution_landing_path: "/signup",
              attribution_referrer_host: "www.g2.com",
            },
          },
        },
      }),
    );
    const secret = "whsec_owned";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ webhookSecret: secret }),
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    });

    const response = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);

    expect(response.body.affectedApiKeys).toBe(1);
    expect(fulfillStripeCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKeyId: checkoutKey.id,
        checkoutSessionId: "cs_owned_checkout",
        plan: "builder",
        paidReceipt: {
          stripeEventId: "evt_owned_checkout",
          paidAt: new Date(1787191200 * 1000).toISOString(),
        },
      }),
    );
    expect((await apiKeyStore.lookup(checkoutKey.key))?.billing).toMatchObject({
      plan: "builder",
      status: "active",
      checkoutSessionId: "cs_owned_checkout",
      stripeCustomerId: "cus_owned",
      stripeSubscriptionId: "sub_owned",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: "signup",
        apiKeyId: checkoutKey.id,
        apiKeyFingerprint: fingerprintApiKey(checkoutKey.key),
        userEmail: "webhook@example.com",
        properties: expect.objectContaining({
          source: "stripe_checkout_webhook",
          apiKeyRecordId: checkoutKey.id,
          paymentStatus: "paid",
          sessionId: "cs_owned_checkout",
          attribution: {
            utm_source: "g2",
            utm_medium: "directory",
            utm_campaign: "portfolio_listing_baseline_2026q3",
            utm_content: "socialfanout",
            ref: "g2-profile",
            landing_path: "/signup",
            referrer_host: "www.g2.com",
          },
        }),
      }),
    );
  });

  it("distinguishes a no-payment-required entitlement from a paid receipt", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const fulfillStripeCheckout = vi.spyOn(
      apiKeyStore,
      "fulfillStripeCheckout",
    );
    const events: AnalyticsEvent[] = [];
    const checkoutKey = await apiKeyStore.create(
      "Comped checkout key",
      "user_comped_webhook",
      {
        billing: {
          plan: "free",
          status: "active",
          source: "dashboard",
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
      },
    );
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_no_payment_required",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_no_payment_required",
            status: "complete",
            payment_status: "no_payment_required",
            customer: "cus_fixture",
            subscription: "sub_fixture",
            metadata: {
              product: "social_publisher_api",
              plan: "builder",
              fulfillment_version: "owned_key_v1",
              api_key_id: checkoutKey.id,
              user_id: "user_comped_webhook",
              attribution_utm_source: "canary",
              attribution_utm_medium: "directory",
              attribution_utm_campaign:
                "portfolio_listing_baseline_2026q3",
              attribution_utm_content: "socialfanout",
            },
          },
        },
      }),
    );
    const secret = "whsec_no_payment_required";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ webhookSecret: secret }),
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    });

    await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);

    expect(fulfillStripeCheckout).toHaveBeenCalledWith(
      expect.not.objectContaining({ paidReceipt: expect.anything() }),
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: "signup",
        apiKeyId: checkoutKey.id,
        properties: expect.objectContaining({
          source: "stripe_checkout_webhook",
          paymentStatus: "no_payment_required",
          sessionId: "cs_no_payment_required",
        }),
      }),
    );
  });

  it("records the paid receipt when the browser fulfilled the same session first", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const checkoutKey = await apiKeyStore.create(
      "Browser-first key",
      "user_browser_first",
      {
        billing: {
          plan: "free",
          status: "active",
          source: "dashboard",
          updatedAt: "2026-08-20T00:00:00.000Z",
        },
      },
    );
    const fulfillment = {
      apiKeyId: checkoutKey.id,
      userId: "user_browser_first",
      checkoutSessionId: "cs_browser_first",
      plan: "builder" as const,
    };
    await apiKeyStore.fulfillStripeCheckout(fulfillment);
    const fulfillStripeCheckout = vi.spyOn(
      apiKeyStore,
      "fulfillStripeCheckout",
    );
    const payload = ownedPaidCheckoutPayload({
      eventId: "evt_browser_first",
      sessionId: "cs_browser_first",
      apiKeyId: checkoutKey.id,
      userId: "user_browser_first",
      created: 1787191200,
    });
    const secret = "whsec_browser_first";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ webhookSecret: secret }),
    });

    const response = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);

    expect(response.body.affectedApiKeys).toBe(0);
    expect(fulfillStripeCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        ...fulfillment,
        paidReceipt: {
          stripeEventId: "evt_browser_first",
          paidAt: new Date(1787191200 * 1000).toISOString(),
        },
      }),
    );
    await expect(
      apiKeyStore.fulfillStripeCheckout({
        ...fulfillment,
        paidReceipt: {
          stripeEventId: "evt_browser_first",
          paidAt: new Date(1787191201 * 1000).toISOString(),
        },
      }),
    ).rejects.toThrow("conflicts with an existing receipt");
  });

  it("marks a failed atomic receipt transaction retryable and succeeds on replay", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const checkoutKey = await apiKeyStore.create(
      "Retryable receipt key",
      "user_retryable_receipt",
      {
        billing: {
          plan: "free",
          status: "active",
          source: "dashboard",
          updatedAt: "2026-08-20T00:00:00.000Z",
        },
      },
    );
    const originalFulfillment =
      apiKeyStore.fulfillStripeCheckout.bind(apiKeyStore);
    vi.spyOn(apiKeyStore, "fulfillStripeCheckout")
      .mockRejectedValueOnce(new Error("Atomic paid receipt transaction failed."))
      .mockImplementation(originalFulfillment);
    const billingEventStore = createMemoryBillingEventStore();
    const payload = ownedPaidCheckoutPayload({
      eventId: "evt_retryable_receipt",
      sessionId: "cs_retryable_receipt",
      apiKeyId: checkoutKey.id,
      userId: "user_retryable_receipt",
      created: 1787191200,
    });
    const secret = "whsec_retryable_receipt";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingEventStore,
      billingClient: createBillingClient({ webhookSecret: secret }),
    });

    await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(500);
    expect(await billingEventStore.list()).toEqual([
      expect.objectContaining({
        eventId: "evt_retryable_receipt",
        status: "failed",
      }),
    ]);
    expect((await apiKeyStore.lookup(checkoutKey.key))?.billing.plan).toBe(
      "free",
    );

    const replay = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);
    expect(replay.body.affectedApiKeys).toBe(1);
    expect(await billingEventStore.list()).toEqual([
      expect.objectContaining({
        eventId: "evt_retryable_receipt",
        status: "processed",
      }),
    ]);
  });

  it("rejects a paid signed event without a positive created timestamp before fulfillment", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const checkoutKey = await apiKeyStore.create(
      "Missing timestamp key",
      "user_missing_timestamp",
      {
        billing: {
          plan: "free",
          status: "active",
          source: "dashboard",
          updatedAt: "2026-08-20T00:00:00.000Z",
        },
      },
    );
    const fulfillStripeCheckout = vi.spyOn(
      apiKeyStore,
      "fulfillStripeCheckout",
    );
    const payload = ownedPaidCheckoutPayload({
      eventId: "evt_missing_timestamp",
      sessionId: "cs_missing_timestamp",
      apiKeyId: checkoutKey.id,
      userId: "user_missing_timestamp",
      created: 0,
    });
    const secret = "whsec_missing_timestamp";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ webhookSecret: secret }),
    });

    await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(500);
    expect(fulfillStripeCheckout).not.toHaveBeenCalled();
    expect((await apiKeyStore.lookup(checkoutKey.key))?.billing.plan).toBe(
      "free",
    );
  });

  it("does not let OpenAI Ads measurement failures block Stripe processing", async () => {
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_live_ads_failure",
        type: "checkout.session.completed",
        created: 1785189600,
        livemode: true,
        data: {
          object: {
            id: "cs_live_ads_failure",
            status: "complete",
            payment_status: "paid",
            amount_total: 999,
            currency: "usd",
            metadata: {
              product: "social_publisher_api",
              plan: "builder",
            },
          },
        },
      }),
    );
    const secret = "whsec_test";
    const recordStripeWebhook = vi.fn().mockResolvedValue({
      status: "failed",
      eventId: "evt_live_ads_failure",
      conversionId: "cs_live_ads_failure",
      httpStatus: 503,
      error: "provider unavailable",
    });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient({ webhookSecret: secret }),
      openAiAdsConversions: {
        isConfigured: () => true,
        recordStripeWebhook,
      },
    });

    const response = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      received: true,
      eventId: "evt_live_ads_failure",
    });
    expect(recordStripeWebhook).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      JSON.stringify({ level: "error", event: "billing_measurement_failed", category: "delivery" }),
    );
  });

  it("syncs canceled Stripe subscriptions and drops the key to Free limits", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create(
      "Stripe builder customer",
      undefined,
      {
        billing: {
          plan: "builder",
          status: "active",
          source: "stripe",
          stripeCustomerId: "cus_123",
          stripeSubscriptionId: "sub_123",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      },
    );
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_sub_deleted",
        type: "customer.subscription.deleted",
        data: {
          object: {
            id: "sub_123",
            customer: "cus_123",
            status: "canceled",
            metadata: { plan: "builder" },
          },
        },
      }),
    );
    const secret = "whsec_test";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ webhookSecret: secret, subscription: {
        id: "sub_123", customer: "cus_123", status: "canceled",
      } }),
    });

    const webhookResponse = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);
    expect(webhookResponse.body).toMatchObject({
      ok: true,
      type: "customer.subscription.deleted",
      affectedApiKeys: 1,
    });

    // Stripe's canceled state is kept as-is; access falls back to Free,
    // which pauses publishing until a new plan.
    const summary = await request(app)
      .get("/dashboard/api/summary")
      .set("x-api-key", created.key)
      .expect(200);
    expect(summary.body.billing.billing).toMatchObject({
      plan: "builder",
      status: "canceled",
      source: "stripe",
    });
    expect(summary.body.billing.entitlements).toEqual({
      plan: "free",
      monthlyPublishLimit: 0,
      platformTypeLimit: 0,
      engagement: false,
    });

    for (const platform of ["instagram", "tiktok"]) {
      const publishResponse = await request(app)
        .post("/v1/publish")
        .set("x-api-key", created.key)
        .send({
          accountId: "acct_test",
          platform,
          text: "Publishing pauses after cancellation",
          mediaUrls: [],
          scheduledAt: null,
        })
        .expect(402);
      expect(publishResponse.body).toMatchObject({
        ok: false,
        error: {
          code: "plan_limit_exceeded",
          message:
            "Your subscription has ended. Choose a plan to keep publishing.",
        },
        entitlements: { plan: "free" },
        upgrade_url: "https://socialfanout.com/signup?plan=builder&ref=g1-402",
      });
    }
  });

  it("syncs Stripe subscription plan changes from price ids", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create(
      "Stripe starter customer",
      undefined,
      {
        billing: {
          plan: "starter",
          status: "active",
          source: "stripe",
          stripeCustomerId: "cus_plan",
          stripeSubscriptionId: "sub_plan",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      },
    );
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_sub_updated",
        type: "customer.subscription.updated",
        data: {
          object: {
            id: "sub_plan",
            customer: "cus_plan",
            status: "active",
            metadata: { plan: "starter" },
            items: {
              data: [{ price: { id: "price_pro" } }],
            },
          },
        },
      }),
    );
    const secret = "whsec_test";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({
        webhookSecret: secret,
        pricePlans: { price_pro: "pro" },
        subscription: {
          id: "sub_plan", customer: "cus_plan", status: "active",
          items: { data: [{ price: { id: "price_pro" } }] },
        },
      }),
    });

    await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);

    const summary = await request(app)
      .get("/dashboard/api/summary")
      .set("x-api-key", created.key)
      .expect(200);
    expect(summary.body.billing.billing).toMatchObject({
      plan: "pro",
      status: "active",
      source: "stripe",
    });
    expect(summary.body.billing.entitlements).toEqual({
      plan: "pro",
      monthlyPublishLimit: 3000,
      platformTypeLimit: 13,
      engagement: true,
    });
  });

  it("stores Stripe webhook events and skips already processed duplicates", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const billingEventStore = createMemoryBillingEventStore();
    const created = await apiKeyStore.create(
      "Stripe builder customer",
      undefined,
      {
        billing: {
          plan: "builder",
          status: "active",
          source: "stripe",
          stripeCustomerId: "cus_duplicate",
          stripeSubscriptionId: "sub_duplicate",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      },
    );
    const payload = Buffer.from(
      JSON.stringify({
        id: "evt_duplicate",
        type: "invoice.payment_failed",
        data: {
          object: {
            id: "in_duplicate",
            customer: "cus_duplicate",
            subscription: "sub_duplicate",
          },
        },
      }),
    );
    const secret = "whsec_test";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingEventStore,
      billingClient: createBillingClient({ webhookSecret: secret, subscription: {
        id: "sub_duplicate", customer: "cus_duplicate", status: "past_due",
        latest_invoice: { id: "in_duplicate", created: Math.floor(Date.now() / 1000) },
      } }),
    });

    const firstResponse = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);
    expect(firstResponse.body).toMatchObject({
      ok: true,
      eventId: "evt_duplicate",
      type: "invoice.payment_failed",
      affectedApiKeys: 1,
    });
    expect(firstResponse.body).not.toHaveProperty("duplicate");

    const duplicateResponse = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);
    expect(duplicateResponse.body).toMatchObject({
      ok: true,
      eventId: "evt_duplicate",
      affectedApiKeys: 1,
      duplicate: true,
    });

    const summary = await request(app)
      .get("/dashboard/api/summary")
      .set("x-api-key", created.key)
      .expect(200);
    expect(summary.body.billing.billing.status).toBe("past_due");

    const diagnostics = await request(app)
      .get("/dashboard/api/billing-events")
      .set("x-api-key", apiKey)
      .expect(200);
    expect(diagnostics.body.events).toEqual([
      expect.objectContaining({
        eventId: "evt_duplicate",
        type: "invoice.payment_failed",
        status: "processed",
        affectedApiKeys: 1,
        errorMessage: null,
        processedAt: expect.any(String),
      }),
    ]);
  });

  it("rejects unsigned Stripe webhooks", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient(),
    });

    const response = await request(app)
      .post("/v1/billing/webhook")
      .send({ id: "evt_123", type: "checkout.session.completed" })
      .expect(400);

    expect(response.body.error.message).toBe(
      "stripe-signature header is required.",
    );
  });

  it("provisions an API key from a trusted internal billing request", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient(),
      billingInternalToken: "internal-secret",
    });

    const response = await request(app)
      .post("/internal/billing/provision")
      .set("Authorization", "Bearer internal-secret")
      .send({
        customerEmail: "customer@example.com",
        customerId: "cus_123",
        subscriptionId: "sub_123",
      })
      .expect(201);

    expect(response.body.ok).toBe(true);
    expect(response.body.apiKey.name).toBe(
      "Stripe customer customer@example.com",
    );
    expect(response.body.apiKey.key).toMatch(/^spk_[a-f0-9]+$/);
    expect(response.body.billing).toEqual({
      customerId: "cus_123",
      subscriptionId: "sub_123",
      plan: "starter",
    });
    await expect(apiKeyStore.verify(response.body.apiKey.key)).resolves.toBe(
      true,
    );
  });

  it("comps a Builder key and emails the lead an offer when sendOffer is set", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const sent: Array<{ to: string | string[]; subject: string; text?: string }> =
      [];
    const mailer = {
      isConfigured: () => true,
      send: async (req: {
        to: string | string[];
        subject: string;
        html: string;
        text?: string;
      }) => {
        sent.push({ to: req.to, subject: req.subject, text: req.text });
        return { id: "email_test" };
      },
    };
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient(),
      billingInternalToken: "internal-secret",
      mailer,
    });

    const response = await request(app)
      .post("/internal/billing/provision")
      .set("Authorization", "Bearer internal-secret")
      .send({
        customerEmail: "lead@example.com",
        plan: "builder",
        keyLabel: "Comp: lead@example.com",
        sendOffer: true,
      })
      .expect(201);

    expect(response.body.apiKey.name).toBe("Comp: lead@example.com");
    expect(response.body.billing.plan).toBe("builder");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("lead@example.com");
    expect(sent[0].subject).toMatch(/on us/i);
    expect(sent[0].text).toContain(response.body.apiKey.key);
    expect(sent[0].text).toContain("bluesky");
  });

  it("does not email on internal provisioning unless sendOffer is set", async () => {
    const sent: unknown[] = [];
    const mailer = {
      isConfigured: () => true,
      send: async () => {
        sent.push(1);
        return { id: "x" };
      },
    };
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore: createMemoryApiKeyStore(),
      billingClient: createBillingClient(),
      billingInternalToken: "internal-secret",
      mailer,
    });

    await request(app)
      .post("/internal/billing/provision")
      .set("Authorization", "Bearer internal-secret")
      .send({ customerEmail: "lead@example.com", plan: "builder" })
      .expect(201);

    expect(sent).toHaveLength(0);
  });

  it("rejects internal billing provisioning without the shared token", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      billingClient: createBillingClient(),
      billingInternalToken: "internal-secret",
    });

    await request(app)
      .post("/internal/billing/provision")
      .send({ customerEmail: "customer@example.com" })
      .expect(401);
  });
});

describe("upgrading an existing Free key in place", () => {
  const acquisition = { utm_source: "producthunt", ref: "launch-post" };
  let tempDir = "";

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  });

  async function existingFreeKeyStore(owner = "user_existing") {
    tempDir = await mkdtemp(join(tmpdir(), "social-publisher-upgrade-"));
    const filePath = join(tempDir, "api-keys.json");
    const apiKeyStore = createFileApiKeyStore(filePath);
    const now = new Date().toISOString();
    const existing = await apiKeyStore.create("Agent key", owner, {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: now,
        ...trialFieldsForNewKey(now),
      },
      attribution: acquisition,
    });
    const storedKey = async () =>
      (JSON.parse(await readFile(filePath, "utf8")) as {
        keys: Array<Record<string, unknown>>;
      }).keys.find((key) => key.id === existing.id)!;
    return { apiKeyStore, existing, storedKey };
  }

  function signedInAs(userId: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id: userId, email: "owner@example.com" })),
    );
  }

  it("checks out and fulfills the same key without minting another or replacing its acquisition source", async () => {
    const { apiKeyStore, existing, storedKey } = await existingFreeKeyStore();
    const before = await storedKey();
    signedInAs("user_existing");
    const calls: Array<Record<string, unknown>> = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({
        calls,
        checkoutSession: {
          id: "cs_existing",
          status: "complete",
          paymentStatus: "paid",
          customerId: "cus_existing",
          subscriptionId: "sub_existing",
          plan: "builder",
          apiKeyId: existing.id,
          userId: "user_existing",
          attribution: { ref: "g1-402" },
        },
      }),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    await request(app)
      .post("/v1/billing/checkout")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({
        plan: "builder",
        promotionCode: "RIDEORDIE",
        customerEmail: "owner@example.com",
        apiKeyId: existing.id,
        attribution: { ref: "g1-402" },
      })
      .expect(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      apiKeyId: existing.id,
      userId: "user_existing",
      attribution: expect.objectContaining({ ref: "g1-402" }),
    });

    const provisioned = await request(app)
      .post("/v1/billing/provision")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ sessionId: "cs_existing" })
      .expect(201);

    expect(provisioned.body.apiKey).toEqual({
      id: existing.id,
      name: "Agent key",
      keyPrefix: existing.keyPrefix,
    });
    expect(await apiKeyStore.list("user_existing")).toHaveLength(1);
    const upgraded = await apiKeyStore.lookup(existing.key);
    expect(upgraded?.id).toBe(existing.id);
    expect(upgraded?.billing).toMatchObject({
      plan: "builder",
      status: "active",
      source: "stripe",
      checkoutSessionId: "cs_existing",
    });
    expect(upgraded?.billing.trialExpiresAt).toBeUndefined();
    const after = await storedKey();
    expect(after.acquisitionAttribution).toEqual(acquisition);
    expect(after.acquisitionAttributionRecordedAt).toBe(
      before.acquisitionAttributionRecordedAt,
    );
    expect(after.keyFingerprint).toBe(before.keyFingerprint);
    expect(after.keyHash).toBe(before.keyHash);
  });

  it("fulfills the same existing key from the signed webhook and keeps its acquisition source", async () => {
    const { apiKeyStore, existing, storedKey } = await existingFreeKeyStore();
    const before = await storedKey();
    const secret = "whsec_existing";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ webhookSecret: secret }),
    });
    const payload = ownedPaidCheckoutPayload({
      eventId: "evt_existing",
      sessionId: "cs_existing_webhook",
      apiKeyId: existing.id,
      userId: "user_existing",
      created: 1787191200,
      attribution: { ref: "g1-welcome" },
    });

    const response = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"))
      .expect(200);

    expect(response.body.affectedApiKeys).toBe(1);
    expect(await apiKeyStore.list("user_existing")).toHaveLength(1);
    expect((await apiKeyStore.lookup(existing.key))?.billing).toMatchObject({
      plan: "builder",
      source: "stripe",
      checkoutSessionId: "cs_existing_webhook",
    });
    const after = await storedKey();
    expect(after.acquisitionAttribution).toEqual(acquisition);
    expect(after.acquisitionAttributionRecordedAt).toBe(
      before.acquisitionAttributionRecordedAt,
    );
  });

  it("rejects checkout and fulfillment for a Free key the signed-in user does not own", async () => {
    const { apiKeyStore, existing, storedKey } =
      await existingFreeKeyStore("user_owner");
    signedInAs("user_intruder");
    const calls: unknown[] = [];
    const secret = "whsec_foreign";
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({
        calls,
        webhookSecret: secret,
        checkoutSession: {
          id: "cs_foreign",
          status: "complete",
          paymentStatus: "paid",
          customerId: "cus_foreign",
          subscriptionId: "sub_foreign",
          plan: "builder",
          apiKeyId: existing.id,
          userId: "user_intruder",
        },
      }),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    const checkout = await request(app)
      .post("/v1/billing/checkout")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ plan: "builder", customerEmail: "intruder@example.com", apiKeyId: existing.id })
      .expect(403);
    expect(checkout.body.error.code).toBe("forbidden");
    expect(calls).toEqual([]);

    const provision = await request(app)
      .post("/v1/billing/provision")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ sessionId: "cs_foreign" });
    expect(provision.status).toBeGreaterThanOrEqual(400);

    const payload = ownedPaidCheckoutPayload({
      eventId: "evt_foreign",
      sessionId: "cs_foreign_webhook",
      apiKeyId: existing.id,
      userId: "user_intruder",
      created: 1787191200,
    });
    const webhook = await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", signPayload(payload, secret))
      .set("content-type", "application/json")
      .send(payload.toString("utf8"));
    expect(webhook.status).toBeGreaterThanOrEqual(400);

    const untouched = await apiKeyStore.getOwnedRecord("user_owner", existing.id);
    expect(untouched?.billing.plan).toBe("free");
    expect(untouched?.billing.checkoutSessionId).toBeUndefined();
    expect((await storedKey()).acquisitionAttribution).toEqual(acquisition);
  });

  it("pauses publishing on an upgraded key after cancellation and lets the same key subscribe again", async () => {
    const { apiKeyStore, existing } = await existingFreeKeyStore();
    signedInAs("user_existing");
    const secret = "whsec_resubscribe";
    const subscriptions = new Map<string, Record<string, unknown>>([
      ["sub_first", { id: "sub_first", customer: "cus_first", status: "active", metadata: { plan: "builder" } }],
      ["sub_second", { id: "sub_second", customer: "cus_second", status: "active", metadata: { plan: "builder" } }],
    ]);
    const completed = (n: "first" | "second"): CheckoutSessionCompletion => ({
      id: `cs_${n}`,
      status: "complete",
      paymentStatus: "paid",
      customerId: `cus_${n}`,
      subscriptionId: `sub_${n}`,
      plan: "builder",
      apiKeyId: existing.id,
      userId: "user_existing",
    });
    const checkouts: Array<Record<string, unknown>> = [];
    const billingClient: BillingClient = {
      ...createBillingClient({ webhookSecret: secret }),
      async retrieveSubscription(id) {
        const current = subscriptions.get(id);
        if (!current) throw new Error("Unknown fixture subscription");
        return current;
      },
      async retrieveCheckoutSession(id) {
        if (id !== "cs_first" && id !== "cs_second") throw new Error("Unknown fixture session");
        return completed(id === "cs_first" ? "first" : "second");
      },
      async createCheckoutSession(input) {
        checkouts.push({ ...input });
        return { id: `cs_started_${checkouts.length}`, url: "https://checkout.stripe.test/session" };
      },
    };
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient,
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });
    const checkout = () =>
      request(app)
        .post("/v1/billing/checkout")
        .set("authorization", "Bearer eyJ.supabase-session-token")
        .send({ plan: "builder", customerEmail: "owner@example.com", apiKeyId: existing.id });
    const provision = (sessionId: string) =>
      request(app)
        .post("/v1/billing/provision")
        .set("authorization", "Bearer eyJ.supabase-session-token")
        .send({ sessionId });
    const webhook = (event: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(event));
      return request(app)
        .post("/v1/billing/webhook")
        .set("stripe-signature", signPayload(payload, secret))
        .set("content-type", "application/json")
        .send(payload.toString("utf8"));
    };

    await checkout().expect(201);
    await provision("cs_first").expect(201);
    expect((await apiKeyStore.lookup(existing.key))?.billing).toMatchObject({
      plan: "builder",
      status: "active",
      checkoutSessionId: "cs_first",
    });
    // Live paid billing: a second subscription for the same key is refused.
    expect((await checkout().expect(409)).body.error.code).toBe("already_subscribed");
    expect(checkouts).toHaveLength(1);

    subscriptions.set("sub_first", { ...subscriptions.get("sub_first"), status: "canceled" });
    await webhook({
      id: "evt_first_deleted",
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_first", customer: "cus_first", status: "canceled" } },
    }).expect(200);

    expect((await apiKeyStore.lookup(existing.key))?.billing).toMatchObject({
      plan: "builder",
      status: "canceled",
      source: "stripe",
    });
    // The key and its connections stay, but Free pauses publishing.
    expect(await apiKeyStore.checkPublishAttempt(existing.id, "bluesky")).toMatchObject({
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: "Your subscription has ended. Choose a plan to keep publishing.",
      entitlements: { plan: "free", monthlyPublishLimit: 0, platformTypeLimit: 0, engagement: false },
    });
    const publishAfterCancel = () =>
      request(app)
        .post("/v1/publish")
        .set("x-api-key", existing.key)
        .send({
          accountId: "acct_test",
          platform: "instagram",
          text: "Publishing after cancellation",
          mediaUrls: [],
          scheduledAt: null,
        });
    const paused = await publishAfterCancel().expect(402);
    expect(paused.body).toMatchObject({
      ok: false,
      error: {
        code: "plan_limit_exceeded",
        message: "Your subscription has ended. Choose a plan to keep publishing.",
      },
      upgrade_url: "https://socialfanout.com/signup?plan=builder&ref=g1-402",
    });

    await checkout().expect(201);
    expect(checkouts).toHaveLength(2);
    expect(checkouts[1]).toMatchObject({ apiKeyId: existing.id, userId: "user_existing" });
    await provision("cs_second").expect(201);
    expect(await apiKeyStore.list("user_existing")).toHaveLength(1);
    expect((await apiKeyStore.lookup(existing.key))?.billing).toMatchObject({
      plan: "builder",
      status: "active",
      source: "stripe",
      checkoutSessionId: "cs_second",
      stripeCustomerId: "cus_second",
      stripeSubscriptionId: "sub_second",
    });

    // The same key publishes again on the new subscription.
    await publishAfterCancel().expect(202);

    // Late events for the ended subscription no longer match the rebound key.
    const late = await webhook({
      id: "evt_first_late_invoice",
      type: "invoice.payment_failed",
      data: { object: { id: "in_first", subscription: "sub_first", customer: "cus_first" } },
    }).expect(200);
    expect(late.body.affectedApiKeys).toBe(0);
    expect((await apiKeyStore.lookup(existing.key))?.billing.status).toBe("active");
    // Paid history keeps the reverse trial used after fulfillment removed it.
    await apiKeyStore.revoke(existing.id, "user_existing");
    expect(await apiKeyStore.userHasUsedTrial("user_existing")).toBe(true);
  });

  it("never rebinds a canceled key back to an older checkout whose subscription also ended", async () => {
    const { apiKeyStore, existing, storedKey } = await existingFreeKeyStore();
    signedInAs("user_existing");
    const secret = "whsec_replay_older";
    const subscriptions = new Map<string, Record<string, unknown>>([
      ["sub_a", { id: "sub_a", customer: "cus_a", status: "active", metadata: { plan: "builder" } }],
      ["sub_b", { id: "sub_b", customer: "cus_b", status: "active", metadata: { plan: "builder" } }],
    ]);
    const completed = (n: "a" | "b"): CheckoutSessionCompletion => ({
      id: `cs_${n}`,
      status: "complete",
      paymentStatus: "paid",
      customerId: `cus_${n}`,
      subscriptionId: `sub_${n}`,
      plan: "builder",
      apiKeyId: existing.id,
      userId: "user_existing",
    });
    const billingClient: BillingClient = {
      ...createBillingClient({ webhookSecret: secret }),
      async retrieveSubscription(id) {
        const current = subscriptions.get(id);
        if (!current) throw new Error("Unknown fixture subscription");
        return current;
      },
      async retrieveCheckoutSession(id) {
        if (id !== "cs_a" && id !== "cs_b") throw new Error("Unknown fixture session");
        return completed(id === "cs_a" ? "a" : "b");
      },
    };
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient,
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });
    const provision = (sessionId: string) =>
      request(app)
        .post("/v1/billing/provision")
        .set("authorization", "Bearer eyJ.supabase-session-token")
        .send({ sessionId });
    const webhook = (event: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(event));
      return request(app)
        .post("/v1/billing/webhook")
        .set("stripe-signature", signPayload(payload, secret))
        .set("content-type", "application/json")
        .send(payload.toString("utf8"));
    };
    const cancel = async (n: "a" | "b") => {
      subscriptions.set(`sub_${n}`, { ...subscriptions.get(`sub_${n}`), status: "canceled" });
      await webhook({
        id: `evt_${n}_deleted`,
        type: "customer.subscription.deleted",
        data: { object: { id: `sub_${n}`, customer: `cus_${n}`, status: "canceled" } },
      }).expect(200);
    };

    // Key K: session A, A canceled, K rebound to session B, B canceled.
    await provision("cs_a").expect(201);
    await cancel("a");
    await provision("cs_b").expect(201);
    await cancel("b");
    const rebound = (await storedKey()).billing;
    expect(rebound).toMatchObject({
      plan: "builder",
      status: "canceled",
      checkoutSessionId: "cs_b",
      stripeCustomerId: "cus_b",
      stripeSubscriptionId: "sub_b",
    });

    // Replaying session A from the browser return page takes nothing back.
    const browserReplay = await provision("cs_a").expect(200);
    expect(browserReplay.body.fulfillment).toBe("already_fulfilled");
    expect(browserReplay.body.billing).toMatchObject({ plan: "builder", status: "canceled" });
    expect((await storedKey()).billing).toEqual(rebound);

    // A signed paid replay of session A is processed without touching the key.
    const signedReplay = await webhook({
      id: "evt_a_checkout_replayed",
      type: "checkout.session.completed",
      created: 1_778_000_000,
      data: {
        object: {
          id: "cs_a",
          status: "complete",
          payment_status: "paid",
          customer: "cus_a",
          subscription: "sub_a",
          metadata: {
            product: "social_publisher_api",
            plan: "builder",
            fulfillment_version: "owned_key_v1",
            api_key_id: existing.id,
            user_id: "user_existing",
          },
        },
      },
    }).expect(200);
    expect(signedReplay.body.affectedApiKeys).toBe(0);
    expect((await storedKey()).billing).toEqual(rebound);
    // Still canceled, so publishing stays paused rather than coming back paid.
    expect(await apiKeyStore.checkPublishAttempt(existing.id, "bluesky")).toMatchObject({
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: "Your subscription has ended. Choose a plan to keep publishing.",
      entitlements: { plan: "free", monthlyPublishLimit: 0, platformTypeLimit: 0, engagement: false },
    });
  });

  it.each([
    ["copied from another paid key", { plan: "builder", status: "active", source: "stripe", stripeCustomerId: "cus_paid", stripeSubscriptionId: "sub_paid" }],
    ["past due", { plan: "builder", status: "past_due", source: "stripe", stripeCustomerId: "cus_paid", stripeSubscriptionId: "sub_paid" }],
    ["unpaid", { plan: "pro", status: "unpaid", source: "stripe", stripeCustomerId: "cus_paid", stripeSubscriptionId: "sub_paid" }],
    ["internal comp", { plan: "builder", status: "active", source: "internal" }],
  ] as const)("refuses checkout before Stripe for a key with live paid billing: %s", async (_name, billing) => {
    const apiKeyStore = createMemoryApiKeyStore();
    const paid = await apiKeyStore.create("Paid key", "user_paid", {
      billing: { ...billing, updatedAt: new Date().toISOString() },
    });
    signedInAs("user_paid");
    const calls: unknown[] = [];
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: createBillingClient({ calls }),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    const response = await request(app)
      .post("/v1/billing/checkout")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ plan: "pro", customerEmail: "owner@example.com", apiKeyId: paid.id })
      .expect(409);

    expect(response.body.error.code).toBe("already_subscribed");
    expect(calls).toEqual([]);
  });
});

// Key K is bound to a newer, live Checkout Session (cs_new). The older session
// cs_old is replayed from its success page or by a delayed first delivery of
// its signed webhook under an event id not seen before.
describe("replaying an older Checkout Session after the key moved to a newer one", () => {
  const owner = "user_winback";
  const secret = "whsec_superseded";

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function boundToNewerSession(history: "win_back" | "concurrent_checkouts") {
    const apiKeyStore = createMemoryApiKeyStore();
    const events = createMemoryBillingEventStore();
    const key = await apiKeyStore.create("Win-back key", owner, {
      billing: { plan: "free", status: "active", source: "dashboard", updatedAt: "2026-09-01T00:00:00.000Z" },
    });
    const subscriptions = new Map<string, Record<string, unknown>>([
      ["sub_old", { id: "sub_old", customer: "cus_old", status: "active", metadata: { plan: "builder" } }],
      ["sub_new", { id: "sub_new", customer: "cus_new", status: "active", metadata: { plan: "builder" } }],
    ]);
    const completed = (n: "old" | "new"): CheckoutSessionCompletion => ({
      id: `cs_${n}`,
      status: "complete",
      paymentStatus: "paid",
      customerId: `cus_${n}`,
      subscriptionId: `sub_${n}`,
      plan: "builder",
      apiKeyId: key.id,
      userId: owner,
    });
    const billingClient: BillingClient = {
      ...createBillingClient({ webhookSecret: secret }),
      async retrieveSubscription(id) {
        const current = subscriptions.get(id);
        if (!current) throw new Error("Unknown fixture subscription");
        return current;
      },
      async retrieveCheckoutSession(id) {
        if (id !== "cs_old" && id !== "cs_new") throw new Error("Unknown fixture session");
        return completed(id === "cs_old" ? "old" : "new");
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id: owner, email: "winback@example.com" })),
    );
    const recordConversion = vi.fn(async () => ({ status: "skipped" as const, reason: "fixture" }));
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingEventStore: events,
      billingClient,
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
      openAiAdsConversions: { isConfigured: () => true, recordStripeWebhook: recordConversion },
    });
    const provision = (sessionId: string) =>
      request(app)
        .post("/v1/billing/provision")
        .set("authorization", "Bearer eyJ.supabase-session-token")
        .send({ sessionId });
    const webhook = (event: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(event));
      return request(app)
        .post("/v1/billing/webhook")
        .set("stripe-signature", signPayload(payload, secret))
        .set("content-type", "application/json")
        .send(payload.toString("utf8"));
    };
    const setOldStatus = (status: string) =>
      subscriptions.set("sub_old", { ...subscriptions.get("sub_old"), status });
    const oldCheckoutCompleted = (eventId: string) =>
      webhook({
        id: eventId,
        type: "checkout.session.completed",
        created: 1_789_000_000,
        data: {
          object: {
            id: "cs_old",
            status: "complete",
            payment_status: "paid",
            customer: "cus_old",
            subscription: "sub_old",
            metadata: {
              product: "social_publisher_api",
              plan: "builder",
              fulfillment_version: "owned_key_v1",
              api_key_id: key.id,
              user_id: owner,
            },
          },
        },
      });
    const billing = async () => (await apiKeyStore.getOwnedRecord(owner, key.id))!.billing;

    if (history === "win_back") {
      // K on cs_old, cs_old's subscription canceled, K re-subscribed on cs_new.
      await provision("cs_old").expect(201);
      setOldStatus("canceled");
      await webhook({
        id: "evt_old_deleted",
        type: "customer.subscription.deleted",
        data: { object: { id: "sub_old", customer: "cus_old", status: "canceled" } },
      }).expect(200);
    }
    // Otherwise two checkouts completed for the same Free key and cs_new was
    // fulfilled first, leaving cs_old's subscription live and unbound.
    await provision("cs_new").expect(201);
    const bound = await billing();
    expect(bound).toMatchObject({
      plan: "builder",
      status: "active",
      source: "stripe",
      checkoutSessionId: "cs_new",
      stripeCustomerId: "cus_new",
      stripeSubscriptionId: "sub_new",
    });
    const fulfill = vi.spyOn(apiKeyStore, "fulfillStripeCheckout");
    const reconcile = vi.spyOn(apiKeyStore, "updateBillingForStripeReference");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    recordConversion.mockClear();
    return {
      events, bound, billing, provision, oldCheckoutCompleted, setOldStatus,
      fulfill, reconcile, warn, error, recordConversion,
    };
  }

  const loggedEvents = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map(([line]) => {
      try {
        return JSON.parse(String(line)) as Record<string, unknown>;
      } catch {
        return {};
      }
    });

  it("answers 409 checkout_superseded to a browser replay whose subscription ended", async () => {
    const h = await boundToNewerSession("win_back");

    const response = await h.provision("cs_old").expect(409);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "checkout_superseded",
        message: "This key is already on another subscription. Your key and billing were not changed.",
      },
    });
    expect(JSON.stringify(response.body)).not.toMatch(/cs_new|sub_new|cus_new/);
    expect(await h.billing()).toEqual(h.bound);
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(loggedEvents(h.warn)).toContainEqual(expect.objectContaining({
      event: "checkout_superseded", source: "provision", sessionId: "cs_old",
      subscriptionStatus: "canceled", reason: "bound_to_other_session",
    }));
    expect(h.error).not.toHaveBeenCalled();
  });

  it("answers 409 checkout_conflict to a browser replay whose subscription is still live", async () => {
    const h = await boundToNewerSession("concurrent_checkouts");

    const response = await h.provision("cs_old").expect(409);

    expect(response.body.ok).toBe(false);
    expect(response.body.error.code).toBe("checkout_conflict");
    expect(response.body.error.message).toMatch(/Contact support; nothing on your key was changed\.$/);
    expect(JSON.stringify(response.body)).not.toMatch(/cs_new|sub_new|cus_new|already bound/);
    expect(await h.billing()).toEqual(h.bound);
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(loggedEvents(h.error)).toContainEqual(expect.objectContaining({
      event: "checkout_binding_conflict", source: "provision", sessionId: "cs_old",
      subscriptionStatus: "active", reason: "bound_to_other_session",
    }));
  });

  it("acknowledges a delayed signed delivery whose subscription ended, without receipts or reconciliation", async () => {
    const h = await boundToNewerSession("win_back");

    const response = await h.oldCheckoutCompleted("evt_old_checkout_delayed").expect(200);

    expect(response.body).toMatchObject({ ok: true, received: true, affectedApiKeys: 0, ignored: "checkout_superseded" });
    expect(response.body.duplicate).toBeUndefined();
    // Never fulfilled, so not reported as a new subscription conversion.
    expect(h.recordConversion).not.toHaveBeenCalled();
    const [recorded] = (await h.events.list()).filter((row) => row.eventId === "evt_old_checkout_delayed");
    expect(recorded).toMatchObject({ status: "processed", affectedApiKeys: 0, errorMessage: null });
    expect(await h.billing()).toEqual(h.bound);
    // The atomic fulfillment, the only writer of paid receipts, refused cs_old.
    expect(h.fulfill).toHaveBeenCalledTimes(1);
    expect(h.fulfill.mock.calls[0][0]).toMatchObject({
      checkoutSessionId: "cs_old",
      paidReceipt: { stripeEventId: "evt_old_checkout_delayed" },
    });
    expect(h.fulfill.mock.settledResults[0]).toMatchObject({ type: "rejected" });
    expect(h.fulfill.mock.settledResults[0].value).toBeInstanceOf(CheckoutBindingConflictError);
    // No reconciliation runs for the ended subscription (or anything else).
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(loggedEvents(h.warn)).toContainEqual(expect.objectContaining({
      event: "checkout_superseded", source: "webhook", eventId: "evt_old_checkout_delayed",
      sessionId: "cs_old", subscriptionStatus: "canceled", reason: "bound_to_other_session",
    }));
    expect(h.error).not.toHaveBeenCalled();
  });

  it("still answers a same-id resend of the acknowledged delivery as a duplicate", async () => {
    const h = await boundToNewerSession("win_back");
    await h.oldCheckoutCompleted("evt_old_checkout_delayed").expect(200);

    const resend = await h.oldCheckoutCompleted("evt_old_checkout_delayed").expect(200);

    expect(resend.body).toMatchObject({ ok: true, affectedApiKeys: 0, duplicate: true });
    expect(h.fulfill).toHaveBeenCalledTimes(1);
    expect(await h.billing()).toEqual(h.bound);
  });

  it("keeps failing a signed delivery whose subscription is still live until that subscription ends", async () => {
    const h = await boundToNewerSession("concurrent_checkouts");

    const response = await h.oldCheckoutCompleted("evt_old_checkout_live").expect(500);

    expect(response.body.error.code).toBe("internal_error");
    expect(h.recordConversion).not.toHaveBeenCalled();
    const failed = (await h.events.list()).find((row) => row.eventId === "evt_old_checkout_live");
    expect(failed).toMatchObject({ status: "failed", affectedApiKeys: 0 });
    expect(failed?.errorMessage).toMatch(/already bound to a different paid session/);
    expect(await h.billing()).toEqual(h.bound);
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(loggedEvents(h.error)).toContainEqual(expect.objectContaining({
      event: "checkout_binding_conflict", source: "webhook", eventId: "evt_old_checkout_live",
      sessionId: "cs_old", subscriptionStatus: "active", reason: "bound_to_other_session",
    }));

    // Stripe retries the failed event; once the duplicate subscription is
    // canceled, the retry is acknowledged and the key keeps cs_new.
    await h.oldCheckoutCompleted("evt_old_checkout_live").expect(500);
    h.setOldStatus("canceled");
    const retried = await h.oldCheckoutCompleted("evt_old_checkout_live").expect(200);
    expect(retried.body).toMatchObject({ affectedApiKeys: 0, ignored: "checkout_superseded" });
    expect(retried.body.duplicate).toBeUndefined();
    expect(h.recordConversion).not.toHaveBeenCalled();
    expect((await h.events.list()).find((row) => row.eventId === "evt_old_checkout_live"))
      .toMatchObject({ status: "processed", errorMessage: null });
    expect(await h.billing()).toEqual(h.bound);
  });

  // Every Stripe status that is not canceled can still charge or resume, so
  // only canceled (including incomplete_expired) counts as superseded.
  it.each(["trialing", "past_due", "unpaid", "incomplete", "paused"])(
    "treats a %s replayed subscription as a live conflict",
    async (status) => {
      const h = await boundToNewerSession("concurrent_checkouts");
      h.setOldStatus(status);

      const provision = await h.provision("cs_old").expect(409);
      expect(provision.body.error.code).toBe("checkout_conflict");
      const webhook = await h.oldCheckoutCompleted(`evt_old_${status}`).expect(500);
      expect(webhook.body.ignored).toBeUndefined();
      expect((await h.events.list()).find((row) => row.eventId === `evt_old_${status}`))
        .toMatchObject({ status: "failed" });
      expect(await h.billing()).toEqual(h.bound);
      expect(h.reconcile).not.toHaveBeenCalled();
      expect(h.recordConversion).not.toHaveBeenCalled();
    },
  );

  it("treats an incomplete_expired replayed subscription as superseded", async () => {
    const h = await boundToNewerSession("concurrent_checkouts");
    h.setOldStatus("incomplete_expired");

    expect((await h.provision("cs_old").expect(409)).body.error.code).toBe("checkout_superseded");
    const webhook = await h.oldCheckoutCompleted("evt_old_incomplete_expired").expect(200);
    expect(webhook.body).toMatchObject({ affectedApiKeys: 0, ignored: "checkout_superseded" });
    expect(await h.billing()).toEqual(h.bound);
  });
});

function ownedPaidCheckoutPayload(input: {
  eventId: string;
  sessionId: string;
  apiKeyId: string;
  userId: string;
  created: number;
  attribution?: Record<string, string>;
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      id: input.eventId,
      type: "checkout.session.completed",
      created: input.created,
      data: {
        object: {
          id: input.sessionId,
          status: "complete",
          payment_status: "paid",
          customer: "cus_fixture",
          subscription: "sub_fixture",
          metadata: {
            product: "social_publisher_api",
            plan: "builder",
            fulfillment_version: "owned_key_v1",
            api_key_id: input.apiKeyId,
            user_id: input.userId,
            ...Object.fromEntries(
              Object.entries(input.attribution ?? {}).map(([key, value]) => [
                `attribution_${key}`,
                value,
              ]),
            ),
          },
        },
      },
    }),
  );
}

function createBillingClient(
  options: {
    calls?: unknown[];
    webhookSecret?: string;
    checkoutSession?: CheckoutSessionCompletion;
    pricePlans?: Record<string, "starter" | "builder" | "pro">;
    subscription?: Record<string, unknown>;
  } = {},
): BillingClient {
  return {
    async retrieveSubscription(subscriptionId) {
      return options.subscription ?? {
        id: subscriptionId,
        customer: subscriptionId.replace(/^sub_/, "cus_"),
        status: "active",
      };
    },
    async createCheckoutSession(request) {
      options.calls?.push({ kind: "checkout", ...request });
      return { id: "cs_test_123", url: "https://checkout.stripe.test/session" };
    },
    async retrieveCheckoutSession(sessionId) {
      return (
        options.checkoutSession ?? {
          id: sessionId,
          status: "complete",
          paymentStatus: "paid",
          customerId: "cus_default",
          customerEmail: "customer@example.com",
          subscriptionId: "sub_default",
          plan: "builder",
        }
      );
    },
    async createPortalSession(request) {
      options.calls?.push({ kind: "portal", ...request });
      return { id: "bps_test_123", url: "https://billing.stripe.test/session" };
    },
    verifyWebhook(payload, signatureHeader) {
      const secret = options.webhookSecret ?? "whsec_test";
      if (signatureHeader !== signPayload(payload, secret)) {
        throw new Error("Stripe signature verification failed.");
      }
      return JSON.parse(payload.toString("utf8"));
    },
    planForPriceId(priceId) {
      return options.pricePlans?.[priceId];
    },
  };
}

type PlanChangeCall = {
  url: string;
  method: string;
  body?: URLSearchParams;
};

function createPlanChangeHarness(discountState: Record<string, unknown>): {
  client: BillingClient;
  calls: PlanChangeCall[];
} {
  const calls: PlanChangeCall[] = [];
  const fetchMock: typeof fetch = async (url, init) => {
    const method = init?.method ?? "GET";
    const body =
      init?.body instanceof URLSearchParams ? init.body : undefined;
    calls.push({ url: String(url), method, ...(body ? { body } : {}) });

    if (method === "GET") {
      return new Response(
        JSON.stringify({
          id: "sub_test",
          status: "active",
          items: {
            data: [{ id: "si_current", price: { id: "price_builder" } }],
          },
          ...discountState,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({
        id: "sub_test",
        status: "active",
        items: {
          data: [
            {
              id: "si_current",
              price: { id: body?.get("items[0][price]") },
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  return {
    calls,
    client: createStripeBillingClient(
      {
        stripeSecretKey: "sk_test_123",
        stripeStarterPriceId: "price_starter",
        stripeBuilderPriceId: "price_builder",
        stripeProPriceId: "price_pro",
      },
      fetchMock,
    ),
  };
}

function signPayload(payload: Buffer, secret: string): string {
  const timestamp = "1778076000";
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${payload.toString("utf8")}`)
    .digest("hex");
  return `t=${timestamp},v1=${digest}`;
}
