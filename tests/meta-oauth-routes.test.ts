import request from "supertest";
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createOAuthContractApp as createBaseApp, OAUTH_FIXTURE_OWNER } from "./oauth-contract-fixture.js";
import {
  decodeMetaOAuthState,
  encodeMetaOAuthState,
} from "../src/routes/meta-oauth.js";
import { createTestAdapter } from "./helpers.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";

import { createMemoryOAuthTransactionStore } from "../src/lib/oauth-transaction-store.js";
let transactions = createMemoryOAuthTransactionStore();
beforeEach(() => { transactions = createMemoryOAuthTransactionStore(); });
const createApp = (options: Parameters<typeof createBaseApp>[0]) => createBaseApp({ ...options, oauthTransactionStore: transactions });
async function createState(payload: Parameters<typeof encodeMetaOAuthState>[0], _secret: string) {
  return transactions.create({ ...payload, provider: "meta", apiKeyRecordId: "fixture-key", ownerUserId: OAUTH_FIXTURE_OWNER, authorizationUrl: "https://www.facebook.com/dialog/oauth" });
}

const registry = {
  list: () => [],
  get: () => undefined,
  resolve: () => undefined,
};

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

function createNoAuthorizedPagesFetch() {
  return vi.fn(async (input: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (
      url.includes("/oauth/access_token") &&
      url.includes("grant_type=fb_exchange_token")
    ) {
      return new Response(
        JSON.stringify({
          access_token: "long_lived_token",
          expires_in: 5184000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/oauth/access_token")) {
      return new Response(
        JSON.stringify({
          access_token: "short_lived_token",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/me?") || url.endsWith("/me")) {
      return new Response(
        JSON.stringify({ id: "fb_user_42", name: "Test User" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/me/accounts")) {
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/debug_token")) {
      return new Response(JSON.stringify({ data: { granular_scopes: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch URL in test: ${url}`);
  });
}

describe("Meta OAuth routes", () => {
  it("returns an explicit setup error when Meta OAuth is not configured", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
    });

    const response = await request(app)
      .get("/v1/connections/meta/start")
      .set("Authorization", "Bearer test-key")
      .expect(503);

    expect(response.body.error.code).toBe("meta_oauth_not_configured");
  });

  it("builds a Meta authorization URL with opaque state and no raw API key", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get("/v1/connections/meta/start")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    expect(response.body.ok).toBe(true);
    const providerUrl = (await transactions.getForOwner(response.body.state, OAUTH_FIXTURE_OWNER))!.authorizationUrl;
    expect(response.body.authorizationUrl).toContain("https://socialfanout.example/v1/oauth/authorize?state=");
    expect(providerUrl).toContain("client_id=app_123");
    expect(providerUrl).toContain(
      "redirect_uri=https%3A%2F%2Fapi.example.com%2Fv1%2Foauth%2Fcallback",
    );
    expect(providerUrl).toContain("response_type=code");
    const scopes = new URL((await transactions.getForOwner(response.body.state, OAUTH_FIXTURE_OWNER))!.authorizationUrl).searchParams
      .get("scope")
      ?.split(",");
    expect(scopes).toEqual([
      "pages_show_list",
      "pages_read_engagement",
      "pages_manage_posts",
    ]);
    expect(scopes).not.toContain("instagram_basic");
    expect(scopes).not.toContain("instagram_content_publish");
    expect(response.body.authorizationUrl).not.toContain("test-key");
    expect(response.body.state).toMatch(/^sfoauth_[A-Za-z0-9_-]{43}$/);
    expect(response.body.metaAttemptId).toMatch(/^[a-f0-9]{32}$/);
    expect((await transactions.getForOwner(response.body.state, OAUTH_FIXTURE_OWNER))?.nonce)
      .toBe(response.body.metaAttemptId);
    expect(response.body).not.toHaveProperty("oauthAttemptId");
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers.pragma).toBe("no-cache");
    expect(decodeMetaOAuthState(response.body.state, "secret_123")).toBeUndefined();
  });

  it("requests engagement scopes only for an explicit engagement connection", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get("/v1/connections/meta/start?useCase=engagement")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    const scopes = new URL((await transactions.getForOwner(response.body.state, OAUTH_FIXTURE_OWNER))!.authorizationUrl).searchParams
      .get("scope")
      ?.split(",");
    expect(scopes).toEqual([
      "pages_show_list",
      "pages_read_engagement",
      "pages_manage_posts",
      "pages_read_user_content",
      "pages_manage_metadata",
      "pages_manage_engagement",
    ]);
    expect(scopes).not.toContain("instagram_basic");
    expect(scopes).not.toContain("instagram_content_publish");
    expect(decodeMetaOAuthState(response.body.state, "secret_123")).toBeUndefined();
  });

  it("rejects unknown Meta OAuth use cases", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get("/v1/connections/meta/start?useCase=messages")
      .set("Authorization", "Bearer test-key")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_meta_oauth_use_case");
  });

  it("rejects a raw query API key that auth did not resolve", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get(
        "/v1/connections/meta/start?returnTo=/dashboard&apiKey=dashboard-key",
      )
      .expect(401);

    expect(response.body.error.code).toBe("api_key_required");
    expect(response.body).not.toHaveProperty("authorizationUrl");
    expect(response.headers["cache-control"]).toContain("no-store");
  });

  it("binds dashboard x-api-key to Meta OAuth state", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get("/v1/connections/meta/start?returnTo=/dashboard")
      .set("x-api-key", "test-key")
      .expect(200);

    expect(decodeMetaOAuthState(response.body.state, "secret_123")).toBeUndefined();
    expect(response.body.authorizationUrl).not.toContain("test-key");
  });

  it("rejects Meta OAuth start when auth cannot resolve an API-key fingerprint", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get("/v1/connections/meta/start")
      .set("x-api-key", "invalid-key")
      .expect(401);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "api_key_required",
        message: "An API key is required before connecting an account.",
      },
    });
    expect(response.body).not.toHaveProperty("authorizationUrl");
  });

  it("rejects unsafe returnTo values before authorization URL creation", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get("/v1/connections/meta/start?returnTo=https://evil.example.com")
      .set("Authorization", "Bearer test-key")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_return_to");
  });

  it("rejects overly long returnTo values before authorization URL creation", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
      },
    });

    const response = await request(app)
      .get(`/v1/connections/meta/start?returnTo=/${"a".repeat(513)}`)
      .set("Authorization", "Bearer test-key")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_return_to");
  });

  it("rejects malformed callbacks before token exchange", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
    });

    const response = await request(app)
      .get("/v1/connections/meta/callback?code=abc&state=not-json")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_meta_oauth_callback");
  });

  it("returns a self-closing popup page for Meta provider-side OAuth errors on browser callbacks", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
    });

    const response = await request(app)
      .get(
        "/v1/connections/meta/callback?error_code=1349168&error_message=URL%20Blocked",
      )
      .set("accept", "text/html")
      .expect(200)
      .expect("cross-origin-opener-policy", "unsafe-none");

    expect(response.text).toContain("social-publisher:oauth-result");
    expect(response.text).toContain('"ok":false');
    expect(response.text).toContain('"provider":"meta"');
    expect(response.text).toContain("1349168: URL Blocked");
    expect(response.text).toContain("window.close()");
  });

  it("returns Meta provider-side OAuth errors as JSON for API callbacks", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
    });

    const response = await request(app)
      .get(
        "/v1/connections/meta/callback?error=access_denied&error_description=User%20cancelled",
      )
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "meta_provider_oauth_error",
        message: "access_denied: User cancelled",
      },
    });
  });

  it("reconnects the same Facebook-only connection with all three authorized Pages", async () => {
    let reconnecting = false;
    const authorizedPages = [
      { id: "page_1", name: "Test Page" },
      { id: "page_2", name: "Second Test Page" },
      { id: "page_3", name: "Third Test Page" },
    ];
    const pageCredentials = () => authorizedPages.map((page) => ({
      ...page,
      accessToken: `${reconnecting ? "refreshed" : "initial"}_${page.id}_token`,
    }));

    // Mock Graph API responses for: short-lived → long-lived → /me →
    // /me/accounts. The Facebook-only callback must not probe Pages for linked
    // Instagram accounts.
    const fetchImpl = vi.fn(async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (
        url.includes("/oauth/access_token") &&
        url.includes("grant_type=fb_exchange_token")
      ) {
        return new Response(
          JSON.stringify({
            access_token: reconnecting ? "refreshed_long_lived_token" : "long_lived_token",
            expires_in: 5184000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/oauth/access_token")) {
        return new Response(
          JSON.stringify({
            access_token: "short_lived_token",
            expires_in: 3600,
            token_type: "bearer",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me?") || url.endsWith("/me")) {
        return new Response(
          JSON.stringify({
            id: "fb_user_42",
            name: "Test User",
            email: "test@example.com",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me/accounts")) {
        return new Response(
          JSON.stringify({
            data: pageCredentials().map(({ accessToken, ...page }) => ({
              ...page,
              access_token: accessToken,
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const store = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      connectionsStore: store,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const start = await request(app)
      .get("/v1/connections/meta/start?returnTo=%2Fdashboard&useCase=publishing")
      .set("x-api-key", "test-key")
      .expect(200);
    const response = await request(app)
      .get("/v1/oauth/callback")
      .query({ code: "abc", state: start.body.state })
      .expect(200);

    expect(response.body.ok).toBe(true);
    expect(response.body.metaAttemptId).toBe(start.body.metaAttemptId);
    expect(response.body).not.toHaveProperty("oauthAttemptId");
    expect(response.body.user).toEqual({
      id: "fb_user_42",
      name: "Test User",
      email: "test@example.com",
    });
    expect(response.body.pages).toEqual(authorizedPages);
    expect(response.body).not.toHaveProperty("instagram");
    expect(response.body.connection).toMatchObject({
      provider: "meta",
      handle: "Test User",
    });
    const connectionId = response.body.connection?.id;
    const storedCreds = await store.getCredentials(connectionId);
    expect(storedCreds).not.toHaveProperty("igAccountId");
    expect(storedCreds).not.toHaveProperty("igUsername");
    expect(storedCreds?.pages).toEqual(pageCredentials());
    expect(response.body.connection.id).toBeDefined();
    expect(response.body.token.expiresIn).toBe(5184000);
    expect(response.body.token.expiresAt).toBeDefined();
    expect(fetchImpl).toHaveBeenCalled();
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        String(input).includes("instagram_business_account"),
      ),
    ).toBe(false);

    reconnecting = true;
    const reconnectStart = await request(app)
      .get("/v1/connections/meta/start?returnTo=%2Fdashboard&useCase=publishing")
      .set("x-api-key", "test-key")
      .expect(200);
    const reconnect = await request(app)
      .get("/v1/oauth/callback")
      .query({ code: "def", state: reconnectStart.body.state })
      .expect(200);

    expect(reconnect.body.metaAttemptId).toBe(reconnectStart.body.metaAttemptId);
    expect(reconnect.body.metaAttemptId).not.toBe(start.body.metaAttemptId);
    expect(reconnect.body.connection.id).toBe(connectionId);
    expect(reconnect.body.connection.handle).toBe("Test User");
    expect(reconnect.body.pages).toEqual(authorizedPages);
    const reconnectedCredentials = await store.getCredentials(connectionId);
    expect(reconnectedCredentials?.accessToken).toBe("refreshed_long_lived_token");
    expect(reconnectedCredentials?.pages).toEqual(pageCredentials());
    expect(reconnectedCredentials).not.toHaveProperty("igAccountId");
    expect(reconnectedCredentials).not.toHaveProperty("igUsername");
    expect(await store.list(fingerprintApiKey("test-key"))).toHaveLength(1);
  });

  it.each(["success", "denial", "exchange failure"] as const)(
    "returns only the matching Meta attempt receipt for a browser %s",
    async (outcome) => {
      const baseFetch = createNoAuthorizedPagesFetch();
      const fetchImpl = vi.fn(async (input: any) => {
        const url = String(input);
        if (outcome === "exchange failure") {
          throw new Error("Synthetic provider failure containing private-code");
        }
        if (url.includes("/me/accounts")) {
          return new Response(JSON.stringify({ data: [{
            id: "page_receipt", name: "Receipt Test Page", access_token: "private_page_token",
          }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return baseFetch(input);
      });
      const app = createApp({
        apiKeys: ["test-key"], adapter: createTestAdapter(), providerRegistry: registry,
        connectionsStore: createMemoryConnectionsStore(),
        metaOAuth: {
          appId: "app_123", appSecret: "secret_123",
          redirectUri: "https://api.example.com/v1/oauth/callback", fetchImpl,
        },
      });
      const start = await request(app)
        .get("/v1/connections/meta/start?returnTo=%2Fdashboard&useCase=publishing")
        .set("x-api-key", "test-key")
        .expect(200);
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await request(app)
          .get("/v1/oauth/callback")
          .query(outcome === "denial"
            ? { state: start.body.state, error: "access_denied", error_description: "User cancelled" }
            : { state: start.body.state, code: "private-code" })
          .set("accept", "text/html")
          .expect(200);
        expect(response.text).toContain(`"ok":${outcome === "success"}`);
        expect(response.text).toContain('"provider":"meta"');
        expect(response.text).toContain(`"metaAttemptId":"${start.body.metaAttemptId}"`);
        expect(response.text).toContain(`/dashboard?metaAttemptId=${start.body.metaAttemptId}&`);
        expect(response.text).not.toContain("oauthAttemptId");
        for (const privateValue of [start.body.state, "private-code", "private_page_token", "long_lived_token", "test-key"]) {
          expect(response.text).not.toContain(privateValue);
        }
        if (outcome === "denial") expect(fetchImpl).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("keeps a legacy Page-linked Instagram row unchanged and creates a separate Facebook-only row", async () => {
    const apiKeyFingerprint = "a".repeat(64);
    const state = await createState(
      {
        apiKeyFingerprint,
        provider: "meta",
        nonce: "4".repeat(32),
        issuedAt: new Date().toISOString(),
      },
      "secret_123",
    );

    const fetchImpl = vi.fn(async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (
        url.includes("/oauth/access_token") &&
        url.includes("grant_type=fb_exchange_token")
      ) {
        return new Response(
          JSON.stringify({
            access_token: "facebook_only_long_lived_token",
            expires_in: 5184000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/oauth/access_token")) {
        return new Response(
          JSON.stringify({
            access_token: "facebook_only_short_lived_token",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me?") || url.endsWith("/me")) {
        return new Response(
          JSON.stringify({ id: "fb_user_42", name: "Test User" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "page_1",
                name: "Test Page",
                access_token: "facebook_only_page_token",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const store = createMemoryConnectionsStore();
    const legacyCredentials = {
      userId: "fb_user_42",
      userAccessToken: "legacy_user_token_with_instagram_grants",
      defaultPageId: "page_1",
      igAccountId: "ig_99",
      igUsername: "legacy_ig",
      pages: [
        {
          id: "page_1",
          name: "Test Page",
          accessToken: "legacy_page_token_with_instagram_grants",
          instagramBusinessAccount: {
            id: "ig_99",
            username: "legacy_ig",
          },
        },
      ],
    };
    const legacy = await store.create({
      apiKeyId: apiKeyFingerprint,
      provider: "meta",
      handle: "Test User",
      credentials: legacyCredentials,
    });

    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      connectionsStore: store,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const response = await request(app)
      .get(`/v1/oauth/callback?code=abc&state=${state}`)
      .expect(200);

    expect(response.body.connection).toMatchObject({
      provider: "meta",
      handle: "Test User · Facebook Pages",
    });
    expect(await store.getCredentials(legacy.id)).toEqual(legacyCredentials);

    const facebookOnlyCredentials = await store.getCredentials(
      response.body.connection.id,
    );
    expect(facebookOnlyCredentials).toMatchObject({
      userId: "fb_user_42",
      accessToken: "facebook_only_long_lived_token",
      defaultPageId: "page_1",
      pages: [
        {
          id: "page_1",
          name: "Test Page",
          accessToken: "facebook_only_page_token",
        },
      ],
    });
    expect(facebookOnlyCredentials).not.toHaveProperty("igAccountId");
    expect(facebookOnlyCredentials).not.toHaveProperty("igUsername");
    expect(await store.list(apiKeyFingerprint)).toHaveLength(2);
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        String(input).includes("instagram_business_account"),
      ),
    ).toBe(false);
  });

  it("keeps a legacy Page-linked Instagram row unchanged and creates a separate Facebook-only row", async () => {
    const apiKeyFingerprint = "a".repeat(64);
    const state = await createState(
      {
        apiKeyFingerprint,
        provider: "meta",
        nonce: "4".repeat(32),
        issuedAt: new Date().toISOString(),
      },
      "secret_123",
    );

    const fetchImpl = vi.fn(async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (
        url.includes("/oauth/access_token") &&
        url.includes("grant_type=fb_exchange_token")
      ) {
        return new Response(
          JSON.stringify({
            access_token: "facebook_only_long_lived_token",
            expires_in: 5184000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/oauth/access_token")) {
        return new Response(
          JSON.stringify({
            access_token: "facebook_only_short_lived_token",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me?") || url.endsWith("/me")) {
        return new Response(
          JSON.stringify({ id: "fb_user_42", name: "Test User" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "page_1",
                name: "Test Page",
                access_token: "facebook_only_page_token",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const store = createMemoryConnectionsStore();
    const legacyCredentials = {
      userId: "fb_user_42",
      userAccessToken: "legacy_user_token_with_instagram_grants",
      defaultPageId: "page_1",
      igAccountId: "ig_99",
      igUsername: "legacy_ig",
      pages: [
        {
          id: "page_1",
          name: "Test Page",
          accessToken: "legacy_page_token_with_instagram_grants",
          instagramBusinessAccount: {
            id: "ig_99",
            username: "legacy_ig",
          },
        },
      ],
    };
    const legacy = await store.create({
      apiKeyId: apiKeyFingerprint,
      provider: "meta",
      handle: "Test User",
      credentials: legacyCredentials,
    });

    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      connectionsStore: store,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const response = await request(app)
      .get(`/v1/oauth/callback?code=abc&state=${state}`)
      .expect(200);

    expect(response.body.connection).toMatchObject({
      provider: "meta",
      handle: "Test User · Facebook Pages",
    });
    expect(await store.getCredentials(legacy.id)).toEqual(legacyCredentials);

    const facebookOnlyCredentials = await store.getCredentials(
      response.body.connection.id,
    );
    expect(facebookOnlyCredentials).toMatchObject({
      userId: "fb_user_42",
      accessToken: "facebook_only_long_lived_token",
      defaultPageId: "page_1",
      pages: [
        {
          id: "page_1",
          name: "Test Page",
          accessToken: "facebook_only_page_token",
        },
      ],
    });
    expect(facebookOnlyCredentials).not.toHaveProperty("igAccountId");
    expect(facebookOnlyCredentials).not.toHaveProperty("igUsername");
    expect(await store.list(apiKeyFingerprint)).toHaveLength(2);
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        String(input).includes("instagram_business_account"),
      ),
    ).toBe(false);
  });

  it("discovers Facebook Pages from granular target ids without creating Instagram linkage", async () => {
    const state = await createState(
      {
        apiKeyFingerprint: "a".repeat(64),
        provider: "meta",
        nonce: "2".repeat(32),
        issuedAt: new Date().toISOString(),
      },
      "secret_123",
    );

    const fetchImpl = vi.fn(async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (
        url.includes("/oauth/access_token") &&
        url.includes("grant_type=fb_exchange_token")
      ) {
        return new Response(
          JSON.stringify({
            access_token: "long_lived_token",
            expires_in: 5184000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/oauth/access_token")) {
        return new Response(
          JSON.stringify({
            access_token: "short_lived_token",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me?") || url.endsWith("/me")) {
        return new Response(
          JSON.stringify({ id: "fb_user_42", name: "Test User" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/me/accounts")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/debug_token")) {
        return new Response(
          JSON.stringify({
            data: {
              granular_scopes: [
                { scope: "pages_show_list", target_ids: ["page_1"] },
                { scope: "pages_manage_posts", target_ids: ["page_1"] },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/page_1")) {
        return new Response(
          JSON.stringify({
            id: "page_1",
            name: "Granular Page",
            access_token: "page_token_1",
            // Ignore even an unsolicited legacy field: the new callback stores
            // only the requested Facebook Page contract.
            instagram_business_account: {
              id: "ig_99",
              username: "granular_ig",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const store = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      connectionsStore: store,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const response = await request(app)
      .get(`/v1/oauth/callback?code=abc&state=${state}`)
      .expect(200);

    expect(response.body.pages).toEqual([
      {
        id: "page_1",
        name: "Granular Page",
      },
    ]);
    expect(response.body).not.toHaveProperty("instagram");

    const storedCreds = await store.getCredentials(response.body.connection.id);
    expect(storedCreds?.defaultPageId).toBe("page_1");
    expect(storedCreds?.pages).toEqual([
      {
        id: "page_1",
        name: "Granular Page",
        accessToken: "page_token_1",
      },
    ]);
    expect(storedCreds).not.toHaveProperty("igAccountId");
    expect(storedCreds).not.toHaveProperty("igUsername");
    const grantedPageRequest = fetchImpl.mock.calls
      .map(([input]) => String(input))
      .find((url) => url.includes("/page_1"));
    expect(grantedPageRequest).toBeDefined();
    expect(
      new URL(grantedPageRequest as string).searchParams.get("fields"),
    ).toBe("id,name,access_token");
  });

  it("rejects a callback with no authorized Pages and persists no connection", async () => {
    const apiKeyFingerprint = "a".repeat(64);
    const state = await createState(
      {
        apiKeyFingerprint,
        provider: "meta",
        nonce: "7".repeat(32),
        issuedAt: new Date().toISOString(),
      },
      "secret_123",
    );
    const fetchImpl = createNoAuthorizedPagesFetch();
    const store = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      connectionsStore: store,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const response = await request(app)
      .get(`/v1/oauth/callback?code=abc&state=${state}`)
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      metaAttemptId: "7".repeat(32),
      error: {
        code: "meta_no_authorized_pages",
        message:
          "No Facebook Pages were authorized. Select at least one Page you manage in the Facebook permission dialog, then reconnect.",
      },
    });
    expect(await store.list(apiKeyFingerprint)).toEqual([]);
  });

  it("returns the no-authorized-Pages failure through the OAuth popup", async () => {
    const state = await createState(
      {
        apiKeyFingerprint: "a".repeat(64),
        provider: "meta",
        nonce: "8".repeat(32),
        issuedAt: new Date().toISOString(),
      },
      "secret_123",
    );
    const fetchImpl = createNoAuthorizedPagesFetch();
    const store = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: registry,
      connectionsStore: store,
      metaOAuth: {
        appId: "app_123",
        appSecret: "secret_123",
        redirectUri: "https://api.example.com/v1/oauth/callback",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    const response = await request(app)
      .get(`/v1/oauth/callback?code=abc&state=${state}`)
      .set("accept", "text/html")
      .expect(200);

    expect(response.text).toContain("social-publisher:oauth-result");
    expect(response.text).toContain('"ok":false');
    expect(response.text).toContain('"provider":"meta"');
    expect(response.text).toContain("No Facebook Pages were authorized");
    expect(response.text).toContain(`"metaAttemptId":"${"8".repeat(32)}"`);
    expect(response.text).toContain(`/dashboard?metaAttemptId=${"8".repeat(32)}&`);
    expect(response.text).not.toContain(state);
    expect(await store.list("a".repeat(64))).toEqual([]);
  });

  it("rejects expired or tampered callback state", async () => {
    const expired = encodeMetaOAuthState(
      {
        apiKeyFingerprint: "a".repeat(64),
        nonce: "3".repeat(32),
        issuedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
      },
      "secret_123",
    );
    expect(decodeMetaOAuthState(expired, "secret_123")).toBeUndefined();
    expect(
      decodeMetaOAuthState(`${expired.slice(0, -1)}0`, "secret_123"),
    ).toBeUndefined();
  });
});


it("Meta's dedicated callback consumes before exchange and rejects replay", async () => {
  const fetchImpl=createNoAuthorizedPagesFetch();
  const app=createApp({apiKeys:["test-key"],adapter:createTestAdapter(),providerRegistry:registry,metaOAuth:{appId:"app_fixture",appSecret:"fixture-secret",redirectUri:"https://api.example.com/v1/oauth/callback",fetchImpl}});
  const start=await request(app).get("/v1/connections/meta/start?returnTo=/").set("x-api-key","test-key").expect(200);
  await request(app).get("/v1/connections/meta/callback").query({code:"synthetic",state:start.body.state}).expect(400);
  const calls=fetchImpl.mock.calls.length;expect(calls).toBeGreaterThan(0);
  await request(app).get("/v1/oauth/callback").query({code:"synthetic",state:start.body.state}).expect(400);
  expect(fetchImpl).toHaveBeenCalledTimes(calls);
});
