import { createHmac } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";
import {
  createMetaProvider,
  createProviderRegistry,
  createRegistryAdapter
} from "../src/providers/index.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import type { Provider } from "../src/providers/types.js";
import type { ProviderId } from "../src/adapters/types.js";

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

function buildApp() {
  const registry = createProviderRegistry({
    providers: [createMetaProvider()]
  });

  const adapter = createRegistryAdapter(registry);

  return createApp({
    apiKeys: ["test-key"],
    adapter,
    providerRegistry: registry
  });
}

describe("connection health endpoints", () => {
  it("GET /v1/connections/health requires auth", async () => {
    await request(buildApp()).get("/v1/connections/health").expect(401);
  });

  it("GET /v1/connections/health returns an empty list when no connections exist", async () => {
    const response = await request(buildApp())
      .get("/v1/connections/health")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    expect(response.body.ok).toBe(true);
    expect(Array.isArray(response.body.connections)).toBe(true);
  });

  it("GET /v1/connections/:id/health returns 404 for unknown connection", async () => {
    const response = await request(buildApp())
      .get("/v1/connections/does-not-exist/health")
      .set("Authorization", "Bearer test-key")
      .expect(404);

    expect(response.body.ok).toBe(false);
    expect(response.body.error.code).toBe("connection_not_found");
  });

  it("uses the authenticated fingerprint, not the raw API key, for both health routes", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "meta",
      handle: "Muse Page",
      credentials: { accessToken: "server-only-token" },
    });
    const registry = createProviderRegistry({
      providers: [
        createMetaProvider({
          appId: "meta-app",
          appSecret: "meta-secret",
          redirectUri: "https://example.test/meta/callback",
        }),
      ],
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const list = await request(app)
      .get("/v1/connections/health")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(list.body.summary.total).toBe(1);
    expect(list.body.connections).toEqual([
      expect.objectContaining({ id: connection.id, status: "healthy" }),
    ]);

    const one = await request(app)
      .get(`/v1/connections/${connection.id}/health`)
      .set("Authorization", "Bearer test-key")
      .expect(200);
    expect(one.body.health).toEqual(
      expect.objectContaining({ id: connection.id, status: "healthy" }),
    );
  });
});

// Credential-based health for native providers (whose listAccounts() is a stub).
describe("connection health: credential-based probe (#5)", () => {
  // Minimal configured native provider: listAccounts() returns [] like the real
  // OAuth providers, forcing the credential-based code path.
  function nativeProvider(id: ProviderId): Provider {
    return {
      descriptor: {
        id,
        name: id,
        kind: "native",
        configured: true,
        capabilities: {
          platforms: [id as unknown as never],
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
          provider: id,
          providerPostId: "x",
          status: "published",
        };
      },
    } as unknown as Provider;
  }

  async function probe(
    provider: ProviderId,
    credentials: Record<string, unknown>,
  ): Promise<string> {
    return (await probeHealth(provider, credentials)).status;
  }

  async function probeHealth(
    provider: ProviderId,
    credentials: Record<string, unknown>,
  ): Promise<{ status: string; reason?: string; hint?: string; expiresAt?: string }> {
    const store = createMemoryConnectionsStore();
    const conn = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider,
      handle: "acct",
      credentials,
    });
    const registry = createProviderRegistry({
      providers: [
        nativeProvider("twitter"),
        nativeProvider("bluesky"),
        nativeProvider("meta"),
        nativeProvider("linkedin-pages"),
        nativeProvider("linkedin"),
        nativeProvider("facebook_comments"),
        nativeProvider("instagram_messages"),
      ],
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });
    const res = await request(app)
      .get(`/v1/connections/${conn.id}/health`)
      .set("Authorization", "Bearer test-key")
      .expect(200);
    return res.body.health;
  }

  it("reports a token-less connection (Bluesky app password) as healthy, not unauthorized", async () => {
    expect(
      await probe("bluesky", { identifier: "me.bsky.social", appPassword: "pw" }),
    ).toBe("healthy");
  });

  it("reports a fresh OAuth token as healthy", async () => {
    expect(
      await probe("twitter", {
        accessToken: "tok",
        expiresAt: Date.now() + 3_600_000,
      }),
    ).toBe("healthy");
  });

  it("flags an expired OAuth token with no refresh token as unauthorized", async () => {
    expect(
      await probe("twitter", {
        accessToken: "tok",
        expiresAt: Date.now() - 60_000,
      }),
    ).toBe("unauthorized");
  });

  it("keeps an expired token with a live refresh token healthy (auto-refreshes)", async () => {
    expect(
      await probe("twitter", {
        accessToken: "tok",
        expiresAt: Date.now() - 60_000,
        refreshToken: "r",
      }),
    ).toBe("healthy");
  });

  it("keeps a LinkedIn member login healthy but flags the reconnect due within a week", async () => {
    const expiresAt = Date.now() + 3 * 24 * 60 * 60_000;
    const health = await probeHealth("linkedin", { accessToken: "member", expiresAt });
    expect(health).toMatchObject({
      status: "healthy",
      reason: "reconnect_before_expiry",
      expiresAt: new Date(expiresAt).toISOString(),
    });
    expect(health.hint).toContain("can't renew itself");
  });

  it("keeps a refreshable LinkedIn Page healthy when its access token is stale", async () => {
    expect(
      await probe("linkedin-pages", {
        accessToken: "stale-page-access",
        expiresAt: Date.now() - 60_000,
        refreshToken: "live-page-refresh",
        refreshTokenExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      }),
    ).toBe("healthy");
  });

  it("flags an idle Facebook Comments grant whose token expired as unauthorized", async () => {
    expect(
      await probe("facebook_comments", {
        userAccessToken: "fb-user",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        grantState: "active",
        pages: [{ id: "page", name: "Page", accessToken: "page-token" }],
      }),
    ).toBe("unauthorized");
  });

  it("flags an expired Instagram Messages grant that still says active as unauthorized", async () => {
    expect(
      await probe("instagram_messages", {
        messagesAccessToken: "m",
        messagesExpiresAt: Date.now() - 60_000,
        messagesGrantState: "active",
      }),
    ).toBe("unauthorized");
  });

  it("treats Page-token publishing (meta) as healthy even with an expired user-token expiry", async () => {
    expect(
      await probe("meta", {
        accessToken: "tok",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ).toBe("healthy");
  });
});
