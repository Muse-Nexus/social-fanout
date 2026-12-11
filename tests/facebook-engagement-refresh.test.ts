import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import {
  createMemoryConnectionsStore,
  type ConnectionsStore,
} from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import {
  FACEBOOK_COMMENTS_OAUTH_SCOPES,
  FACEBOOK_MESSAGES_OAUTH_SCOPES,
  parseFacebookEngagementConnectionCredentials,
  resolveActiveFacebookEngagementCredentials,
  type FacebookEngagementConnectionCredentials,
} from "../src/providers/facebook-engagement.js";
import { createTestAdapter } from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1_000;
const NOW = Date.parse("2026-09-06T12:00:00.000Z");

type Lane = "comments" | "messages";

function credentialsFor(
  lane: Lane,
  expiresAt = new Date(NOW + DAY_MS).toISOString(),
): FacebookEngagementConnectionCredentials {
  return {
    userId: "user-1",
    userName: "Page Owner",
    userAccessToken: `${lane}-old-user-token`,
    expiresAt,
    scopes: [
      ...(lane === "comments"
        ? FACEBOOK_COMMENTS_OAUTH_SCOPES
        : FACEBOOK_MESSAGES_OAUTH_SCOPES),
    ],
    useCase: lane,
    grantState: "active",
    pages: [
      {
        id: "page-1",
        name: "Selected Page",
        accessToken: `${lane}-old-page-token`,
      },
    ],
  };
}

async function storedConnection(
  lane: Lane,
  credentials = credentialsFor(lane),
) {
  const store = createMemoryConnectionsStore();
  const provider =
    lane === "comments" ? "facebook_comments" : "facebook_messages";
  const connection = await store.create({
    apiKeyId: "owner-key",
    provider,
    handle: "Page Owner",
    credentials,
  });
  return { store, connection, credentials };
}

function graphRefreshMock(input: {
  lane: Lane;
  appId: string;
  grantedScopes?: readonly string[];
  userId?: string;
  pages?: Array<{ id: string; name: string; access_token: string }>;
  exchangeStatus?: number;
}) {
  const scopes =
    input.grantedScopes ??
    (input.lane === "comments"
      ? FACEBOOK_COMMENTS_OAUTH_SCOPES
      : FACEBOOK_MESSAGES_OAUTH_SCOPES);
  return vi.fn(async (request: string | URL, init?: RequestInit) => {
    const url = new URL(String(request));
    if (url.pathname.endsWith("/oauth/access_token")) {
      expect(url.searchParams.get("grant_type")).toBe("fb_exchange_token");
      expect(url.searchParams.get("client_id")).toBe(input.appId);
      if (input.exchangeStatus && input.exchangeStatus >= 400) {
        return Response.json(
          { error: { message: "expired or invalid token", code: 190 } },
          { status: input.exchangeStatus },
        );
      }
      return Response.json({
        access_token: `${input.lane}-new-user-token`,
        expires_in: 5_184_000,
      });
    }
    if (url.pathname.endsWith("/me/permissions")) {
      return Response.json({
        data: scopes.map((permission) => ({
          permission,
          status: "granted",
        })),
      });
    }
    if (url.pathname.endsWith("/me/accounts")) {
      return Response.json({
        data:
          input.pages ??
          [
            {
              id: "page-1",
              name: "Selected Page refreshed",
              access_token: `${input.lane}-new-page-token`,
            },
            {
              id: "page-not-selected",
              name: "Not selected",
              access_token: "must-not-be-persisted",
            },
          ],
      });
    }
    if (url.pathname.endsWith("/me")) {
      return Response.json({ id: input.userId ?? "user-1" });
    }
    expect(init).toBeUndefined();
    throw new Error(`Unexpected Graph request: ${url.pathname}`);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dedicated Facebook engagement token renewal", () => {
  it.each([
    {
      lane: "comments" as const,
      appId: "comments-app-id",
      siblingAppId: "messages-app-id",
      expectedScope: "pages_manage_engagement",
      forbiddenScope: "pages_messaging",
    },
    {
      lane: "messages" as const,
      appId: "messages-app-id",
      siblingAppId: "comments-app-id",
      expectedScope: "pages_messaging",
      forbiddenScope: "pages_manage_engagement",
    },
  ])(
    "renews and persists the $lane grant with only its own app and scope bundle",
    async ({ lane, appId, siblingAppId, expectedScope, forbiddenScope }) => {
      const context = await storedConnection(lane);
      const fetchImpl = graphRefreshMock({ lane, appId });
      const update = vi.spyOn(
        context.store,
        "compareAndUpdateCredentials",
      );

      const resolved = await resolveActiveFacebookEngagementCredentials({
        credentials: context.credentials,
        connectionId: context.connection.id,
        lane,
        appId,
        appSecret: `${lane}-app-secret`,
        graphApiVersion: "v23.0",
        connectionsStore: context.store,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        now: () => NOW,
      });

      expect(resolved).toMatchObject({
        userId: "user-1",
        userAccessToken: `${lane}-new-user-token`,
        useCase: lane,
        grantState: "active",
        pages: [
          {
            id: "page-1",
            name: "Selected Page refreshed",
            accessToken: `${lane}-new-page-token`,
          },
        ],
      });
      expect(resolved?.scopes).toContain(expectedScope);
      expect(resolved?.scopes).not.toContain(forbiddenScope);
      expect(fetchImpl.mock.calls.map(([url]) => String(url)).join("\n")).toContain(
        appId,
      );
      expect(fetchImpl.mock.calls.map(([url]) => String(url)).join("\n")).not.toContain(
        siblingAppId,
      );
      expect(
        fetchImpl.mock.calls.some(([url]) =>
          String(url).includes("subscribed_apps"),
        ),
      ).toBe(false);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0]?.[2]).toEqual(
        expect.objectContaining({
          userAccessToken: `${lane}-new-user-token`,
          refreshedAt: NOW,
          pages: [
            {
              id: "page-1",
              name: "Selected Page refreshed",
              accessToken: `${lane}-new-page-token`,
            },
          ],
        }),
      );
    },
  );

  it("does not contact Graph while a grant is outside the renewal window", async () => {
    const credentials = credentialsFor(
      "comments",
      new Date(NOW + 30 * DAY_MS).toISOString(),
    );
    const context = await storedConnection("comments", credentials);
    const fetchImpl = vi.fn();
    const update = vi.spyOn(
      context.store,
      "compareAndUpdateCredentials",
    );

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials,
      connectionId: context.connection.id,
      lane: "comments",
      appId: "comments-app-id",
      appSecret: "comments-app-secret",
      connectionsStore: context.store,
      fetchImpl,
      now: () => NOW,
    });

    expect(resolved).toBe(credentials);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("invokes renewal before a Comments reconciliation and uses the persisted Page token", async () => {
    const key = "facebook-refresh-route-key";
    const store = createMemoryConnectionsStore();
    const credentials = credentialsFor(
      "comments",
      new Date(Date.now() + DAY_MS).toISOString(),
    );
    const connection = await store.create({
      apiKeyId: fingerprintApiKey(key),
      provider: "facebook_comments",
      handle: "Page Owner",
      credentials,
    });
    const refreshFetch = graphRefreshMock({
      lane: "comments",
      appId: "comments-app-id",
    });
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/page-1/posts?")) {
        expect(init?.headers).toEqual({
          authorization: "Bearer comments-new-page-token",
        });
        return Response.json({ data: [] });
      }
      return refreshFetch(input, init);
    });
    const app = createApp({
      apiKeys: [key],
      adapter: createTestAdapter(),
      connectionsStore: store,
      engagementStore: createMemoryEngagementStore(),
      facebookCommentsOAuth: {
        appId: "comments-app-id",
        appSecret: "comments-app-secret",
        graphApiVersion: "v23.0",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const response = await request(app)
      .post("/v1/inbox/sync")
      .set("x-api-key", key)
      .send({ provider: "facebook_comments" })
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "facebook_comments",
      connections: 1,
      pages: 1,
    });
    expect(
      parseFacebookEngagementConnectionCredentials(
        await store.getCredentials(connection.id),
      )?.userAccessToken,
    ).toBe("comments-new-user-token");
  });

  it("fails an expired grant closed when a refreshed token was not durably saved", async () => {
    const credentials = credentialsFor(
      "messages",
      new Date(NOW - 1).toISOString(),
    );
    const context = await storedConnection("messages", credentials);
    const fetchImpl = graphRefreshMock({
      lane: "messages",
      appId: "messages-app-id",
    });
    const store = {
      ...context.store,
      compareAndUpdateCredentials: vi.fn(async () => true),
    } as ConnectionsStore;

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials,
      connectionId: context.connection.id,
      lane: "messages",
      appId: "messages-app-id",
      appSecret: "messages-app-secret",
      connectionsStore: store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });

    expect(resolved).toBeUndefined();
  });

  it("never overwrites an owner reauthorization that wins during refresh", async () => {
    const context = await storedConnection("comments");
    const fetchImpl = graphRefreshMock({
      lane: "comments",
      appId: "comments-app-id",
    });
    const compareAndUpdate =
      context.store.compareAndUpdateCredentials!.bind(context.store);
    const ownerGrant: FacebookEngagementConnectionCredentials = {
      ...credentialsFor(
        "comments",
        new Date(NOW + 30 * DAY_MS).toISOString(),
      ),
      userAccessToken: "owner-reauthorized-user-token",
      pages: [
        {
          id: "page-1",
          name: "Owner reauthorized Page",
          accessToken: "owner-reauthorized-page-token",
        },
      ],
    };
    vi.spyOn(context.store, "compareAndUpdateCredentials").mockImplementation(
      async (id, expected, patch) => {
        await context.store.replaceCredentialsForOAuth!(
          id,
          "owner-key",
          "facebook_comments",
          ownerGrant,
        );
        return compareAndUpdate(id, expected, patch);
      },
    );

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials: context.credentials,
      connectionId: context.connection.id,
      lane: "comments",
      appId: "comments-app-id",
      appSecret: "comments-app-secret",
      connectionsStore: context.store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });

    expect(resolved).toEqual(ownerGrant);
    expect(
      parseFacebookEngagementConnectionCredentials(
        await context.store.getCredentials(context.connection.id),
      ),
    ).toEqual(ownerGrant);
  });

  it("accepts a same-token owner reauthorization when guarded grant fields changed", async () => {
    const context = await storedConnection("messages");
    const fetchImpl = graphRefreshMock({
      lane: "messages",
      appId: "messages-app-id",
    });
    const compareAndUpdate =
      context.store.compareAndUpdateCredentials!.bind(context.store);
    const ownerGrant: FacebookEngagementConnectionCredentials = {
      ...context.credentials,
      expiresAt: new Date(NOW + 30 * DAY_MS).toISOString(),
      pages: [
        {
          id: "page-1",
          name: "Owner reauthorized Page",
          accessToken: "same-token-owner-page-token",
        },
      ],
    };
    vi.spyOn(context.store, "compareAndUpdateCredentials").mockImplementation(
      async (id, expected, patch) => {
        await context.store.replaceCredentialsForOAuth!(
          id,
          "owner-key",
          "facebook_messages",
          ownerGrant,
        );
        return compareAndUpdate(id, expected, patch);
      },
    );

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials: context.credentials,
      connectionId: context.connection.id,
      lane: "messages",
      appId: "messages-app-id",
      appSecret: "messages-app-secret",
      connectionsStore: context.store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });

    expect(resolved).toEqual(ownerGrant);
    expect(
      parseFacebookEngagementConnectionCredentials(
        await context.store.getCredentials(context.connection.id),
      ),
    ).toEqual(ownerGrant);
  });

  it("fails closed when a concurrent operator marks the source grant unavailable", async () => {
    const context = await storedConnection("comments");
    const fetchImpl = graphRefreshMock({
      lane: "comments",
      appId: "comments-app-id",
    });
    const compareAndUpdate =
      context.store.compareAndUpdateCredentials!.bind(context.store);
    vi.spyOn(context.store, "compareAndUpdateCredentials").mockImplementation(
      async (id, expected, patch) => {
        await context.store.updateCredentials!(id, {
          grantState: "reconnect_required",
        });
        return compareAndUpdate(id, expected, patch);
      },
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials: context.credentials,
      connectionId: context.connection.id,
      lane: "comments",
      appId: "comments-app-id",
      appSecret: "comments-app-secret",
      connectionsStore: context.store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });

    expect(resolved).toBeUndefined();
    expect(
      parseFacebookEngagementConnectionCredentials(
        await context.store.getCredentials(context.connection.id),
      )?.grantState,
    ).toBe("reconnect_required");
  });

  it("fails closed on definitive scope loss even before the old token expires", async () => {
    const context = await storedConnection("comments");
    const fetchImpl = graphRefreshMock({
      lane: "comments",
      appId: "comments-app-id",
      grantedScopes: FACEBOOK_COMMENTS_OAUTH_SCOPES.filter(
        (scope) => scope !== "pages_manage_engagement",
      ),
    });
    const update = vi.spyOn(
      context.store,
      "compareAndUpdateCredentials",
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials: context.credentials,
      connectionId: context.connection.id,
      lane: "comments",
      appId: "comments-app-id",
      appSecret: "comments-app-secret",
      connectionsStore: context.store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });

    expect(resolved).toBeUndefined();
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]?.[2]).toMatchObject({
      grantState: "reconnect_required",
    });
    expect(
      parseFacebookEngagementConnectionCredentials(
        await context.store.getCredentials(context.connection.id),
      )?.grantState,
    ).toBe("reconnect_required");
  });

  it("fails closed when the refreshed token belongs to a different Facebook identity", async () => {
    const context = await storedConnection("messages");
    const fetchImpl = graphRefreshMock({
      lane: "messages",
      appId: "messages-app-id",
      userId: "different-user",
    });
    const update = vi.spyOn(
      context.store,
      "compareAndUpdateCredentials",
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials: context.credentials,
      connectionId: context.connection.id,
      lane: "messages",
      appId: "messages-app-id",
      appSecret: "messages-app-secret",
      connectionsStore: context.store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });

    expect(resolved).toBeUndefined();
    expect(update).toHaveBeenCalledOnce();
    expect(
      parseFacebookEngagementConnectionCredentials(
        await context.store.getCredentials(context.connection.id),
      )?.grantState,
    ).toBe("reconnect_required");
  });

  it("fails closed rather than silently dropping a previously selected Page", async () => {
    const context = await storedConnection("comments");
    const fetchImpl = graphRefreshMock({
      lane: "comments",
      appId: "comments-app-id",
      pages: [
        {
          id: "different-page",
          name: "Not selected",
          access_token: "different-page-token",
        },
      ],
    });
    const update = vi.spyOn(
      context.store,
      "compareAndUpdateCredentials",
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const resolved = await resolveActiveFacebookEngagementCredentials({
      credentials: context.credentials,
      connectionId: context.connection.id,
      lane: "comments",
      appId: "comments-app-id",
      appSecret: "comments-app-secret",
      connectionsStore: context.store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });

    expect(resolved).toBeUndefined();
    expect(update).toHaveBeenCalledOnce();
    expect(
      parseFacebookEngagementConnectionCredentials(
        await context.store.getCredentials(context.connection.id),
      )?.grantState,
    ).toBe("reconnect_required");
  });

  it("keeps a still-valid token on a transient renewal failure but never an expired one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const expired of [false, true]) {
      const credentials = credentialsFor(
        "messages",
        new Date(NOW + (expired ? -1 : DAY_MS)).toISOString(),
      );
      const context = await storedConnection("messages", credentials);
      const fetchImpl = graphRefreshMock({
        lane: "messages",
        appId: "messages-app-id",
        exchangeStatus: 503,
      });

      const resolved = await resolveActiveFacebookEngagementCredentials({
        credentials,
        connectionId: context.connection.id,
        lane: "messages",
        appId: "messages-app-id",
        appSecret: "messages-app-secret",
        connectionsStore: context.store,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        now: () => NOW,
      });

      expect(resolved).toBe(expired ? undefined : credentials);
    }
  });
});
