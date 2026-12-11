import { createHmac } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createInstagramMessagesTargetResolver,
  createMemoryEngagementStore,
} from "../src/lib/engagement-store.js";
import {
  createSocialWebhookRouter,
  parseInstagramMessageEvents,
} from "../src/routes/social-webhooks.js";
import { verifyMetaWebhookSignature } from "../src/providers/meta.js";

const secret = "messages-app-secret";

function sign(raw: string, appSecret = secret): string {
  return `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}`;
}

function createWebhookApp(
  options: Parameters<typeof createSocialWebhookRouter>[0] = {},
) {
  const app = express();
  app.use(
    express.json({
      verify(req, _res, buffer) {
        (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
      },
    }),
  );
  app.use(
    createSocialWebhookRouter({
      instagramMessagesFetchImpl: (async () =>
        Response.json({ username: "test.sender" })) as typeof fetch,
      ...options,
    }),
  );
  return app;
}

function payload() {
  return {
    object: "instagram",
    entry: [
      {
        id: "ig-professional-42",
        time: 1_751_900_000_100,
        messaging: [
          {
            sender: { id: "ig-scoped-customer" },
            recipient: { id: "ig-professional-42" },
            timestamp: 1_751_900_000_000,
            message: { mid: "message-inbound-1", text: "Hello from Instagram" },
          },
          {
            sender: { id: "ig-professional-42" },
            recipient: { id: "ig-scoped-customer" },
            timestamp: 1_751_900_000_010,
            message: {
              mid: "message-echo",
              text: "Agent reply",
              is_echo: true,
            },
          },
          {
            sender: { id: "ig-scoped-self-test" },
            recipient: { id: "ig-professional-42" },
            timestamp: 1_751_900_000_020,
            message: {
              mid: "message-self",
              text: "Self test",
              is_self: true,
            },
          },
        ],
      },
    ],
  };
}

describe("standalone Instagram Messages webhook", () => {
  it("verifies the dedicated token and reports explicit replies enabled", async () => {
    const app = createWebhookApp({
      instagramMessagesVerifyToken: "verify-messages",
      instagramMessagesAppSecret: secret,
    });
    const verified = await request(app).get(
      "/v1/webhooks/instagram-messages?hub.mode=subscribe&hub.challenge=challenge-1&hub.verify_token=verify-messages",
    );
    expect(verified.status).toBe(200);
    expect(verified.text).toBe("challenge-1");

    const status = await request(app).get("/v1/webhooks/instagram-messages");
    expect(status.body).toMatchObject({
      provider: "instagram_messages",
      subscribedFields: ["messages"],
      outboundRepliesEnabled: true,
    });
  });

  it("stores one normalized inbound event with provider time and ignores echoes", async () => {
    const engagementStore = createMemoryEngagementStore();
    const emitWebhook = vi.fn();
    const app = createWebhookApp({
      instagramMessagesAppSecret: secret,
      instagramMessagesVerifyToken: "verify-messages",
      instagramMessagesFetchImpl: (async () =>
        Response.json({
          name: "Grace Hopper",
          username: "reviewer.friend",
        })) as typeof fetch,
      engagementStore,
      resolveInstagramMessagesTarget: async (pageId) =>
        pageId === "ig-professional-42"
          ? [{
              connectionId: "connection-messages",
              apiKeyFingerprint: "owner",
              pageId,
              instagramMessagesAccessToken: "dedicated-messages-token",
            }]
          : [],
      emitWebhook,
    });
    const raw = JSON.stringify(payload());
    const response = await request(app)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw);

    expect(response.status).toBe(200);
    const events = await engagementStore.list("owner", {
      provider: "instagram_messages",
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      connectionId: "connection-messages",
      provider: "instagram_messages",
      platform: "instagram",
      eventType: "message",
      externalId: "message-inbound-1",
      pageId: "ig-professional-42",
      authorId: "ig-scoped-customer",
      authorName: "@reviewer.friend",
      text: "Hello from Instagram",
      providerOccurredAt: new Date(1_751_900_000_000).toISOString(),
      raw: {},
    });
    expect(emitWebhook).toHaveBeenCalledTimes(1);
    expect(emitWebhook).toHaveBeenCalledWith(
      "owner",
      "message.received",
      expect.objectContaining({
        provider: "instagram_messages",
        authorName: "@reviewer.friend",
      }),
    );
  });

  it("ingests with an honest fallback and safe diagnostic when profile lookup fails", async () => {
    const engagementStore = createMemoryEngagementStore();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = createWebhookApp({
      instagramMessagesAppSecret: secret,
      instagramMessagesProfileTimeoutMs: 5,
      instagramMessagesFetchImpl: (async () =>
        Response.json(
          { error: { message: "do not log this body" } },
          { status: 500 },
        )) as typeof fetch,
      engagementStore,
      resolveInstagramMessagesTarget: async (pageId) => [{
        connectionId: "connection-messages",
        apiKeyFingerprint: "owner",
        pageId,
        instagramMessagesAccessToken: "never-log-this-token",
      }],
    });
    const raw = JSON.stringify(payload());
    await request(app)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw)
      .expect(200);

    const [event] = await engagementStore.list("owner");
    expect(event).toMatchObject({ authorId: "ig-scoped-customer" });
    expect(event?.authorName).toBeUndefined();
    const diagnostic = JSON.stringify(warn.mock.calls);
    expect(diagnostic).toContain("provider_rejected");
    expect(diagnostic).not.toContain("ig-scoped-customer");
    expect(diagnostic).not.toContain("never-log-this-token");
    expect(diagnostic).not.toContain("do not log this body");
    warn.mockRestore();
  });

  it("rejects signatures from sibling apps", async () => {
    const app = createWebhookApp({
      instagramMessagesAppSecret: secret,
      engagementStore: createMemoryEngagementStore(),
      resolveInstagramMessagesTarget: async () => [],
    });
    const raw = JSON.stringify(payload());
    const response = await request(app)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw, "comments-app-secret"))
      .send(raw);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("invalid_webhook_signature");
  });

  it("fails closed when exact raw bytes are unavailable", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      createSocialWebhookRouter({
        instagramMessagesAppSecret: secret,
        engagementStore: createMemoryEngagementStore(),
        resolveInstagramMessagesTarget: async () => [],
      }),
    );
    const raw = JSON.stringify(payload());
    const response = await request(app)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw);
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe(
      "instagram_messages_raw_body_unavailable",
    );
  });

  it("verifies HMAC over the exact Buffer bytes without UTF-8 reconstruction", () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
    const signature = `sha256=${createHmac("sha256", secret)
      .update(bytes)
      .digest("hex")}`;
    expect(verifyMetaWebhookSignature(bytes, signature, secret)).toBe(true);
    expect(
      verifyMetaWebhookSignature(bytes.toString("utf8"), signature, secret),
    ).toBe(false);
  });

  it("fails closed when signature configuration or the storage runtime is missing", async () => {
    const raw = JSON.stringify(payload());
    const unconfigured = createWebhookApp();
    const missingSecret = await request(unconfigured)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw);
    expect(missingSecret.status).toBe(503);
    expect(missingSecret.body.error.code).toBe(
      "instagram_messages_webhook_not_configured",
    );

    const noRuntime = createWebhookApp({
      instagramMessagesAppSecret: secret,
    });
    const missingRuntime = await request(noRuntime)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw);
    expect(missingRuntime.status).toBe(503);
    expect(missingRuntime.body.error.code).toBe(
      "instagram_messages_runtime_not_ready",
    );
  });

  it("returns a retryable boundary while a matching grant is pending", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram_messages",
      handle: "messages pending",
      credentials: {
        userId: "messages-app-user",
        appScopedUserId: "messages-app-user",
        instagramUserId: "ig-professional-42",
        messagesAccessToken: "pending-token",
        messagesScopes: [
          "instagram_business_basic",
          "instagram_business_manage_messages",
        ],
        messagesGrantedViaOAuth: false,
        messagesGrantState: "pending",
        messagesExpiresAt: Date.now() + 60_000,
        useCase: "messages",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const app = createWebhookApp({
      instagramMessagesAppSecret: secret,
      engagementStore,
      resolveInstagramMessagesTarget:
        createInstagramMessagesTargetResolver(connectionsStore),
    });
    const raw = JSON.stringify(payload());
    const response = await request(app)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw);
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("instagram_message_ingest_failed");
    expect(await engagementStore.list("owner")).toEqual([]);
  });

  it("stores an inbound message without a reply-window anchor when provider time is invalid", async () => {
    const body = payload();
    body.entry[0]!.messaging[0]!.timestamp = 1_751_900_000;
    const engagementStore = createMemoryEngagementStore();
    const app = createWebhookApp({
      instagramMessagesAppSecret: secret,
      engagementStore,
      resolveInstagramMessagesTarget: async (pageId) => [{
        connectionId: "connection-messages",
        apiKeyFingerprint: "owner",
        pageId,
        instagramMessagesAccessToken: "dedicated-messages-token",
      }],
    });
    const raw = JSON.stringify(body);
    await request(app)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw)
      .expect(200);

    const events = await engagementStore.list("owner");
    expect(events).toHaveLength(1);
    expect(events[0]?.externalId).toBe("message-inbound-1");
    expect(events[0]?.providerOccurredAt).toBeUndefined();
  });

  it("deduplicates a repeated message mid across webhook retries", async () => {
    const engagementStore = createMemoryEngagementStore();
    const emitWebhook = vi.fn();
    const app = createWebhookApp({
      instagramMessagesAppSecret: secret,
      engagementStore,
      resolveInstagramMessagesTarget: async (pageId) => [{
        connectionId: "connection-messages",
        apiKeyFingerprint: "owner",
        pageId,
        instagramMessagesAccessToken: "dedicated-messages-token",
      }],
      emitWebhook,
    });
    const raw = JSON.stringify(payload());
    for (let delivery = 0; delivery < 2; delivery += 1) {
      await request(app)
        .post("/v1/webhooks/instagram-messages")
        .set("content-type", "application/json")
        .set("x-hub-signature-256", sign(raw))
        .send(raw)
        .expect(200);
    }
    expect(await engagementStore.list("owner")).toHaveLength(1);
    expect(emitWebhook).toHaveBeenCalledTimes(1);
  });

  it("returns a retryable failure when a matched message cannot be persisted", async () => {
    const engagementStore = createMemoryEngagementStore();
    engagementStore.ingest = async () => {
      throw new Error("storage unavailable");
    };
    const app = createWebhookApp({
      instagramMessagesAppSecret: secret,
      engagementStore,
      resolveInstagramMessagesTarget: async (pageId) => [{
        connectionId: "connection-messages",
        apiKeyFingerprint: "owner",
        pageId,
        instagramMessagesAccessToken: "dedicated-messages-token",
      }],
    });
    const raw = JSON.stringify(payload());
    const response = await request(app)
      .post("/v1/webhooks/instagram-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", sign(raw))
      .send(raw);
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("instagram_message_ingest_failed");
  });
});

describe("parseInstagramMessageEvents", () => {
  it("requires inbound direction and filters echo, self, deleted, and unsupported events", () => {
    const body = payload();
    const messaging = body.entry[0]!.messaging as Array<
      Record<string, unknown>
    >;
    messaging.push(
      {
        sender: { id: "ig-user-deleted" },
        recipient: { id: "ig-professional-42" },
        timestamp: 1_751_900_000_030,
        message: {
          mid: "message-deleted",
          text: "gone",
          is_deleted: true,
        },
      },
      {
        sender: { id: "ig-user-unsupported" },
        recipient: { id: "ig-professional-42" },
        timestamp: 1_751_900_000_040,
        message: {
          mid: "message-unsupported",
          text: "unsupported",
          is_unsupported: true,
        },
      },
    );
    expect(parseInstagramMessageEvents(body)).toEqual([
      {
        externalId: "message-inbound-1",
        pageId: "ig-professional-42",
        senderId: "ig-scoped-customer",
        text: "Hello from Instagram",
        providerOccurredAt: new Date(1_751_900_000_000).toISOString(),
      },
    ]);
  });
});
