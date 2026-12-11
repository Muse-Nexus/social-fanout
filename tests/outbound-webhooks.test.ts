// Outbound signed webhooks.

import { createHmac } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import {
  buildSignedDelivery,
  createMemoryOutboundWebhookStore,
  createWebhookEmitter,
  deliverWebhook,
  isOutboundWebhookEvent,
  OUTBOUND_SIGNATURE_HEADER,
  OUTBOUND_SIGNATURE_HEADER_LEGACY,
  type OutboundWebhook,
} from "../src/lib/outbound-webhooks.js";
import { createTestAdapter } from "./helpers.js";
import { createSupabaseOutboundWebhookStore } from "../src/lib/supabase-outbound-webhooks-store.js";

function fingerprint(key: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(key)
    .digest("hex");
}

describe("Outbound webhooks: signing", () => {
  it("emits postfizz-signature header with t and v1", () => {
    const signed = buildSignedDelivery(
      { hello: "world" },
      "whsec_test",
      new Date(1_700_000_000_000),
    );
    expect(signed.headers["content-type"]).toBe("application/json");
    const sig = signed.headers[OUTBOUND_SIGNATURE_HEADER]!;
    expect(sig).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);
    // Back-compat: the legacy header carries the same signature during migration.
    expect(signed.headers[OUTBOUND_SIGNATURE_HEADER_LEGACY]).toBe(sig);
    const [tPart, v1Part] = sig.split(",");
    expect(tPart).toBe("t=1700000000");
    const expectedHmac = createHmac("sha256", "whsec_test")
      .update(`1700000000.${signed.body}`)
      .digest("hex");
    expect(v1Part).toBe(`v1=${expectedHmac}`);
  });

  it("rejects unknown event names", () => {
    expect(isOutboundWebhookEvent("publish.accepted")).toBe(true);
    expect(isOutboundWebhookEvent("publish.succeeded")).toBe(true);
    expect(isOutboundWebhookEvent("publish.action_required")).toBe(true);
    expect(isOutboundWebhookEvent("comment.received")).toBe(true);
    expect(isOutboundWebhookEvent("message.received")).toBe(true);
    expect(isOutboundWebhookEvent("publish.unknown")).toBe(false);
    expect(isOutboundWebhookEvent(42)).toBe(false);
  });
});

describe("Supabase outbound webhook decoding", () => {
  it("preserves engagement event subscriptions on create/list decoding", async () => {
    const store = createSupabaseOutboundWebhookStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (_url, init) =>
        Response.json(JSON.parse(String(init?.body)))) as typeof fetch,
    });

    await expect(
      store.create({
        apiKeyId: "owner",
        url: "https://customer.example/webhook",
        events: ["comment.received", "message.received"],
      }),
    ).resolves.toMatchObject({
      events: ["comment.received", "message.received"],
    });
  });

  it("never reflects a generated webhook secret from PostgREST errors", async () => {
    const leakedSecret = "whsec_generated_secret_never_reflect";
    const store = createSupabaseOutboundWebhookStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async () =>
        Response.json(
          {
            code: "23505",
            details: `Rejected row contained ${leakedSecret}`,
          },
          { status: 409 },
        )) as typeof fetch,
    });

    let message = "";
    try {
      await store.create({
        apiKeyId: "owner",
        url: "https://customer.example/webhook",
        events: ["comment.received"],
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Supabase POST outbound_webhooks failed (409)");
    expect(message).not.toContain(leakedSecret);
  });
});

describe("Outbound webhooks: dispatcher", () => {
  function fakeWebhook(): OutboundWebhook {
    return {
      id: "wh_1",
      apiKeyId: "key_1",
      url: "https://example.test/hook",
      events: ["publish.succeeded"],
      secret: "whsec_test",
      secretPreview: "whsec_test…",
      active: true,
      createdAt: new Date().toISOString(),
    };
  }

  it("succeeds on 2xx first try", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(null, { status: 200 });
    };
    const result = await deliverWebhook(
      fakeWebhook(),
      "publish.succeeded",
      { jobId: "job_1" },
      { fetchImpl, maxAttempts: 3, backoffMs: () => 0 },
    );
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(1);
    expect(calls).toBe(1);
  });

  it("does not retry non-retriable 4xx", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(null, { status: 410 });
    };
    const result = await deliverWebhook(
      fakeWebhook(),
      "publish.succeeded",
      {},
      { fetchImpl, maxAttempts: 3, backoffMs: () => 0 },
    );
    expect(result.ok).toBe(false);
    expect(result.status).toBe(410);
    expect(calls).toBe(1);
  });

  it("retries 5xx up to maxAttempts then gives up", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(null, { status: 503 });
    };
    const result = await deliverWebhook(
      fakeWebhook(),
      "publish.succeeded",
      {},
      { fetchImpl, maxAttempts: 3, backoffMs: () => 0 },
    );
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(3);
    expect(calls).toBe(3);
  });
});

describe("Outbound webhooks: routes", () => {
  it("registers, lists, and deletes a subscription", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("wh-owner", undefined);
    const store = createMemoryOutboundWebhookStore();
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      outboundWebhookStore: store,
    });

    const postResp = await request(app)
      .post("/v1/webhooks")
      .set("x-api-key", created.key)
      .send({
        url: "https://example.test/wh",
        events: ["publish.succeeded", "publish.failed"],
      })
      .expect(201);

    expect(postResp.body.ok).toBe(true);
    expect(postResp.body.secret).toMatch(/^whsec_/);
    expect(postResp.body.webhook).not.toHaveProperty("secret");
    expect(postResp.body.webhook.events).toEqual([
      "publish.succeeded",
      "publish.failed",
    ]);
    const webhookId = postResp.body.webhook.id;

    const listResp = await request(app)
      .get("/v1/webhooks")
      .set("x-api-key", created.key)
      .expect(200);
    expect(listResp.body.webhooks).toHaveLength(1);
    expect(listResp.body.webhooks[0]).not.toHaveProperty("secret");
    expect(listResp.body.webhooks[0].secretPreview).toMatch(/…$/);

    await request(app)
      .delete(`/v1/webhooks/${webhookId}`)
      .set("x-api-key", created.key)
      .expect(200);

    const after = await request(app)
      .get("/v1/webhooks")
      .set("x-api-key", created.key)
      .expect(200);
    expect(after.body.webhooks).toHaveLength(0);
  });

  it("rejects non-https urls and unknown event names", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("wh-validation", undefined);
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
    });

    await request(app)
      .post("/v1/webhooks")
      .set("x-api-key", created.key)
      .send({ url: "http://example.test", events: ["publish.succeeded"] })
      .expect(400);

    await request(app)
      .post("/v1/webhooks")
      .set("x-api-key", created.key)
      .send({ url: "https://example.test", events: ["publish.unknown"] })
      .expect(400);
  });

  it("rejects unauthorized callers", async () => {
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
    });
    await request(app).get("/v1/webhooks").expect(401);
  });

  it("does not allow one api key to delete another key's webhook", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const a = await apiKeyStore.create("a", undefined);
    const b = await apiKeyStore.create("b", undefined);
    const store = createMemoryOutboundWebhookStore();
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      outboundWebhookStore: store,
    });
    const created = await request(app)
      .post("/v1/webhooks")
      .set("x-api-key", a.key)
      .send({ url: "https://a.test/h", events: ["publish.succeeded"] })
      .expect(201);
    await request(app)
      .delete(`/v1/webhooks/${created.body.webhook.id}`)
      .set("x-api-key", b.key)
      .expect(404);
  });
});

describe("Outbound webhooks: end-to-end fan-out", () => {
  it("delivers publish.succeeded to subscribers of the publishing api key", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("e2e", undefined);
    const store = createMemoryOutboundWebhookStore();

    const fp = fingerprint(created.key);
    await store.create({
      apiKeyId: fp,
      url: "https://example.test/sink",
      events: ["publish.succeeded"],
    });

    const deliveries: Array<{ url: string; body: string; sig?: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      const sig = ((init?.headers ?? {}) as Record<string, string>)[
        OUTBOUND_SIGNATURE_HEADER
      ];
      deliveries.push({ url, body, sig });
      return new Response(null, { status: 200 });
    };

    // Build emitter with our spy fetch and call it directly — mirrors the
    // wiring inside createApp but lets us await the dispatch promise.
    const emit = createWebhookEmitter(store, deliverWebhook, {
      fetchImpl,
      backoffMs: () => 0,
      maxAttempts: 1,
    });
    emit(fp, "publish.succeeded", {
      jobId: "job_1",
      platform: "x",
      accountId: "acct_1",
      provider: "twitter",
      providerPostId: "tw_1",
      status: "published",
    });

    // Allow the fire-and-forget microtask to settle.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.url).toBe("https://example.test/sink");
    expect(deliveries[0]!.sig).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);
    const envelope = JSON.parse(deliveries[0]!.body);
    expect(envelope.type).toBe("publish.succeeded");
    expect(envelope.data.jobId).toBe("job_1");
  });

  it("logs delivery failure receipts without subscriber URL credentials", async () => {
    const store = createMemoryOutboundWebhookStore();
    const created = await store.create({
      apiKeyId: "owner",
      url: "https://example.test/sink?token=query-secret",
      events: ["comment.received"],
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const emit = createWebhookEmitter(
      store,
      async () => ({
        ok: false,
        status: 503,
        attempts: 3,
        error: "provider-body-secret",
      }),
    );

    emit("owner", "comment.received", { text: "normalized comment" });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain(created.id);
    expect(logged).toContain("comment.received");
    expect(logged).toContain("503");
    expect(logged).not.toContain("query-secret");
    expect(logged).not.toContain("provider-body-secret");
  });
});
