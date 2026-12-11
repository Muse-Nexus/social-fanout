import request from "supertest";
import { createMemoryOAuthTransactionStore } from "../src/lib/oauth-transaction-store.js";
import { describe, expect, it, vi } from "vitest";
import { decodeProviderOAuthState, encodeProviderOAuthState } from "../src/routes/oauth.js";
import type {
  Provider,
  ProviderRegistry,
  OAuthStartContext,
  OAuthCallbackContext,
} from "../src/providers/types.js";
import { createOAuthContractApp as createApp, OAUTH_FIXTURE_OWNER } from "./oauth-contract-fixture.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
} from "../src/lib/api-key-store.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import { createTestAdapter } from "./helpers.js";

function createOAuthProvider(providerId = "test-oauth"): Provider & {
  startOAuth(
    context: OAuthStartContext,
  ): Promise<{ authorizationUrl: string; state: string }>;
  handleOAuthCallback(context: OAuthCallbackContext): Promise<{
    ok: true;
    provider: string;
    connection: Record<string, unknown>;
  }>;
  lastStartContext?: OAuthStartContext;
  lastCallbackContext?: OAuthCallbackContext;
} {
  return {
    descriptor: {
      id: providerId,
      name: "Test OAuth",
      kind: "native",
      configured: true,
      capabilities: {
        platforms: ["threads"],
        supportsPublishText: true,
        supportsMedia: false,
        supportsSchedule: false,
      },
    },
    async listAccounts() {
      return [];
    },
    async publishPost() {
      return {
        ok: true,
        provider: providerId,
        providerPostId: "post_1",
        status: "published",
      };
    },
    async startOAuth(context: OAuthStartContext) {
      this.lastStartContext = context;
      const state = Buffer.from(
        JSON.stringify({ apiKeyFingerprint: context.apiKeyFingerprint }),
        "utf8",
      ).toString("base64url");
      return {
        authorizationUrl: `https://provider.example/oauth?state=${state}`,
        state,
      };
    },
    async handleOAuthCallback(context: OAuthCallbackContext) {
      this.lastCallbackContext = context;
      return {
        ok: true,
        provider: providerId,
        connection: { id: "conn_123" },
      };
    },
  };
}

function createRegistry(provider: Provider): ProviderRegistry {
  return {
    list() {
      return [provider.descriptor];
    },
    get(id) {
      return id === provider.descriptor.id ? provider : undefined;
    },
    resolve() {
      return provider;
    },
  };
}

describe("generic OAuth routes", () => {
  it("starts OAuth for a registry provider and passes safe returnTo", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/start?returnTo=/dashboard/connections")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    expect(response.body.ok).toBe(true);
    expect(response.body.provider).toBe("test-oauth");
    expect(response.body.authorizationUrl).toContain(
      "https://socialfanout.example/v1/oauth/authorize?state=",
    );
    expect(response.body.state).toBeTruthy();
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers.pragma).toBe("no-cache");
    expect(response.body.state).toMatch(/^sfoauth_[A-Za-z0-9_-]{43}$/);
    expect(decodeProviderOAuthState(response.body.state, "test-oauth-secret")).toBeUndefined();
    expect(
      new URL(response.body.authorizationUrl).searchParams.get("state"),
    ).toBe(response.body.state);
    expect(provider.lastStartContext?.apiKeyFingerprint).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(provider.lastStartContext?.returnTo).toBe("/dashboard/connections");
  });

  it("starts OAuth with x-api-key without putting the key in the authorization URL", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/start?returnTo=/dashboard")
      .set("x-api-key", "test-key")
      .expect(200);

    expect(response.body.authorizationUrl).not.toContain("test-key");
    expect(provider.lastStartContext?.apiKeyFingerprint).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });

  it("carries a validated useCase through private transaction context into the callback", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const start = await request(app)
      .get("/v1/connections/test-oauth/start?useCase=comments")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(provider.lastStartContext?.useCase).toBe("comments");

    await request(app)
      .get("/v1/connections/test-oauth/callback")
      .query({ code: "comments-code", state: start.body.state })
      .expect(200);
    expect(provider.lastCallbackContext?.useCase).toBe("comments");
  });

  it("rejects an unsafe OAuth useCase before calling the provider", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/start?useCase=comments%2F..%2Fadmin")
      .set("x-api-key", "test-key")
      .expect(400);
    expect(response.body.error.code).toBe("invalid_oauth_use_case");
    expect(provider.lastStartContext).toBeUndefined();
  });

  it("creates a short-lived delegated Instagram handoff bound to a canonical expected handle", async () => {
    const provider = createOAuthProvider("instagram");
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const before = Date.now();
    const start = await request(app)
      .get("/v1/connections/instagram/start")
      .query({ useCase: "publishing", delegateTo: "@Expected.Account" })
      .set("x-api-key", "test-key")
      .expect(200);
    expect(start.body).toMatchObject({
      ok: true,
      provider: "instagram",
      delegated: true,
      type: "delegated_instagram_invite",
      expectedHandle: "@expected.account",
    });
    expect(Date.parse(start.body.expiresAt)).toBeGreaterThan(before);
    expect(start.body.authorizationUrl).not.toContain("Expected.Account");
    expect(start.body.authorizationUrl).not.toContain("expected.account");

    await request(app)
      .get("/v1/oauth/callback")
      .query({ code: "delegated-code", state: start.body.state })
      .expect(200);
    expect(provider.lastCallbackContext).toMatchObject({
      expectedAccountHandle: "expected.account",
      useCase: "publishing",
      apiKeyFingerprint: fingerprintApiKey("test-key"),
    });
  });

  it.each([
    ["instagram", "publishing", "@"],
    ["instagram", "publishing", "has/slash"],
    ["instagram", "comments", "expected.account"],
    ["instagram", undefined, "expected.account"],
    ["twitter", "publishing", "expected.account"],
  ])("rejects invalid delegated OAuth scope provider=%s useCase=%s handle=%s", async (providerId, useCase, delegateTo) => {
    const provider = createOAuthProvider(providerId);
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });
    const response = await request(app)
      .get(`/v1/connections/${providerId}/start`)
      .query({ ...(useCase ? { useCase } : {}), delegateTo })
      .set("x-api-key", "test-key")
      .expect(400);
    expect(response.body.error.code).toBe("invalid_oauth_delegate");
    expect(provider.lastStartContext).toBeUndefined();
  });

  it("binds an owned Pinterest reconnect target into private callback context", async () => {
    const provider = createOAuthProvider("pinterest");
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "pinterest",
      handle: "Pinterest account existing",
      credentials: { accessToken: "old-token" },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: store,
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });
    const start = await request(app)
      .get("/v1/connections/pinterest/start")
      .query({ replaceConnectionId: connection.id })
      .set("x-api-key", "test-key")
      .expect(200);
    expect(start.headers["cache-control"]).toContain("no-store");
    await request(app)
      .get("/v1/oauth/callback")
      .query({ code: "new-grant", state: start.body.state })
      .expect(200);
    expect(provider.lastCallbackContext?.replaceConnectionId).toBe(connection.id);
    expect(provider.lastCallbackContext?.apiKeyFingerprint)
      .toBe(fingerprintApiKey("test-key"));

    provider.lastCallbackContext = undefined;
    await store.delete(connection.id, fingerprintApiKey("test-key"));
    const denied = await request(app)
      .get("/v1/oauth/callback")
      .query({ code: "late-grant", state: start.body.state })
      .expect(400);
    expect(denied.body.error.code).toBe("invalid_oauth_state");
    expect(denied.headers["cache-control"]).toContain("no-store");
    expect(provider.lastCallbackContext).toBeUndefined();
  });

  it("correlates reconnect popup success and errors with the stored attempt nonce", async () => {
    const provider = createOAuthProvider("pinterest");
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("test-key"), provider: "pinterest",
      handle: "Pinterest existing", credentials: {},
    });
    const app = createApp({
      apiKeys: ["test-key"], adapter: createTestAdapter(),
      connectionsStore: store, providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });
    const startReconnect = () => request(app)
      .get("/v1/connections/pinterest/start")
      .query({ replaceConnectionId: connection.id, returnTo: "/dashboard?review=pinterest" })
      .set("x-api-key", "test-key").expect(200);
    const start = await startReconnect();
    const nonce = start.body.oauthAttemptId;
    expect(nonce).toMatch(/^[a-f0-9]{32}$/);
    const next = await startReconnect();
    expect(next.body.oauthAttemptId).not.toBe(nonce);

    for (const kind of ["code", "error"]) {
      const attempt = await startReconnect();
      const query = kind === "code" ? { code: "new-grant", state: attempt.body.state } : { error: "access_denied", state: attempt.body.state };
      const callback = await request(app).get("/v1/oauth/callback")
        .query(query).set("accept", "text/html").expect(200);
      expect(callback.headers["cache-control"]).toContain("no-store");
      expect(callback.text).toContain(`"oauthAttemptId":"${attempt.body.oauthAttemptId}"`);
      expect(callback.text).toContain(`oauthAttemptId=${attempt.body.oauthAttemptId}`);
      expect(callback.text).not.toContain(attempt.body.state);
    }
    await store.delete(connection.id, fingerprintApiKey("test-key"));
    const failed = await request(app).get("/v1/oauth/callback")
      .query({ code: "late-grant", state: next.body.state })
      .set("accept", "text/html").expect(200);
    expect(failed.text).toContain('"ok":false');
    expect(failed.text).toContain(`"oauthAttemptId":"${next.body.oauthAttemptId}"`);

    const untrusted = await request(app).get("/v1/oauth/callback")
      .query({ error: "access_denied", state: "invalid-state", oauthAttemptId: nonce })
      .set("accept", "text/html").expect(200);
    expect(untrusted.text).not.toContain(nonce);
    const normal = await request(app).get("/v1/connections/pinterest/start")
      .set("x-api-key", "test-key").expect(200);
    expect(normal.body).not.toHaveProperty("oauthAttemptId");
  });

  it("rejects malformed, foreign, wrong-provider, and unsupported reconnect targets before OAuth", async () => {
    const store = createMemoryConnectionsStore();
    const owned = await store.create({
      apiKeyId: fingerprintApiKey("test-key"), provider: "pinterest",
      handle: "Pinterest existing", credentials: {},
    });
    const wrongProvider = await store.create({
      apiKeyId: fingerprintApiKey("test-key"), provider: "threads",
      handle: "Threads existing", credentials: {},
    });
    const provider = createOAuthProvider("pinterest");
    const app = createApp({
      apiKeys: ["test-key", "other-key"], adapter: createTestAdapter(),
      connectionsStore: store, providerRegistry: createRegistry(provider),
    });
    for (const target of ["", "../unsafe", "x".repeat(129)]) {
      await request(app).get("/v1/connections/pinterest/start")
        .query({ replaceConnectionId: target }).set("x-api-key", "test-key")
        .expect(400);
    }
    await request(app).get("/v1/connections/pinterest/start")
      .query({ replaceConnectionId: [owned.id, wrongProvider.id] })
      .set("x-api-key", "test-key").expect(400);
    await request(app).get("/v1/connections/pinterest/start")
      .query({ replaceConnectionId: owned.id }).set("x-api-key", "other-key")
      .expect(404);
    await request(app).get("/v1/connections/pinterest/start")
      .query({ replaceConnectionId: wrongProvider.id }).set("x-api-key", "test-key")
      .expect(404);
    expect(provider.lastStartContext).toBeUndefined();

    const unsupported = createOAuthProvider();
    const otherApp = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter(),
      connectionsStore: store, providerRegistry: createRegistry(unsupported) });
    await request(otherApp).get("/v1/connections/test-oauth/start")
      .query({ replaceConnectionId: owned.id }).set("x-api-key", "test-key")
      .expect(400);
    expect(unsupported.lastStartContext).toBeUndefined();
  });

  it("rejects an unknown but syntactically safe Instagram OAuth useCase", async () => {
    const provider = createOAuthProvider("instagram");
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get("/v1/connections/instagram/start?useCase=messages")
      .set("x-api-key", "test-key")
      .expect(400);
    expect(response.body.error.code).toBe("invalid_oauth_use_case");
    expect(provider.lastStartContext).toBeUndefined();
  });

  it("accepts the explicit messages useCase for the isolated Messages provider", async () => {
    const provider = createOAuthProvider("instagram_messages");
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const start = await request(app)
      .get("/v1/connections/instagram_messages/start?useCase=messages")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(provider.lastStartContext?.useCase).toBe("messages");

    await request(app)
      .get("/v1/connections/instagram_messages/callback")
      .query({ code: "messages-code", state: start.body.state })
      .expect(200);
    expect(provider.lastCallbackContext?.useCase).toBe("messages");
  });

  it("files the connection under the API-key fingerprint, not a hash of the Supabase JWT", async () => {
    // Reproduces the dashboard connect flow: it sends BOTH the plaintext API
    // key (x-api-key) and the Supabase session (Authorization: Bearer eyJ...).
    // The fingerprint baked into the OAuth state — which becomes the new
    // connection's owner — must be the API-key fingerprint the dashboard's
    // list/claim routes use, NOT a hash of the JWT (which would make the
    // account "connect" but never appear).
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/start?returnTo=/dashboard")
      .set("x-api-key", "test-key")
      .set("Authorization", "Bearer eyJfakeSupabaseSession.payload.sig")
      .expect(200);

    expect(provider.lastStartContext?.apiKeyFingerprint).toBe(
      fingerprintApiKey("test-key"),
    );
  });

  it("does not treat a Supabase session JWT as an API key", async () => {
    // A bearer JWT with no API key must not be hashed into a garbage owner —
    // it should be rejected so the connect flow can't silently mis-file.
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/start")
      .set("Authorization", "Bearer eyJfakeSupabaseSession.payload.sig")
      .expect(401);

    expect(response.body.error.code).toBe("api_key_required");
  });

  it("rejects absolute returnTo URLs", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/start?returnTo=https://evil.example")
      .set("Authorization", "Bearer test-key")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_return_to");
  });

  it("rejects overly long returnTo values", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get(`/v1/connections/test-oauth/start?returnTo=/${"a".repeat(513)}`)
      .set("Authorization", "Bearer test-key")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_return_to");
  });

  it("returns a clean error for unconfigured OAuth providers", async () => {
    const provider = createOAuthProvider();
    provider.descriptor.configured = false;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/start")
      .set("Authorization", "Bearer test-key")
      .expect(503);

    expect(response.body.error.code).toBe("oauth_provider_not_configured");
  });

  it("handles OAuth callbacks through opaque one-use route state", async () => {
    const provider = createOAuthProvider();
    const events: AnalyticsEvent[] = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const customerKey = await apiKeyStore.create("OAuth analytics key", OAUTH_FIXTURE_OWNER);
    const app = createApp({
      apiKeys: ["admin-key"],
      adapter: createTestAdapter(),
      apiKeyStore,
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    });

    const startResponse = await request(app)
      .get("/v1/connections/test-oauth/start")
      .set("Authorization", `Bearer ${customerKey.key}`)
      .expect(200);

    const response = await request(app)
      .get(
        `/v1/connections/test-oauth/callback?code=abc&state=${encodeURIComponent(startResponse.body.state)}`,
      )
      .set("Authorization", `Bearer ${customerKey.key}`)
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      provider: "test-oauth",
      connection: { id: "conn_123" },
    });
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(provider.lastCallbackContext).toMatchObject({
      code: "abc",
      apiKeyFingerprint: provider.lastStartContext?.apiKeyFingerprint,
    });
    expect(decodeProviderOAuthState(provider.lastCallbackContext!.state, "test-oauth-secret")?.apiKeyRecordId).toBe(customerKey.id);
    expect(events).toContainEqual({
      eventType: "connection_created",
      apiKeyId: customerKey.id,
      apiKeyFingerprint: fingerprintApiKey(customerKey.key),
      properties: { provider: "test-oauth", method: "oauth" },
    });
  });

  it("rejects an unsigned (forged) callback state — no temporary-compat bypass (#1)", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    // Well-formed but UNSIGNED state (valid base64url JSON, no HMAC) — exactly
    // what an attacker could craft to bind a connection to an arbitrary API key.
    // It must be rejected, not accepted by the old "temporary compatibility"
    // branch that JSON-parsed unsigned state.
    const forged = Buffer.from(
      JSON.stringify({
        apiKeyFingerprint: "a".repeat(64),
        provider: "test-oauth",
      }),
      "utf8",
    ).toString("base64url");
    expect(forged).not.toContain("."); // unsigned: single base64url segment

    const response = await request(app)
      .get(
        `/v1/connections/test-oauth/callback?code=abc&state=${encodeURIComponent(forged)}`,
      )
      .set("Authorization", "Bearer test-key")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_oauth_state");
    expect(provider.lastCallbackContext).toBeUndefined();
  });

  it("handles OAuth callbacks through the shared callback URI", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const startResponse = await request(app)
      .get("/v1/connections/test-oauth/start")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    const response = await request(app)
      .get(
        `/v1/oauth/callback?code=abc&state=${encodeURIComponent(startResponse.body.state)}`,
      )
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      provider: "test-oauth",
      connection: { id: "conn_123" },
    });
    expect(provider.lastCallbackContext?.apiKeyFingerprint).toBe(
      provider.lastStartContext?.apiKeyFingerprint,
    );
  });

  it("returns a self-closing popup page for successful browser callbacks", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const startResponse = await request(app)
      .get("/v1/connections/test-oauth/start")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    const response = await request(app)
      .get(
        `/v1/oauth/callback?code=abc&state=${encodeURIComponent(startResponse.body.state)}`,
      )
      .set("accept", "text/html")
      .expect(200)
      .expect("content-type", /text\/html/)
      .expect("cross-origin-opener-policy", "unsafe-none");

    expect(response.text).toContain("social-publisher:oauth-result");
    expect(response.text).toContain('"ok":true');
    expect(response.text).toContain('"provider":"test-oauth"');
    expect(response.text).toContain('"connectionId":"conn_123"');
    expect(response.text).toContain("window.close()");
    expect(response.text).toContain("/dashboard?connected=");
  });

  it("returns a self-closing popup page for provider callback failures on browser callbacks", async () => {
    const provider = createOAuthProvider("threads");
    provider.handleOAuthCallback = async (context: OAuthCallbackContext) => {
      provider.lastCallbackContext = context;
      throw new Error(
        "Threads user lookup failed: 400 (This action requires the threads_basic permission. You must submit for app review, or your user must be in the list of Threads testers.)",
      );
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const startResponse = await request(app)
      .get("/v1/connections/threads/start")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    const response = await request(app)
      .get(
        `/v1/oauth/callback?code=abc&state=${encodeURIComponent(startResponse.body.state)}`,
      )
      .set("accept", "text/html")
      .expect(200)
      .expect("content-type", /text\/html/)
      // unsafe-none keeps window.opener/window.close() usable after the
      // cross-origin provider hop.
      .expect("cross-origin-opener-policy", "unsafe-none");

    expect(response.text).toContain("social-publisher:oauth-result");
    expect(response.text).toContain('"ok":false');
    expect(response.text).toContain('"provider":"threads"');
    expect(response.text).toContain(
      "Threads connection requires the threads_basic permission",
    );
    expect(response.text).toContain("window.close()");
    // Non-popup contexts fall back to the legacy dashboard redirect.
    expect(response.text).toContain("/dashboard?oauth_error=");
    expect(provider.lastCallbackContext?.apiKeyFingerprint).toBe(
      provider.lastStartContext?.apiKeyFingerprint,
    );
  });

  it("returns provider callback failures as JSON for API callbacks", async () => {
    const provider = createOAuthProvider("threads");
    provider.handleOAuthCallback = async () => {
      throw new Error(
        "Threads user lookup failed: 400 (missing threads_basic)",
      );
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const startResponse = await request(app)
      .get("/v1/connections/threads/start")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    const response = await request(app)
      .get(
        `/v1/oauth/callback?code=abc&state=${encodeURIComponent(startResponse.body.state)}`,
      )
      .expect(400);

    expect(response.body.error).toMatchObject({
      code: "provider_oauth_callback_failed",
    });
    expect(response.body.error.message).toContain(
      "Threads connection requires the threads_basic permission",
    );
  });

  it("rejects a connectionless 'success' instead of reporting a phantom connect", async () => {
    const provider = createOAuthProvider("threads");
    // Provider resolves ok but hands back no connection — the class of bug
    // behind LinkedIn "worked but did not show connected".
    provider.handleOAuthCallback = async () =>
      ({ ok: true, provider: "threads" }) as never;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const startResponse = await request(app)
      .get("/v1/connections/threads/start")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    const response = await request(app)
      .get(
        `/v1/oauth/callback?code=abc&state=${encodeURIComponent(startResponse.body.state)}`,
      )
      .expect(400);

    expect(response.body.error).toMatchObject({
      code: "oauth_no_connection_created",
    });
  });

  it("returns a self-closing popup page for provider-side OAuth errors on browser callbacks", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
      oauthStateSecret: "test-oauth-secret",
    });

    const response = await request(app)
      .get(
        "/v1/connections/test-oauth/callback?error_code=1349168&error_message=URL%20Blocked",
      )
      .set("accept", "text/html")
      .expect(200)
      .expect("cross-origin-opener-policy", "unsafe-none");

    expect(response.text).toContain("social-publisher:oauth-result");
    expect(response.text).toContain('"ok":false');
    expect(response.text).toContain("1349168: URL Blocked");
    expect(response.text).toContain("window.close()");
    expect(provider.lastCallbackContext).toBeUndefined();
  });

  it("returns provider-side OAuth errors as JSON for API callbacks", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get(
        "/v1/oauth/callback?error=access_denied&error_description=User%20cancelled",
      )
      .expect(400);

    expect(response.body).toEqual({
      error: {
        code: "provider_oauth_error",
        message: "access_denied: User cancelled",
      },
    });
    expect(provider.lastCallbackContext).toBeUndefined();
  });

  it("rejects invalid OAuth callback state before provider callback handling", async () => {
    const provider = createOAuthProvider();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get("/v1/connections/test-oauth/callback?code=abc&state=not-valid")
      .set("Authorization", "Bearer test-key")
      .expect(400);

    expect(response.body.error.code).toBe("invalid_oauth_state");
    expect(provider.lastCallbackContext).toBeUndefined();
  });

  it("returns 404 for providers that do not support OAuth", async () => {
    const provider: Provider = {
      descriptor: {
        id: "no-oauth",
        name: "No OAuth",
        kind: "native",
        configured: true,
        capabilities: {
          platforms: ["linkedin"],
          supportsPublishText: true,
          supportsMedia: false,
          supportsSchedule: false,
        },
      },
      async listAccounts() {
        return [];
      },
      async publishPost() {
        return {
          ok: true,
          provider: "no-oauth",
          providerPostId: "post_1",
          status: "published",
        };
      },
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      providerRegistry: createRegistry(provider),
    });

    const response = await request(app)
      .get("/v1/connections/no-oauth/start")
      .set("Authorization", "Bearer test-key")
      .expect(404);

    expect(response.body.error.code).toBe("oauth_provider_not_found");
  });
});


describe("opaque OAuth authorization boundary", () => {
  function setup(extra: Partial<Parameters<typeof createApp>[0]> = {}) {
    const provider = createOAuthProvider("twitter");
    const original = provider.handleOAuthCallback.bind(provider);
    const callback = vi.fn(original);
    provider.handleOAuthCallback = callback;
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter(), providerRegistry: createRegistry(provider), ...extra });
    const start = () => request(app).get("/v1/connections/twitter/start?returnTo=/").set("x-api-key", "test-key").expect(200);
    const finish = (state: string, path = "/v1/oauth/callback") => request(app).get(path).query({ code: "fixture-code", state });
    return { provider, callback, app, start, finish };
  }
  it("keeps the PKCE verifier private and consumes concurrent callbacks only once", async () => {
    const x = setup(); const verifier = "v".repeat(43);
    x.provider.startOAuth = async context => {
      const state = Buffer.from(JSON.stringify({ apiKeyFingerprint: context.apiKeyFingerprint, codeVerifier: verifier })).toString("base64url");
      return { state, authorizationUrl: `https://provider.example/oauth?state=${state}&code_challenge=fixture-public-challenge` };
    };
    const start = await x.start();
    expect(JSON.stringify(start.body)).not.toContain(verifier);
    expect(start.body.state).toMatch(/^sfoauth_[A-Za-z0-9_-]{43}$/);
    const replies = await Promise.all([x.finish(start.body.state), x.finish(start.body.state)]);
    expect(replies.map(r => r.status).sort()).toEqual([200,400]);
    expect(x.callback).toHaveBeenCalledTimes(1);
    expect(x.provider.lastCallbackContext?.pkceCodeVerifier).toBe(verifier);
    expect(x.provider.lastCallbackContext?.state).not.toContain(verifier);
  });
  it("rejects signed legacy states even with a valid signature", async () => {
    const x=setup({ oauthStateSecret: "fixture-secret" });
    const state=encodeProviderOAuthState({ apiKeyFingerprint: fingerprintApiKey("test-key"), provider:"twitter",nonce:"a".repeat(32),issuedAt:new Date().toISOString() },"fixture-secret");
    await x.finish(state).expect(400); expect(x.callback).not.toHaveBeenCalled();
  });
  it("a wrong-provider callback cannot consume the intended transaction", async () => {
    const x=setup(); const start=await x.start();
    await x.finish(start.body.state,"/v1/connections/threads/callback").expect(400);
    await x.finish(start.body.state).expect(200); expect(x.callback).toHaveBeenCalledTimes(1);
  });
  it("provider denial consumes the transaction without authorizing token exchange", async () => {
    const x=setup();const start=await x.start();
    await request(x.app).get("/v1/oauth/callback").query({ error:"access_denied",state:start.body.state }).expect(400);
    await x.finish(start.body.state).expect(400);expect(x.callback).not.toHaveBeenCalled();
  });
  it("an exchange failure cannot be retried through the old callback", async () => {
    const x=setup();x.callback.mockRejectedValue(new Error("Synthetic exchange failure"));
    const start=await x.start();await x.finish(start.body.state).expect(400);await x.finish(start.body.state).expect(400);
    expect(x.callback).toHaveBeenCalledTimes(1);
  });
  it("expired state and a key revoked after start cannot exchange", async () => {
    let clock=new Date();const transactions=createMemoryOAuthTransactionStore({ now:()=>clock });
    const x=setup({oauthTransactionStore:transactions});const start=await x.start();clock=new Date(clock.getTime()+600001);
    await x.finish(start.body.state).expect(400);expect(x.callback).not.toHaveBeenCalled();
    const keys=createMemoryApiKeyStore();const key=await keys.create("Synthetic OAuth key", OAUTH_FIXTURE_OWNER);const y=setup({apiKeyStore:keys});
    const keyed=await request(y.app).get("/v1/connections/twitter/start").set("x-api-key",key.key).expect(200);
    await keys.revoke(key.id);await y.finish(keyed.body.state).expect(400);expect(y.callback).not.toHaveBeenCalled();
  });
  it("lost consume responses fail closed and never exchange on replay", async () => {
    const store=createMemoryOAuthTransactionStore();let lost=true;
    const x=setup({oauthTransactionStore:{...store,consume:async (...args)=>{const result=await store.consume(...args);if(result && lost){lost=false;throw new Error("Synthetic lost response");}return result;}}});
    const start=await x.start();await x.finish(start.body.state).expect(503);await x.finish(start.body.state).expect(400);
    expect(x.callback).not.toHaveBeenCalled();
  });
  it("a failed create never returns an authorization URL", async () => {
    const store=createMemoryOAuthTransactionStore();const x=setup({oauthTransactionStore:{...store,create:async()=>{throw new Error("Synthetic DB outage");}}});
    const result=await request(x.app).get("/v1/connections/twitter/start").set("x-api-key","test-key").expect(503);
    expect(result.body).not.toHaveProperty("authorizationUrl");expect(result.body).not.toHaveProperty("state");expect(x.callback).not.toHaveBeenCalled();
  });
});
