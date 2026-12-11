import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
  trialFieldsForNewKey,
} from "../src/lib/api-key-store.js";
import { createTestAdapter } from "./helpers.js";
import { INSTAGRAM_COMMENTS_OAUTH_SCOPES } from "../src/providers/instagram.js";
import { TIKTOK_COMMENTS_OAUTH_SCOPES } from "../src/providers/tiktok-comments.js";

const KEY = "test-key";
const FINGERPRINT = fingerprintApiKey(KEY);

function makeFetch(
  responses: Array<{ ok: boolean; status: number; body: unknown }>,
): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const r = responses[i++];
    if (!r) throw new Error("unexpected fetch call");
    return {
      ok: r.ok,
      status: r.status,
      text: async () => JSON.stringify(r.body),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

async function seedMetaConnection(
  connectionsStore: ReturnType<typeof createMemoryConnectionsStore>,
  apiKeyFingerprint: string,
) {
  return connectionsStore.create({
    apiKeyId: apiKeyFingerprint,
    provider: "meta",
    handle: "Owner",
    credentials: {
      userAccessToken: "u",
      pages: [
        {
          id: "page_123",
          name: "Sample Signal",
          accessToken: "page-token-abc",
          instagramBusinessAccount: {
            id: "ig_456",
            username: "samplesignal",
          },
        },
      ],
      defaultPageId: "page_123",
    },
  });
}

async function seedInstagramCommentsConnection(
  connectionsStore: ReturnType<typeof createMemoryConnectionsStore>,
  apiKeyFingerprint: string,
  overrides: Record<string, unknown> = {},
) {
  return connectionsStore.create({
    apiKeyId: apiKeyFingerprint,
    provider: "instagram_comments",
    handle: "@musenexus.studio · Comments",
    credentials: {
      accessToken: "comments-token",
      commentsAccessToken: "comments-token",
      commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      userId: "app-user",
      appScopedUserId: "app-user",
      instagramUserId: "ig-professional-1",
      scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
      useCase: "comments",
      ...overrides,
    },
  });
}

async function seedTikTokCommentsConnection(
  connectionsStore: ReturnType<typeof createMemoryConnectionsStore>,
  apiKeyFingerprint: string,
) {
  return connectionsStore.create({
    apiKeyId: apiKeyFingerprint,
    provider: "tiktok_comments",
    handle: "@musenexus.studio · Comments",
    credentials: {
      accessToken: "tiktok-comments-token",
      refreshToken: "tiktok-comments-refresh",
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      refreshTokenExpiresAt: Date.now() + 365 * 24 * 60 * 60 * 1000,
      openId: "tiktok-business-1",
      businessId: "tiktok-business-1",
      scope: [...TIKTOK_COMMENTS_OAUTH_SCOPES],
      tokenType: "Bearer",
      useCase: "comments",
      grantState: "active",
      displayName: "Muse Nexus",
      username: "musenexus.studio",
    },
  });
}

async function createMetaReplyFixture(fetchImpl: typeof fetch) {
  const connectionsStore = createMemoryConnectionsStore();
  const connection = await seedMetaConnection(connectionsStore, FINGERPRINT);
  const engagementStore = createMemoryEngagementStore();
  const event = await engagementStore.ingest({
    provider: "meta",
    platform: "facebook",
    eventType: "comment",
    externalId: "fixture_comment",
    pageId: "page_123",
    connectionId: connection.id,
    apiKeyFingerprint: FINGERPRINT,
    raw: {},
  });
  const app = createApp({
    apiKeys: [KEY],
    adapter: createTestAdapter(),
    connectionsStore,
    engagementStore,
    metaOAuth: { fetchImpl },
  });
  return { app, engagementStore, event: event! };
}

async function expectAmbiguousReplyOutcome(fetchImpl: typeof fetch) {
  const { app, engagementStore, event } =
    await createMetaReplyFixture(fetchImpl);
  const response = await request(app)
    .post(`/v1/inbox/${event.id}/reply`)
    .set("x-api-key", KEY)
    .send({ text: "one attempt only" })
    .expect(502);
  expect(response.body.error.code).toBe("provider_reply_outcome_unknown");
  expect(response.body.error.message).toMatch(/do not retry/i);
  expect((await engagementStore.get(event.id, FINGERPRINT))?.status).toBe(
    "replying",
  );
  const retry = await request(app)
    .post(`/v1/inbox/${event.id}/reply`)
    .set("x-api-key", KEY)
    .send({ text: "must stay locked" })
    .expect(409);
  expect(retry.body.error.code).toBe("reply_in_progress");
}

describe("inbox plan gate", () => {
  async function keyed(
    billing: Parameters<ReturnType<typeof createMemoryApiKeyStore>["create"]>[2],
  ) {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("inbox gate", undefined, billing);
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
      engagementStore: createMemoryEngagementStore(),
    });
    return { app, key: created.key };
  }

  it("refuses Builder keys with a Pro upgrade link before any read", async () => {
    const { app, key } = await keyed({
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const list = await request(app).get("/v1/inbox").set("x-api-key", key).expect(402);
    expect(list.body).toEqual({
      ok: false,
      error: {
        code: "engagement_plan_required",
        message:
          "Comments and messages are on the Pro plan. Upgrade this key to use the inbox.",
      },
      upgrade_url: "https://socialfanout.com/signup?plan=pro&ref=inbox-402",
    });
    await request(app)
      .post("/v1/inbox/evt_1/reply")
      .set("x-api-key", key)
      .set("idempotency-key", "gate-1")
      .send({ text: "Thanks!" })
      .expect(402);
  });

  it("refuses Free keys outside a trial", async () => {
    const { app, key } = await keyed({
      billing: { plan: "free", status: "active", source: "dashboard" },
    });
    await request(app).get("/v1/inbox").set("x-api-key", key).expect(402);
  });

  it("allows Pro keys, trial keys and hand-granted paid keys", async () => {
    const now = new Date().toISOString();
    for (const billing of [
      { plan: "pro", status: "active", source: "stripe" },
      { plan: "free", status: "active", source: "dashboard", ...trialFieldsForNewKey(now) },
      { plan: "builder", status: "active", source: "internal" },
    ] as const) {
      const { app, key } = await keyed({ billing: { ...billing, updatedAt: now } });
      const response = await request(app).get("/v1/inbox").set("x-api-key", key).expect(200);
      expect(response.body).toEqual({ ok: true, events: [] });
    }
  });
});

describe("GET /v1/inbox", () => {
  it("requires an API key", async () => {
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore: createMemoryEngagementStore(),
    });
    const response = await request(app).get("/v1/inbox").expect(401);
    expect(response.body.error.code).toBe("unauthorized");
  });

  it("404s the whole feature (no inbox routes mounted) when engagementStore is omitted", async () => {
    const app = createApp({ apiKeys: [KEY], adapter: createTestAdapter() });
    await request(app).get("/v1/inbox").set("x-api-key", KEY).expect(404);
  });

  it("lists only events scoped to the caller's API key — cross-key isolation", async () => {
    const keyA = "key-a-secret";
    const keyB = "key-b-secret";
    const fingerprintA = fingerprintApiKey(keyA);
    const fingerprintB = fingerprintApiKey(keyB);

    const engagementStore = createMemoryEngagementStore();
    await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "c1",
      pageId: "page_123",
      apiKeyFingerprint: fingerprintA,
      text: "for A",
      raw: { secret: "A's raw payload" },
    });
    await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "c2",
      pageId: "page_999",
      apiKeyFingerprint: fingerprintB,
      text: "for B",
      raw: {},
    });

    const app = createApp({
      apiKeys: [keyA, keyB],
      adapter: createTestAdapter(),
      engagementStore,
    });

    const asA = await request(app)
      .get("/v1/inbox")
      .set("x-api-key", keyA)
      .expect(200);
    expect(asA.body.events).toHaveLength(1);
    expect(asA.body.events[0].externalId).toBe("c1");
    // raw payload must never be exposed over the API.
    expect(asA.body.events[0].raw).toBeUndefined();

    const asB = await request(app)
      .get("/v1/inbox")
      .set("x-api-key", keyB)
      .expect(200);
    expect(asB.body.events).toHaveLength(1);
    expect(asB.body.events[0].externalId).toBe("c2");
  });

  it("filters by status and rejects an invalid status value", async () => {
    const engagementStore = createMemoryEngagementStore();
    await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "c1",
      pageId: "page_123",
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore,
    });

    const dismissedOnly = await request(app)
      .get("/v1/inbox?status=dismissed")
      .set("x-api-key", KEY)
      .expect(200);
    expect(dismissedOnly.body.events).toHaveLength(0);

    const newOnly = await request(app)
      .get("/v1/inbox?status=new")
      .set("x-api-key", KEY)
      .expect(200);
    expect(newOnly.body.events).toHaveLength(1);

    const invalid = await request(app)
      .get("/v1/inbox?status=bogus")
      .set("x-api-key", KEY)
      .expect(400);
    expect(invalid.body.error.code).toBe("invalid_request");
  });
});

describe("POST /v1/inbox/:id/reply", () => {
  it("replies to a Facebook comment via POST /{comment-id}/comments and marks it replied", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await seedMetaConnection(connectionsStore, FINGERPRINT);
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment_abc",
      pageId: "page_123",
      connectionId: connection.id,
      apiKeyFingerprint: FINGERPRINT,
      text: "Great post!",
      raw: {},
    });

    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "reply_comment_1" } },
    ]);

    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      metaOAuth: { fetchImpl },
    });

    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "Thanks so much!" })
      .expect(200);

    expect(response.body.event.status).toBe("replied");
    expect(response.body.event.repliedPostId).toBe("reply_comment_1");

    const [calledUrl, calledInit] = (
      fetchImpl as unknown as {
        mock: { calls: [string, RequestInit][] };
      }
    ).mock.calls[0];
    expect(calledUrl).toContain("/comment_abc/comments");
    const body = JSON.parse(String(calledInit.body));
    expect(body.message).toBe("Thanks so much!");
    expect(body.access_token).toBe("page-token-abc");
  });

  it("keeps a legacy Meta Instagram row read-only and never calls Graph", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await seedMetaConnection(connectionsStore, FINGERPRINT);
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_comment_1",
      pageId: "page_123",
      connectionId: connection.id,
      apiKeyFingerprint: FINGERPRINT,
      text: "Love this!",
      raw: {},
    });

    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "ig_reply_1" } },
    ]);

    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      metaOAuth: { fetchImpl },
    });

    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "Thank you!" })
      .expect(400);

    expect(response.body.error.code).toBe("not_supported");
    expect(response.body.error.message).toMatch(
      /legacy Page-linked Instagram/i,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("replies to a standalone Instagram comment through graph.instagram.com with its dedicated token", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await seedInstagramCommentsConnection(
      connectionsStore,
      FINGERPRINT,
    );
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_comment_standalone",
      parentExternalId: "media_1",
      pageId: "ig-professional-1",
      connectionId: connection.id,
      apiKeyFingerprint: FINGERPRINT,
      text: "This is excellent",
      raw: {},
    });
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "ig_reply_standalone" } },
    ]);
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { apiVersion: "v25.0", fetchImpl },
    });

    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "instagram-reply-1")
      .send({ text: "Thank you — glad it landed." })
      .expect(200);

    expect(response.body.event).toMatchObject({
      provider: "instagram_comments",
      status: "replied",
      repliedPostId: "ig_reply_standalone",
    });
    const [calledUrl, calledInit] = (
      fetchImpl as unknown as {
        mock: { calls: [string, RequestInit][] };
      }
    ).mock.calls[0];
    expect(calledUrl).toBe(
      "https://graph.instagram.com/v25.0/ig_comment_standalone/replies",
    );
    expect(calledUrl).not.toContain("comments-token");
    expect(calledInit.headers).toMatchObject({
      Authorization: "Bearer comments-token",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(calledInit.body))).toEqual({
      message: "Thank you — glad it landed.",
    });
  });

  it("refreshes a stale standalone Comments token without consulting a Publishing token", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await seedInstagramCommentsConnection(
      connectionsStore,
      FINGERPRINT,
      {
        accessToken: "comments-stale",
        commentsAccessToken: "comments-stale",
        commentsExpiresAt: Date.now() + 60_000,
      },
    );
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_comment_refresh",
      pageId: "ig-professional-1",
      connectionId: connection.id,
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          access_token: "comments-refreshed",
          expires_in: 5_184_000,
          token_type: "bearer",
        },
      },
      { ok: true, status: 200, body: { id: "ig_reply_refreshed" } },
    ]);
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { fetchImpl },
    });

    await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "instagram-reply-refresh-1")
      .send({ text: "Fresh reply" })
      .expect(200);

    const calls = (
      fetchImpl as unknown as {
        mock: { calls: [string, RequestInit | undefined][] };
      }
    ).mock.calls;
    expect(calls[0]?.[0]).toContain("/refresh_access_token?");
    expect(calls[1]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer comments-refreshed",
    });
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      accessToken: "comments-stale",
      commentsAccessToken: "comments-refreshed",
      commentsExpiresAt: expect.any(Number),
    });
  });

  it("rejects a standalone publishing-only connection for comment replies", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: FINGERPRINT,
      provider: "instagram",
      handle: "publisher",
      credentials: {
        accessToken: "publish-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig-professional-1",
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish",
        ],
        useCase: "publishing",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_comment_wrong_lane",
      pageId: "ig-professional-1",
      connectionId: connection.id,
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { fetchImpl },
    });

    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "must not send" })
      .expect(400);
    expect(response.body.error.code).toBe("no_connection");
    expect(response.body.error.message).toMatch(/active connection/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("404s for an event owned by a different API key", async () => {
    const keyA = "key-a-secret";
    const keyB = "key-b-secret";
    const fingerprintA = fingerprintApiKey(keyA);

    const connectionsStore = createMemoryConnectionsStore();
    const connection = await seedMetaConnection(connectionsStore, fingerprintA);
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment_1",
      pageId: "page_123",
      connectionId: connection.id,
      apiKeyFingerprint: fingerprintA,
      raw: {},
    });

    const app = createApp({
      apiKeys: [keyA, keyB],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
    });

    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", keyB)
      .send({ text: "sneaky reply" })
      .expect(404);
    expect(response.body.error.code).toBe("not_found");
  });

  it("400s when text is missing or empty", async () => {
    const engagementStore = createMemoryEngagementStore();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore,
    });
    const response = await request(app)
      .post("/v1/inbox/whatever/reply")
      .set("x-api-key", KEY)
      .send({ text: "   " })
      .expect(400);
    expect(response.body.error.code).toBe("invalid_request");
  });

  it("409s when the event has already been replied to", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await seedMetaConnection(connectionsStore, FINGERPRINT);
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment_1",
      pageId: "page_123",
      connectionId: connection.id,
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    await engagementStore.setStatus(
      event!.id,
      FINGERPRINT,
      "replied",
      "old_reply",
    );

    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
    });
    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "again?" })
      .expect(409);
    expect(response.body.error.code).toBe("already_replied");
  });

  it("400s honestly for a message event (reply not supported this slice)", async () => {
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "message",
      externalId: "mid_1",
      pageId: "page_123",
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore,
    });
    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "hi back" })
      .expect(400);
    expect(response.body.error.code).toBe("not_supported");
    expect(response.body.error.message).toMatch(/messages/i);
  });

  it("400s honestly when the event has no linked connection", async () => {
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment_1",
      pageId: "page_123",
      apiKeyFingerprint: FINGERPRINT,
      // connectionId intentionally omitted (unmatched at ingest time)
      raw: {},
    });
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore,
    });
    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "hi" })
      .expect(400);
    expect(response.body.error.code).toBe("no_connection");
  });

  it("surfaces a provider_error when the Graph API reply call fails, without marking replied", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await seedMetaConnection(connectionsStore, FINGERPRINT);
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment_1",
      pageId: "page_123",
      connectionId: connection.id,
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 403,
        body: { error: { message: "permission denied" } },
      },
    ]);
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      metaOAuth: { fetchImpl },
    });
    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "hi" })
      .expect(502);
    expect(response.body.error.code).toBe("provider_error");

    const stillNew = await engagementStore.get(event!.id, FINGERPRINT);
    expect(stillNew?.status).toBe("new");
  });

  it("allows only one provider POST across concurrent reply requests", async () => {
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let finishProvider: ((response: Response) => void) | undefined;
    const providerResult = new Promise<Response>((resolve) => {
      finishProvider = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      signalStarted?.();
      return providerResult;
    }) as unknown as typeof fetch;
    const { app, event } = await createMetaReplyFixture(fetchImpl);

    const first = request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "first" })
      .then((response) => response);
    await started;
    const second = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "second" })
      .expect(409);
    expect(second.body.error.code).toBe("reply_in_progress");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    finishProvider?.(Response.json({ id: "reply_once" }));
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body.event).toMatchObject({
      status: "replied",
      repliedPostId: "reply_once",
      repliedAt: expect.any(String),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the reply locked when the provider request times out", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network timeout");
    }) as unknown as typeof fetch;
    await expectAmbiguousReplyOutcome(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the reply locked after a provider 5xx", async () => {
    const fetchImpl = makeFetch([
      { ok: false, status: 503, body: { error: { message: "unavailable" } } },
    ]);
    await expectAmbiguousReplyOutcome(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the reply locked after a 2xx response with no provider receipt", async () => {
    const fetchImpl = makeFetch([{ ok: true, status: 200, body: {} }]);
    await expectAmbiguousReplyOutcome(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports public success without allowing retry when receipt persistence fails", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "public_reply_succeeded" } },
    ]);
    const { app, engagementStore, event } =
      await createMetaReplyFixture(fetchImpl);
    engagementStore.completeReply = async () => {
      throw new Error("database unavailable");
    };

    const response = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "published once" })
      .expect(502);
    expect(response.body.error.code).toBe("reply_receipt_save_failed");
    expect(response.body.error.message).toMatch(/public reply succeeded/i);
    expect((await engagementStore.get(event.id, FINGERPRINT))?.status).toBe(
      "replying",
    );

    const retry = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "duplicate" })
      .expect(409);
    expect(retry.body.error.code).toBe("reply_in_progress");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("POST /v1/inbox/:id/dismiss", () => {
  it("marks an event dismissed", async () => {
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment_1",
      pageId: "page_123",
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore,
    });
    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/dismiss`)
      .set("x-api-key", KEY)
      .expect(200);
    expect(response.body.event.status).toBe("dismissed");
  });

  it("404s for a nonexistent id", async () => {
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore: createMemoryEngagementStore(),
    });
    const response = await request(app)
      .post("/v1/inbox/does-not-exist/dismiss")
      .set("x-api-key", KEY)
      .expect(404);
    expect(response.body.error.code).toBe("not_found");
  });

  it("does not dismiss an event with a reply safety claim", async () => {
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      provider: "instagram",
      platform: "instagram",
      eventType: "comment",
      externalId: "claimed_comment",
      pageId: "ig-professional-1",
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    await engagementStore.claimReply(event!.id, FINGERPRINT);
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore,
    });

    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/dismiss`)
      .set("x-api-key", KEY)
      .expect(409);
    expect(response.body.error.code).toBe("event_not_actionable");
    expect((await engagementStore.get(event!.id, FINGERPRINT))?.status).toBe(
      "replying",
    );
  });

  it("surfaces protected inbox storage failures instead of false empty/404/success responses", async () => {
    const listFailure = createMemoryEngagementStore();
    listFailure.list = async () => {
      throw new Error("database unavailable");
    };
    const listApp = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore: listFailure,
    });
    await request(listApp).get("/v1/inbox").set("x-api-key", KEY).expect(500);

    const writeFailure = createMemoryEngagementStore();
    const event = await writeFailure.ingest({
      provider: "meta",
      platform: "facebook",
      eventType: "comment",
      externalId: "dismiss_storage_failure",
      pageId: "page_123",
      apiKeyFingerprint: FINGERPRINT,
      raw: {},
    });
    writeFailure.setStatus = async () => {
      throw new Error("database unavailable");
    };
    const writeApp = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore: writeFailure,
    });
    await request(writeApp)
      .post(`/v1/inbox/${event!.id}/dismiss`)
      .set("x-api-key", KEY)
      .expect(500);

    const getFailure = createMemoryEngagementStore();
    getFailure.get = async () => {
      throw new Error("database unavailable");
    };
    const getApp = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      engagementStore: getFailure,
    });
    await request(getApp)
      .post("/v1/inbox/unknown/dismiss")
      .set("x-api-key", KEY)
      .expect(500);
  });
});

describe("TikTok Comments unified inbox", () => {
  it("syncs owned-video comments and supports explicit reply and hide actions", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await seedTikTokCommentsConnection(connectionsStore, FINGERPRINT);
    const engagementStore = createMemoryEngagementStore();
    const providerCalls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        providerCalls.push({ url, init });
        if (url.includes("/business/video/list/")) {
          return Response.json({
            code: 0,
            message: "OK",
            request_id: "video-list",
            data: { videos: [{ item_id: "video-1" }] },
          });
        }
        if (url.includes("/business/comment/list/")) {
          return Response.json({
            code: 0,
            message: "OK",
            request_id: "comment-list",
            data: {
              comments: [
                {
                  comment_id: "comment-reply",
                  text: "Can I use this?",
                  username: "viewer-one",
                  create_time: 1_700_000_000,
                  status: "PUBLIC",
                },
                {
                  comment_id: "comment-hide",
                  text: "Hide this",
                  username: "viewer-two",
                  create_time: 1_700_000_100,
                  status: "PUBLIC",
                },
              ],
            },
          });
        }
        if (url.includes("/business/comment/reply/create/")) {
          return Response.json({
            code: 0,
            message: "OK",
            request_id: "reply-create",
            data: { comment_id: "reply-receipt-1" },
          });
        }
        if (url.includes("/business/comment/hide/")) {
          return Response.json({
            code: 0,
            message: "OK",
            request_id: "hide",
            data: {},
          });
        }
        throw new Error(`unexpected TikTok request ${url}`);
      },
    ) as unknown as typeof fetch;
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      tiktokCommentsOAuth: {
        clientId: "client-id",
        clientSecret: "client-secret",
        apiVersion: "v1.3",
        fetchImpl,
      },
    });

    const sync = await request(app)
      .post("/v1/inbox/sync")
      .set("x-api-key", KEY)
      .send({ provider: "tiktok_comments" })
      .expect(200);
    expect(sync.body).toMatchObject({
      provider: "tiktok_comments",
      source: "official_tiktok_business_api",
      connections: 1,
      videos: 1,
      scanned: 2,
      ingested: 2,
    });

    const inbox = await request(app)
      .get("/v1/inbox?provider=tiktok_comments")
      .set("x-api-key", KEY)
      .expect(200);
    const replyEvent = inbox.body.events.find(
      (event: { externalId?: string }) =>
        event.externalId === "comment-reply",
    );
    const hideEvent = inbox.body.events.find(
      (event: { externalId?: string }) =>
        event.externalId === "comment-hide",
    );
    expect(replyEvent).toMatchObject({
      provider: "tiktok_comments",
      platform: "tiktok",
      parentExternalId: "video-1",
      pageId: "tiktok-business-1",
      authorName: "viewer-one",
    });

    const replied = await request(app)
      .post(`/v1/inbox/${replyEvent.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "tiktok-reply-1")
      .send({ text: "Yes — thanks for asking." })
      .expect(200);
    expect(replied.body.event).toMatchObject({
      status: "replied",
      repliedPostId: "reply-receipt-1",
      repliedText: "Yes — thanks for asking.",
    });

    const hidden = await request(app)
      .post(`/v1/inbox/${hideEvent.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "tiktok-hide-1")
      .send({ hidden: true })
      .expect(200);
    expect(hidden.body.event).toMatchObject({ providerHidden: true });

    const replyCall = providerCalls.find((call) =>
      call.url.includes("/business/comment/reply/create/"),
    );
    expect(JSON.parse(String(replyCall?.init?.body))).toMatchObject({
      business_id: "tiktok-business-1",
      video_id: "video-1",
      comment_id: "comment-reply",
      text: "Yes — thanks for asking.",
    });
    const hideCall = providerCalls.find((call) =>
      call.url.includes("/business/comment/hide/"),
    );
    expect(JSON.parse(String(hideCall?.init?.body))).toMatchObject({
      action: "HIDE",
      comment_id: "comment-hide",
    });
  });
});
