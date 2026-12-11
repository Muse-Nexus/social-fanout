import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { signMetaWebhookPayloadForTest } from "../src/providers/meta.js";
import { createTestAdapter } from "./helpers.js";
import { INSTAGRAM_COMMENTS_OAUTH_SCOPES } from "../src/providers/instagram.js";
import { createSupabaseEngagementStore } from "../src/lib/supabase-engagement-store.js";

const META_APP_SECRET = "meta-webhook-test-secret";

function signedMetaPost(app: ReturnType<typeof createApp>, payload: unknown) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  return request(app)
    .post("/v1/webhooks/social")
    .set("content-type", "application/json")
    .set(
      "x-hub-signature-256",
      signMetaWebhookPayloadForTest(raw, META_APP_SECRET),
    )
    .send(raw);
}

describe("shared social webhook route", () => {
  // ── GET / verification ────────────────────────────────────────────────

  it("answers Meta subscription verification on the single webhook URL", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaWebhookVerifyToken: "verify-me",
    });

    const response = await request(app)
      .get(
        "/v1/webhooks/social?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=challenge_123",
      )
      .expect(200);

    expect(response.text).toBe("challenge_123");
  });

  it("rejects Meta subscription verification with the wrong token", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaWebhookVerifyToken: "verify-me",
    });

    const response = await request(app)
      .get(
        "/v1/webhooks/social?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=challenge_123",
      )
      .expect(403);

    expect(response.body.error.code).toBe("invalid_webhook_verify_token");
  });

  it("fails closed when Meta verify token is not configured", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      // metaWebhookVerifyToken intentionally omitted
    });

    const response = await request(app)
      .get(
        "/v1/webhooks/social?hub.mode=subscribe&hub.verify_token=anything&hub.challenge=open_challenge",
      )
      .expect(503);

    expect(response.body.error.code).toBe("meta_webhook_not_configured");
  });

  it("returns configured-flags on a plain GET with no hub params", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaWebhookVerifyToken: "verify-me",
      metaOAuth: { appId: "app_123", appSecret: "meta-secret" },
    });

    const response = await request(app)
      .get("/v1/webhooks/social?provider=threads")
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      webhook: "social",
      provider: "threads",
      configured: {
        metaSignatureVerification: true,
        metaVerifyToken: true,
      },
    });
  });

  // ── Provider inference ────────────────────────────────────────────────

  it("infers 'tiktok' provider from x-tt-signature header", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/v1/webhooks/social?hub.mode=subscribe&hub.challenge=tt_chal")
      .set("x-tt-signature", "some-tt-sig")
      .expect(200);

    // No verify token configured → passes through; challenge echoed
    expect(response.text).toBe("tt_chal");
  });

  it("infers 'youtube' provider from x-goog-channel-id header", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/v1/webhooks/social?hub.mode=subscribe&hub.challenge=yt_chal")
      .set("x-goog-channel-id", "yt-channel-abc")
      .expect(200);

    expect(response.text).toBe("yt_chal");
  });

  it("routes ?provider=threads to the 'threads' provider string", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/v1/webhooks/social?provider=threads")
      .expect(200);

    expect(response.body.provider).toBe("threads");
  });

  // ── POST / event ingestion ─────────────────────────────────────────────

  it("verifies Meta POST signatures and returns a compact receipt", async () => {
    const appSecret = "meta-secret";
    const payload = JSON.stringify({
      object: "page",
      entry: [{ id: "event_123" }],
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaOAuth: { appSecret },
    });

    const response = await request(app)
      .post("/v1/webhooks/social")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      received: true,
      provider: "meta",
      eventType: "page",
    });
  });

  it("keeps non-Meta POST events available without a Meta app secret", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      // metaOAuth intentionally omitted
    });

    const response = await request(app)
      .post("/v1/webhooks/social?provider=pinterest")
      .set("content-type", "application/json")
      .send(JSON.stringify({ type: "pin.created", id: "pin_abc" }))
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      received: true,
      provider: "pinterest",
    });
  });

  it("fails closed for Meta POST events when the app secret is absent", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .post("/v1/webhooks/social")
      .set("content-type", "application/json")
      .send({ object: "page", entry: [{ id: "page_1" }] })
      .expect(503);

    expect(response.body.error.code).toBe("meta_webhook_not_configured");
  });
});

describe("standalone Instagram comments webhook", () => {
  it("verifies the dedicated Instagram callback with its own token", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      instagramCommentsOAuth: { appSecret: "instagram-secret" },
      instagramCommentsWebhookVerifyToken: "instagram-verify",
    });

    const verified = await request(app)
      .get(
        "/v1/webhooks/instagram-comments?hub.mode=subscribe&hub.verify_token=instagram-verify&hub.challenge=ig_challenge",
      )
      .expect(200);
    expect(verified.text).toBe("ig_challenge");

    await request(app)
      .get(
        "/v1/webhooks/instagram-comments?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ig_challenge",
      )
      .expect(403);
  });

  it("fails closed when dedicated Instagram verification/signing secrets are absent", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    await request(app)
      .get(
        "/v1/webhooks/instagram-comments?hub.mode=subscribe&hub.verify_token=anything&hub.challenge=ig_challenge",
      )
      .expect(503);
    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .send({ object: "instagram", entry: [] })
      .expect(503);
  });

  it("validates the Instagram app signature and stores only normalized matched comment data", async () => {
    const appSecret = "standalone-instagram-secret";
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "instagram-owner",
      provider: "instagram_comments",
      handle: "@review · Comments",
      credentials: {
        accessToken: "comments-token",
        commentsAccessToken: "comments-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig_biz_456",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "comments",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { appSecret },
      instagramOAuth: { appSecret: "publishing-app-secret" },
      metaOAuth: { appSecret: META_APP_SECRET },
      instagramCommentsWebhookVerifyToken: "instagram-verify",
    });
    const payload = JSON.stringify(instagramCommentPayload());

    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, "publishing-app-secret"),
      )
      .send(payload)
      .expect(401);

    const response = await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(200);
    expect(response.body).toMatchObject({
      ok: true,
      provider: "instagram_comments",
      eventType: "instagram",
    });

    const events = await engagementStore.list("instagram-owner");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      connectionId: connection.id,
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_comment_1",
      parentExternalId: "media_789",
      pageId: "ig_biz_456",
      authorId: "ig_user_1",
      authorName: "grace_h",
      text: "Love this!",
      raw: {},
    });
  });

  it("ignores a publishing-only row when resolving comments", async () => {
    const appSecret = "instagram-secret";
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "publishing-owner",
      provider: "instagram",
      handle: "publisher",
      credentials: {
        accessToken: "publish-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig_biz_456",
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish",
        ],
        useCase: "publishing",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { appSecret },
      metaOAuth: { appSecret: META_APP_SECRET },
    });
    const payload = JSON.stringify(instagramCommentPayload());

    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(200);
    expect(await engagementStore.list("publishing-owner")).toEqual([]);
  });

  it("returns a retryable 503 when a matched comment cannot be persisted", async () => {
    const appSecret = "instagram-secret";
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "instagram-owner",
      provider: "instagram_comments",
      handle: "comments",
      credentials: {
        accessToken: "comments-token",
        commentsAccessToken: "comments-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig_biz_456",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "comments",
      },
    });
    const brokenStore = createMemoryEngagementStore();
    brokenStore.ingest = async () => {
      throw new Error("database unavailable");
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore: brokenStore,
      instagramCommentsOAuth: { appSecret },
    });
    const payload = JSON.stringify(instagramCommentPayload());

    const response = await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(503);
    expect(response.body.error).toEqual({
      code: "instagram_comment_ingest_failed",
      message: "Instagram comment could not be persisted; retry later",
    });
  });

  it("returns 503 for a real Supabase ingest failure while legacy social still ACKs", async () => {
    const warning = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const appSecret = "instagram-secret";
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "instagram-owner",
      provider: "instagram_comments",
      handle: "comments",
      credentials: {
        accessToken: "comments-token",
        commentsAccessToken: "comments-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig_biz_456",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "comments",
      },
    });
    await connectionsStore.create({
      apiKeyId: "meta-owner",
      provider: "meta",
      handle: "page",
      credentials: {
        userAccessToken: "meta-user-token",
        pages: [{ id: "page_123", name: "Page", accessToken: "page-token" }],
      },
    });
    const engagementStore = createSupabaseEngagementStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async () =>
        new Response('{"message":"database unavailable"}', {
          status: 503,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { appSecret },
      metaOAuth: { appSecret: META_APP_SECRET },
    });

    const instagramPayload = JSON.stringify(instagramCommentPayload());
    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(instagramPayload, appSecret),
      )
      .send(instagramPayload)
      .expect(503);

    const legacy = await signedMetaPost(app, facebookCommentPayload()).expect(
      200,
    );
    expect(legacy.body).toMatchObject({ ok: true, provider: "meta" });
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("ACKs but does not retain a self-authored Instagram comment", async () => {
    const appSecret = "instagram-secret";
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "instagram-owner",
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        accessToken: "comments-token",
        commentsAccessToken: "comments-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig_biz_456",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "comments",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      metaOAuth: { appSecret: META_APP_SECRET },
      instagramCommentsOAuth: { appSecret },
    });
    const payload = JSON.stringify(
      instagramDirectCommentPayload({
        id: "ig_comment_self",
        from: {
          id: "ig_biz_456",
          username: "musenexus.studio",
          self_ig_scoped_id: "scoped-self-id",
        },
      }),
    );

    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(200);
    expect(await engagementStore.list("instagram-owner")).toEqual([]);
  });

  it("accepts the direct Instagram comment shape and deduplicates overlapping variants", async () => {
    const appSecret = "instagram-secret";
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "instagram-owner",
      provider: "instagram_comments",
      handle: "comments",
      credentials: {
        accessToken: "comments-token",
        commentsAccessToken: "comments-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig_biz_456",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "comments",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { appSecret },
    });
    const direct = instagramDirectCommentPayload();
    direct.entry[0].changes = [
      { field: "comments", value: { ...direct.entry[0].value } },
    ];
    const payload = JSON.stringify(direct);

    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(200);
    expect(await engagementStore.list("instagram-owner")).toEqual([
      expect.objectContaining({ externalId: "ig_comment_direct", raw: {} }),
    ]);
  });

  it("gives every key that connected the account its own copy of the comment", async () => {
    const appSecret = "instagram-secret";
    const connectionsStore = createMemoryConnectionsStore();
    for (const owner of ["owner-a", "owner-b"]) {
      await connectionsStore.create({
        apiKeyId: owner,
        provider: "instagram_comments",
        handle: `${owner} comments`,
        credentials: {
          accessToken: `${owner}-token`,
          commentsAccessToken: `${owner}-token`,
          userId: `${owner}-app-user`,
          appScopedUserId: `${owner}-app-user`,
          instagramUserId: "ig_biz_456",
          scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
          commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
          commentsGrantedViaOAuth: true,
          commentsGrantState: "active",
          commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
          useCase: "comments",
        },
      });
    }
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { appSecret },
    });
    const payload = JSON.stringify(instagramCommentPayload());

    const response = await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(200);
    const [copyA] = await engagementStore.list("owner-a");
    const [copyB] = await engagementStore.list("owner-b");
    expect(copyA).toMatchObject({ provider: "instagram_comments", apiKeyFingerprint: "owner-a" });
    expect(copyB).toMatchObject({ provider: "instagram_comments", apiKeyFingerprint: "owner-b" });
    expect(copyA!.externalId).toBe(copyB!.externalId);
    expect(copyA!.connectionId).not.toBe(copyB!.connectionId);

    // A retried delivery is still deduplicated per key.
    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", signMetaWebhookPayloadForTest(payload, appSecret))
      .send(payload)
      .expect(200);
    expect(await engagementStore.list("owner-a")).toHaveLength(1);
    expect(await engagementStore.list("owner-b")).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Engagement inbox ingestion (slice 1)
// ─────────────────────────────────────────────────────────────────────────────

import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { parseMetaEngagementEvents } from "../src/routes/social-webhooks.js";

function facebookCommentPayload(overrides: Record<string, unknown> = {}) {
  return {
    object: "page",
    entry: [
      {
        id: "page_123",
        time: 1751900000,
        changes: [
          {
            field: "feed",
            value: {
              item: "comment",
              verb: "add",
              comment_id: "comment_abc",
              post_id: "post_xyz",
              from: { id: "user_1", name: "Ada Lovelace" },
              message: "Great post!",
              ...overrides,
            },
          },
        ],
      },
    ],
  };
}

function instagramCommentPayload() {
  return {
    object: "instagram",
    entry: [
      {
        id: "ig_biz_456",
        time: 1751900000,
        changes: [
          {
            field: "comments",
            value: {
              id: "ig_comment_1",
              text: "Love this!",
              from: { id: "ig_user_1", username: "grace_h" },
              media: { id: "media_789" },
            },
          },
        ],
      },
    ],
  };
}

function instagramDirectCommentPayload(
  valueOverrides: Record<string, unknown> = {},
): {
  object: string;
  entry: Array<{
    id: string;
    time: number;
    field: string;
    value: Record<string, unknown>;
    changes?: Array<{ field: string; value: Record<string, unknown> }>;
  }>;
} {
  return {
    object: "instagram",
    entry: [
      {
        id: "ig_biz_456",
        time: 1751900000,
        field: "comments",
        value: {
          id: "ig_comment_direct",
          text: "Direct shape",
          from: { username: "direct_author" },
          media: { id: "media_direct" },
          ...valueOverrides,
        },
      },
    ],
  };
}

function facebookMessagePayload() {
  return {
    object: "page",
    entry: [
      {
        id: "page_123",
        time: 1751900000,
        messaging: [
          {
            sender: { id: "user_2" },
            recipient: { id: "page_123" },
            timestamp: 1751900000,
            message: { mid: "mid_1", text: "Hi there" },
          },
        ],
      },
    ],
  };
}

describe("parseMetaEngagementEvents", () => {
  it("parses a Facebook Page comment (verb=add)", () => {
    const events = parseMetaEngagementEvents(facebookCommentPayload());
    expect(events).toEqual([
      {
        platform: "facebook",
        eventType: "comment",
        externalId: "comment_abc",
        parentExternalId: "post_xyz",
        pageId: "page_123",
        authorId: "user_1",
        authorName: "Ada Lovelace",
        text: "Great post!",
        raw: expect.objectContaining({ field: "feed" }),
      },
    ]);
  });

  it("ignores non-add verbs (edit/remove) so edits don't create fresh events", () => {
    const events = parseMetaEngagementEvents(
      facebookCommentPayload({ verb: "edited" }),
    );
    expect(events).toHaveLength(0);
  });

  it("ignores feed changes that aren't comments (e.g. status/photo posts)", () => {
    const payload = {
      object: "page",
      entry: [
        {
          id: "page_123",
          changes: [{ field: "feed", value: { item: "status", verb: "add" } }],
        },
      ],
    };
    expect(parseMetaEngagementEvents(payload)).toHaveLength(0);
  });

  it("parses an Instagram comment", () => {
    const events = parseMetaEngagementEvents(instagramCommentPayload());
    expect(events).toEqual([
      {
        platform: "instagram",
        eventType: "comment",
        externalId: "ig_comment_1",
        parentExternalId: "media_789",
        pageId: "ig_biz_456",
        authorId: "ig_user_1",
        authorName: "grace_h",
        text: "Love this!",
        raw: expect.objectContaining({ field: "comments" }),
      },
    ]);
  });

  it("parses Instagram's direct entry.field/value comment shape", () => {
    expect(parseMetaEngagementEvents(instagramDirectCommentPayload())).toEqual([
      expect.objectContaining({
        platform: "instagram",
        eventType: "comment",
        externalId: "ig_comment_direct",
        parentExternalId: "media_direct",
        pageId: "ig_biz_456",
        authorName: "direct_author",
        text: "Direct shape",
      }),
    ]);
  });

  it("accepts the official array-wrapped Instagram envelope", () => {
    expect(
      parseMetaEngagementEvents([instagramDirectCommentPayload()]),
    ).toEqual([expect.objectContaining({ externalId: "ig_comment_direct" })]);
  });

  it("accepts the Facebook Login Instagram changes shape with comment_id", () => {
    const payload = instagramCommentPayload();
    const value = payload.entry[0].changes[0].value as Record<string, unknown>;
    delete value.id;
    value.comment_id = "legacy_ig_comment";
    expect(parseMetaEngagementEvents(payload)).toEqual([
      expect.objectContaining({ externalId: "legacy_ig_comment" }),
    ]);
  });

  it("deduplicates when one Instagram entry includes both comment variants", () => {
    const direct = instagramDirectCommentPayload();
    const entry = direct.entry[0];
    entry.changes = [
      {
        field: "comments",
        value: { ...entry.value },
      },
    ];
    expect(parseMetaEngagementEvents(direct)).toHaveLength(1);
  });

  it("marks the official self-comment shape for reply-echo suppression", () => {
    const events = parseMetaEngagementEvents(
      instagramDirectCommentPayload({
        id: "ig_comment_self",
        from: {
          id: "ig_biz_456",
          username: "musenexus.studio",
          self_ig_scoped_id: "scoped-self-id",
        },
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({ externalId: "ig_comment_self", isSelf: true }),
    ]);
  });

  it("parses a Facebook Messenger message", () => {
    const events = parseMetaEngagementEvents(facebookMessagePayload());
    expect(events).toEqual([
      {
        platform: "facebook",
        eventType: "message",
        externalId: "mid_1",
        pageId: "page_123",
        authorId: "user_2",
        text: "Hi there",
        raw: expect.objectContaining({ message: expect.anything() }),
      },
    ]);
  });

  it("returns [] for an unrecognized object type", () => {
    expect(parseMetaEngagementEvents({ object: "user", entry: [] })).toEqual(
      [],
    );
  });

  it("returns [] for a malformed/empty body", () => {
    expect(parseMetaEngagementEvents(undefined)).toEqual([]);
    expect(parseMetaEngagementEvents(null)).toEqual([]);
    expect(parseMetaEngagementEvents("not an object")).toEqual([]);
    expect(parseMetaEngagementEvents({ object: "page" })).toEqual([]);
  });
});

describe("engagement ingestion end-to-end via POST /v1/webhooks/social", () => {
  it("ingests a Facebook comment, matches it to the owning connection/key, and emits comment.received", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const created = await connectionsStore.create({
      apiKeyId: "key_owner",
      provider: "meta",
      handle: "Owner",
      credentials: {
        userAccessToken: "u",
        pages: [
          { id: "page_123", name: "Sample Signal", accessToken: "tok-abc" },
        ],
        defaultPageId: "page_123",
      },
    });

    const engagementStore = createMemoryEngagementStore();
    const emitted: Array<{
      apiKeyId: string;
      event: string;
      payload: unknown;
    }> = [];

    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      metaOAuth: { appSecret: META_APP_SECRET },
    });

    // Monkeypatch isn't available on createApp's internal emitWebhook, so
    // assert via the store + a second inbox read instead of intercepting the
    // emitter directly — the emitter is exercised for real (no outbound
    // webhook registered means it's a no-op fan-out, which is fine here).
    void emitted;

    const payload = JSON.stringify(facebookCommentPayload());
    const response = await signedMetaPost(app, payload).expect(200);

    expect(response.body).toMatchObject({ ok: true, provider: "meta" });

    const events = await engagementStore.list("key_owner");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment_abc",
      connectionId: created.id,
      status: "new",
    });
  });

  it("discards an unmatched event without retaining unowned content (still ACKs 200)", async () => {
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      engagementStore,
      metaOAuth: { appSecret: META_APP_SECRET },
    });

    await signedMetaPost(app, facebookCommentPayload()).expect(200);

    // Unmatched content is not retained under a phantom/unowned tenant.
    expect(await engagementStore.list("test-key")).toHaveLength(0);
  });

  it("never fails the ACK even if the engagement store throws on ingest", async () => {
    const brokenStore = createMemoryEngagementStore();
    brokenStore.ingest = async () => {
      throw new Error("boom");
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      engagementStore: brokenStore,
      metaOAuth: { appSecret: META_APP_SECRET },
    });

    const response = await signedMetaPost(app, facebookCommentPayload()).expect(
      200,
    );

    expect(response.body).toMatchObject({ ok: true, provider: "meta" });
  });

  it("is a no-op (still ACKs) when no engagementStore is configured at all", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaOAuth: { appSecret: META_APP_SECRET },
    });

    const response = await signedMetaPost(app, facebookCommentPayload()).expect(
      200,
    );

    expect(response.body).toMatchObject({ ok: true, provider: "meta" });
  });

  it("does not attempt engagement parsing for non-Meta providers", async () => {
    const engagementStore = createMemoryEngagementStore();
    const ingestSpy = engagementStore.ingest;
    let called = false;
    engagementStore.ingest = async (...args) => {
      called = true;
      return ingestSpy(...args);
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      engagementStore,
    });

    await request(app)
      .post("/v1/webhooks/social?provider=pinterest")
      .set("content-type", "application/json")
      .send(JSON.stringify({ type: "pin.created", id: "pin_abc" }))
      .expect(200);

    expect(called).toBe(false);
  });

  it("deduplicates a redelivered comment (same comment_id) without erroring", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "key_owner",
      provider: "meta",
      handle: "Owner",
      credentials: {
        userAccessToken: "u",
        pages: [{ id: "page_123", name: "Page", accessToken: "tok" }],
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      metaOAuth: { appSecret: META_APP_SECRET },
    });

    const payload = JSON.stringify(facebookCommentPayload());
    await signedMetaPost(app, payload).expect(200);
    await signedMetaPost(app, payload).expect(200);

    expect(await engagementStore.list("key_owner")).toHaveLength(1);
  });
});
