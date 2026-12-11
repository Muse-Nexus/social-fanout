// Coverage for roadmap items 5-10:
//   5. Resend (email) provider
//   6. Brand labels per connection (PATCH /v1/connections/:id)
//   7. Scheduled posts (defer + tick worker)
//   8. Upgrade-in-place (POST /v1/billing/change-plan)
//   9. Dunning 7-day grace window
//   10. Twilio (SMS) provider

import { createHmac } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  billingHasGraceRemaining,
  createMemoryApiKeyStore,
  type ApiKeyBillingMetadata,
} from "../src/lib/api-key-store.js";
import {
  BillingPlanChangeBlockedError,
  type BillingClient,
} from "../src/lib/billing.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { runScheduledPublishTick } from "../src/lib/scheduled-publish.js";
import { createProviderRegistry } from "../src/providers/index.js";
import { createResendProvider } from "../src/providers/resend.js";
import { createTwilioProvider } from "../src/providers/twilio.js";
import { createTestAdapter } from "./helpers.js";

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

function makeStubBillingClient(): BillingClient {
  return {
    async createCheckoutSession() {
      return { id: "cs", url: "https://example.com" };
    },
    async retrieveCheckoutSession(id) {
      return {
        id,
        status: "complete",
        paymentStatus: "paid",
      };
    },
    async createPortalSession() {
      return { id: "bps", url: "https://example.com" };
    },
    verifyWebhook(payload) {
      return JSON.parse(payload.toString("utf8"));
    },
    planForPriceId() {
      return undefined;
    },
  };
}

// ---------- Item 5: Resend provider ----------

describe("Resend provider (email)", () => {
  it("requires configuration", async () => {
    const provider = createResendProvider({});
    expect(provider.descriptor.configured).toBe(false);
    await expect(
      provider.publishPost({
        accountId: "user@example.com",
        platform: "email",
        text: "hi",
        mediaUrls: [],
      }),
    ).rejects.toThrow(/not configured/);
  });

  it("rejects non-email platforms", async () => {
    const provider = createResendProvider({
      apiKey: "re_test",
      fromEmail: "from@example.com",
    });
    await expect(
      provider.publishPost({
        accountId: "user@example.com",
        platform: "instagram",
        text: "hi",
        mediaUrls: [],
      }),
    ).rejects.toThrow(/cannot publish to platform/);
  });

  it("validates recipient email", async () => {
    const provider = createResendProvider({
      apiKey: "re_test",
      fromEmail: "from@example.com",
    });
    await expect(
      provider.publishPost({
        accountId: "not-an-email",
        platform: "email",
        text: "hi",
        mediaUrls: [],
      }),
    ).rejects.toThrow(/recipient email/);
  });

  it("sends via Resend and returns published status", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "rs_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = createResendProvider({
      apiKey: "re_test",
      fromEmail: "from@example.com",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await provider.publishPost({
      accountId: "a@example.com, b@example.com",
      platform: "email",
      text: "Hello world\n\nSecond paragraph.",
      subject: "Greetings",
      mediaUrls: [],
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "resend",
      providerPostId: "rs_123",
      status: "published",
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    const body = JSON.parse(String(init.body));
    expect(body.from).toBe("from@example.com");
    expect(body.to).toEqual(["a@example.com", "b@example.com"]);
    expect(body.subject).toBe("Greetings");
    expect(body.text).toContain("Hello world");
    expect(body.html).toContain("<p>");
  });

  it("derives subject from first line when missing", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "rs_abc" }), { status: 200 }),
    );
    const provider = createResendProvider({
      apiKey: "re_test",
      fromEmail: "from@example.com",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await provider.publishPost({
      accountId: "user@example.com",
      platform: "email",
      text: "Subject derived here\nbody after",
      mediaUrls: [],
    });
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1].body));
    expect(body.subject).toBe("Subject derived here");
  });
});

// ---------- Item 10: Twilio provider ----------

describe("Twilio provider (SMS)", () => {
  it("requires configuration", async () => {
    const provider = createTwilioProvider({});
    expect(provider.descriptor.configured).toBe(false);
    await expect(
      provider.publishPost({
        accountId: "+14155551212",
        platform: "sms",
        text: "hi",
        mediaUrls: [],
      }),
    ).rejects.toThrow(/not configured/);
  });

  it("validates E.164 number", async () => {
    const provider = createTwilioProvider({
      accountSid: "AC123",
      authToken: "token",
      fromNumber: "+14155550000",
    });
    await expect(
      provider.publishPost({
        accountId: "415-555-1212",
        platform: "sms",
        text: "hi",
        mediaUrls: [],
      }),
    ).rejects.toThrow(/E\.164/);
  });

  it("sends via Twilio with Basic auth and form body", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ sid: "SM_xyz" }), { status: 201 }),
    );
    const provider = createTwilioProvider({
      accountSid: "AC_SID",
      authToken: "auth_tok",
      fromNumber: "+14155550000",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await provider.publishPost({
      accountId: "+14155551212",
      platform: "sms",
      text: "Pickup at 7",
      mediaUrls: [],
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "twilio",
      providerPostId: "SM_xyz",
      status: "published",
    });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC_SID/Messages.json",
    );
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("AC_SID:auth_tok").toString("base64")}`,
    );
    expect(headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(String(init.body)).toContain("To=%2B14155551212");
    expect(String(init.body)).toContain("Body=Pickup+at+7");
  });

  it("rejects bodies over 1600 chars", async () => {
    const provider = createTwilioProvider({
      accountSid: "AC123",
      authToken: "token",
      fromNumber: "+14155550000",
    });
    await expect(
      provider.publishPost({
        accountId: "+14155551212",
        platform: "sms",
        text: "x".repeat(1601),
        mediaUrls: [],
      }),
    ).rejects.toThrow(/exceeds 1600/);
  });
});

// ---------- Item 7: Scheduled posts ----------

describe("Scheduled posts", () => {
  it("returns 202 status=scheduled when scheduledAt is in the future", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    const publishSpy = vi.spyOn(adapter, "publishPost");

    const app = createApp({
      apiKeys: ["test-key"],
      adapter,
      runtimeStore,
    });

    const inFuture = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Later",
        mediaUrls: [],
        scheduledAt: inFuture,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      status: "scheduled",
      scheduledAt: inFuture,
    });
    expect(publishSpy).not.toHaveBeenCalled();

    const dueNow = await runtimeStore.listDueScheduled?.(10, new Date());
    expect(dueNow ?? []).toHaveLength(0);

    const dueLater = await runtimeStore.listDueScheduled?.(
      10,
      new Date(Date.now() + 2 * 60 * 60 * 1000),
    );
    expect((dueLater ?? []).length).toBeGreaterThanOrEqual(1);
  });

  it("dispatches due scheduled jobs via runScheduledPublishTick", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    const publishSpy = vi.spyOn(adapter, "publishPost");

    const job = await runtimeStore.createPendingPublish({
      accountId: "acct_test",
      platform: "tiktok",
      text: "from worker",
      mediaUrls: ["https://cdn.example/review.mp4"],
      pageId: "provider_target",
      privacyLevel: "public",
      publishMode: "direct",
      allowComment: true,
      allowDuet: false,
      allowStitch: false,
      subject: "Provider-specific title",
      scheduledAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await runtimeStore.markPublishScheduled?.(job.id);

    const result = await runScheduledPublishTick({ runtimeStore, adapter });
    expect(result.dispatched).toBe(1);
    expect(result.failed).toBe(0);

    const jobs = await runtimeStore.listJobs(10);
    const dispatched = jobs.find((j) => j.id === job.id);
    // testAdapter returns status "queued" — what matters is the job is no
    // longer "scheduled" and that a providerPostId got recorded.
    expect(dispatched?.status).toBe("queued");
    expect(dispatched?.providerPostId).toBeTruthy();
    expect(publishSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acct_test",
        platform: "tiktok",
        mediaUrls: ["https://cdn.example/review.mp4"],
        pageId: "provider_target",
        privacyLevel: "public",
        publishMode: "direct",
        allowComment: true,
        allowDuet: false,
        allowStitch: false,
        subject: "Provider-specific title",
        scheduledAt: null,
        dryRun: false,
      }),
    );
  });

  it("atomically claims a due job across concurrent worker ticks", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    const publishSpy = vi.spyOn(adapter, "publishPost");
    const job = await runtimeStore.createPendingPublish({
      accountId: "acct_test",
      platform: "twitter",
      text: "dispatch once",
      mediaUrls: [],
      scheduledAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await runtimeStore.markPublishScheduled?.(job.id);

    const results = await Promise.all([
      runScheduledPublishTick({ runtimeStore, adapter }),
      runScheduledPublishTick({ runtimeStore, adapter }),
    ]);

    expect(results.reduce((sum, result) => sum + result.dispatched, 0)).toBe(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps a provider-accepted job claimed when receipt persistence fails", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    const job = await runtimeStore.createPendingPublish({
      accountId: "acct_test",
      platform: "twitter",
      text: "accepted once",
      mediaUrls: [],
      scheduledAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await runtimeStore.markPublishScheduled?.(job.id);
    vi.spyOn(runtimeStore, "markPublishSucceeded").mockRejectedValueOnce(
      new Error("storage unavailable synthetic-owner@example.test"),
    );
    const markFailed = vi.spyOn(runtimeStore, "markPublishFailed");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const result = await runScheduledPublishTick({ runtimeStore, adapter });

    expect(result).toEqual({ dispatched: 1, failed: 0 });
    expect(markFailed).not.toHaveBeenCalled();
    expect((await runtimeStore.getJob?.(job.id))?.status).toBe("queued");
    expect(consoleError).toHaveBeenCalledWith(
      JSON.stringify({ level: "error", event: "scheduled_publish_receipt_persistence_failed" }),
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("synthetic-owner@example.test");
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(job.id);
    consoleError.mockRestore();
  });

  it("marks scheduled job as failed when provider throws", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    vi.spyOn(adapter, "publishPost").mockRejectedValueOnce(
      new Error("boom"),
    );

    const job = await runtimeStore.createPendingPublish({
      accountId: "acct_test",
      platform: "instagram",
      text: "will fail",
      mediaUrls: [],
      scheduledAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await runtimeStore.markPublishScheduled?.(job.id);

    const result = await runScheduledPublishTick({ runtimeStore, adapter });
    expect(result.failed).toBe(1);
    const jobs = await runtimeStore.listJobs(10);
    expect(jobs.find((j) => j.id === job.id)?.status).toBe("failed");
  });

  it("emits publish.accepted / publish.failed when the worker dispatches a queued job with an apiKeyId", async () => {
    const emitted: Array<{ apiKeyId: string; event: string }> = [];
    const emitWebhook = (apiKeyId: string | undefined, event: string) => {
      if (apiKeyId) emitted.push({ apiKeyId, event });
    };

    // Success path: separate store + adapter so the mock-failing adapter
    // below doesn't interfere with this one.
    const okStore = createMemoryRuntimeStore();
    const okAdapter = createTestAdapter();
    const okJob = await okStore.createPendingPublish(
      {
        accountId: "acct_test",
        platform: "instagram",
        text: "scheduled ok",
        mediaUrls: [],
        scheduledAt: new Date(Date.now() - 60_000).toISOString(),
      },
      { apiKeyId: "key_alpha" },
    );
    await okStore.markPublishScheduled?.(okJob.id);

    await runScheduledPublishTick({
      runtimeStore: okStore,
      adapter: okAdapter,
      emitWebhook,
    });

    // Failure path: dedicated store with an adapter that always throws.
    const failStore = createMemoryRuntimeStore();
    const failAdapter = createTestAdapter();
    vi.spyOn(failAdapter, "publishPost").mockRejectedValue(new Error("nope"));
    const failJob = await failStore.createPendingPublish(
      {
        accountId: "acct_test",
        platform: "instagram",
        text: "scheduled fail",
        mediaUrls: [],
        scheduledAt: new Date(Date.now() - 1_000).toISOString(),
      },
      { apiKeyId: "key_beta" },
    );
    await failStore.markPublishScheduled?.(failJob.id);

    await runScheduledPublishTick({
      runtimeStore: failStore,
      adapter: failAdapter,
      emitWebhook,
    });

    expect(
      emitted.some(
        (e) => e.apiKeyId === "key_alpha" && e.event === "publish.accepted",
      ),
    ).toBe(true);
    expect(
      emitted.some(
        (e) => e.apiKeyId === "key_beta" && e.event === "publish.failed",
      ),
    ).toBe(true);
  });

  it("does not emit webhooks when a scheduled job has no apiKeyId", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    const emitted: string[] = [];
    const emitWebhook = (_apiKeyId: string | undefined, event: string) => {
      emitted.push(event);
    };

    const job = await runtimeStore.createPendingPublish({
      accountId: "acct_test",
      platform: "instagram",
      text: "legacy row, no api key",
      mediaUrls: [],
      scheduledAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await runtimeStore.markPublishScheduled?.(job.id);

    await runScheduledPublishTick({ runtimeStore, adapter, emitWebhook });

    expect(emitted).toHaveLength(0);
  });
});

// ---------- Item 6: Brand labels on connections ----------

describe("Connection brand labels", () => {
  it("updates brand fields via PATCH and respects null clears", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("brand owner", undefined);
    const connections = createMemoryConnectionsStore();

    // Seed a connection directly through the store so we don't need a
    // registered native provider for this test.
    const apiKeyId = fingerprintApiKey(created.key);
    const seeded = await connections.create({
      apiKeyId,
      provider: "discord",
      handle: "guild_1",
      credentials: { webhookUrl: "https://discord.com/api/webhooks/x/y" },
      brandLabel: "Boutique A",
      brandColor: "#c8440a",
      brandMetadata: { tier: "flagship" },
    });
    expect(seeded.brandLabel).toBe("Boutique A");
    expect(seeded.brandColor).toBe("#c8440a");
    expect(seeded.brandMetadata).toEqual({ tier: "flagship" });

    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      connectionsStore: connections,
      providerRegistry: createProviderRegistry({ providers: [] }),
    });

    const patchResp = await request(app)
      .patch(`/v1/connections/${seeded.id}`)
      .set("x-api-key", created.key)
      .send({ brandLabel: "Boutique A Renamed", brandColor: null })
      .expect(200);

    expect(patchResp.body.connection.brandLabel).toBe("Boutique A Renamed");
    expect(patchResp.body.connection.brandColor).toBeUndefined();
    expect(patchResp.body.connection.brandMetadata).toEqual({
      tier: "flagship",
    });
  });

  it("returns 501 when the connections store does not support brand updates", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("no-brand-store", undefined);
    const connections = createMemoryConnectionsStore();
    // Strip the optional updateBrand method to simulate an older store.
    delete (connections as { updateBrand?: unknown }).updateBrand;

    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      connectionsStore: connections,
      providerRegistry: createProviderRegistry({ providers: [] }),
    });

    await request(app)
      .patch("/v1/connections/conn_does_not_matter")
      .set("x-api-key", created.key)
      .send({ brandLabel: "X" })
      .expect(501);
  });
});

// ---------- Item 9: Dunning grace helper ----------

describe("billingHasGraceRemaining", () => {
  const base: ApiKeyBillingMetadata = {
    plan: "starter",
    status: "active",
    source: "stripe",
    updatedAt: new Date().toISOString(),
  };

  it("returns false for non-past_due statuses", () => {
    expect(billingHasGraceRemaining({ ...base, status: "active" })).toBe(false);
    expect(billingHasGraceRemaining({ ...base, status: "canceled" })).toBe(
      false,
    );
  });

  it("returns false when past_due with no graceUntil", () => {
    expect(billingHasGraceRemaining({ ...base, status: "past_due" })).toBe(
      false,
    );
  });

  it("returns true while past_due grace is in the future", () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    expect(
      billingHasGraceRemaining({
        ...base,
        status: "past_due",
        graceUntil: future,
      }),
    ).toBe(true);
  });

  it("returns false once past_due grace has elapsed", () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(
      billingHasGraceRemaining({
        ...base,
        status: "past_due",
        graceUntil: past,
      }),
    ).toBe(false);
  });
});

// ---------- Item 8: Upgrade-in-place ----------

describe("POST /v1/billing/change-plan", () => {
  it("returns 501 when billing client does not support plan changes", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("changer", undefined);
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: makeStubBillingClient(),
    });
    await request(app)
      .post("/v1/billing/change-plan")
      .set("x-api-key", created.key)
      .send({ plan: "builder" })
      .expect(501);
  });

  it("returns a conflict when the provider blocks a retired discount move", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("legacy founder", undefined, {
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeSubscriptionId: "sub_legacy",
        updatedAt: "2026-08-02T00:00:00.000Z",
      },
    });
    const billingClient = makeStubBillingClient();
    billingClient.changeSubscriptionPlan = async () => {
      throw new BillingPlanChangeBlockedError(
        "This subscription has a retired RIDEORDIE discount. Keep it on Builder or contact support before changing plans.",
      );
    };
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient,
    });

    const response = await request(app)
      .post("/v1/billing/change-plan")
      .set("x-api-key", created.key)
      .send({ plan: "starter" })
      .expect(409);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "plan_change_blocked",
        message:
          "This subscription has a retired RIDEORDIE discount. Keep it on Builder or contact support before changing plans.",
      },
    });
  });

  it("refuses a customer key that names a subscription it does not own", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const freeKey = await apiKeyStore.create("free customer", "user_free");
    const changes: unknown[] = [];
    const billingClient = makeStubBillingClient();
    billingClient.changeSubscriptionPlan = async (input) => {
      changes.push(input);
      return {
        subscriptionId: input.subscriptionId,
        status: "active",
        plan: "pro",
        currentPriceId: "price_pro",
      };
    };
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient,
    });

    const response = await request(app)
      .post("/v1/billing/change-plan")
      .set("x-api-key", freeKey.key)
      .send({ plan: "pro", subscriptionId: "sub_someone_else" })
      .expect(403);

    expect(response.body.error.code).toBe("forbidden");
    expect(changes).toEqual([]);
  });

  function recordingBillingClient(changes: unknown[]): BillingClient {
    const billingClient = makeStubBillingClient();
    billingClient.changeSubscriptionPlan = async (input) => {
      changes.push(input);
      return {
        subscriptionId: input.subscriptionId,
        status: "active",
        plan: input.plan,
        currentPriceId: `price_${input.plan}`,
      };
    };
    return billingClient;
  }

  const paidBilling = {
    plan: "builder" as const,
    status: "active" as const,
    source: "stripe" as const,
    stripeCustomerId: "cus_attached",
    stripeSubscriptionId: "sub_attached",
    updatedAt: "2026-09-25T00:00:00.000Z",
  };

  it("changes the stored subscription for a paid key", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const paidKey = await apiKeyStore.create("paid customer", "user_paid", {
      billing: paidBilling,
    });
    const changes: unknown[] = [];
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: recordingBillingClient(changes),
    });

    await request(app)
      .post("/v1/billing/change-plan")
      .set("x-api-key", paidKey.key)
      .send({ plan: "pro" })
      .expect(200);

    expect(changes).toEqual([{ subscriptionId: "sub_attached", plan: "pro" }]);
  });

  it("refuses a paid key that names a different subscription", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const paidKey = await apiKeyStore.create("paid customer", "user_paid", {
      billing: paidBilling,
    });
    const changes: unknown[] = [];
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: recordingBillingClient(changes),
    });

    const response = await request(app)
      .post("/v1/billing/change-plan")
      .set("x-api-key", paidKey.key)
      .send({ plan: "pro", subscriptionId: "sub_victim" })
      .expect(403);

    expect(response.body.error.code).toBe("forbidden");
    expect(changes).toEqual([]);
  });

  it("returns 400 for a persisted key with no stored subscription", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const freeKey = await apiKeyStore.create("free customer", "user_free");
    const changes: unknown[] = [];
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      billingClient: recordingBillingClient(changes),
    });

    const response = await request(app)
      .post("/v1/billing/change-plan")
      .set("x-api-key", freeKey.key)
      .send({ plan: "pro" })
      .expect(400);

    expect(response.body.error.message).toBe(
      "No Stripe subscription is associated with this API key. Run /v1/billing/checkout first.",
    );
    expect(changes).toEqual([]);
  });

  it("lets the static bootstrap admin key name a subscription", async () => {
    const changes: unknown[] = [];
    const app = createApp({
      apiKeys: ["bootstrap-admin-key"],
      adapter: createTestAdapter(),
      billingClient: recordingBillingClient(changes),
    });

    await request(app)
      .post("/v1/billing/change-plan")
      .set("x-api-key", "bootstrap-admin-key")
      .send({ plan: "pro", subscriptionId: "sub_admin_target" })
      .expect(200);

    expect(changes).toEqual([{ subscriptionId: "sub_admin_target", plan: "pro" }]);
  });
});
