import { createHmac } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createFacebookEngagementTargetResolver,
  createMemoryEngagementStore,
} from "../src/lib/engagement-store.js";
import {
  createFacebookCommentsProvider,
  createFacebookMessagesProvider,
  FACEBOOK_COMMENTS_OAUTH_SCOPES,
  FACEBOOK_MESSAGES_OAUTH_SCOPES,
  hasActiveFacebookEngagementGrant,
} from "../src/providers/facebook-engagement.js";
import { listMetaPagesFromGranularScopes } from "../src/providers/meta.js";
import { createSocialWebhookRouter } from "../src/routes/social-webhooks.js";
import { createTestAdapter } from "./helpers.js";

const KEY = "facebook-engagement-key";
const OWNER = fingerprintApiKey(KEY);

function dashboardSessionCookie(): string {
  const token = [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    ),
    Buffer.from(
      JSON.stringify({
        exp: Math.floor(Date.now() / 1_000) + 3_600,
        email: "reviewer@example.com",
      }),
    ).toString("base64url"),
    "signature",
  ].join(".");
  return `pf_sb_token=${encodeURIComponent(token)}`;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function oauthFetch(scopes: readonly string[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (
      url.includes("/oauth/access_token") &&
      url.includes("fb_exchange_token")
    ) {
      return json({
        access_token: "long-lived-user-token",
        token_type: "bearer",
        expires_in: 5_184_000,
      });
    }
    if (url.includes("/oauth/access_token")) {
      return json({
        access_token: "short-lived-user-token",
        token_type: "bearer",
        expires_in: 3_600,
      });
    }
    if (url.includes("/me/permissions")) {
      return json({
        data: scopes.map((permission) => ({
          permission,
          status: "granted",
        })),
      });
    }
    if (url.includes("/me?")) {
      return json({ id: "user-1", name: "Page Owner" });
    }
    if (url.includes("/me/accounts")) {
      return json({
        data: [
          {
            id: "page-1",
            name: "Muse Nexus",
            access_token: "page-access-token",
          },
        ],
      });
    }
    if (url.includes("/page-1/subscribed_apps")) {
      return json({ success: true });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe("Facebook engagement OAuth providers", () => {
  it("keeps the Messenger grant limited to its four required Page permissions", () => {
    expect(FACEBOOK_MESSAGES_OAUTH_SCOPES).toEqual([
      "pages_show_list",
      "pages_read_engagement",
      "pages_manage_metadata",
      "pages_messaging",
    ]);
  });

  it.each([
    {
      lane: "comments",
      provider: createFacebookCommentsProvider,
      providerId: "facebook_comments",
      scopes: FACEBOOK_COMMENTS_OAUTH_SCOPES,
      field: "feed",
    },
    {
      lane: "messages",
      provider: createFacebookMessagesProvider,
      providerId: "facebook_messages",
      scopes: FACEBOOK_MESSAGES_OAUTH_SCOPES,
      field: "messages",
    },
  ] as const)(
    "isolates the $lane app, exact scopes, Page subscription, and connection",
    async ({ lane, provider, providerId, scopes, field }) => {
      const store = createMemoryConnectionsStore();
      const { calls, fetchImpl } = oauthFetch(scopes);
      const instance = provider({
        appId: `${lane}-app`,
        appSecret: `${lane}-secret`,
        redirectUri: `https://socialfanout.com/v1/connections/${providerId}/callback`,
        graphApiVersion: "v23.0",
        connectionsStore: store,
        fetchImpl,
      });

      const started = await instance.startOAuth({
        apiKeyFingerprint: OWNER,
        useCase: lane,
      });
      const authorizationUrl = new URL(started.authorizationUrl);
      expect(authorizationUrl.hostname).toBe("www.facebook.com");
      expect(authorizationUrl.searchParams.get("scope")?.split(",")).toEqual([
        ...scopes,
      ]);

      const result = await instance.handleOAuthCallback({
        code: "oauth-code",
        state: "signed-state",
        apiKeyFingerprint: OWNER,
        useCase: lane,
      });
      expect(result.provider).toBe(providerId);
      const connections = await store.list(OWNER);
      expect(connections).toHaveLength(1);
      expect(connections[0]?.provider).toBe(providerId);
      expect(await store.getCredentials(connections[0]!.id)).toMatchObject({
        userId: "user-1",
        userAccessToken: "long-lived-user-token",
        scopes: [...scopes],
        useCase: lane,
        grantState: "active",
        pages: [
          {
            id: "page-1",
            name: "Muse Nexus",
            accessToken: "page-access-token",
          },
        ],
      });
      const subscription = calls.find((call) =>
        call.url.includes("/page-1/subscribed_apps"),
      );
      expect(subscription?.url).toContain(`subscribed_fields=${field}`);

      await instance.handleOAuthCallback({
        code: "replacement-code",
        state: "signed-state-2",
        apiKeyFingerprint: OWNER,
        useCase: lane,
      });
      expect(await store.list(OWNER)).toHaveLength(1);
    },
  );

  it("fails before persistence when a required permission was denied", async () => {
    const store = createMemoryConnectionsStore();
    const { fetchImpl } = oauthFetch(
      FACEBOOK_MESSAGES_OAUTH_SCOPES.filter(
        (scope) => scope !== "pages_messaging",
      ),
    );
    const provider = createFacebookMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://socialfanout.com/messages/callback",
      connectionsStore: store,
      fetchImpl,
    });
    await expect(
      provider.handleOAuthCallback({
        code: "code",
        state: "state",
        apiKeyFingerprint: OWNER,
        useCase: "messages",
      }),
    ).rejects.toThrow(/pages_messaging/);
    expect(await store.list(OWNER)).toEqual([]);
  });

  it("recovers Page tokens from granular scopes when /accounts is empty", async () => {
    const store = createMemoryConnectionsStore();
    const scopes = FACEBOOK_COMMENTS_OAUTH_SCOPES;
    const fetchImpl = vi.fn(
      async (input: string | URL, _init?: RequestInit) => {
        const url = String(input);
        if (
          url.includes("/oauth/access_token") &&
          url.includes("fb_exchange_token")
        ) {
          return json({
            access_token: "long-lived-user-token",
            token_type: "bearer",
            expires_in: 5_184_000,
          });
        }
        if (url.includes("/oauth/access_token")) {
          return json({
            access_token: "short-lived-user-token",
            token_type: "bearer",
            expires_in: 3_600,
          });
        }
        if (url.includes("/me/permissions")) {
          return json({
            data: scopes.map((permission) => ({
              permission,
              status: "granted",
            })),
          });
        }
        if (url.includes("/me?")) {
          return json({ id: "user-1", name: "Page Owner" });
        }
        if (url.includes("/me/accounts")) {
          return json({ data: [] });
        }
        if (url.includes("/debug_token")) {
          return json({
            data: {
              granular_scopes: [
                {
                  scope: "pages_show_list",
                  target_ids: ["page-1"],
                },
              ],
            },
          });
        }
        if (url.includes("/page-1?")) {
          return json({
            id: "page-1",
            name: "Muse Nexus",
            access_token: "page-access-token",
          });
        }
        if (url.includes("/page-1/subscribed_apps")) {
          return json({ success: true });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );
    const provider = createFacebookCommentsProvider({
      appId: "comments-app",
      appSecret: "comments-secret",
      redirectUri: "https://socialfanout.com/comments/callback",
      connectionsStore: store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.handleOAuthCallback({
      code: "code",
      state: "state",
      apiKeyFingerprint: OWNER,
      useCase: "comments",
    });

    expect(await store.list(OWNER)).toHaveLength(1);
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        String(input).includes("/debug_token"),
      ),
    ).toBe(true);
  });

  it("surfaces secret-safe Meta error details for a failed granted Page lookup", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/debug_token")) {
        return json({
          data: {
            granular_scopes: [
              { scope: "pages_show_list", target_ids: ["page-1"] },
            ],
          },
        });
      }
      if (url.includes("/page-1?")) {
        return json(
          {
            error: {
              message: "Unsupported get request",
              type: "GraphMethodException",
              code: 100,
              error_subcode: 33,
            },
          },
          400,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    await expect(
      listMetaPagesFromGranularScopes("user-token", {
        appId: "messages-app",
        appSecret: "messages-secret",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(
      "failed (400): code 100; subcode 33; Unsupported get request",
    );
  });

  it("fails closed when the protected grant expiry is malformed", () => {
    expect(
      hasActiveFacebookEngagementGrant(
        {
          userId: "user-1",
          userAccessToken: "token",
          expiresAt: "not-a-date",
          scopes: [...FACEBOOK_MESSAGES_OAUTH_SCOPES],
          useCase: "messages",
          grantState: "active",
          pages: [
            {
              id: "page-1",
              name: "Muse Nexus",
              accessToken: "page-token",
            },
          ],
        },
        "messages",
      ),
    ).toBe(false);
  });
});

function webhookApp(
  options: Parameters<typeof createSocialWebhookRouter>[0],
) {
  const app = express();
  app.use(
    express.json({
      verify(req, _res, buffer) {
        (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
      },
    }),
  );
  app.use(createSocialWebhookRouter(options));
  return app;
}

function signature(raw: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

describe("dedicated Facebook engagement webhooks", () => {
  it.each([
    {
      path: "/v1/webhooks/facebook-comments",
      provider: "facebook_comments",
      secret: "facebook-comments-secret",
      appOptions: {
        facebookCommentsOAuth: { appSecret: "facebook-comments-secret" },
      },
    },
    {
      path: "/v1/webhooks/facebook-messages",
      provider: "facebook_messages",
      secret: "facebook-messages-secret",
      appOptions: {
        facebookMessagesOAuth: { appSecret: "facebook-messages-secret" },
      },
    },
  ] as const)(
    "captures the raw signed payload for $provider through createApp",
    async ({ path, provider, secret, appOptions }) => {
      const app = createApp({
        apiKeys: [KEY],
        adapter: createTestAdapter(),
        engagementStore: createMemoryEngagementStore(),
        ...appOptions,
      });
      const raw = JSON.stringify({ object: "page", entry: [] });

      const response = await request(app)
        .post(path)
        .set("content-type", "application/json")
        .set("x-hub-signature-256", signature(raw, secret))
        .send(raw)
        .expect(200);

      expect(response.body).toMatchObject({
        ok: true,
        received: true,
        provider,
      });
    },
  );

  it("stores normalized comments and messages only under their own providers", async () => {
    const store = createMemoryEngagementStore();
    const commentsSecret = "facebook-comments-secret";
    const messagesSecret = "facebook-messages-secret";
    const app = webhookApp({
      facebookCommentsAppSecret: commentsSecret,
      facebookMessagesAppSecret: messagesSecret,
      engagementStore: store,
      resolveFacebookCommentsTarget: async (pageId) => [{
        connectionId: "comments-connection",
        apiKeyFingerprint: OWNER,
        pageId,
      }],
      resolveFacebookMessagesTarget: async (pageId) => [{
        connectionId: "messages-connection",
        apiKeyFingerprint: OWNER,
        pageId,
      }],
    });

    const commentPayload = {
      object: "page",
      entry: [
        {
          id: "page-1",
          changes: [
            {
              field: "feed",
              value: {
                item: "comment",
                verb: "add",
                comment_id: "comment-1",
                post_id: "post-1",
                from: { id: "person-1", name: "Customer" },
                message: "A public comment",
              },
            },
          ],
        },
      ],
    };
    const commentRaw = JSON.stringify(commentPayload);
    await request(app)
      .post("/v1/webhooks/facebook-comments")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", signature(commentRaw, commentsSecret))
      .send(commentRaw)
      .expect(200);

    const messagePayload = {
      object: "page",
      entry: [
        {
          id: "page-1",
          messaging: [
            {
              sender: { id: "psid-1" },
              recipient: { id: "page-1" },
              timestamp: Date.now() - 1_000,
              message: {
                mid: "message-1",
                text: "A private message",
              },
            },
            {
              sender: { id: "page-1" },
              recipient: { id: "psid-1" },
              timestamp: Date.now(),
              message: {
                mid: "echo-1",
                text: "An echo",
                is_echo: true,
              },
            },
          ],
        },
      ],
    };
    const messageRaw = JSON.stringify(messagePayload);
    await request(app)
      .post("/v1/webhooks/facebook-messages")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", signature(messageRaw, messagesSecret))
      .send(messageRaw)
      .expect(200);

    const events = await store.list(OWNER);
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "facebook_comments",
          eventType: "comment",
          externalId: "comment-1",
          raw: {},
        }),
        expect.objectContaining({
          provider: "facebook_messages",
          eventType: "message",
          externalId: "message-1",
          authorId: "psid-1",
          providerOccurredAt: expect.any(String),
          raw: {},
        }),
      ]),
    );
  });

  it("does not accept a sibling app signature", async () => {
    const raw = JSON.stringify({ object: "page", entry: [] });
    const app = webhookApp({
      facebookCommentsAppSecret: "comments-secret",
      engagementStore: createMemoryEngagementStore(),
      resolveFacebookCommentsTarget: async () => [],
    });
    const response = await request(app)
      .post("/v1/webhooks/facebook-comments")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", signature(raw, "messages-secret"))
      .send(raw)
      .expect(401);
    expect(response.body.error.code).toBe("invalid_webhook_signature");
  });
});

async function facebookConnection(
  store: ReturnType<typeof createMemoryConnectionsStore>,
  provider: "facebook_comments" | "facebook_messages",
  expiresAt = new Date(Date.now() + 60_000).toISOString(),
) {
  const lane = provider === "facebook_comments" ? "comments" : "messages";
  const scopes =
    lane === "comments"
      ? FACEBOOK_COMMENTS_OAUTH_SCOPES
      : FACEBOOK_MESSAGES_OAUTH_SCOPES;
  return store.create({
    apiKeyId: OWNER,
    provider,
    handle: "Page Owner",
    credentials: {
      userId: "user-1",
      userAccessToken: "user-token",
      expiresAt,
      scopes: [...scopes],
      useCase: lane,
      grantState: "active",
      pages: [
        { id: "page-1", name: "Muse Nexus", accessToken: "page-token" },
      ],
    },
  });
}

describe("Facebook engagement Inbox actions", () => {
  it("reconciles recent Facebook comments through the official Graph API and deduplicates repeats", async () => {
    const connections = createMemoryConnectionsStore();
    await facebookConnection(connections, "facebook_comments");
    const engagement = createMemoryEngagementStore();
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toContain("/v21.0/page-1/posts?");
      expect(String(input)).not.toContain("access_token");
      expect(init?.headers).toEqual({
        authorization: "Bearer page-token",
      });
      return json({
        data: [
          {
            id: "post-1",
            comments: {
              data: [
                {
                  id: "comment-1",
                  message: "A real public comment",
                  created_time: "2026-07-25T12:00:00+0000",
                  from: { id: "person-1", name: "Customer" },
                  parent: { id: "post-1" },
                },
                {
                  id: "self-comment",
                  message: "Page-authored comment",
                  created_time: "2026-07-25T12:01:00+0000",
                  from: { id: "page-1", name: "Muse Nexus" },
                },
              ],
            },
          },
        ],
      });
    });
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore: connections,
      engagementStore: engagement,
      facebookCommentsOAuth: {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const first = await request(app)
      .post("/v1/inbox/sync")
      .set("x-api-key", KEY)
      .send({ provider: "facebook_comments" })
      .expect(200);
    expect(first.body).toMatchObject({
      ok: true,
      provider: "facebook_comments",
      source: "official_graph_api",
      connections: 1,
      pages: 1,
      scanned: 1,
      ingested: 1,
      duplicates: 0,
    });

    const repeated = await request(app)
      .post("/v1/inbox/sync")
      .set("x-api-key", KEY)
      .send({ provider: "facebook_comments" })
      .expect(200);
    expect(repeated.body).toMatchObject({
      scanned: 1,
      ingested: 0,
      duplicates: 1,
    });

    const listed = await request(app)
      .get("/v1/inbox?provider=facebook_comments")
      .set("x-api-key", KEY)
      .expect(200);
    expect(listed.body.events).toEqual([
      expect.objectContaining({
        provider: "facebook_comments",
        eventType: "comment",
        externalId: "comment-1",
        parentExternalId: "post-1",
        authorId: "person-1",
        authorName: "Customer",
        text: "A real public comment",
        providerOccurredAt: "2026-07-25T12:00:00.000Z",
      }),
    ]);
  });

  it("reconciles recent Messenger DMs with a Meta-derived sender and reply-window timestamp", async () => {
    const connections = createMemoryConnectionsStore();
    await facebookConnection(connections, "facebook_messages");
    const engagement = createMemoryEngagementStore();
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toContain("/v21.0/page-1/conversations?");
      expect(String(input)).not.toContain("access_token");
      expect(init?.headers).toEqual({
        authorization: "Bearer page-token",
      });
      return json({
        data: [
          {
            id: "conversation-1",
            messages: {
              data: [
                {
                  id: "message-1",
                  message: "A real private message",
                  created_time: "2026-07-25T12:00:00+0000",
                  from: { id: "psid-1", name: "Customer" },
                  to: { data: [{ id: "page-1", name: "Muse Nexus" }] },
                },
                {
                  id: "outbound-message",
                  message: "A Page-authored reply",
                  created_time: "2026-07-25T12:01:00+0000",
                  from: { id: "page-1", name: "Muse Nexus" },
                  to: { data: [{ id: "psid-1", name: "Customer" }] },
                },
              ],
            },
          },
        ],
      });
    });
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore: connections,
      engagementStore: engagement,
      facebookMessagesOAuth: {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const synced = await request(app)
      .post("/v1/inbox/sync")
      .set("x-api-key", KEY)
      .send({ provider: "facebook_messages" })
      .expect(200);
    expect(synced.body).toMatchObject({
      ok: true,
      provider: "facebook_messages",
      source: "official_graph_api",
      connections: 1,
      pages: 1,
      scanned: 1,
      ingested: 1,
      duplicates: 0,
    });

    const listed = await request(app)
      .get("/v1/inbox?provider=facebook_messages")
      .set("x-api-key", KEY)
      .expect(200);
    expect(listed.body.events).toEqual([
      expect.objectContaining({
        provider: "facebook_messages",
        eventType: "message",
        externalId: "message-1",
        pageId: "page-1",
        authorId: "psid-1",
        authorName: "Customer",
        text: "A real private message",
        providerOccurredAt: "2026-07-25T12:00:00.000Z",
      }),
    ]);
  });

  it("fails a reconciliation request closed without an active dedicated grant", async () => {
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      engagementStore: createMemoryEngagementStore(),
    });
    const response = await request(app)
      .post("/v1/inbox/sync")
      .set("x-api-key", KEY)
      .send({ provider: "facebook_messages" })
      .expect(409);
    expect(response.body.error.code).toBe("no_connection");
  });

  it("publishes an explicit Facebook comment reply", async () => {
    const connections = createMemoryConnectionsStore();
    const connection = await facebookConnection(
      connections,
      "facebook_comments",
    );
    const engagement = createMemoryEngagementStore();
    const event = await engagement.ingest({
      provider: "facebook_comments",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment-1",
      pageId: "page-1",
      connectionId: connection.id,
      apiKeyFingerprint: OWNER,
      raw: {},
    });
    const fetchImpl = vi.fn(async () => json({ id: "reply-1" }));
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore: connections,
      engagementStore: engagement,
      facebookCommentsOAuth: { fetchImpl: fetchImpl as unknown as typeof fetch },
    });
    await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "Public response" })
      .expect(400);
    expect(fetchImpl).not.toHaveBeenCalled();

    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "facebook-comment-reply-1")
      .send({ text: "Public response" })
      .expect(200);
    expect(response.body.event).toMatchObject({
      provider: "facebook_comments",
      status: "replied",
      repliedPostId: "reply-1",
      repliedText: "Public response",
    });
  });

  it("fails closed before Graph when the Facebook Comments grant expired", async () => {
    const connections = createMemoryConnectionsStore();
    const connection = await facebookConnection(
      connections,
      "facebook_comments",
      new Date(Date.now() - 1_000).toISOString(),
    );
    const engagement = createMemoryEngagementStore();
    const event = await engagement.ingest({
      provider: "facebook_comments",
      platform: "facebook",
      eventType: "comment",
      externalId: "comment-expired",
      pageId: "page-1",
      connectionId: connection.id,
      apiKeyFingerprint: OWNER,
      raw: {},
    });
    const fetchImpl = vi.fn(async () => json({ id: "should-not-exist" }));
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore: connections,
      engagementStore: engagement,
      facebookCommentsOAuth: { fetchImpl: fetchImpl as unknown as typeof fetch },
    });
    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "expired-comment-reply")
      .send({ text: "No send" })
      .expect(400);
    expect(response.body.error.code).toBe("no_connection");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends one text-only Messenger reply to the signed-event PSID", async () => {
    const connections = createMemoryConnectionsStore();
    const connection = await facebookConnection(
      connections,
      "facebook_messages",
    );
    const engagement = createMemoryEngagementStore();
    const event = await engagement.ingest({
      provider: "facebook_messages",
      platform: "facebook",
      eventType: "message",
      externalId: "message-1",
      pageId: "page-1",
      authorId: "psid-1",
      connectionId: connection.id,
      apiKeyFingerprint: OWNER,
      providerOccurredAt: new Date(Date.now() - 1_000).toISOString(),
      raw: {},
    });
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        recipient: { id: "psid-1" },
        messaging_type: "RESPONSE",
        message: { text: "Private response" },
      });
      return json({ message_id: "provider-message-1" });
    });
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore: connections,
      engagementStore: engagement,
      facebookMessagesOAuth: {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });
    const response = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "messenger-send-1")
      .send({ text: "Private response" })
      .expect(200);
    expect(response.body.event).toMatchObject({
      provider: "facebook_messages",
      status: "replied",
      repliedText: "Private response",
      replyProviderIdFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "messenger-send-1")
      .send({ text: "Private response" })
      .expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("renders both Facebook lanes and their reviewer modes", async () => {
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
    });
    const response = await request(app)
      .get("/dashboard")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);
    expect(response.text).toContain("Facebook Page comments");
    expect(response.text).toContain("Facebook Messenger review walkthrough");
    expect(response.text).toContain(
      "pages_read_engagement, pages_manage_metadata, and pages_messaging",
    );
    expect(response.text).toContain('openOAuthPopup("facebook_comments"');
    expect(response.text).toContain('openOAuthPopup("facebook_messages"');
    expect(response.text).toContain('"idempotency-key"');
    expect(response.text).toContain('"fb-comment-"');
    expect(response.text).toContain("Sync &amp; refresh");
    expect(response.text).toContain("Selected ");
    expect(response.text).toContain("Receiving Page");
    expect(response.text).toContain("Page replied:");
    expect(response.text).toContain("Page sent:");
    expect(response.text).toContain("account.profile?.details");
    expect(response.text).toContain('API + "/v1/inbox/sync"');
    expect(response.text).toContain(
      'requestedPublishingReviewMode === "facebook-comments"',
    );
    expect(response.text).toContain(
      'requestedPublishingReviewMode === "facebook-messages"',
    );
  });
});

describe("Facebook engagement target isolation", () => {
  it("ignores the publishing Meta connection", async () => {
    const connections = createMemoryConnectionsStore();
    await connections.create({
      apiKeyId: OWNER,
      provider: "meta",
      handle: "Publishing",
      credentials: {
        accessToken: "publishing-token",
        pages: [
          {
            id: "page-1",
            name: "Muse Nexus",
            accessToken: "publishing-page-token",
          },
        ],
      },
    });
    expect(
      await createFacebookEngagementTargetResolver(
        connections,
        "comments",
      )("page-1"),
    ).toEqual([]);
  });

  it("gives every key that connected the Page its own target", async () => {
    const connections = createMemoryConnectionsStore();
    const credentials = (token: string) => ({
      userId: "fb-user",
      userAccessToken: token,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      scopes: [...FACEBOOK_COMMENTS_OAUTH_SCOPES],
      useCase: "comments",
      grantState: "active",
      pages: [{ id: "page-1", name: "Muse Nexus", accessToken: `${token}-page` }],
    });
    await connections.create({ apiKeyId: "key-a", provider: "facebook_comments", handle: "A", credentials: credentials("a") });
    await connections.create({ apiKeyId: "key-b", provider: "facebook_comments", handle: "B", credentials: credentials("b") });
    const targets = await createFacebookEngagementTargetResolver(connections, "comments")("page-1");
    expect(targets.map((t) => t.apiKeyFingerprint).sort()).toEqual(["key-a", "key-b"]);
  });
});
