import { describe, expect, it, vi } from "vitest";
import type { BillingWebhookEvent } from "../src/lib/billing.js";
import { createMemoryOpenAiAdsConversionStore } from "../src/lib/openai-ads-conversion-store.js";
import { createOpenAiAdsConversions } from "../src/lib/openai-ads-conversions.js";
import { createSupabaseOpenAiAdsConversionStore } from "../src/lib/supabase-openai-ads-conversion-store.js";

describe("OpenAI Ads conversions", () => {
  it("stays inert until Ads Manager credentials are configured", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const conversions = createOpenAiAdsConversions({
      store: createMemoryOpenAiAdsConversionStore(),
      fetchImpl,
    });

    expect(conversions.isConfigured()).toBe(false);
    await expect(
      conversions.recordStripeWebhook(eligibleEvent()),
    ).resolves.toEqual({
      status: "skipped",
      reason: "not_configured",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects test-mode and ineligible Stripe events", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const conversions = createOpenAiAdsConversions({
      pixelId: "pixel_123",
      apiKey: "capi_secret",
      store: createMemoryOpenAiAdsConversionStore(),
      fetchImpl,
    });

    await expect(
      conversions.recordStripeWebhook(
        eligibleEvent({ livemode: false }),
      ),
    ).resolves.toEqual({
      status: "skipped",
      reason: "not_eligible",
    });
    await expect(
      conversions.recordStripeWebhook(
        eligibleEvent({ type: "invoice.paid" }),
      ),
    ).resolves.toEqual({
      status: "skipped",
      reason: "not_eligible",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("validates a privacy-minimized subscription conversion with attribution", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"received":1}', { status: 200 }));
    const store = createMemoryOpenAiAdsConversionStore();
    const conversions = createOpenAiAdsConversions({
      pixelId: "pixel_123",
      apiKey: "capi_secret",
      sourceUrl: "https://socialfanout.com/signup?checkout=success",
      store,
      fetchImpl,
    });

    await expect(
      conversions.recordStripeWebhook(eligibleEvent()),
    ).resolves.toMatchObject({
      status: "validated",
      eventId: "evt_live_123",
      conversionId: "cs_live_123",
      httpStatus: 200,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchImpl.mock.calls[0]!;
    expect(String(requestUrl)).toBe(
      "https://bzr.openai.com/v1/events?pid=pixel_123",
    );
    expect(requestInit).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Bearer capi_secret",
        "Content-Type": "application/json",
      },
    });
    const body = JSON.parse(String(requestInit?.body));
    expect(body).toEqual({
      validate_only: true,
      events: [
        {
          id: "cs_live_123",
          type: "subscription_created",
          timestamp_ms: 1785189600000,
          oppref: "opp_ride_or_die",
          source_url:
            "https://socialfanout.com/signup?checkout=success",
          action_source: "web",
          data: {
            type: "plan_enrollment",
            plan_id: "builder",
            amount: 999,
            currency: "USD",
          },
        },
      ],
    });
    expect(JSON.stringify(body)).not.toContain("customer@example.com");
    expect(body.events[0]).not.toHaveProperty("user");

    await expect(store.list()).resolves.toEqual([
      expect.objectContaining({
        eventId: "evt_live_123",
        conversionId: "cs_live_123",
        status: "validated",
        attemptCount: 1,
        validationOnly: true,
        hasOppref: true,
      }),
    ]);
  });

  it("deduplicates successful delivery and retries failed delivery", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("upstream error", { status: 500 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const store = createMemoryOpenAiAdsConversionStore();
    const conversions = createOpenAiAdsConversions({
      pixelId: "pixel_123",
      apiKey: "capi_secret",
      validateOnly: false,
      store,
      fetchImpl,
    });
    const event = eligibleEvent();

    await expect(
      conversions.recordStripeWebhook(event),
    ).resolves.toMatchObject({
      status: "failed",
      httpStatus: 500,
    });
    await expect(
      conversions.recordStripeWebhook(event),
    ).resolves.toMatchObject({
      status: "delivered",
      httpStatus: 200,
    });
    await expect(
      conversions.recordStripeWebhook(event),
    ).resolves.toEqual({
      status: "already_recorded",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(store.list()).resolves.toEqual([
      expect.objectContaining({
        status: "delivered",
        attemptCount: 2,
        validationOnly: false,
      }),
    ]);
  });

  it("persists delivery receipts through service-role-only Supabase REST", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let row: Record<string, unknown> | undefined;
    const fetchImpl = async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const normalizedUrl = String(url);
      const normalizedInit = init ?? {};
      calls.push({ url: normalizedUrl, init: normalizedInit });
      const body = normalizedInit.body
        ? JSON.parse(String(normalizedInit.body))
        : undefined;

      if (
        normalizedInit.method === undefined &&
        normalizedUrl.includes("event_id=eq.evt_live_123")
      ) {
        return jsonResponse(row ? [row] : []);
      }
      if (normalizedInit.method === "POST") {
        row = Array.isArray(body) ? body[0] : body;
        return jsonResponse([row]);
      }
      if (normalizedInit.method === "PATCH") {
        row = { ...row, ...body };
        return jsonResponse([row]);
      }
      return jsonResponse([]);
    };
    const store = createSupabaseOpenAiAdsConversionStore({
      url: "https://example.supabase.co/",
      serviceRoleKey: "service-role-key",
      fetchImpl: fetchImpl as typeof fetch,
    });

    await expect(
      store.startAttempt({
        eventId: "evt_live_123",
        conversionId: "cs_live_123",
        conversionType: "subscription_created",
        validationOnly: true,
        planId: "builder",
        amount: 999,
        currency: "USD",
        hasOppref: true,
      }),
    ).resolves.toMatchObject({ action: "deliver" });
    await expect(
      store.markDelivered("evt_live_123", 200, true),
    ).resolves.toMatchObject({
      eventId: "evt_live_123",
      status: "validated",
      lastHttpStatus: 200,
    });

    expect(
      calls.map(
        (call) =>
          `${call.init.method ?? "GET"} ${new URL(call.url).pathname}`,
      ),
    ).toEqual([
      "GET /rest/v1/openai_ads_conversion_events",
      "POST /rest/v1/openai_ads_conversion_events",
      "PATCH /rest/v1/openai_ads_conversion_events",
    ]);
    expect(calls[1]?.init.headers).toMatchObject({
      apikey: "service-role-key",
      Authorization: "Bearer service-role-key",
      Prefer: "resolution=merge-duplicates,return=representation",
    });
    expect(row).toMatchObject({
      event_id: "evt_live_123",
      conversion_id: "cs_live_123",
      status: "validated",
      attempt_count: 1,
      last_http_status: 200,
    });
  });
});

function eligibleEvent(
  overrides: Partial<BillingWebhookEvent> = {},
): BillingWebhookEvent {
  return {
    id: "evt_live_123",
    type: "checkout.session.completed",
    created: 1785189600,
    livemode: true,
    data: {
      object: {
        id: "cs_live_123",
        status: "complete",
        payment_status: "paid",
        amount_total: 999,
        currency: "usd",
        customer_details: { email: "customer@example.com" },
        metadata: {
          product: "social_publisher_api",
          plan: "builder",
          attribution_oppref: "opp_ride_or_die",
        },
      },
    },
    ...overrides,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
