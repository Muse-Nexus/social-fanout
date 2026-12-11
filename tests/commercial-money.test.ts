import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { BillingClient, BillingWebhookEvent } from "../src/lib/billing.js";
import {
  parseCommercialMoneyEvent,
  type CommercialMoneyEventSnapshot,
  type CommercialMoneyStore,
} from "../src/lib/commercial-money.js";
import { createMemoryCommercialMoneyStore } from "../src/lib/commercial-money-store.js";
import { createSupabaseCommercialMoneyStore } from "../src/lib/supabase-commercial-money-store.js";
import { createTestAdapter } from "./helpers.js";

describe("commercial money evidence", () => {
  it.each(["checkout.session.completed", "checkout.session.async_payment_succeeded"])("parses gross checkout value without calling it collected or recognized revenue: %s", (eventType) => {
    expect(
      parseCommercialMoneyEvent(
        stripeEvent(eventType, {
          id: "cs_live_1",
          status: "complete",
          payment_status: "paid",
          amount_total: 999,
          currency: "usd",
          subscription: "sub_1",
          invoice: "in_1",
          metadata: {
            product: "social_publisher_api",
            fulfillment_version: "owned_key_v1",
            api_key_id: "key_1",
          },
        }),
      ),
    ).toMatchObject({
      economicObjectType: "checkout_session",
      economicObjectId: "cs_live_1",
      kind: "gross_checkout_value",
      status: "succeeded",
      amountMinor: 999,
      currency: "USD",
      apiKeyId: "key_1",
      subscriptionId: "sub_1",
      invoiceId: "in_1",
    });
  });

  it("parses current subscription invoice metadata and payment references", () => {
    expect(
      parseCommercialMoneyEvent(
        stripeEvent("invoice.paid", {
          id: "in_1",
          amount_paid: 999,
          currency: "usd",
          parent: {
            type: "subscription_details",
            subscription_details: {
              subscription: "sub_1",
              metadata: {
                product: "social_publisher_api",
                api_key_id: "key_1",
              },
            },
          },
          payments: {
            data: [
              { payment: { payment_intent: "pi_1", charge: "ch_1" } },
            ],
          },
        }),
      ),
    ).toMatchObject({
      kind: "cash_collected",
      economicObjectType: "invoice",
      economicObjectId: "in_1",
      amountMinor: 999,
      apiKeyId: "key_1",
      subscriptionId: "sub_1",
      paymentIntentId: "pi_1",
      chargeId: "ch_1",
    });
  });

  it("captures only explicit refund states and dispute fund movements", () => {
    expect(
      parseCommercialMoneyEvent(
        stripeEvent("refund.updated", {
          id: "re_1",
          amount: 250,
          currency: "usd",
          status: "succeeded",
          payment_intent: "pi_1",
          charge: "ch_1",
        }),
      ),
    ).toMatchObject({ kind: "refund", status: "succeeded", amountMinor: 250 });

    expect(
      parseCommercialMoneyEvent(
        stripeEvent("charge.dispute.funds_withdrawn", {
          id: "du_1",
          amount: 999,
          currency: "usd",
          payment_intent: "pi_1",
          charge: "ch_1",
        }),
      ),
    ).toMatchObject({ kind: "dispute_withdrawal", status: "withdrawn" });
    expect(
      parseCommercialMoneyEvent(
        stripeEvent("charge.dispute.funds_reinstated", {
          id: "du_1",
          amount: 999,
          currency: "usd",
          payment_intent: "pi_1",
          charge: "ch_1",
        }),
      ),
    ).toMatchObject({
      kind: "dispute_reinstatement",
      status: "reinstated",
    });
  });

  it.each(["invoice.paid", "invoice.payment_succeeded"])(
    "does not count manual settlement or absent Stripe payment evidence as cash for %s",
    (type) => {
      expect(parseCommercialMoneyEvent(stripeEvent(type, {
        ...invoiceObject(), paid_out_of_band: true,
      }))).toBeUndefined();
      expect(parseCommercialMoneyEvent(stripeEvent(type, {
        ...invoiceObject(), payment_intent: null, charge: null,
      }))).toBeUndefined();
      expect(parseCommercialMoneyEvent(stripeEvent(type, {
        ...invoiceObject(), payment_intent: null, charge: null,
        payments: { data: [{ payment: { type: "payment_record", payment_record: "pyr_manual" } }] },
      }))).toBeUndefined();
      expect(parseCommercialMoneyEvent(stripeEvent(type, {
        ...invoiceObject(), paid_out_of_band: false,
      }))).toMatchObject({ kind: "cash_collected", paymentIntentId: "pi_1", chargeId: "ch_1" });
    },
  );

  it("deduplicates invoice aliases and keeps the latest refund state", async () => {
    const store = createMemoryCommercialMoneyStore({
      now: () => new Date("2026-09-26T12:00:00.000Z"),
      resolveSources: async () => ({
        acquisitionSource: "claude",
        connectorSource: "openai",
      }),
      resolveSubjectClass: async () => "external",
    });
    const paymentSucceeded = parsed(
      stripeEvent("invoice.payment_succeeded", invoiceObject()),
    );
    const invoicePaid = parsed(
      stripeEvent("invoice.paid", invoiceObject(), {
        id: "evt_invoice_paid",
        created: 1785189601,
      }),
    );
    await store.record(paymentSucceeded);
    await store.record(invoicePaid);

    await store.record(
      parsed(
        stripeEvent("refund.created", {
          id: "re_1",
          amount: 250,
          currency: "usd",
          status: "pending",
          payment_intent: "pi_1",
          charge: "ch_1",
        }),
      ),
    );
    await store.record(
      parsed(
        stripeEvent(
          "refund.updated",
          {
            id: "re_1",
            amount: 250,
            currency: "usd",
            status: "succeeded",
            payment_intent: "pi_1",
            charge: "ch_1",
          },
          { id: "evt_refund_updated", created: 1785189602 },
        ),
      ),
    );

    const receipts = await store.collect();
    expect(receipts).toHaveLength(2);
    expect(receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subjectClass: "external",
          acquisitionSource: "claude",
          connectorSource: "openai",
          kind: "cash_collected",
          amountMinor: 999,
          currency: "USD",
        }),
        expect.objectContaining({
          kind: "refund",
          status: "succeeded",
          amountMinor: 250,
          currency: "USD",
        }),
      ]),
    );
    expect(receipts[0]).not.toHaveProperty("stripeEventId");
    expect(receipts[0]).not.toHaveProperty("apiKeyId");
  });

  it("persists through service-role RPCs and collects only privacy-safe rows", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const snapshot = snapshotRow();
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ url: String(url), body });
      if (String(url).endsWith("/get_connector_money_receipts")) {
        return Response.json([
          {
            money_receipt: `sfm_${"a".repeat(64)}`,
            key_receipt: `sfk_${"b".repeat(64)}`,
            subject_class: "external",
            acquisition_source: "claude",
            connector_source: "openai",
            kind: "cash_collected",
            status: "succeeded",
            amount_minor: 999,
            currency: "USD",
            livemode: true,
            occurred_at: "2026-07-27T02:00:00.000Z",
          },
        ]);
      }
      return Response.json(snapshot);
    });
    const store = createSupabaseCommercialMoneyStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(store.record(parsed(stripeEvent("invoice.paid", invoiceObject()))))
      .resolves.toMatchObject({ kind: "cash_collected", amountMinor: 999 });
    const receipts = await store.collect();
    expect(receipts).toEqual([
      expect.objectContaining({
        moneyReceipt: `sfm_${"a".repeat(64)}`,
        keyReceipt: `sfk_${"b".repeat(64)}`,
        amountMinor: 999,
      }),
    ]);
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/rest/v1/rpc/record_commercial_money_event_snapshot",
      "/rest/v1/rpc/get_connector_money_receipts",
    ]);
    expect(calls[0]?.body).toMatchObject({
      p_kind: "cash_collected",
      p_amount_minor: 999,
      p_currency: "USD",
      p_api_key_id: "key_1",
    });
    expect(receipts[0]).not.toHaveProperty("stripe_event_id");
  });

  it.each([
    ["refund.updated", "refund", "succeeded"],
    ["charge.dispute.funds_withdrawn", "dispute_withdrawal", "withdrawn"],
    ["charge.dispute.funds_reinstated", "dispute_reinstatement", "reinstated"],
  ])("reconciles an early %s without requiring Stripe redelivery", async (type, kind, status) => {
    const store = createMemoryCommercialMoneyStore({
      resolveSources: async () => ({ acquisitionSource: "claude", connectorSource: "openai" }),
    });
    const reversal = parsed(stripeEvent(type, {
      id: "reversal_early", amount: 250, currency: "usd", status: "succeeded",
      payment_intent: "pi_1", charge: "ch_1",
    }));
    expect(await store.record(reversal)).toBeUndefined();
    expect(await store.collect()).toEqual([]);
    await store.record(parsed(stripeEvent("invoice.paid", invoiceObject())));
    expect(await store.collect()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind, status, acquisitionSource: "claude", connectorSource: "openai" }),
    ]));
    await store.record(reversal);
    expect(await store.collect()).toHaveLength(2);
  });

  it("inherits the cash source after grants change and preserves invoice aliases", async () => {
    let source: "claude" | "openai" = "claude";
    const store = createMemoryCommercialMoneyStore({
      resolveSources: async () => ({ acquisitionSource: source, connectorSource: source }),
    });
    const invoice = parsed(stripeEvent("invoice.paid", invoiceObject()));
    await store.record(invoice);
    source = "openai";
    await store.record(parsed(stripeEvent("invoice.payment_succeeded", invoiceObject(), { created: 1785189601 })));
    await store.record(parsed(stripeEvent("refund.updated", {
      id: "re_later", amount: 250, currency: "usd", status: "succeeded", charge: "ch_1",
    }, { created: 1785189602 })));
    await expect(store.record(invoice)).resolves.toMatchObject({ connectorSource: "claude" });
    expect((await store.collect()).map((row) => row.connectorSource)).toEqual(["claude", "claude"]);
  });

  it("rejects a changed pending event and keeps the original for reconciliation", async () => {
    const store = createMemoryCommercialMoneyStore();
    const reversal = parsed(stripeEvent("refund.updated", {
      id: "re_early", amount: 250, currency: "usd", status: "succeeded", charge: "ch_1",
    }));
    await store.record(reversal);
    await expect(store.record({ ...reversal, amountMinor: 500 })).rejects.toThrow("conflicts");
    await store.record(parsed(stripeEvent("invoice.paid", invoiceObject())));
    expect((await store.collect()).find((row) => row.kind === "refund")?.amountMinor).toBe(250);
  });

  it.each([
    { currency: "EUR" },
    { livemode: false },
    { paymentIntentId: "pi_wrong", chargeId: "ch_1" },
    { paymentIntentId: "pi_1", chargeId: "ch_wrong" },
  ])("does not attribute a reversal across conflicting references or money partitions: %j", async (change) => {
    const store = createMemoryCommercialMoneyStore();
    await store.record(parsed(stripeEvent("invoice.paid", invoiceObject())));
    await store.record({ ...parsed(stripeEvent("refund.updated", {
      id: "re_wrong", amount: 250, currency: "usd", status: "succeeded", payment_intent: "pi_1", charge: "ch_1",
    })), ...change });
    expect(await store.collect()).toHaveLength(1);
  });

  it("reconciles concurrent cash and refund deliveries exactly once", async () => {
    const store = createMemoryCommercialMoneyStore();
    const reversal = parsed(stripeEvent("refund.updated", {
      id: "re_concurrent", amount: 250, currency: "usd", status: "succeeded", charge: "ch_1",
    }));
    await Promise.all([
      store.record(reversal),
      store.record(parsed(stripeEvent("invoice.paid", invoiceObject()))),
      store.record(reversal),
    ]);
    expect(await store.collect()).toHaveLength(2);
  });

  it("records money only after the Stripe verification boundary", async () => {
    const event = stripeEvent("refund.updated", {
      id: "re_route",
      amount: 100,
      currency: "usd",
      status: "succeeded",
      charge: "ch_route",
    });
    const verifyWebhook = vi.fn(() => event);
    const record = vi.fn<CommercialMoneyStore["record"]>().mockResolvedValue(
      undefined,
    );
    const billingClient: BillingClient = {
      createCheckoutSession: async () => ({ id: "cs", url: "https://example.test" }),
      retrieveCheckoutSession: async () => ({ id: "cs" }),
      createPortalSession: async () => ({ id: "bps", url: "https://example.test" }),
      verifyWebhook,
    };
    const app = createApp({
      apiKeys: ["operator-key"],
      adapter: createTestAdapter(),
      billingClient,
      commercialMoneyStore: { record, collect: async () => [] },
    });

    await request(app)
      .post("/v1/billing/webhook")
      .set("stripe-signature", "verified-by-fixture")
      .set("content-type", "application/json")
      .send(JSON.stringify(event))
      .expect(200);

    expect(verifyWebhook).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "refund", economicObjectId: "re_route" }),
    );
  });
});

function stripeEvent(
  type: string,
  object: Record<string, unknown>,
  overrides: Partial<BillingWebhookEvent> = {},
): BillingWebhookEvent {
  return {
    id: `evt_${type.replaceAll(".", "_")}`,
    type,
    created: 1785189600,
    livemode: true,
    data: { object },
    ...overrides,
  };
}

function invoiceObject(): Record<string, unknown> {
  return {
    id: "in_1",
    amount_paid: 999,
    currency: "usd",
    payment_intent: "pi_1",
    charge: "ch_1",
    parent: {
      type: "subscription_details",
      subscription_details: {
        subscription: "sub_1",
        metadata: {
          product: "social_publisher_api",
          api_key_id: "key_1",
        },
      },
    },
  };
}

function parsed(event: BillingWebhookEvent) {
  const value = parseCommercialMoneyEvent(event);
  if (!value) throw new Error("Expected a parsed money event fixture.");
  return value;
}

function snapshotRow(): Record<string, unknown> {
  return {
    stripe_event_id: "evt_invoice_paid",
    stripe_event_type: "invoice.paid",
    economic_object_type: "invoice",
    economic_object_id: "in_1",
    api_key_id: "key_1",
    product_id: "social_publisher_api",
    kind: "cash_collected",
    status: "succeeded",
    amount_minor: 999,
    currency: "USD",
    livemode: true,
    occurred_at: "2026-07-27T02:00:00.000Z",
    recorded_at: "2026-07-27T02:00:01.000Z",
    acquisition_source: "claude",
    connector_source: "openai",
    checkout_session_id: null,
    stripe_subscription_id: "sub_1",
    stripe_invoice_id: "in_1",
    stripe_payment_intent_id: "pi_1",
    stripe_charge_id: "ch_1",
  } satisfies Partial<Record<keyof CommercialMoneyEventSnapshot, unknown>> &
    Record<string, unknown>;
}
