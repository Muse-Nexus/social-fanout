import { describe, expect, it } from "vitest";
import { createMemoryBillingEventStore } from "../src/lib/billing-event-store.js";
import { createSupabaseBillingEventStore } from "../src/lib/supabase-billing-event-store.js";

describe("billing event stores", () => {
  it("keeps processed Stripe events idempotent in memory", async () => {
    const store = createMemoryBillingEventStore();

    await expect(
      store.startProcessing({
        eventId: "evt_123",
        type: "invoice.payment_failed",
      }),
    ).resolves.toMatchObject({ action: "process" });
    await expect(store.markProcessed("evt_123", 2)).resolves.toMatchObject({
      eventId: "evt_123",
      status: "processed",
      affectedApiKeys: 2,
    });
    await expect(
      store.startProcessing({
        eventId: "evt_123",
        type: "invoice.payment_failed",
      }),
    ).resolves.toMatchObject({
      action: "skip",
      reason: "processed",
      record: { affectedApiKeys: 2 },
    });
  });

  it("writes billing webhook event state through Supabase REST", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let row: Record<string, unknown> | undefined;
    const fetchImpl = async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const normalizedUrl = String(url);
      calls.push({ url: normalizedUrl, init: init ?? {} });
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (
        init?.method === "GET" &&
        normalizedUrl.includes("event_id=eq.evt_123")
      ) {
        return jsonResponse(row ? [row] : []);
      }

      if (init?.method === "POST") {
        row = Array.isArray(body) ? body[0] : body;
        return jsonResponse([row]);
      }

      if (init?.method === "PATCH") {
        row = { ...row, ...body };
        return jsonResponse([row]);
      }

      return jsonResponse([]);
    };
    const store = createSupabaseBillingEventStore({
      url: "https://example.supabase.co/",
      serviceRoleKey: "service-role-key",
      fetchImpl: fetchImpl as typeof fetch,
    });

    await store.startProcessing({
      eventId: "evt_123",
      type: "invoice.payment_failed",
    });
    await store.markProcessed("evt_123", 1);

    expect(
      calls.map((call) => `${call.init.method} ${new URL(call.url).pathname}`),
    ).toEqual([
      "GET /rest/v1/billing_webhook_events",
      "POST /rest/v1/billing_webhook_events",
      "PATCH /rest/v1/billing_webhook_events",
    ]);
    expect(calls[1].init.headers).toMatchObject({
      apikey: "service-role-key",
      Authorization: "Bearer service-role-key",
      Prefer: "return=representation",
    });
    expect(row).toMatchObject({
      event_id: "evt_123",
      type: "invoice.payment_failed",
      status: "processed",
      affected_api_keys: 1,
    });
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
