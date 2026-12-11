import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import { createMemoryApiKeyStore, trialFieldsForNewKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { PublishOutcomeUnknown } from "../src/lib/publish-outcome-unknown.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createProviderRegistry } from "../src/providers/index.js";
import type { PublishRequest } from "../src/adapters/types.js";
import type { Provider } from "../src/providers/types.js";
import { createPublishRouter } from "../src/routes/publish.js";
import { errorHandler } from "../src/middleware/error.js";
import { createTestAdapter } from "./helpers.js";

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

describe("POST /v1/publish", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("queues a publish request", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Post copy here",
        mediaUrls: ["https://example.com/image.jpg"],
        scheduledAt: null,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "mock",
      providerPostId: "test_acct_test",
      status: "queued",
    });
    expect(response.body.jobId).toEqual(expect.stringMatching(/^job_/));
  });

  it("never automatically retries a hosted-connector provider write", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const publishPost = vi.fn(async (_request: PublishRequest) => {
      throw new Error("provider response lost: ECONNRESET");
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.mcpInternalGrant = true;
      next();
    });
    app.use(
      createPublishRouter({
        runtimeStore,
        adapter: { async listAccounts() { return []; }, publishPost },
      }),
    );
    app.use(errorHandler);

    await request(app)
      .post("/v1/publish")
      .send({
        accountId: "connector-account",
        platform: "bluesky",
        text: "One provider attempt only",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(500);

    expect(publishPost).toHaveBeenCalledTimes(1);
    expect(publishPost.mock.calls[0]?.[0]).not.toHaveProperty(
      "connectorRetryPolicy",
    );
    const [job] = await runtimeStore.listJobs();
    expect(job?.originalRequest?.connectorRetryPolicy).toBe("single-attempt");
  });

  it("keeps a Pinterest Pin id in the immediate response but not the idempotency cache", async () => {
    let publishes = 0;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: {
        async listAccounts() {
          return [];
        },
        async publishPost() {
          publishes += 1;
          return {
            ok: true,
            provider: "pinterest",
            providerPostId: "pin_api_returned_1",
            status: "published",
          };
        },
      },
    });
    const payload = {
      accountId: "conn-pinterest",
      platform: "pinterest",
      pageId: "123456789",
      text: "Pinterest receipt test",
      mediaUrls: ["https://example.com/pin.jpg"],
      scheduledAt: null,
    };

    const first = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .set("Idempotency-Key", "pinterest-receipt-test")
      .send(payload)
      .expect(202);
    const replay = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .set("Idempotency-Key", "pinterest-receipt-test")
      .send(payload)
      .expect(202);

    expect(first.body.providerPostId).toBe("pin_api_returned_1");
    expect(replay.body).not.toHaveProperty("providerPostId");
    expect(publishes).toBe(1);
  });

  it("omits Pinterest Pin ids from durable outbound webhook payloads", async () => {
    const emitted: Array<{
      event: string;
      payload: Record<string, unknown>;
    }> = [];
    const app = express();
    app.use(express.json());
    app.use(
      createPublishRouter({
        runtimeStore: createMemoryRuntimeStore(),
        emitWebhook: (_apiKeyId, event, payload) => {
          emitted.push({ event, payload });
        },
        adapter: {
          async listAccounts() {
            return [];
          },
          async publishPost() {
            return {
              ok: true,
              provider: "pinterest",
              providerPostId: "pin_api_returned_2",
              status: "published",
            };
          },
        },
      }),
    );

    const response = await request(app)
      .post("/v1/publish")
      .send({
        accountId: "conn-pinterest",
        platform: "pinterest",
        pageId: "123456789",
        text: "Pinterest webhook test",
        mediaUrls: ["https://example.com/pin.jpg"],
        scheduledAt: null,
      })
      .expect(202);

    expect(response.body.providerPostId).toBe("pin_api_returned_2");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.event).toBe("publish.succeeded");
    expect(emitted[0]?.payload).not.toHaveProperty("providerPostId");
  });

  it("returns bounded Pinterest diagnostics while keeping the durable job error generic", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const emitted: Array<{
      event: string;
      payload: Record<string, unknown>;
    }> = [];
    const diagnostic =
      "Pinterest pin creation failed: 400 [code=5 category=invalid_media_source request=safe-request-123]";
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    app.use(
      createPublishRouter({
        runtimeStore,
        emitWebhook: (_apiKeyId, event, payload) => {
          emitted.push({ event, payload });
        },
        adapter: {
          async listAccounts() {
            return [];
          },
          async publishPost() {
            throw new Error(diagnostic);
          },
        },
      }),
    );
    app.use(errorHandler);

    try {
      const response = await request(app)
        .post("/v1/publish")
        .send({
          accountId: "conn-pinterest",
          platform: "pinterest",
          pageId: "123456789",
          text: "Pinterest diagnostic test",
          mediaUrls: ["https://example.com/pin.jpg"],
          scheduledAt: null,
        })
        .expect(500);

      expect(response.body.error.message).toBe(diagnostic);
      const [job] = await runtimeStore.listJobs();
      expect(job?.errorMessage).toBe(
        "Pinterest publish failed; provider response details were not retained.",
      );
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.event).toBe("publish.failed");
      expect(emitted[0]?.payload.error).toBe(diagnostic);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("rejects future Pinterest scheduling before creating a job", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const app = createApp({
      apiKeys: ["test-key"],
      runtimeStore,
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "conn-pinterest",
        platform: "pinterest",
        pageId: "123456789",
        text: "Do not retain this Board",
        mediaUrls: ["https://example.com/pin.jpg"],
        scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .expect(400);

    expect(response.body.error.code).toBe(
      "pinterest_schedule_not_supported",
    );
    expect(await runtimeStore.listJobs()).toHaveLength(0);
  });

  it("records publish_accepted until an async provider reaches terminal success", async () => {
    const events: AnalyticsEvent[] = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const customerKey = await apiKeyStore.create("Publish analytics key", undefined, {
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const analytics = {
      isConfigured: () => true,
      record: (event: AnalyticsEvent) => {
        events.push(event);
      },
    };
    const app = createApp({
      apiKeys: ["admin-key"],
      apiKeyStore,
      adapter: createTestAdapter(),
      analytics,
    });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", customerKey.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Post copy here",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: "publish_accepted",
        apiKeyId: customerKey.id,
        apiKeyFingerprint: fingerprintApiKey(customerKey.key),
        properties: expect.objectContaining({
          platform: "instagram",
          mode: "single",
        }),
      }),
    );
  });

  it("dry-runs publish requests without calling the provider", async () => {
    const publishPost = vi.fn();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: {
        async listAccounts() {
          return [];
        },
        publishPost,
      },
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "smoke_dry_run",
        platform: "instagram",
        text: "Smoke dry run",
        mediaUrls: [],
        scheduledAt: null,
        dryRun: true,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "dry-run",
      status: "queued",
      dryRun: true,
    });
    expect(response.body.jobId).toEqual(expect.stringMatching(/^job_/));
    expect(response.body.providerPostId).toEqual(
      expect.stringMatching(/^dryrun_job_/),
    );
    expect(publishPost).not.toHaveBeenCalled();
  });

  it("accepts draft publish mode", async () => {
    let capturedMode: string | undefined;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: {
        async listAccounts() {
          return [];
        },
        async publishPost(request) {
          capturedMode = request.publishMode;
          return {
            ok: true,
            provider: "test",
            providerPostId: "draft_1",
            status: "queued",
          };
        },
      },
    });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "tiktok",
        text: "Draft copy here",
        mediaUrls: ["https://example.com/video.mp4"],
        publishMode: "draft",
        scheduledAt: null,
      })
      .expect(202);

    expect(capturedMode).toBe("draft");
  });

  it("accepts TikTok Direct Post review metadata", async () => {
    let capturedRequest: unknown;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: {
        async listAccounts() {
          return [];
        },
        async publishPost(request) {
          capturedRequest = request;
          return {
            ok: true,
            provider: "test",
            providerPostId: "publish_1",
            status: "queued",
          };
        },
      },
    });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "tiktok",
        text: "Direct Post copy here",
        mediaUrls: ["https://example.com/video.mp4"],
        publishMode: "direct",
        privacyLevel: "SELF_ONLY",
        allowComment: true,
        allowDuet: false,
        allowStitch: true,
        brandContentToggle: false,
        brandOrganicToggle: true,
        isAiGenerated: true,
        scheduledAt: null,
      })
      .expect(202);

    expect(capturedRequest).toMatchObject({
      publishMode: "direct",
      privacyLevel: "SELF_ONLY",
      allowComment: true,
      allowDuet: false,
      allowStitch: true,
      brandContentToggle: false,
      brandOrganicToggle: true,
      isAiGenerated: true,
    });
  });

  it("blocks every publish from a persisted Free key outside its trial and links to a plan", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Free dashboard key");
    const publishPost = vi.fn();
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: {
        async listAccounts() {
          return [];
        },
        publishPost,
      },
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Free plan first post",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(402);

    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: "plan_limit_exceeded",
        message:
          "Publishing needs a plan. Choose Builder or Pro to start publishing.",
      },
      usage: {
        publishAttempts: 0,
        platformTypes: [],
      },
      entitlements: {
        plan: "free",
        monthlyPublishLimit: 0,
        platformTypeLimit: 0,
        engagement: false,
      },
      upgrade_url: "https://socialfanout.com/signup?plan=builder&ref=g1-402",
    });
    expect(publishPost).not.toHaveBeenCalled();
    expect((await apiKeyStore.lookup(created.key))?.usage).toMatchObject({
      publishAttempts: 0,
      platformTypes: [],
    });
  });

  it("tells a Free key whose trial ended that the trial is over", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const started = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const created = await apiKeyStore.create("Expired trial key", undefined, {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: started,
        ...trialFieldsForNewKey(started),
      },
    });
    const app = createApp({ apiKeys: [], apiKeyStore, adapter: createTestAdapter() });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "After the trial",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(402);

    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: "plan_limit_exceeded",
        message: "Your 7-day trial has ended. Choose a plan to keep publishing.",
      },
      entitlements: { plan: "free", monthlyPublishLimit: 0 },
      upgrade_url: "https://socialfanout.com/signup?plan=builder&ref=g1-402",
    });
  });

  it("enforces platform-type limits for legacy Starter keys", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Starter key", undefined, {
      billing: { plan: "starter", status: "active", source: "stripe" },
    });
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
    });

    for (const platform of ["instagram", "facebook", "threads", "linkedin"]) {
      await request(app)
        .post("/v1/publish")
        .set("x-api-key", created.key)
        .send({
          accountId: "acct_test",
          platform,
          text: `Starter platform ${platform}`,
          mediaUrls: [],
          scheduledAt: null,
        })
        .expect(202);
    }

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "tiktok",
        text: "Starter platform five",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(402);

    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: "plan_limit_exceeded",
        message: expect.stringContaining("4 platform types per month"),
      },
      usage: {
        publishAttempts: 4,
        platformTypes: ["facebook", "instagram", "linkedin", "threads"],
      },
      entitlements: {
        plan: "starter",
        monthlyPublishLimit: 1000,
        platformTypeLimit: 4,
      },
    });
    // Paid plans change plans from the billing portal, not a second signup.
    expect(response.body).not.toHaveProperty("upgrade_url");
  });

  it("sends a reverse-trial key that reached its 300-post cap to the Builder signup", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const now = new Date().toISOString();
    const created = await apiKeyStore.create("Trial key", undefined, {
      billing: { plan: "free", status: "active", source: "dashboard", updatedAt: now, ...trialFieldsForNewKey(now) },
    });
    for (let attempt = 0; attempt < 300; attempt += 1) {
      await apiKeyStore.recordPublishSuccess(created.id, "instagram");
    }
    const app = createApp({ apiKeys: [], apiKeyStore, adapter: createTestAdapter() });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Trial over its cap",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(402);

    expect(response.body).toMatchObject({
      ok: false,
      error: { code: "plan_limit_exceeded", message: expect.stringContaining("trial includes 300") },
      upgrade_url: "https://socialfanout.com/signup?plan=builder&ref=g1-402",
    });
  });

  it("does not send a paid key that hits its monthly limit to the Builder signup", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Builder key", undefined, {
      billing: { plan: "builder", status: "active", source: "internal" },
    });
    for (let attempt = 0; attempt < 3_000; attempt += 1) {
      await apiKeyStore.recordPublishSuccess(created.id, "instagram");
    }
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Builder over limit",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(402);

    expect(response.body).toMatchObject({
      ok: false,
      error: { code: "plan_limit_exceeded" },
      entitlements: { plan: "builder" },
    });
    expect(response.body).not.toHaveProperty("upgrade_url");
  });

  it("does not consume a plan slot when the provider call fails", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Builder key failing provider", undefined, {
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: {
        async listAccounts() {
          return [];
        },
        async publishPost() {
          throw new Error("provider blew up");
        },
      },
    });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Provider failure should not burn a slot",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(500);

    // After a provider failure the platform slot is still available and the
    // attempt counter is unchanged.
    const lookup = await apiKeyStore.lookup(created.key);
    expect(lookup?.usage).toMatchObject({
      publishAttempts: 0,
      platformTypes: [],
    });
  });

  it("dryRun=true never consumes a plan slot and reports what would reserve", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Builder key dry run", undefined, {
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const publishPost = vi.fn();
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: {
        async listAccounts() {
          return [];
        },
        publishPost,
      },
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Dry-run should be free",
        mediaUrls: [],
        scheduledAt: null,
        dryRun: true,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      dryRun: true,
      wouldReserve: ["instagram"],
    });
    expect(publishPost).not.toHaveBeenCalled();
    const lookup = await apiKeyStore.lookup(created.key);
    expect(lookup?.usage).toMatchObject({
      publishAttempts: 0,
      platformTypes: [],
    });
  });

  it("consumes a plan slot exactly once when the provider succeeds", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Builder key success accounting", undefined, {
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
    });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "First success",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Second success same platform",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    const lookup = await apiKeyStore.lookup(created.key);
    expect(lookup?.usage).toMatchObject({
      publishAttempts: 2,
      platformTypes: ["instagram"],
    });
  });
  it("accepts Discord as a publish platform", async () => {
    let capturedPlatform: string | undefined;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: {
        async listAccounts() {
          return [];
        },
        async publishPost(request) {
          capturedPlatform = request.platform;
          return {
            ok: true,
            provider: "discord",
            providerPostId: "discord-message-1",
            status: "published",
          };
        },
      },
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "discord-webhook-connection",
        platform: "discord",
        text: "Discord publish copy here",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(capturedPlatform).toBe("discord");
    expect(response.body).toMatchObject({
      ok: true,
      provider: "discord",
      providerPostId: "discord-message-1",
      status: "published",
    });
  });

  it("accepts Reddit pageId as a publish target", async () => {
    let capturedPageId: string | undefined;
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "reddit",
      handle: "postfizz_user",
      credentials: { accessToken: "reddit-token" },
    });
    const provider: Provider = {
      descriptor: {
        id: "reddit",
        name: "Reddit",
        kind: "native",
        configured: true,
        capabilities: {
          platforms: ["reddit"],
          supportsPublishText: true,
          supportsMedia: true,
          supportsSchedule: false,
        },
      },
      async listAccounts() {
        return [];
      },
      async publishPost(request) {
        capturedPageId = request.pageId;
        return {
          ok: true,
          provider: "reddit",
          providerPostId: "t3_test",
          status: "published",
        };
      },
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      providerRegistry: createProviderRegistry({ providers: [provider] }),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: connection.id,
        connectionId: connection.id,
        platform: "reddit",
        pageId: "postfizz",
        text: "Reddit publish copy here",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(capturedPageId).toBe("postfizz");
    expect(response.body).toMatchObject({
      ok: true,
      provider: "reddit",
      providerPostId: "t3_test",
      status: "published",
    });
  });

  it('expands the combined "meta" connection into a facebook + instagram fan-out', async () => {
    const publishedPlatforms: string[] = [];
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "meta",
      handle: "Sample Signal",
      credentials: { accessToken: "meta-token" },
    });
    const provider: Provider = {
      descriptor: {
        id: "meta",
        name: "Meta",
        kind: "native",
        configured: true,
        capabilities: {
          platforms: ["facebook", "instagram", "threads"],
          supportsPublishText: true,
          supportsMedia: true,
          supportsSchedule: false,
        },
      },
      async listAccounts() {
        return [];
      },
      async publishPost(request) {
        publishedPlatforms.push(request.platform);
        return {
          ok: true,
          provider: "meta",
          providerPostId: `${request.platform}_post_1`,
          status: "published",
        };
      },
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      providerRegistry: createProviderRegistry({ providers: [provider] }),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: connection.id,
        connectionId: connection.id,
        platform: "meta",
        text: "One post, every feed",
        mediaUrls: ["https://example.test/image.jpg"],
        scheduledAt: null,
      })
      .expect(200);

    // Both real platforms were published via the single Meta connection.
    expect([...publishedPlatforms].sort()).toEqual(["facebook", "instagram"]);
    expect(response.body.ok).toBe(true);
    expect(response.body.summary).toMatchObject({
      requested: 2,
      succeeded: 2,
      failed: 0,
    });
    const resultPlatforms = (response.body.results ?? [])
      .map((result: { platform: string }) => result.platform)
      .sort();
    expect(resultPlatforms).toEqual(["facebook", "instagram"]);
  });

  it("fetches TikTok publish status for an owned connection", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        data: {
          status: "SEND_TO_USER_INBOX",
          downloaded_bytes: 5956981,
        },
        error: { code: "ok", message: "" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "tiktok",
      handle: "TikTok Human",
      credentials: { accessToken: "tt-access" },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .post("/v1/publish/tiktok/status")
      .set("x-api-key", "test-key")
      .send({ connectionId: connection.id, publishId: "v_inbox_url~123" })
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      provider: "tiktok",
      publishId: "v_inbox_url~123",
      status: "SEND_TO_USER_INBOX",
      publiclyAvailablePostIds: [],
      downloadedBytes: 5956981,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://open.tiktokapis.com/v2/post/publish/status/fetch/",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tt-access" }),
        body: JSON.stringify({ publish_id: "v_inbox_url~123" }),
      }),
    );
  });

  it("fetches TikTok creator info for an owned connection", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        data: {
          creator_username: "reviewer",
          creator_nickname: "TikTok Reviewer",
          privacy_level_options: ["SELF_ONLY"],
          comment_disabled: false,
          duet_disabled: true,
          stitch_disabled: false,
          max_video_post_duration_sec: 300,
        },
        error: { code: "ok", message: "" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "tiktok",
      handle: "TikTok Human",
      credentials: { accessToken: "tt-access" },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .post("/v1/publish/tiktok/creator-info")
      .set("x-api-key", "test-key")
      .send({ connectionId: connection.id })
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      provider: "tiktok",
      creatorInfo: {
        creator_username: "reviewer",
        creator_nickname: "TikTok Reviewer",
        privacy_level_options: ["SELF_ONLY"],
        comment_disabled: false,
        duet_disabled: true,
        stitch_disabled: false,
        max_video_post_duration_sec: 300,
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://open.tiktokapis.com/v2/post/publish/creator_info/query/",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tt-access" }),
      }),
    );
  });

  it("still returns the provider result if success persistence fails after provider queueing", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      runtimeStore: {
        async createPendingPublish(request) {
          return {
            id: "job_test",
            accountId: request.accountId,
            platform: request.platform,
            text: request.text,
            mediaUrls: request.mediaUrls ?? [],
            scheduledAt: request.scheduledAt ?? null,
            status: "queued",
            provider: "pending",
            providerPostId: null,
            errorMessage: null,
            apiKeyId: null,
            createdAt: "2026-05-04T00:00:00.000Z",
            updatedAt: "2026-05-04T00:00:00.000Z",
          };
        },
        async markPublishSucceeded() {
          throw new Error(
            "Supabase PATCH publish_jobs failed: 503: unavailable",
          );
        },
        async markPublishFailed() {
          throw new Error(
            "mark failed should not be called for post-success persistence errors",
          );
        },
        async listJobs() {
          return [];
        },
        async listPosts() {
          return [];
        },
      },
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Post copy here",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "mock",
      providerPostId: "test_acct_test",
      status: "queued",
      jobId: "job_test",
    });
  });

  it("rejects invalid publish requests", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({ platform: "instagram" })
      .expect(400);

    expect(response.body.ok).toBe(false);
    expect(response.body.error.code).toBe("invalid_request");
  });

  it("fans out to multiple targets in one call", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      runtimeStore,
    });

    const fanoutBody = {
      text: "Shipping day 🚀",
      mediaUrls: [],
      targets: [
        { platform: "instagram", accountId: "acct_ig" },
        { platform: "facebook", accountId: "acct_fb" },
      ],
    };
    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .set("idempotency-key", "fanout-use-one")
      .send(fanoutBody)
      .expect(200);

    expect(response.body.ok).toBe(true);
    expect(response.body.summary).toMatchObject({
      requested: 2,
      succeeded: 2,
      failed: 0,
    });
    expect(response.body.results).toHaveLength(2);
    expect(response.body.results[0]).toMatchObject({
      platform: "instagram",
      ok: true,
      provider: "mock",
    });
    expect(response.body.results[0].jobId).toEqual(
      expect.stringMatching(/^job_/),
    );
    expect(response.body.results[1]).toMatchObject({
      platform: "facebook",
      ok: true,
    });

    const firstUseJobs = await runtimeStore.listJobs();
    expect(firstUseJobs).toHaveLength(2);
    const firstUseReceipts = [
      ...new Set(firstUseJobs.map((job) => job.publishUseReceipt)),
    ];
    expect(firstUseReceipts).toHaveLength(1);
    expect(firstUseReceipts[0]).toMatch(/^sfu_[a-f0-9]{64}$/);

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .set("idempotency-key", "fanout-use-two")
      .send(fanoutBody)
      .expect(200);
    const twoUses = new Set(
      (await runtimeStore.listJobs()).map((job) => job.publishUseReceipt),
    );
    expect(twoUses.size).toBe(2);
  });

  it("rejects future Pinterest targets in fan-out before creating a job", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    const app = createApp({
      apiKeys: ["test-key"],
      runtimeStore,
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        text: "Do not retain this Board",
        mediaUrls: ["https://example.com/pin.jpg"],
        scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
        targets: [
          {
            platform: "pinterest",
            accountId: "conn-pinterest",
            pageId: "123456789",
          },
        ],
      })
      .expect(200);

    expect(response.body).toMatchObject({
      ok: false,
      summary: { requested: 1, succeeded: 0, failed: 1 },
      results: [
        {
          platform: "pinterest",
          ok: false,
          code: "pinterest_schedule_not_supported",
        },
      ],
    });
    expect(await runtimeStore.listJobs()).toHaveLength(0);
  });

  it("reports an unconfirmed native post as pending in fan-out summaries", async () => {
    const publishPost = vi.fn(async () => { throw new PublishOutcomeUnknown("Provider receipt missing"); });
    const runtimeStore = createMemoryRuntimeStore();
    const app = createApp({ apiKeys: ["test-key"], adapter: { ...createTestAdapter(), publishPost }, runtimeStore });
    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({ text: "Synthetic", targets: [{ platform: "instagram", accountId: "fixture-account" }] })
      .expect(200);
    expect(response.body.results[0]).toMatchObject({ status: "action_required", code: "publish_outcome_pending" });
    expect(response.body.summary).toMatchObject({ requested: 1, succeeded: 0, failed: 0, pending: 1 });
    expect(publishPost).toHaveBeenCalledOnce();
  });

  it("captures a per-target failure without aborting the fan-out", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: {
        async listAccounts() {
          return [];
        },
        async publishPost(req) {
          if (req.platform === "facebook") throw new Error("fb boom");
          return {
            ok: true,
            provider: "test",
            providerPostId: `p_${req.platform}`,
            status: "queued",
          };
        },
      },
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        text: "hi",
        mediaUrls: [],
        targets: [
          { platform: "instagram", accountId: "a" },
          { platform: "facebook", accountId: "b" },
          { platform: "twitter", accountId: "c" },
        ],
      })
      .expect(200);

    expect(response.body.ok).toBe(false);
    expect(response.body.summary).toMatchObject({
      requested: 3,
      succeeded: 2,
      failed: 1,
    });
    const fb = response.body.results.find(
      (r: { platform: string }) => r.platform === "facebook",
    );
    expect(fb).toMatchObject({ ok: false });
    expect(fb.error).toContain("fb boom");
  });

  it("resolves bare-string targets via stored connections", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "bluesky",
      handle: "me.bsky.social",
      credentials: { accessToken: "bsky" },
    });
    const provider: Provider = {
      descriptor: {
        id: "bluesky",
        name: "Bluesky",
        kind: "native",
        configured: true,
        capabilities: {
          platforms: ["bluesky"],
          supportsPublishText: true,
          supportsMedia: true,
          supportsSchedule: false,
        },
      },
      async listAccounts() {
        return [];
      },
      async publishPost() {
        return {
          ok: true,
          provider: "bluesky",
          providerPostId: "at://post",
          status: "published",
        };
      },
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      providerRegistry: createProviderRegistry({ providers: [provider] }),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({ text: "gm", media: [], targets: ["bluesky"] })
      .expect(200);

    expect(response.body.ok).toBe(true);
    expect(response.body.results[0]).toMatchObject({
      platform: "bluesky",
      ok: true,
      provider: "bluesky",
      accountId: connection.id,
    });
  });

  it("rejects an empty targets array", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({ text: "hi", targets: [] })
      .expect(400);

    expect(response.body.error.code).toBe("invalid_request");
  });

  it("enforces plan limits per target during fan-out", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Starter fan-out key", undefined, {
      billing: { plan: "starter", status: "active", source: "stripe" },
    });
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        text: "spread",
        mediaUrls: [],
        targets: [
          { platform: "instagram", accountId: "a" },
          { platform: "facebook", accountId: "b" },
          { platform: "threads", accountId: "c" },
          { platform: "linkedin", accountId: "d" },
          { platform: "tiktok", accountId: "e" },
        ],
      })
      .expect(200);

    expect(response.body.summary).toMatchObject({
      requested: 5,
      succeeded: 4,
      failed: 1,
    });
    const tiktok = response.body.results.find(
      (r: { platform: string }) => r.platform === "tiktok",
    );
    expect(tiktok).toMatchObject({
      ok: false,
      code: "plan_limit_exceeded",
    });
    expect(tiktok).not.toHaveProperty("upgrade_url");
  });

  it("fails every fan-out target for a Free key outside its trial with the plan link", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("Free fan-out key");
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", created.key)
      .send({
        text: "spread",
        mediaUrls: [],
        targets: [
          { platform: "instagram", accountId: "a" },
          { platform: "facebook", accountId: "b" },
        ],
      })
      .expect(200);

    expect(response.body.summary).toMatchObject({
      requested: 2,
      succeeded: 0,
      failed: 2,
    });
    for (const result of response.body.results) {
      expect(result).toMatchObject({
        ok: false,
        code: "plan_limit_exceeded",
        upgrade_url: "https://socialfanout.com/signup?plan=builder&ref=g1-402",
      });
    }
    expect((await apiKeyStore.lookup(created.key))?.usage).toMatchObject({
      publishAttempts: 0,
      platformTypes: [],
    });
  });
});
