import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createOAuthContractApp as createApp } from "../oauth-contract-fixture.js";
import { loadEnv } from "../../src/lib/env.js";
import { PublishOutcomeUnknown } from "../../src/lib/publish-outcome-unknown.js";
import { publishWithRetry } from "../../src/lib/publish-retry.js";
import {
  createMemoryConnectionsStore,
  type ConnectionsStore,
} from "../../src/lib/connections-store.js";
import {
  createInstagramProvider,
  createInstagramCommentsProvider,
  fetchInstagramUserInfo,
  INSTAGRAM_COMMENTS_OAUTH_SCOPES,
  INSTAGRAM_OAUTH_SCOPES,
  resolveInstagramAccessToken,
  resolveInstagramCommentsAccessToken,
  subscribeInstagramAccountToComments,
} from "../../src/providers/instagram.js";
import { createMetaProvider } from "../../src/providers/meta.js";
import {
  createProviderRegistry,
  createRegistryAdapter,
} from "../../src/providers/registry.js";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function verifiedPublishingCredentials(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    accessToken: "ig-long",
    userId: "ig-app-user",
    appScopedUserId: "ig-app-user",
    instagramUserId: "ig-professional-user",
    scopes: [...INSTAGRAM_OAUTH_SCOPES],
    expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    useCase: "publishing",
    publishingGrantedViaOAuth: true,
    publishingGrantState: "active",
    ...overrides,
  };
}

function commentsOAuthFetch(
  options: {
    permissions?: readonly string[] | "omit";
    expiresIn?: number | "omit";
    subscriptionStatus?: number;
  } = {},
) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://api.instagram.com/oauth/access_token") {
      return json({
        access_token: "comments-short",
        user_id: "app-user",
        ...(options.permissions === "omit"
          ? {}
          : {
              permissions:
                options.permissions ?? INSTAGRAM_COMMENTS_OAUTH_SCOPES,
            }),
      });
    }
    if (url.startsWith("https://graph.instagram.com/access_token?")) {
      return json({
        access_token: "comments-long",
        ...(options.expiresIn === "omit"
          ? {}
          : { expires_in: options.expiresIn ?? 5_184_000 }),
      });
    }
    if (url.includes("/me?")) {
      return json({
        id: "app-user",
        user_id: "professional-user",
        username: "musenexus.studio",
      });
    }
    if (url.includes("/subscribed_apps?")) {
      const status = options.subscriptionStatus ?? 200;
      return status === 200
        ? json({ success: true })
        : json({ error: { message: "subscription rejected" } }, status);
    }
    throw new Error(`unexpected Instagram fetch ${url}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("Instagram standalone provider", () => {
  it("starts Business Login for Instagram and asks which account to connect for posting", async () => {
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      scopes: [...INSTAGRAM_OAUTH_SCOPES, "instagram_business_manage_messages"],
    });

    const started = await provider.startOAuth({
      apiKeyFingerprint: "fp-1",
      returnTo: "/dashboard?review=instagram",
    });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor).toMatchObject({
      id: "instagram",
      configured: true,
      capabilities: { platforms: ["instagram"] },
    });
    expect(url.origin).toBe("https://www.instagram.com");
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("ig-app");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://api.example.com/v1/oauth/callback",
    );
    expect(url.searchParams.get("scope")).toBe(
      INSTAGRAM_OAUTH_SCOPES.join(","),
    );
    expect(url.searchParams.get("enable_fb_login")).toBe("false");
    expect(url.searchParams.get("force_reauth")).toBe("true");
    expect(url.searchParams.has("force_authentication")).toBe(false);

    const state = JSON.parse(
      Buffer.from(started.state, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(state).toMatchObject({
      apiKeyFingerprint: "fp-1",
      returnTo: "/dashboard?review=instagram",
    });
    expect(state.nonce).toEqual(expect.any(String));
  });

  it("starts the explicit comments lane with only basic and comment-management scopes", async () => {
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      scopes: [
        "instagram_business_basic",
        "instagram_business_content_publish",
        "unexpected_custom_scope",
      ],
    });

    const started = await provider.startOAuth({
      apiKeyFingerprint: "fp-comments",
      useCase: "comments",
    });
    const authorizationUrl = new URL(started.authorizationUrl);
    expect(authorizationUrl.searchParams.get("scope")).toBe(
      INSTAGRAM_COMMENTS_OAUTH_SCOPES.join(","),
    );
    expect(authorizationUrl.searchParams.get("scope")).not.toContain(
      "content_publish",
    );
    const state = JSON.parse(
      Buffer.from(started.state, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(state.useCase).toBe("comments");
  });

  it("keeps Publishing available while an unconfigured Comments app fails closed", async () => {
    const publishing = createInstagramProvider({
      appId: "publishing-app",
      appSecret: "publishing-secret",
      redirectUri: "https://api.example.com/v1/connections/instagram/callback",
    });
    const comments = createInstagramCommentsProvider({
      appId: "comments-app",
      // A missing Comments secret must not borrow the Publishing secret.
      redirectUri:
        "https://api.example.com/v1/connections/instagram_comments/callback",
    });
    const registry = createProviderRegistry({
      providers: [publishing, comments],
      platformDefaults: { instagram: "instagram" },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      connectionsStore: createMemoryConnectionsStore(),
      providerRegistry: registry,
      oauthStateSecret: "oauth-state-secret",
    });

    const publishingStart = await request(app)
      .get("/v1/connections/instagram/start?useCase=publishing")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(new URL(publishingStart.body.authorizationUrl).pathname).toBe("/v1/oauth/authorize");
    const publishingUrl = new URL((await publishing.startOAuth!({ apiKeyFingerprint: "a".repeat(64), useCase: "publishing" })).authorizationUrl);
    expect(publishingUrl.searchParams.get("client_id")).toBe("publishing-app");
    expect(publishingUrl.searchParams.get("scope")).toBe(
      INSTAGRAM_OAUTH_SCOPES.join(","),
    );
    expect(publishingUrl.searchParams.get("scope")).not.toContain(
      "manage_comments",
    );

    const commentsStart = await request(app)
      .get("/v1/connections/instagram_comments/start?useCase=comments")
      .set("x-api-key", "test-key")
      .expect(503);
    expect(commentsStart.body.error.code).toBe("oauth_provider_not_configured");
  });

  it("stores Comments beside Publishing without merging app-scoped identities or tokens", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const existing = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram",
      handle: "sample_signal",
      credentials: {
        accessToken: "publish-token",
        userId: "publishing-app-user-42",
        appScopedUserId: "publishing-app-user-42",
        instagramUserId: "ig-professional-42",
        expiresAt: 9_999_999_999_999,
        scopes: [...INSTAGRAM_OAUTH_SCOPES],
        useCase: "publishing",
      },
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === "https://api.instagram.com/oauth/access_token") {
          return json({
            access_token: "comments-short",
            user_id: "comments-app-user-42",
            permissions: INSTAGRAM_COMMENTS_OAUTH_SCOPES,
          });
        }
        if (url.startsWith("https://graph.instagram.com/access_token?")) {
          return json({
            access_token: "comments-long",
            expires_in: 5_184_000,
            token_type: "bearer",
          });
        }
        if (url.startsWith("https://graph.instagram.com/v25.0/me?")) {
          return json({
            id: "comments-app-user-42",
            user_id: "ig-professional-42",
            username: "sample_signal",
          });
        }
        if (url.includes("/ig-professional-42/subscribed_apps?")) {
          return json({ success: true });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      },
    ) as unknown as typeof fetch;
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    const result = await provider.handleOAuthCallback({
      code: "comments-code",
      state: "signed-state",
      apiKeyFingerprint: "fp-1",
      useCase: "comments",
    });

    expect(result.connection?.id).not.toBe(existing.id);
    expect(result.provider).toBe("instagram_comments");
    expect(await connectionsStore.list("fp-1")).toHaveLength(2);
    expect(await connectionsStore.getCredentials(existing.id)).toEqual({
      accessToken: "publish-token",
      userId: "publishing-app-user-42",
      appScopedUserId: "publishing-app-user-42",
      instagramUserId: "ig-professional-42",
      expiresAt: 9_999_999_999_999,
      scopes: [...INSTAGRAM_OAUTH_SCOPES],
      useCase: "publishing",
    });
    const commentsCredentials = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(commentsCredentials).toMatchObject({
      userId: "comments-app-user-42",
      appScopedUserId: "comments-app-user-42",
      accessToken: "comments-long",
      commentsAccessToken: "comments-long",
      commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
      commentsExpiresAt: expect.any(Number),
    });
    const subscription = calls.find((call) =>
      call.url.includes("/subscribed_apps?"),
    );
    expect(subscription).toBeTruthy();
    expect(
      new URL(subscription!.url).searchParams.get("subscribed_fields"),
    ).toBe("comments");
    expect(subscription!.init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer comments-long" },
    });
    expect(subscription!.url).not.toContain("comments-long");
  });

  it("lets a second API key connect the same account's Comments with its own grant", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "existing-owner",
      provider: "instagram_comments",
      handle: "@shared · Comments",
      credentials: {
        accessToken: "existing-comments-token",
        commentsAccessToken: "existing-comments-token",
        userId: "existing-app-user",
        appScopedUserId: "existing-app-user",
        instagramUserId: "shared-professional-account",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "comments",
      },
    });
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url === "https://api.instagram.com/oauth/access_token") {
        return json({
          access_token: "new-short",
          user_id: "new-app-user",
          permissions: INSTAGRAM_COMMENTS_OAUTH_SCOPES,
        });
      }
      if (url.startsWith("https://graph.instagram.com/access_token?")) {
        return json({ access_token: "new-long", expires_in: 5_184_000 });
      }
      if (url.includes("/me?")) {
        return json({
          id: "new-app-user",
          user_id: "shared-professional-account",
          username: "shared",
        });
      }
      if (url.includes("/subscribed_apps")) return json({ success: true });
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await provider.handleOAuthCallback({
      code: "comments-code",
      state: "state",
      apiKeyFingerprint: "new-owner",
      useCase: "comments",
    });
    const [added] = await connectionsStore.list("new-owner");
    expect(added?.provider).toBe("instagram_comments");
    expect(await connectionsStore.getCredentials(added!.id)).toMatchObject({
      commentsAccessToken: "new-long",
      instagramUserId: "shared-professional-account",
    });
    // The first key keeps its own, untouched grant.
    const [kept] = await connectionsStore.list("existing-owner");
    expect(await connectionsStore.getCredentials(kept!.id)).toMatchObject({
      commentsAccessToken: "existing-comments-token",
      commentsGrantState: "active",
    });
  });

  it("keeps a pending ownership receipt if the comments subscription fails", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.instagram.com/oauth/access_token") {
        return json({
          access_token: "short",
          user_id: "app-user",
          permissions: INSTAGRAM_COMMENTS_OAUTH_SCOPES,
        });
      }
      if (url.startsWith("https://graph.instagram.com/access_token?")) {
        return json({ access_token: "long", expires_in: 5_184_000 });
      }
      if (url.includes("/me?")) {
        return json({ id: "app-user", user_id: "professional-user" });
      }
      if (url.includes("/subscribed_apps?")) {
        return json({ error: { message: "permission denied" } }, 403);
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "comments-code",
        state: "state",
        apiKeyFingerprint: "fp-1",
        useCase: "comments",
      }),
    ).rejects.toThrow(/comments webhook subscription failed \(403\)/i);
    const pendingRows = await connectionsStore.list("fp-1");
    expect(pendingRows).toHaveLength(1);
    expect(
      await connectionsStore.getCredentials(pendingRows[0]!.id),
    ).toMatchObject({
      commentsGrantedViaOAuth: false,
      commentsGrantState: "pending",
      commentsExpiresAt: expect.any(Number),
    });
  });

  it("bounds comments subscription and reports an outcome-unknown timeout", async () => {
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    ) as unknown as typeof fetch;

    await expect(
      subscribeInstagramAccountToComments({
        accessToken: "comments-token",
        instagramUserId: "professional-user",
        fetchImpl,
        timeoutMs: 1,
      }),
    ).rejects.toThrow(/subscription outcome is unknown/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = (
      fetchImpl as unknown as {
        mock: { calls: [unknown, RequestInit][] };
      }
    ).mock.calls[0];
    expect(init.signal?.aborted).toBe(true);
  });

  it("fails before ownership or subscription when granted permissions are absent", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl, calls } = commentsOAuthFetch({ permissions: "omit" });
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "missing-permissions",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ).rejects.toThrow(/no granted-permissions receipt/i);
    expect(calls.some((url) => url.includes("subscribed_apps"))).toBe(false);
    expect(await connectionsStore.list("owner")).toEqual([]);
  });

  it("fails before ownership or subscription when long-lived expiry is absent", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl, calls } = commentsOAuthFetch({ expiresIn: "omit" });
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "missing-expiry",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ).rejects.toThrow(/no long-lived token expiry/i);
    expect(calls.some((url) => url.includes("subscribed_apps"))).toBe(false);
    expect(await connectionsStore.list("owner")).toEqual([]);
  });

  it("fails closed when publishing token exchange omits the granted-permissions receipt", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl } = commentsOAuthFetch({ permissions: "omit" });
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "publishing-no-receipt",
        state: "state",
        apiKeyFingerprint: "publishing-owner",
        useCase: "publishing",
      }),
    ).rejects.toThrow(/publishing.*no granted-permissions receipt/i);
    expect(await connectionsStore.list("publishing-owner")).toEqual([]);
  });

  it("fails closed when the publishing receipt denies content publishing", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl } = commentsOAuthFetch({
      permissions: ["instagram_business_basic"],
    });
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "publishing-denied",
        state: "state",
        apiKeyFingerprint: "publishing-owner",
        useCase: "publishing",
      }),
    ).rejects.toThrow(/did not grant.*instagram_business_content_publish/i);
    expect(await connectionsStore.list("publishing-owner")).toEqual([]);
  });

  it("rejects provider-returned permissions outside the selected OAuth lane", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl } = commentsOAuthFetch({
      permissions: [
        ...INSTAGRAM_OAUTH_SCOPES,
        "instagram_business_manage_comments",
      ],
    });
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "publishing-extra-scope",
        state: "state",
        apiKeyFingerprint: "publishing-owner",
        useCase: "publishing",
      }),
    ).rejects.toThrow(/outside this least-privilege lane.*manage_comments/i);
    expect(await connectionsStore.list("publishing-owner")).toEqual([]);
  });

  it("rejects a Comments receipt that carries publishing permission", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl, calls } = commentsOAuthFetch({
      permissions: [
        ...INSTAGRAM_COMMENTS_OAUTH_SCOPES,
        "instagram_business_content_publish",
      ],
    });
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "comments-extra-scope",
        state: "state",
        apiKeyFingerprint: "comments-owner",
        useCase: "comments",
      }),
    ).rejects.toThrow(/outside this least-privilege lane.*content_publish/i);
    expect(calls.some((url) => url.includes("subscribed_apps"))).toBe(false);
    expect(await connectionsStore.list("comments-owner")).toEqual([]);
  });

  it("never converts a blank publishing permission receipt into requested scopes", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl } = commentsOAuthFetch({ permissions: [" "] });
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "publishing-blank-receipt",
        state: "state",
        apiKeyFingerprint: "publishing-owner",
        useCase: "publishing",
      }),
    ).rejects.toThrow(/no granted-permissions receipt/i);
    expect(await connectionsStore.list("publishing-owner")).toEqual([]);
  });

  it("fails closed when publishing has no finite long-lived expiry", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl } = commentsOAuthFetch({
      permissions: INSTAGRAM_OAUTH_SCOPES,
      expiresIn: "omit",
    });
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "publishing-no-expiry",
        state: "state",
        apiKeyFingerprint: "publishing-owner",
        useCase: "publishing",
      }),
    ).rejects.toThrow(/publishing.*no long-lived token expiry/i);
    expect(await connectionsStore.list("publishing-owner")).toEqual([]);
  });
  it("does not subscribe when the pending ownership write fails", async () => {
    const memoryStore = createMemoryConnectionsStore();
    const existing = await memoryStore.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "musenexus.studio",
      credentials: {
        accessToken: "publish-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        scopes: [...INSTAGRAM_OAUTH_SCOPES],
        useCase: "publishing",
      },
    });
    const connectionsStore: ConnectionsStore = {
      ...memoryStore,
      updateCredentials: async (id, patch) => {
        if (patch.commentsGrantState === "pending") {
          throw new Error("pending write failed");
        }
        await memoryStore.updateCredentials!(id, patch);
      },
    };
    const { fetchImpl, calls } = commentsOAuthFetch();
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "pending-failure",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ).rejects.toThrow(/pending write failed/i);
    expect(calls.some((url) => url.includes("subscribed_apps"))).toBe(false);
    expect(await memoryStore.getCredentials(existing.id)).toMatchObject({
      accessToken: "publish-token",
      useCase: "publishing",
    });
  });

  it("keeps pending and non-actionable when activation persistence fails", async () => {
    const memoryStore = createMemoryConnectionsStore();
    const connectionsStore: ConnectionsStore = {
      ...memoryStore,
      updateCredentials: async (id, patch) => {
        if (patch.commentsGrantState === "active") {
          throw new Error("activation write failed");
        }
        await memoryStore.updateCredentials!(id, patch);
      },
    };
    const { fetchImpl, calls } = commentsOAuthFetch();
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "activation-failure",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ).rejects.toThrow(/activation write failed/i);
    expect(calls.filter((url) => url.includes("subscribed_apps"))).toHaveLength(
      1,
    );
    const rows = await memoryStore.list("owner");
    expect(rows).toHaveLength(1);
    expect(await memoryStore.getCredentials(rows[0]!.id)).toMatchObject({
      commentsGrantedViaOAuth: false,
      commentsGrantState: "pending",
    });
  });

  it("retries a same-key pending connection through activation", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const pending = await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        accessToken: "old-token",
        commentsAccessToken: "old-token",
        commentsExpiresAt: Date.now() + 60_000,
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: false,
        commentsGrantState: "pending",
        useCase: "comments",
      },
    });
    const { fetchImpl } = commentsOAuthFetch();
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "retry-pending",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ).resolves.toMatchObject({ connection: { id: pending.id } });
    expect(await connectionsStore.getCredentials(pending.id)).toMatchObject({
      commentsAccessToken: "comments-long",
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
    });
  });

  it("does not deactivate an existing active grant when reauthorization subscription fails", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const active = await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        accessToken: "old-active-token",
        commentsAccessToken: "old-active-token",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        useCase: "comments",
      },
    });
    const { fetchImpl } = commentsOAuthFetch({ subscriptionStatus: 503 });
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "active-reauth",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ).rejects.toThrow(/subscription failed \(503\)/i);
    expect(await connectionsStore.getCredentials(active.id)).toMatchObject({
      commentsAccessToken: "old-active-token",
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
    });
  });

  it("connects two keys' concurrent callbacks for the same account independently", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl, calls } = commentsOAuthFetch();
    const provider = createInstagramCommentsProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    const results = await Promise.allSettled(
      ["owner-a", "owner-b"].map((apiKeyFingerprint) =>
        provider.handleOAuthCallback({
          code: `code-${apiKeyFingerprint}`,
          state: "state",
          apiKeyFingerprint,
          useCase: "comments",
        }),
      ),
    );

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(2);
    expect(calls.some((url) => url.includes("subscribed_apps"))).toBe(true);
    const owners = await connectionsStore.listByProvider!("instagram_comments");
    expect(owners.map((row) => row.apiKeyId).sort()).toEqual(["owner-a", "owner-b"]);
    for (const owner of owners) {
      expect(owner.credentials).toMatchObject({ commentsGrantState: "active" });
    }
  });

  it("keeps simultaneous Publishing and Comments callbacks in separate app rows", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://api.instagram.com/oauth/access_token") {
          const code = (init?.body as URLSearchParams).get("code");
          const publishing = code === "publishing-code";
          return json({
            access_token: publishing ? "publishing-short" : "comments-short",
            user_id: publishing ? "publishing-app-user" : "comments-app-user",
            permissions: publishing
              ? INSTAGRAM_OAUTH_SCOPES
              : INSTAGRAM_COMMENTS_OAUTH_SCOPES,
          });
        }
        if (url.startsWith("https://graph.instagram.com/access_token?")) {
          const publishing =
            new URL(url).searchParams.get("access_token") ===
            "publishing-short";
          return json({
            access_token: publishing ? "publishing-long" : "comments-long",
            expires_in: 5_184_000,
          });
        }
        if (url.includes("/me?")) {
          const authorization = String(
            (init?.headers as Record<string, string> | undefined)
              ?.Authorization ?? "",
          );
          return json({
            id: authorization.includes("publishing-long")
              ? "publishing-app-user"
              : "comments-app-user",
            user_id: "professional-user",
            username: "musenexus.studio",
          });
        }
        if (url.includes("/subscribed_apps?")) {
          return json({ success: true });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      },
    ) as unknown as typeof fetch;
    const publishingProvider = createInstagramProvider({
      appId: "publishing-app",
      appSecret: "publishing-secret",
      redirectUri: "https://api.example.com/v1/connections/instagram/callback",
      connectionsStore,
      fetchImpl,
    });
    const commentsProvider = createInstagramCommentsProvider({
      appId: "comments-app",
      appSecret: "comments-secret",
      redirectUri:
        "https://api.example.com/v1/connections/instagram_comments/callback",
      connectionsStore,
      fetchImpl,
    });

    const results = await Promise.allSettled([
      publishingProvider.handleOAuthCallback({
        code: "publishing-code",
        state: "publishing-state",
        apiKeyFingerprint: "owner",
        useCase: "publishing",
      }),
      commentsProvider.handleOAuthCallback({
        code: "comments-code",
        state: "comments-state",
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ]);

    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    const rows = await connectionsStore.list("owner");
    expect(rows).toHaveLength(2);
    const publishingRow = rows.find((row) => row.provider === "instagram")!;
    const commentsRow = rows.find(
      (row) => row.provider === "instagram_comments",
    )!;
    expect(await connectionsStore.getCredentials(publishingRow.id)).toEqual(
      expect.objectContaining({
        accessToken: "publishing-long",
        appScopedUserId: "publishing-app-user",
        publishingGrantedViaOAuth: true,
        publishingGrantState: "active",
        scopes: [...INSTAGRAM_OAUTH_SCOPES],
      }),
    );
    expect(
      await connectionsStore.getCredentials(publishingRow.id),
    ).not.toHaveProperty("commentsAccessToken");
    expect(await connectionsStore.getCredentials(commentsRow.id)).toMatchObject(
      {
        accessToken: "comments-long",
        appScopedUserId: "comments-app-user",
        commentsAccessToken: "comments-long",
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
      },
    );
  });
  it("exchanges the code for a long-lived token and persists only standalone Instagram credentials", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === "https://api.instagram.com/oauth/access_token") {
          return json({
            data: [
              {
                access_token: "ig-short",
                user_id: "ig-app-user-42",
                permissions: INSTAGRAM_OAUTH_SCOPES.join(","),
              },
            ],
          });
        }
        if (url.startsWith("https://graph.instagram.com/access_token?")) {
          return json({
            access_token: "ig-long",
            token_type: "bearer",
            expires_in: 5_184_000,
          });
        }
        if (url.startsWith("https://graph.instagram.com/v25.0/me?")) {
          return json({
            data: [
              {
                id: "ig-app-user-42",
                user_id: "ig-professional-42",
                username: "sample_signal",
                name: "Sample Signal",
                account_type: "BUSINESS",
              },
            ],
          });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      },
    ) as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    const result = await provider.handleOAuthCallback({
      code: "review-code",
      state: "signed-state",
      apiKeyFingerprint: "fp-1",
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "instagram",
      user: {
        id: "ig-app-user-42",
        userId: "ig-app-user-42",
        instagramUserId: "ig-professional-42",
        username: "sample_signal",
      },
      connection: {
        provider: "instagram",
        handle: "sample_signal",
      },
      token: {
        userId: "ig-app-user-42",
        instagramUserId: "ig-professional-42",
        expiresIn: 5_184_000,
        tokenType: "bearer",
      },
    });
    expect(result.token).not.toHaveProperty("accessToken");
    expect(result.token).not.toHaveProperty("access_token");

    const credentials = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(credentials).toMatchObject({
      accessToken: "ig-long",
      userId: "ig-app-user-42",
      appScopedUserId: "ig-app-user-42",
      instagramUserId: "ig-professional-42",
      username: "sample_signal",
      expiresIn: 5_184_000,
      expiresAt: expect.any(Number),
      tokenType: "bearer",
      scopes: [...INSTAGRAM_OAUTH_SCOPES],
    });
    expect(credentials).not.toHaveProperty("pages");
    expect(credentials).not.toHaveProperty("pageAccessToken");

    const shortBody = calls[0]?.init?.body as URLSearchParams;
    expect(shortBody.get("client_secret")).toBe("ig-secret");
    const longUrl = new URL(calls[1]?.url ?? "");
    expect(longUrl.searchParams.get("grant_type")).toBe("ig_exchange_token");
    expect(longUrl.searchParams.get("access_token")).toBe("ig-short");
    expect(longUrl.searchParams.get("client_secret")).toBe("ig-secret");
    expect(calls[1]?.init).toBeUndefined();
    expect(calls[2]?.init?.headers).toMatchObject({
      Authorization: "Bearer ig-long",
    });
    expect(new URL(calls[2]?.url ?? "").searchParams.get("fields")).toBe(
      "id,user_id,username",
    );
    expect(calls[2]?.url).not.toContain("ig-long");
  });

  it("adds Publishing beside a Comments row without changing Comments state", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const commentsExpiresAt = Date.now() + 21 * 24 * 60 * 60 * 1000;
    const existing = await connectionsStore.create({
      apiKeyId: "publishing-owner",
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        accessToken: "comments-compat-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        username: "musenexus.studio",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        useCase: "comments",
        commentsAccessToken: "comments-token-must-survive",
        commentsExpiresAt,
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
      },
    });
    const { fetchImpl } = commentsOAuthFetch({
      permissions: INSTAGRAM_OAUTH_SCOPES,
    });
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    const result = await provider.handleOAuthCallback({
      code: "publishing-upgrade",
      state: "state",
      apiKeyFingerprint: "publishing-owner",
      useCase: "publishing",
    });

    expect(result.connection?.id).not.toBe(existing.id);
    expect(await connectionsStore.list("publishing-owner")).toHaveLength(2);
    expect(await connectionsStore.getCredentials(existing.id)).toMatchObject({
      accessToken: "comments-compat-token",
      commentsAccessToken: "comments-token-must-survive",
      commentsExpiresAt,
      commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
    });
    expect(
      await connectionsStore.getCredentials(String(result.connection?.id)),
    ).toMatchObject({
      accessToken: "comments-long",
      scopes: [...INSTAGRAM_OAUTH_SCOPES],
      publishingGrantedViaOAuth: true,
      publishingGrantState: "active",
    });
  });
  it("fails closed instead of persisting a one-hour token when long-lived exchange fails", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("api.instagram.com/oauth/access_token")) {
          return json({ access_token: "ig-short", user_id: "ig-user-1" });
        }
        return json({ error: { message: "App Review required" } }, 400);
      }) as typeof fetch,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code",
        state: "state",
        apiKeyFingerprint: "fp-1",
      }),
    ).rejects.toThrow(/long-lived token exchange failed \(400\).*App Review/i);
    expect(await connectionsStore.list("fp-1")).toEqual([]);
  });

  it("rejects a delegated authorization for the wrong Instagram username before persisting credentials", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.instagram.com/oauth/access_token") {
          return json({
            access_token: "ig-short",
            user_id: "ig-app-user",
            permissions: INSTAGRAM_OAUTH_SCOPES,
          });
        }
        if (url.startsWith("https://graph.instagram.com/access_token?")) {
          return json({ access_token: "ig-long", expires_in: 5_184_000 });
        }
        if (url.startsWith("https://graph.instagram.com/v25.0/me?")) {
          return json({
            id: "ig-app-user",
            user_id: "ig-professional-user",
            username: "wrong.account",
          });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      }) as typeof fetch,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "delegated-code",
        state: "private-state",
        apiKeyFingerprint: "fp-1",
        useCase: "publishing",
        expectedAccountHandle: "expected.account",
      }),
    ).rejects.toThrow(
      /@wrong\.account does not match the invited account @expected\.account.*No connection was saved/i,
    );
    expect(await connectionsStore.list("fp-1")).toEqual([]);
  });

  it("accepts a delegated username match case-insensitively and assigns it to the initiating fingerprint", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.instagram.com/oauth/access_token") {
          return json({ access_token: "ig-short", user_id: "ig-app-user", permissions: INSTAGRAM_OAUTH_SCOPES });
        }
        if (url.startsWith("https://graph.instagram.com/access_token?")) {
          return json({ access_token: "ig-long", expires_in: 5_184_000 });
        }
        if (url.startsWith("https://graph.instagram.com/v25.0/me?")) {
          return json({ id: "ig-app-user", user_id: "ig-professional-user", username: "Expected.Account" });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      }) as typeof fetch,
    });

    const result = await provider.handleOAuthCallback({
      code: "delegated-code",
      state: "private-state",
      apiKeyFingerprint: "initiating-fingerprint",
      useCase: "publishing",
      expectedAccountHandle: "expected.account",
    });
    expect(result.connection).toMatchObject({
      apiKeyId: "initiating-fingerprint",
      provider: "instagram",
      handle: "Expected.Account",
    });
    expect(await connectionsStore.list("initiating-fingerprint")).toHaveLength(1);
  });

  it("rejects an app-scoped /me id when the Professional account user_id is absent", async () => {
    await expect(
      fetchInstagramUserInfo("ig-long", {
        fetchImpl: (async () =>
          json({ data: [{ id: "ig-app-scoped-only" }] })) as typeof fetch,
      }),
    ).rejects.toThrow(/no professional account id/i);
  });

  it("completes the opaque generic OAuth route and files the connection under the active API key", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://socialfanout.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.instagram.com/oauth/access_token") {
          return json({
            data: [
              {
                access_token: "short",
                user_id: "ig-route-app-user",
                permissions: INSTAGRAM_OAUTH_SCOPES.join(","),
              },
            ],
          });
        }
        if (url.startsWith("https://graph.instagram.com/access_token?")) {
          return json({ access_token: "long", expires_in: 5_184_000 });
        }
        if (url.startsWith("https://graph.instagram.com/v25.0/me?")) {
          return json({
            data: [
              {
                id: "ig-route-app-user",
                user_id: "ig-route-professional",
                username: "ig_route_review",
              },
            ],
          });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      }) as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [provider] });
    const app = createApp({
      apiKeys: ["route-test-key"],
      adapter: createRegistryAdapter(registry),
      connectionsStore,
      providerRegistry: registry,
      oauthStateSecret: "route-state-secret",
    });

    const start = await request(app)
      .get("/v1/connections/instagram/start?returnTo=/dashboard")
      .set("x-api-key", "route-test-key")
      .set("accept", "application/json")
      .expect(200);
    const authorizationUrl = new URL(start.body.authorizationUrl);
    const publicState = authorizationUrl.searchParams.get("state");
    expect(start.body.provider).toBe("instagram");
    expect(publicState).toMatch(/^sfoauth_[A-Za-z0-9_-]{43}$/);

    const callback = await request(app)
      .get("/v1/oauth/callback")
      .query({ code: "route-code", state: publicState })
      .set("accept", "application/json")
      .expect(200);

    expect(callback.body.connection).toMatchObject({
      provider: "instagram",
      handle: "ig_route_review",
    });
    expect(
      await connectionsStore.list(callback.body.connection.apiKeyId),
    ).toHaveLength(1);
  });

  it("publishes an image through graph.instagram.com without a Facebook Page", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith("/ig-user-7/media")) {
          return json({ id: "ig-container-1" });
        }
        if (url.includes("/ig-container-1?")) {
          return json({ status_code: "FINISHED" });
        }
        if (url.endsWith("/ig-user-7/media_publish")) {
          return json({ id: "ig-media-1" });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      },
    ) as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      fetchImpl,
      sleep: async () => undefined,
      resolveCredentials: async () => ({
        accessToken: "ig-long",
        userId: "ig-app-scoped-user-7",
        appScopedUserId: "ig-app-scoped-user-7",
        instagramUserId: "ig-user-7",
      }),
    });

    const result = await provider.publishPost({
      accountId: "ig-user-7",
      connectionId: "connection-7",
      platform: "instagram",
      text: "Review evidence only.",
      mediaUrls: ["https://socialfanout.com/og-image.jpg"],
    });

    expect(result).toEqual({
      ok: true,
      provider: "instagram",
      providerPostId: "ig-media-1",
      status: "published",
    });
    expect(calls.map((call) => call.url)).toEqual([
      "https://graph.instagram.com/v25.0/ig-user-7/media",
      "https://graph.instagram.com/v25.0/ig-container-1?fields=status_code%2Cstatus",
      "https://graph.instagram.com/v25.0/ig-user-7/media_publish",
    ]);
    expect(
      calls.some((call) => call.url.includes("ig-app-scoped-user-7")),
    ).toBe(false);
    const createBody = calls[0]?.init?.body as URLSearchParams;
    expect(createBody.get("image_url")).toBe(
      "https://socialfanout.com/og-image.jpg",
    );
    expect(createBody.get("caption")).toBe("Review evidence only.");
    expect(createBody.has("video_url")).toBe(false);
    for (const call of calls) {
      expect(call.init?.headers).toMatchObject({
        Authorization: "Bearer ig-long",
      });
      expect(call.url).not.toContain("ig-long");
    }
  });

  it("rejects a comments-only connection before any publish API call", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "comments-token",
        commentsAccessToken: "comments-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        useCase: "comments",
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "professional-user",
        connectionId: "comments-connection",
        platform: "instagram",
        text: "must stay local",
        mediaUrls: ["https://cdn.example.com/image.jpg"],
      }),
    ).rejects.toThrow(/comments-only.*connect Instagram for publishing/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed when credentials contain only app-scoped identity aliases", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "ig-long",
        id: "ig-app-scoped-id",
        user_id: "ig-app-scoped-user-id",
        appScopedUserId: "ig-app-scoped-user-id",
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "connection-app-scoped-only",
        connectionId: "connection-app-scoped-only",
        platform: "instagram",
        text: "Must not publish.",
        mediaUrls: ["https://socialfanout.com/og-image.jpg"],
      }),
    ).rejects.toThrow(/missing the Professional account id/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([2, 11, 20])("publishes %i mixed media URLs as one v25 carousel in request order", async (count) => {
    const calls: Array<{ url: string; body: string }> = [];
    const mediaUrls = Array.from({ length: count }, (_, index) =>
      `https://cdn.example.com/${index}.${index === 1 ? "mp4" : "jpg"}?version=1`,
    );
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? String(init.body) : "";
        calls.push({ url, body });
        if (url.endsWith("/ig-user-9/media")) {
          if (body.includes("media_type=CAROUSEL")) return json({ id: "ctr-parent" });
          const params = new URLSearchParams(body);
          const mediaUrl = params.get("image_url") ?? params.get("video_url") ?? "";
          return json({ id: `ctr-child-${mediaUrls.indexOf(mediaUrl)}` });
        }
        if (url.includes("/ctr-")) return json({ status_code: "FINISHED" });
        if (url.endsWith("/ig-user-9/media_publish")) return json({ id: "ig-carousel-1" });
        throw new Error(`unexpected Instagram fetch ${url}`);
      },
    ) as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      fetchImpl,
      sleep: async () => undefined,
      resolveCredentials: async () => ({
        accessToken: "ig-long",
        userId: "ig-app-scoped-user-9",
        appScopedUserId: "ig-app-scoped-user-9",
        instagramUserId: "ig-user-9",
      }),
    });
    const result = await provider.publishPost({
      accountId: "ig-user-9",
      connectionId: "connection-9",
      platform: "instagram",
      text: "Ordered carousel",
      mediaUrls,
    });

    expect(result).toEqual({
      ok: true,
      provider: "instagram",
      providerPostId: "ig-carousel-1",
      status: "published",
    });
    expect(calls.every(({ url }) => url.startsWith("https://graph.instagram.com/v25.0/"))).toBe(true);
    const creates = calls.filter((call) => call.url.endsWith("/ig-user-9/media"));
    expect(creates).toHaveLength(count + 1);
    const children = creates.slice(0, count).map((call) => new URLSearchParams(call.body));
    expect(children.every((p) => p.get("is_carousel_item") === "true")).toBe(true);
    expect(children.map((p) => p.get("image_url") ?? p.get("video_url"))).toEqual(mediaUrls);
    expect(children[1]?.get("media_type")).toBe("VIDEO");
    expect(children.every((p) => !p.has("caption"))).toBe(true);
    const parent = new URLSearchParams(creates[count]!.body);
    expect(parent.get("media_type")).toBe("CAROUSEL");
    const orderedChildIds = Array.from({ length: count }, (_, index) => `ctr-child-${index}`);
    expect(parent.get("children")).toBe(orderedChildIds.join(","));
    expect(parent.get("caption")).toBe("Ordered carousel");
    const publish = calls.filter((call) => call.url.endsWith("/media_publish"));
    expect(publish).toHaveLength(1);
    expect(new URLSearchParams(publish[0]!.body).get("creation_id")).toBe("ctr-parent");
    // Every child and the parent were confirmed FINISHED before publish.
    const statusChecks = calls.filter((call) => call.url.includes("/ctr-")).map((call) => call.url.split("?")[0]!.split("/").pop());
    expect(new Set(statusChecks.slice(0, count))).toEqual(new Set(orderedChildIds));
    expect(statusChecks[count]).toBe("ctr-parent");
  });

  it("bounds concurrent carousel creation and readiness to four requests", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let child = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? String(init.body) : "";
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.redirect).toBe("error");
      if (url.endsWith("/ig-user-9/media")) {
        if (body.includes("media_type=CAROUSEL")) return json({ id: "ctr-parent" });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        child += 1;
        return json({ id: `ctr-child-${child}` });
      }
      if (url.includes("/ctr-")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return json({ status_code: "FINISHED" });
      }
      if (url.endsWith("/ig-user-9/media_publish")) return json({ id: "ig-carousel-2" });
      throw new Error(`unexpected Instagram fetch ${url}`);
    }) as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      fetchImpl,
      sleep: async () => undefined,
      resolveCredentials: async () => ({
        accessToken: "ig-long",
        userId: "ig-app-scoped-user-9",
        appScopedUserId: "ig-app-scoped-user-9",
        instagramUserId: "ig-user-9",
      }),
    });
    await provider.publishPost({
      accountId: "ig-user-9",
      connectionId: "connection-9",
      platform: "instagram",
      text: "Twenty.",
      mediaUrls: Array.from({ length: 20 }, (_, index) => `https://cdn.example.com/${index}.jpg`),
    });
    expect(maxInFlight).toBe(4);
  });

  it.each(["lost response", "server error", "malformed success", "rate limit"])(
    "never repeats the final carousel mutation after %s",
    async (failure) => {
      let childCount = 0;
      let publishCount = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/media_publish")) {
          publishCount += 1;
          if (failure === "lost response") throw new TypeError("fetch failed");
          if (failure === "server error") return json({ error: { message: "Temporary error" } }, 503);
          if (failure === "rate limit") return json({ error: { message: "Too many requests" } }, 429);
          return json(null);
        }
        if (url.endsWith("/media")) {
          if (new URLSearchParams(String(init?.body)).get("media_type") === "CAROUSEL") return json({ id: "ctr-parent" });
          return json({ id: `ctr-child-${++childCount}` });
        }
        return json({ status_code: "FINISHED" });
      });
      const provider = createInstagramProvider({
        fetchImpl,
        resolveCredentials: async () => ({ accessToken: "synthetic", instagramUserId: "123" }),
      });
      const operation = publishWithRetry(() => provider.publishPost({
        accountId: "test", connectionId: "test", platform: "instagram",
        text: "Carousel", mediaUrls: ["https://cdn.example.com/1.jpg", "https://cdn.example.com/2.jpg"],
      }), { sleep: async () => undefined });
      if (failure === "rate limit") await expect(operation).rejects.toThrow(/rate-limited/);
      else await expect(operation).rejects.toBeInstanceOf(PublishOutcomeUnknown);
      expect(publishCount).toBe(1);
      expect(childCount).toBe(2);
    },
  );

  it("refuses carousel URLs on the reviewed publishing adapter", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createInstagramProvider({ fetchImpl });
    await expect(provider.publishStrictPost!({
      accountId: "test", connectionId: "test", platform: "instagram",
      text: "Reviewed", mediaUrls: ["https://cdn.example.com/1.jpg", "https://cdn.example.com/2.jpg"],
    }, { accessToken: "synthetic", instagramUserId: "123" })).rejects.toThrow(/exactly one media URL/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never sends the final mutation when the carousel readiness budget expires", async () => {
    const deadline = new AbortController();
    const normalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 120_000 ? deadline.signal : normalTimeout(ms),
    );
    try {
      const publish = vi.fn();
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/media_publish")) {
          publish();
          return json({ id: "post" });
        }
        if (url.endsWith("/media")) {
          return json({ id: new URLSearchParams(String(init?.body)).get("media_type") === "CAROUSEL" ? "parent" : "child" });
        }
        return json({ status_code: url.includes("/parent?") ? "IN_PROGRESS" : "FINISHED" });
      });
      const provider = createInstagramProvider({
        fetchImpl,
        sleep: async () => deadline.abort(new DOMException("deadline", "TimeoutError")),
        resolveCredentials: async () => ({ accessToken: "synthetic", instagramUserId: "123" }),
      });
      await expect(publishWithRetry(() => provider.publishPost({
        accountId: "test", connectionId: "test", platform: "instagram",
        text: "Carousel", mediaUrls: ["https://cdn.example.com/1.jpg", "https://cdn.example.com/2.jpg"],
      }))).rejects.toThrow(/preparation exceeded its processing limit before publication/);
      expect(publish).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(6);
    } finally {
      timeout.mockRestore();
    }
  });

  it("stops before publishing when a carousel item fails processing", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/ig-user-9/media")) return json({ id: "ctr-bad" });
      if (url.includes("/ctr-bad?")) return json({ status_code: "ERROR", status: "unsupported image" });
      throw new Error(`unexpected Instagram fetch ${url}`);
    }) as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      fetchImpl,
      sleep: async () => undefined,
      resolveCredentials: async () => ({
        accessToken: "ig-long",
        userId: "ig-app-scoped-user-9",
        appScopedUserId: "ig-app-scoped-user-9",
        instagramUserId: "ig-user-9",
      }),
    });
    await expect(
      provider.publishPost({
        accountId: "ig-user-9",
        connectionId: "connection-9",
        platform: "instagram",
        text: "Nope.",
        mediaUrls: ["https://cdn.example.com/a.png", "https://cdn.example.com/b.jpg"],
      }),
    ).rejects.toThrow(/container error before publish: unsupported image/);
    expect(calls.some((url) => url.endsWith("/media_publish"))).toBe(false);
  });

  it("publishes video as a Reel and waits for processing", async () => {
    const sleeps: number[] = [];
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let statusCalls = 0;
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith("/ig-user-8/media")) return json({ id: "ctr-reel" });
        if (url.includes("/ctr-reel?")) {
          statusCalls += 1;
          return json({
            status_code: statusCalls === 1 ? "IN_PROGRESS" : "FINISHED",
          });
        }
        if (url.endsWith("/ig-user-8/media_publish")) {
          return json({ id: "ig-reel-8" });
        }
        throw new Error(`unexpected Instagram fetch ${url}`);
      },
    ) as unknown as typeof fetch;
    const provider = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      apiVersion: "24.0",
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      videoReadyIntervalMs: 25,
      resolveCredentials: async () => ({
        accessToken: "ig-long",
        userId: "ig-user-8",
      }),
    });

    const result = await provider.publishPost({
      accountId: "ig-user-8",
      connectionId: "connection-8",
      platform: "instagram",
      text: "Standalone Reel",
      mediaUrls: ["https://cdn.example.com/review.mp4?download=1"],
    });

    expect(result.providerPostId).toBe("ig-reel-8");
    expect(calls[0]?.url).toBe(
      "https://graph.instagram.com/v24.0/ig-user-8/media",
    );
    const body = calls[0]?.init?.body as URLSearchParams;
    expect(body.get("media_type")).toBe("REELS");
    expect(body.get("video_url")).toBe(
      "https://cdn.example.com/review.mp4?download=1",
    );
    expect(body.get("share_to_feed")).toBe("true");
    expect(sleeps).toEqual([25]);
  });

  it("refreshes a stale long-lived token and persists the rotated credential", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram",
      handle: "ig-review",
      credentials: {
        accessToken: "ig-old",
        userId: "ig-user-9",
        expiresAt: Date.now() - 1,
        scopes: [...INSTAGRAM_OAUTH_SCOPES],
        useCase: "publishing",
      },
    });
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(url.origin + url.pathname).toBe(
          "https://graph.instagram.com/refresh_access_token",
        );
        expect(url.searchParams.get("grant_type")).toBe("ig_refresh_token");
        expect(url.searchParams.get("access_token")).toBe("ig-old");
        expect(init).toBeUndefined();
        return json({
          access_token: "ig-refreshed",
          expires_in: 5_184_000,
          token_type: "bearer",
        });
      },
    ) as unknown as typeof fetch;

    const resolved = await resolveInstagramAccessToken(
      (await connectionsStore.getCredentials(connection.id))!,
      connection.id,
      { connectionsStore, fetchImpl },
    );

    expect(resolved).toBe("ig-refreshed");
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      accessToken: "ig-refreshed",
      userId: "ig-user-9",
      expiresIn: 5_184_000,
      expiresAt: expect.any(Number),
      refreshedAt: expect.any(Number),
      publishingGrantedViaOAuth: true,
      publishingGrantState: "active",
    });
  });

  it("coalesces concurrent refreshes for one Instagram connection", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram",
      handle: "ig-review",
      credentials: verifiedPublishingCredentials({
        accessToken: "ig-old",
        expiresAt: Date.now() - 1,
      }),
    });
    const fetchImpl = vi.fn(async () =>
      json({
        access_token: "ig-refreshed-once",
        expires_in: 5_184_000,
        token_type: "bearer",
      }),
    ) as unknown as typeof fetch;
    const credentials = (await connectionsStore.getCredentials(connection.id))!;

    const [first, second, third] = await Promise.all([
      resolveInstagramAccessToken(credentials, connection.id, {
        connectionsStore,
        fetchImpl,
      }),
      resolveInstagramAccessToken(credentials, connection.id, {
        connectionsStore,
        fetchImpl,
      }),
      resolveInstagramAccessToken(credentials, connection.id, {
        connectionsStore,
        fetchImpl,
      }),
    ]);

    expect([first, second, third]).toEqual([
      "ig-refreshed-once",
      "ig-refreshed-once",
      "ig-refreshed-once",
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("marks only the Publishing row reconnect_required when refresh fails", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const commentsExpiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
    const commentsConnection = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram_comments",
      handle: "@ig-review · Comments",
      credentials: {
        accessToken: "comments-token-must-survive",
        commentsAccessToken: "comments-token-must-survive",
        commentsExpiresAt,
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        useCase: "comments",
        userId: "comments-app-user",
        appScopedUserId: "comments-app-user",
        instagramUserId: "ig-professional-user",
      },
    });
    const connection = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram",
      handle: "ig-review",
      credentials: verifiedPublishingCredentials({
        accessToken: "expired-publishing-token",
        expiresAt: Date.now() - 1,
      }),
    });
    const fetchImpl = vi.fn(async () =>
      json({ error: { message: "refresh rejected" } }, 401),
    ) as unknown as typeof fetch;

    await expect(
      resolveInstagramAccessToken(
        (await connectionsStore.getCredentials(connection.id))!,
        connection.id,
        { connectionsStore, fetchImpl },
      ),
    ).rejects.toThrow(/expired.*reconnect Instagram publishing/i);

    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      publishingGrantState: "reconnect_required",
    });
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).not.toHaveProperty("commentsAccessToken");
    expect(
      await connectionsStore.getCredentials(commentsConnection.id),
    ).toMatchObject({
      commentsAccessToken: "comments-token-must-survive",
      commentsExpiresAt,
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
    });
  });

  it("never uses an expired refreshed token when persistence is a no-op", async () => {
    const baseStore = createMemoryConnectionsStore();
    const connection = await baseStore.create({
      apiKeyId: "fp-1",
      provider: "instagram",
      handle: "ig-review",
      credentials: verifiedPublishingCredentials({
        accessToken: "expired-publishing-token",
        expiresAt: Date.now() - 1,
      }),
    });
    const connectionsStore = {
      ...baseStore,
      updateCredentials: async () => undefined,
    };
    const fetchImpl = vi.fn(async () =>
      json({
        access_token: "unpersisted-refreshed-token",
        expires_in: 5_184_000,
        token_type: "bearer",
      }),
    ) as unknown as typeof fetch;

    await expect(
      resolveInstagramAccessToken(
        (await connectionsStore.getCredentials(connection.id))!,
        connection.id,
        { connectionsStore, fetchImpl },
      ),
    ).rejects.toThrow(/expired.*could not be refreshed/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      accessToken: "expired-publishing-token",
      publishingGrantState: "active",
    });
  });

  it("uses a fresh comments token without calling the refresh endpoint", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram_comments",
      handle: "@review · Comments",
      credentials: {
        accessToken: "comments-fresh",
        commentsAccessToken: "comments-fresh",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        useCase: "comments",
      },
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const token = await resolveInstagramCommentsAccessToken(
      (await connectionsStore.getCredentials(connection.id))!,
      connection.id,
      { connectionsStore, fetchImpl },
    );

    expect(token).toBe("comments-fresh");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refreshes and persists only the stale comments token fields", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram_comments",
      handle: "review",
      credentials: {
        accessToken: "comments-stale",
        commentsAccessToken: "comments-stale",
        commentsExpiresAt: Date.now() - 1,
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        useCase: "comments",
      },
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/refresh_access_token");
      expect(url.searchParams.get("access_token")).toBe("comments-stale");
      return json({
        access_token: "comments-refreshed",
        expires_in: 5_184_000,
        token_type: "bearer",
      });
    }) as unknown as typeof fetch;

    const token = await resolveInstagramCommentsAccessToken(
      (await connectionsStore.getCredentials(connection.id))!,
      connection.id,
      { connectionsStore, fetchImpl },
    );

    expect(token).toBe("comments-refreshed");
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      accessToken: "comments-stale",
      commentsAccessToken: "comments-refreshed",
      commentsExpiresIn: 5_184_000,
      commentsExpiresAt: expect.any(Number),
      commentsTokenType: "bearer",
      commentsRefreshedAt: expect.any(Number),
    });
  });

  it("falls back only to a still-valid comments token when refresh fails", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const stillValid = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram_comments",
      handle: "valid",
      credentials: {
        accessToken: "comments-valid",
        commentsAccessToken: "comments-valid",
        commentsExpiresAt: Date.now() + 60_000,
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        useCase: "comments",
      },
    });
    const expired = await connectionsStore.create({
      apiKeyId: "fp-1",
      provider: "instagram_comments",
      handle: "expired",
      credentials: {
        accessToken: "comments-expired",
        commentsAccessToken: "comments-expired",
        commentsExpiresAt: Date.now() - 1,
        userId: "app-user-2",
        appScopedUserId: "app-user-2",
        instagramUserId: "professional-user-2",
        useCase: "comments",
      },
    });
    const fetchImpl = vi.fn(async () =>
      json({ error: { message: "temporary provider failure" } }, 503),
    ) as unknown as typeof fetch;

    await expect(
      resolveInstagramCommentsAccessToken(
        (await connectionsStore.getCredentials(stillValid.id))!,
        stillValid.id,
        { connectionsStore, fetchImpl },
      ),
    ).resolves.toBe("comments-valid");
    await expect(
      resolveInstagramCommentsAccessToken(
        (await connectionsStore.getCredentials(expired.id))!,
        expired.id,
        { connectionsStore, fetchImpl },
      ),
    ).rejects.toThrow(/token expired.*reconnect Instagram Comments/i);
  });

  it("prefers standalone Instagram when configured and preserves Meta as fallback", () => {
    const meta = createMetaProvider({
      appId: "meta-app",
      appSecret: "meta-secret",
      redirectUri: "https://api.example.com/meta/callback",
    });
    const standalone = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-secret",
      redirectUri: "https://api.example.com/instagram/callback",
    });
    const preferred = createProviderRegistry({
      providers: [meta, standalone],
      platformDefaults: { instagram: "instagram" },
    });
    expect(preferred.resolve("instagram")?.descriptor.id).toBe("instagram");

    const legacyFallback = createProviderRegistry({
      providers: [
        meta,
        createInstagramProvider({
          appId: "ig-app",
          appSecret: "ig-secret",
          // Missing redirect URI deliberately leaves standalone unconfigured.
        }),
      ],
      platformDefaults: { instagram: "instagram" },
    });
    expect(legacyFallback.resolve("instagram")?.descriptor.id).toBe("meta");
  });
});

describe("Instagram standalone environment", () => {
  it("loads independent Instagram settings and never borrows Meta app credentials", () => {
    const env = loadEnv({
      PORT: "3000",
      PUBLIC_BASE_URL: "https://socialfanout.com",
      META_APP_ID: "meta-app",
      META_APP_SECRET: "meta-secret",
      INSTAGRAM_APP_ID: "ig-app",
      INSTAGRAM_APP_SECRET: "ig-secret",
      INSTAGRAM_REDIRECT_URI: "https://socialfanout.com/v1/oauth/callback",
      INSTAGRAM_SCOPES:
        "instagram_business_basic instagram_business_content_publish",
      INSTAGRAM_API_VERSION: "v24.0",
      INSTAGRAM_COMMENTS_APP_ID: "ig-comments-app",
      INSTAGRAM_COMMENTS_APP_SECRET: "ig-comments-secret",
      INSTAGRAM_COMMENTS_REDIRECT_URI:
        "https://socialfanout.com/v1/connections/instagram_comments/callback",
      INSTAGRAM_COMMENTS_API_VERSION: "v25.0",
      INSTAGRAM_COMMENTS_WEBHOOK_VERIFY_TOKEN: "ig-comments-verify-token",
    } as NodeJS.ProcessEnv);

    expect(env).toMatchObject({
      instagramAppId: "ig-app",
      instagramAppSecret: "ig-secret",
      instagramRedirectUri: "https://socialfanout.com/v1/oauth/callback",
      instagramOAuthScopes: [...INSTAGRAM_OAUTH_SCOPES],
      instagramApiVersion: "v24.0",
      instagramCommentsAppId: "ig-comments-app",
      instagramCommentsAppSecret: "ig-comments-secret",
      instagramCommentsRedirectUri:
        "https://socialfanout.com/v1/connections/instagram_comments/callback",
      instagramCommentsApiVersion: "v25.0",
      instagramCommentsWebhookVerifyToken: "ig-comments-verify-token",
    });

    const metaOnly = loadEnv({
      PORT: "3000",
      PUBLIC_BASE_URL: "https://socialfanout.com",
      META_APP_ID: "meta-app",
      META_APP_SECRET: "meta-secret",
    } as NodeJS.ProcessEnv);
    expect(metaOnly.instagramAppId).toBeUndefined();
    expect(metaOnly.instagramAppSecret).toBeUndefined();
    expect(metaOnly.instagramRedirectUri).toBe(metaOnly.oauthRedirectUri);
    expect(metaOnly.instagramOAuthScopes).toEqual([...INSTAGRAM_OAUTH_SCOPES]);
    expect(metaOnly.instagramApiVersion).toBe("v25.0");
    expect(metaOnly.instagramCommentsAppId).toBeUndefined();
    expect(metaOnly.instagramCommentsAppSecret).toBeUndefined();
    expect(metaOnly.instagramCommentsRedirectUri).toBe(
      "https://socialfanout.com/v1/connections/instagram_comments/callback",
    );
  });
});
