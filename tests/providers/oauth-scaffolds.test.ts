import { describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../../src/lib/connections-store.js";
import {
  createDiscordProvider,
  createLinkedInProvider,
  createPinterestProvider,
  createRedditProvider,
  createThreadsProvider,
  createTikTokProvider,
} from "../../src/providers/index.js";

describe("native OAuth provider scaffolds", () => {
  it("marks TikTok configured only when OAuth env is present and builds an auth URL", async () => {
    expect(createTikTokProvider().descriptor).toMatchObject({
      id: "tiktok",
      configured: false,
    });

    const provider = createTikTokProvider({
      clientKey: "tt-key",
      clientSecret: "tt-secret",
      redirectUri: "https://api.example.com/v1/connections/tiktok/callback",
    });
    const started = await provider.startOAuth({
      apiKeyFingerprint: "fp",
      returnTo: "/dashboard",
    });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor.configured).toBe(true);
    expect(url.hostname).toBe("www.tiktok.com");
    expect(url.searchParams.get("client_key")).toBe("tt-key");
    expect(url.searchParams.get("scope")).toContain("video.publish");
    expect(url.searchParams.get("scope")).toContain("video.upload");
    expect(url.searchParams.get("disable_auto_auth")).toBe("1");
    expect(started.state).toBeTruthy();
  });

  it("marks LinkedIn configured only when OAuth env is present and builds an auth URL", async () => {
    expect(createLinkedInProvider().descriptor).toMatchObject({
      id: "linkedin",
      configured: false,
    });

    const provider = createLinkedInProvider({
      clientId: "li-client",
      clientSecret: "li-secret",
      redirectUri: "https://api.example.com/v1/connections/linkedin/callback",
    });
    const started = await provider.startOAuth({ apiKeyFingerprint: "fp" });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor.configured).toBe(true);
    expect(url.hostname).toBe("www.linkedin.com");
    expect(url.searchParams.get("client_id")).toBe("li-client");
    expect(url.searchParams.get("scope")).toContain("w_member_social");
  });

  it("adds LinkedIn company Page scopes when configured", async () => {
    const provider = createLinkedInProvider({
      id: "linkedin-pages",
      name: "LinkedIn Pages",
      clientId: "li-client",
      clientSecret: "li-secret",
      redirectUri: "https://api.example.com/v1/connections/linkedin/callback",
      scopes: ["r_organization_admin", "w_organization_social"],
    });
    const started = await provider.startOAuth({ apiKeyFingerprint: "fp" });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor.id).toBe("linkedin-pages");
    expect(url.searchParams.get("scope")).toBe(
      "r_organization_admin w_organization_social",
    );
  });

  it("marks Pinterest configured only when OAuth env is present and builds an auth URL", async () => {
    expect(createPinterestProvider().descriptor).toMatchObject({
      id: "pinterest",
      configured: false,
    });

    const provider = createPinterestProvider({
      appId: "pin-app",
      appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/connections/pinterest/callback",
    });
    const started = await provider.startOAuth({ apiKeyFingerprint: "fp" });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor.configured).toBe(true);
    expect(url.hostname).toBe("www.pinterest.com");
    expect(url.searchParams.get("client_id")).toBe("pin-app");
    expect(url.searchParams.get("scope")).toBe(
      "boards:read,boards:write,pins:read,pins:write",
    );
    expect(url.searchParams.get("scope")).not.toContain("user_accounts:read");
  });

  it("marks Reddit configured only when OAuth env is present and builds an auth URL", async () => {
    expect(createRedditProvider().descriptor).toMatchObject({
      id: "reddit",
      configured: false,
    });

    const provider = createRedditProvider({
      clientId: "reddit-client",
      clientSecret: "reddit-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
    });
    const started = await provider.startOAuth({ apiKeyFingerprint: "fp" });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor.configured).toBe(true);
    expect(url.hostname).toBe("www.reddit.com");
    expect(url.searchParams.get("client_id")).toBe("reddit-client");
    expect(url.searchParams.get("duration")).toBe("permanent");
    expect(url.searchParams.get("scope")).toContain("submit");
  });

  it("builds a Discord incoming-webhook OAuth URL when app env is present", async () => {
    const provider = createDiscordProvider({
      clientId: "discord-client",
      clientSecret: "discord-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
    });
    const started = await provider.startOAuth({ apiKeyFingerprint: "fp" });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor.configured).toBe(true);
    expect(url.hostname).toBe("discord.com");
    expect(url.searchParams.get("client_id")).toBe("discord-client");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toContain("webhook.incoming");
    expect(url.searchParams.get("scope")).toContain("identify");
    expect(started.state).toBeTruthy();
  });

  it("exchanges TikTok callback codes and stores credentials", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createTikTokProvider({
      clientKey: "tt-key",
      clientSecret: "tt-secret",
      redirectUri: "https://api.example.com/v1/connections/tiktok/callback",
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("oauth/token")) {
          return Response.json({
            access_token: "tt-access",
            refresh_token: "tt-refresh",
            expires_in: 3600,
            open_id: "open-1",
            scope: "user.info.basic,video.publish,video.upload",
            token_type: "Bearer",
          });
        }
        return Response.json({
          data: {
            user: { open_id: "open-1", display_name: "TikTok Human" },
          },
        });
      },
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(result.connection).toMatchObject({
      provider: "tiktok",
      handle: "TikTok Human",
    });
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(stored).toMatchObject({
      accessToken: "tt-access",
      refreshToken: "tt-refresh",
    });
    expect(result.token).not.toHaveProperty("access_token");
  });

  it("exchanges LinkedIn callback codes and stores credentials", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    let memberName = "LinkedIn Human";
    let accessToken = "li-access";
    const provider = createLinkedInProvider({
      clientId: "li-client",
      clientSecret: "li-secret",
      redirectUri: "https://api.example.com/v1/connections/linkedin/callback",
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("accessToken")) {
          return Response.json({
            access_token: accessToken,
            expires_in: 3600,
            scope: "openid profile w_member_social",
            token_type: "Bearer",
          });
        }
        return Response.json({
          sub: "li-sub",
          name: memberName,
          email: "human@example.com",
        });
      },
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(result.connection).toMatchObject({
      provider: "linkedin",
      handle: "LinkedIn Human",
    });
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(stored).toMatchObject({ accessToken: "li-access" });
    expect(result.token).not.toHaveProperty("access_token");

    memberName = "LinkedIn Human Renamed";
    accessToken = "li-access-rotated";
    const reconnected = await provider.handleOAuthCallback({
      code: "code-2",
      state: "state",
      apiKeyFingerprint: "fp",
    });
    expect(reconnected.connection?.id).toBe(result.connection?.id);
    expect(await connectionsStore.list("fp")).toHaveLength(1);
    expect(
      await connectionsStore.getCredentials(String(result.connection?.id)),
    ).toMatchObject({
      accessToken: "li-access-rotated",
      memberId: "li-sub",
      user: { name: "LinkedIn Human Renamed" },
    });
  });

  it("creates LinkedIn Page connections when organization scopes are granted", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    let organizationName = "Social Fanout Company";
    let accessToken = "li-access";
    const provider = createLinkedInProvider({
      clientId: "li-client",
      clientSecret: "li-secret",
      redirectUri: "https://api.example.com/v1/connections/linkedin/callback",
      scopes: [
        "openid",
        "profile",
        "w_member_social",
        "r_organization_admin",
        "w_organization_social",
      ],
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("accessToken")) {
          return Response.json({
            access_token: accessToken,
            expires_in: 3600,
            scope:
              "openid profile w_member_social r_organization_admin w_organization_social",
            token_type: "Bearer",
          });
        }
        if (url.includes("userinfo")) {
          return Response.json({
            sub: "li-sub",
            name: "LinkedIn Human",
            email: "human@example.com",
          });
        }
        if (url.includes("organizationAcls")) {
          return Response.json({
            elements: [
              {
                role: "ADMINISTRATOR",
                state: "APPROVED",
                organizationTarget: "urn:li:organization:12345",
              },
            ],
          });
        }
        if (url.includes("organizations?ids")) {
          return Response.json({
            results: {
              "12345": {
                id: 12345,
                localizedName: organizationName,
                vanityName: "postfizz-company",
              },
            },
          });
        }
        throw new Error(`unexpected LinkedIn fetch ${url}`);
      },
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(result.connection).toMatchObject({
      provider: "linkedin",
      handle: "LinkedIn Human",
    });
    expect(result.connections).toHaveLength(2);
    expect(result.connections?.[1]).toMatchObject({
      provider: "linkedin",
      handle: "Social Fanout Company (LinkedIn Page 12345)",
    });
    const pageConnectionId = String(result.connections?.[1]?.id);
    const stored = await connectionsStore.getCredentials(pageConnectionId);
    expect(stored).toMatchObject({
      accountType: "organization",
      organizationId: "12345",
      organizationUrn: "urn:li:organization:12345",
      organizationRole: "ADMINISTRATOR",
    });

    organizationName = "Social Fanout Company Renamed";
    accessToken = "li-access-rotated";
    const reconnected = await provider.handleOAuthCallback({
      code: "code-2",
      state: "state",
      apiKeyFingerprint: "fp",
    });
    expect(reconnected.connection?.id).toBe(result.connection?.id);
    expect(reconnected.connections?.[1]?.id).toBe(pageConnectionId);
    expect(await connectionsStore.list("fp")).toHaveLength(2);
    expect(await connectionsStore.getCredentials(pageConnectionId)).toMatchObject(
      {
        accessToken: "li-access-rotated",
        organizationId: "12345",
        organization: { name: "Social Fanout Company Renamed" },
      },
    );
  });

  it("supports a LinkedIn Pages-only app without OpenID scopes", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const urls: string[] = [];
    const provider = createLinkedInProvider({
      id: "linkedin-pages",
      name: "LinkedIn Pages",
      clientId: "li-pages-client",
      clientSecret: "li-pages-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      scopes: ["r_organization_admin", "w_organization_social"],
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("accessToken")) {
          return Response.json({
            access_token: "li-pages-access",
            expires_in: 3600,
            scope: "r_organization_admin w_organization_social",
            token_type: "Bearer",
          });
        }
        if (url.includes("organizationAcls")) {
          return Response.json({
            elements: [
              {
                role: "CONTENT_ADMIN",
                state: "APPROVED",
                organizationTarget: "urn:li:organization:56789",
              },
            ],
          });
        }
        if (url.includes("organizations?ids")) {
          return Response.json({
            results: {
              "56789": {
                id: 56789,
                localizedName: "Sample Studio",
              },
            },
          });
        }
        throw new Error(`unexpected LinkedIn fetch ${url}`);
      },
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(urls.some((url) => url.includes("userinfo"))).toBe(false);
    expect(result.provider).toBe("linkedin-pages");
    expect(result.connection).toMatchObject({
      provider: "linkedin-pages",
      handle: "Sample Studio (LinkedIn Page 56789)",
    });
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(stored).toMatchObject({
      accountType: "organization",
      organizationId: "56789",
      organizationRole: "CONTENT_ADMIN",
    });
  });

  it("fails loudly when a LinkedIn member sign-in grants no posting scope", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createLinkedInProvider({
      clientId: "li-client",
      clientSecret: "li-secret",
      redirectUri: "https://api.example.com/v1/connections/linkedin/callback",
      scopes: ["openid", "profile", "w_member_social"],
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("accessToken")) {
          // LinkedIn granted only sign-in scopes — no w_member_social.
          return Response.json({
            access_token: "li-access",
            expires_in: 3600,
            scope: "openid profile",
            token_type: "Bearer",
          });
        }
        return Response.json({
          sub: "li-sub",
          name: "LinkedIn Human",
          email: "human@example.com",
        });
      },
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code-1",
        state: "state",
        apiKeyFingerprint: "fp",
      }),
    ).rejects.toThrow(/no postable account was connected.*w_member_social/is);
    // Nothing should have been persisted for a connectionless authorization.
    expect(await connectionsStore.list("fp")).toHaveLength(0);
  });

  it("fails loudly when a LinkedIn Pages login administers no Page", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createLinkedInProvider({
      id: "linkedin-pages",
      name: "LinkedIn Pages",
      clientId: "li-pages-client",
      clientSecret: "li-pages-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      scopes: ["r_organization_admin", "w_organization_social"],
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("accessToken")) {
          return Response.json({
            access_token: "li-pages-access",
            expires_in: 3600,
            scope: "r_organization_admin w_organization_social",
            token_type: "Bearer",
          });
        }
        if (url.includes("organizationAcls")) {
          // Member administers no Page → no postable connection.
          return Response.json({ elements: [] });
        }
        throw new Error(`unexpected LinkedIn fetch ${url}`);
      },
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code-1",
        state: "state",
        apiKeyFingerprint: "fp",
      }),
    ).rejects.toThrow(/no postable account was connected.*Company Page/is);
    expect(await connectionsStore.list("fp")).toHaveLength(0);
  });

  it("does not request or persist Pinterest profile data", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const urls: string[] = [];
    const tokenRequestBodies: string[] = [];
    const provider = createPinterestProvider({
      appId: "pin-app",
      appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/connections/pinterest/callback",
      apiBaseUrl: "https://api-sandbox.pinterest.com",
      connectionsStore,
      fetchImpl: async (input, init) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("oauth/token")) {
          tokenRequestBodies.push(String(init?.body));
          return Response.json({
            access_token: "pin-access",
            refresh_token: "pin-refresh",
            expires_in: 3600,
            scope: "pins:write",
            token_type: "bearer",
          });
        }
        throw new Error(`unexpected Pinterest fetch ${url}`);
      },
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(result.connection).toMatchObject({
      provider: "pinterest",
    });
    expect(result.connection?.handle).toMatch(/^Pinterest account [a-f0-9]{12}$/);
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(stored).toMatchObject({
      accessToken: "pin-access",
      refreshToken: "pin-refresh",
      refreshedAt: expect.any(Number),
    });
    expect(stored).not.toHaveProperty("user");
    expect(stored).not.toHaveProperty("scope");
    expect(stored).not.toHaveProperty("expiresIn");
    expect(stored).not.toHaveProperty("expiresAt");
    expect(stored).not.toHaveProperty("refreshTokenExpiresIn");
    expect(stored).not.toHaveProperty("refreshTokenExpiresAt");
    expect(result).not.toHaveProperty("user");
    expect(urls).toEqual([
      "https://api-sandbox.pinterest.com/v5/oauth/token",
    ]);
    const tokenBody = new URLSearchParams(tokenRequestBodies[0]);
    expect(tokenBody.get("grant_type")).toBe("authorization_code");
    expect(tokenBody.get("continuous_refresh")).toBe("true");
    expect(result).not.toHaveProperty("token");
  });

  it("keeps multiple Pinterest grants distinct without storing profile data", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createPinterestProvider({
      appId: "pin-app",
      appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: async () =>
        Response.json({
          access_token: "pin-access",
          refresh_token: "pin-refresh",
          expires_in: 3600,
          scope: "boards:read,boards:write,pins:read,pins:write",
          token_type: "bearer",
        }),
    });
    const state = (nonce: string) =>
      `${Buffer.from(JSON.stringify({ nonce }), "utf8").toString("base64url")}.signed`;

    await provider.handleOAuthCallback({
      code: "code-1",
      state: state("acct0001"),
      apiKeyFingerprint: "fp",
    });
    await provider.handleOAuthCallback({
      code: "code-2",
      state: state("acct0002"),
      apiKeyFingerprint: "fp",
    });

    const connections = await connectionsStore.list("fp");
    expect(connections).toHaveLength(2);
    expect(connections.map((connection) => connection.handle).sort()).toEqual([
      "Pinterest account acct0001",
      "Pinterest account acct0002",
    ]);
    expect(new Set(connections.map((connection) => connection.id)).size).toBe(2);
  });

  it("reconnects only the exact owned Pinterest row without deletion or duplicate grants", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const existing = await connectionsStore.create({
      apiKeyId: "fp", provider: "pinterest", handle: "Pinterest account existing",
      brandLabel: "Launch board", credentials: {
        accessToken: "sandbox-access", refreshToken: "sandbox-refresh",
      },
    });
    const untouched = await connectionsStore.create({
      apiKeyId: "fp", provider: "pinterest", handle: "Pinterest account other",
      credentials: { accessToken: "other-access" },
    });
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({
      access_token: "production-access",
      // Omitted refresh access must clear the obsolete Sandbox token.
    }));
    const provider = createPinterestProvider({
      appId: "pin-app", appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore, fetchImpl,
    });
    const result = await provider.handleOAuthCallback({
      code: "production-code", state: "new-state", apiKeyFingerprint: "fp",
      replaceConnectionId: existing.id,
    });
    expect(result.connection).toMatchObject({
      id: existing.id, handle: existing.handle, brandLabel: "Launch board",
    });
    expect(await connectionsStore.list("fp")).toHaveLength(2);
    expect(await connectionsStore.getCredentials(existing.id)).toEqual({
      accessToken: "production-access", refreshedAt: expect.any(Number),
    });
    expect(await connectionsStore.getCredentials(untouched.id))
      .toEqual({ accessToken: "other-access" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[0]))
      .toBe("https://api.pinterest.com/v5/oauth/token");
    expect(result).not.toHaveProperty("token");
  });

  it("denies a missing, foreign, wrong-provider, or unsupported Pinterest reconnect before token exchange", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const foreign = await connectionsStore.create({ apiKeyId: "other", provider: "pinterest",
      handle: "foreign", credentials: {} });
    const wrongProvider = await connectionsStore.create({ apiKeyId: "fp", provider: "threads",
      handle: "wrong-provider", credentials: {} });
    const owned = await connectionsStore.create({ apiKeyId: "fp", provider: "pinterest",
      handle: "owned", credentials: {} });
    const fetchImpl = vi.fn();
    const options = { appId: "pin-app", appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback", connectionsStore,
      fetchImpl: fetchImpl as unknown as typeof fetch };
    for (const replaceConnectionId of ["missing", foreign.id, wrongProvider.id]) {
      await expect(createPinterestProvider(options).handleOAuthCallback({
        code: "code", state: "state", apiKeyFingerprint: "fp", replaceConnectionId,
      })).rejects.toThrow("Pinterest reconnect target was not found");
    }
    await expect(createPinterestProvider({ ...options,
      connectionsStore: { ...connectionsStore, replaceCredentialsForOAuth: undefined },
    }).handleOAuthCallback({ code: "code", state: "state", apiKeyFingerprint: "fp",
      replaceConnectionId: owned.id,
    })).rejects.toThrow("Pinterest reconnect is not configured");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed if the Pinterest row is rehomed during token exchange", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const existing = await connectionsStore.create({ apiKeyId: "fp", provider: "pinterest",
      handle: "existing", credentials: { accessToken: "old-access" } });
    const provider = createPinterestProvider({ appId: "pin-app", appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback", connectionsStore,
      fetchImpl: async () => {
        await connectionsStore.claim(existing.id, "other", ["fp"]);
        return Response.json({ access_token: "new-access", refresh_token: "new-refresh" });
      },
    });
    await expect(provider.handleOAuthCallback({ code: "code", state: "state",
      apiKeyFingerprint: "fp", replaceConnectionId: existing.id,
    })).rejects.toThrow("Pinterest reconnect target changed");
    expect(await connectionsStore.list("fp")).toHaveLength(0);
    expect(await connectionsStore.list("other")).toHaveLength(1);
    expect(await connectionsStore.getCredentials(existing.id))
      .toEqual({ accessToken: "old-access" });
  });

  it("exchanges Threads callback codes and fetches the profile through me", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const urls: string[] = [];
    const provider = createThreadsProvider({
      appId: "threads-app",
      appSecret: "threads-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("th_exchange_token")) {
          return Response.json({
            access_token: "threads-longlived",
            token_type: "bearer",
            expires_in: 5183944, // ~60 days
          });
        }
        if (url.includes("oauth/access_token")) {
          return Response.json({
            access_token: "threads-access",
            user_id: "threads-user-1",
            expires_in: 3600,
            token_type: "bearer",
          });
        }
        if (url.includes("graph.threads.net/v1.0/me")) {
          return Response.json({
            id: "threads-user-1",
            username: "threads-human",
            name: "Threads Human",
          });
        }
        throw new Error(`unexpected Threads fetch ${url}`);
      },
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(urls.some((url) => url.includes("/v1.0/me"))).toBe(true);
    expect(result.connection).toMatchObject({
      provider: "threads",
      handle: "threads-human",
    });
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    // The short-lived token is upgraded to the long-lived one, and an absolute
    // expiresAt is stamped so the publish-path refresh can keep it alive (the
    // bug that left Threads tokens dying with "Session has expired").
    expect(stored).toMatchObject({
      accessToken: "threads-longlived",
      userId: "threads-user-1",
    });
    expect((stored as Record<string, unknown>).expiresAt).toEqual(
      expect.any(Number),
    );
    expect(urls.some((url) => url.includes("th_exchange_token"))).toBe(true);
    expect(result.token).not.toHaveProperty("access_token");
  });

  it("stores the exact Threads profile id when the token user_id is a rounded JSON number", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createThreadsProvider({
      appId: "threads-app",
      appSecret: "threads-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("th_exchange_token")) {
          return Response.json({ access_token: "threads-longlived", token_type: "bearer", expires_in: 5183944 });
        }
        if (url.includes("oauth/access_token")) {
          // Raw JSON number above 2^53, exactly as Threads sends it.
          return new Response('{"access_token":"threads-access","user_id":36000000000000526,"expires_in":3600}', {
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("graph.threads.net/v1.0/me")) {
          return Response.json({ id: "36000000000000526", username: "threads-human" });
        }
        throw new Error(`unexpected Threads fetch ${url}`);
      },
    });

    const result = await provider.handleOAuthCallback({ code: "code-1", state: "state", apiKeyFingerprint: "fp" });

    const stored = await connectionsStore.getCredentials(String(result.connection?.id));
    expect(stored).toMatchObject({ userId: "36000000000000526" });
  });

  it("exchanges Discord webhook callback codes and stores the returned webhook", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const provider = createDiscordProvider({
      clientId: "discord-client",
      clientSecret: "discord-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("oauth2/token")) {
          return Response.json({
            access_token: "discord-access",
            refresh_token: "discord-refresh",
            expires_in: 604800,
            scope: "identify webhook.incoming",
            token_type: "Bearer",
            webhook: {
              id: "webhook-1",
              token: "webhook-token",
              url: "https://discord.com/api/webhooks/webhook-1/webhook-token",
              channel_id: "channel-1",
              guild_id: "guild-1",
              name: "Social Fanout",
            },
          });
        }
        if (url.includes("users/@me")) {
          return Response.json({
            id: "user-1",
            username: "discord-human",
            global_name: "Discord Human",
          });
        }
        throw new Error(`unexpected Discord fetch ${url}`);
      },
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(result.connection).toMatchObject({
      provider: "discord",
      handle: "Social Fanout",
    });
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(stored).toMatchObject({
      webhookUrl: "https://discord.com/api/webhooks/webhook-1/webhook-token",
      webhookId: "webhook-1",
      webhookToken: "webhook-token",
      accessToken: "discord-access",
      refreshToken: "discord-refresh",
    });
    expect(result.token).not.toHaveProperty("access_token");
  });
});
