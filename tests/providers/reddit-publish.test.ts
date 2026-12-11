import { describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../../src/lib/connections-store.js";
import { createRedditProvider } from "../../src/providers/reddit.js";

function makeFetch(
  responses: Array<{
    ok: boolean;
    status: number;
    body: unknown;
  }>,
): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const response = responses[i++];
    if (!response) throw new Error("unexpected fetch call");
    return {
      ok: response.ok,
      status: response.status,
      text: async () =>
        typeof response.body === "string"
          ? response.body
          : JSON.stringify(response.body),
      json: async () => response.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("Reddit native publish", () => {
  it("submits a text post to a subreddit", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: { json: { errors: [], data: { name: "t3_abc123" } } },
      },
    ]);
    const provider = createRedditProvider({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "reddit-token" }),
    });

    const result = await provider.publishPost({
      accountId: "conn-1",
      connectionId: "conn-1",
      platform: "reddit",
      pageId: "r/postfizz",
      text: "Launch note\nPosted through Social Fanout.",
      mediaUrls: [],
    });

    expect(result).toEqual({
      ok: true,
      provider: "reddit",
      providerPostId: "t3_abc123",
      status: "published",
    });
    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0] as [string, RequestInit];
    expect(call[0]).toBe("https://oauth.reddit.com/api/submit");
    expect((call[1].headers as Record<string, string>).Authorization).toBe(
      "Bearer reddit-token",
    );
    const body = call[1].body as URLSearchParams;
    expect(body.get("kind")).toBe("self");
    expect(body.get("sr")).toBe("postfizz");
    expect(body.get("title")).toBe("Launch note");
    expect(body.get("text")).toBe("Posted through Social Fanout.");
  });

  it("submits a link post when mediaUrls contains a URL", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: { json: { errors: [], data: { id: "def456" } } },
      },
    ]);
    const provider = createRedditProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "reddit-token" }),
    });

    await provider.publishPost({
      accountId: "conn-1",
      connectionId: "conn-1",
      platform: "reddit",
      pageId: "u/postfizz",
      text: "New image drop",
      mediaUrls: ["https://example.com/image.jpg"],
    });

    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0] as [string, RequestInit];
    const body = call[1].body as URLSearchParams;
    expect(body.get("kind")).toBe("link");
    expect(body.get("sr")).toBe("u_postfizz");
    expect(body.get("url")).toBe("https://example.com/image.jpg");
  });

  it("refreshes with the stored refresh token before publishing", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: { access_token: "fresh-token", token_type: "bearer" },
      },
      {
        ok: true,
        status: 200,
        body: { json: { errors: [], data: { name: "t3_fresh" } } },
      },
    ]);
    const provider = createRedditProvider({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ refreshToken: "refresh-token" }),
    });

    await provider.publishPost({
      accountId: "conn-1",
      connectionId: "conn-1",
      platform: "reddit",
      pageId: "postfizz",
      text: "Fresh token post",
      mediaUrls: [],
    });

    const calls = (fetchImpl as unknown as { mock: { calls: unknown[][] } })
      .mock.calls as Array<[string, RequestInit]>;
    expect(calls[0][0]).toBe("https://www.reddit.com/api/v1/access_token");
    expect((calls[0][1].body as URLSearchParams).get("grant_type")).toBe(
      "refresh_token",
    );
    expect((calls[1][1].headers as Record<string, string>).Authorization).toBe(
      "Bearer fresh-token",
    );
  });

  it("persists the refreshed (and rotated) token back to the connections store", async () => {
    const store = createMemoryConnectionsStore();
    const conn = await store.create({
      apiKeyId: "key1",
      provider: "reddit",
      handle: "me",
      credentials: { accessToken: "stale", refreshToken: "refresh-token" },
    });
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          access_token: "fresh-token",
          refresh_token: "rotated-token",
          expires_in: 3600,
          token_type: "bearer",
        },
      },
      {
        ok: true,
        status: 200,
        body: { json: { errors: [], data: { name: "t3_fresh" } } },
      },
    ]);
    const provider = createRedditProvider({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
    });

    await provider.publishPost({
      accountId: conn.id,
      connectionId: conn.id,
      platform: "reddit",
      pageId: "postfizz",
      text: "persisted post",
      mediaUrls: [],
    });

    const creds = await store.getCredentials(conn.id);
    expect(creds?.accessToken).toBe("fresh-token");
    expect(creds?.refreshToken).toBe("rotated-token");
    expect(typeof creds?.expiresAt).toBe("number");
  });

  it("surfaces Reddit API form errors", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          json: {
            errors: [
              ["SUBREDDIT_NOEXIST", "that subreddit does not exist", "sr"],
            ],
            data: {},
          },
        },
      },
    ]);
    const provider = createRedditProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "reddit-token" }),
    });

    await expect(
      provider.publishPost({
        accountId: "conn-1",
        connectionId: "conn-1",
        platform: "reddit",
        pageId: "postfizz",
        text: "Hello",
        mediaUrls: [],
      }),
    ).rejects.toThrow(/SUBREDDIT_NOEXIST/);
  });

  it("surfaces Reddit token exchange error details", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 403,
        body: { error: "forbidden", message: "client blocked" },
      },
    ]);
    const provider = createRedditProvider({
      clientId: "reddit-client",
      clientSecret: "reddit-secret",
      redirectUri: "https://example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code-1",
        state: "state",
        apiKeyFingerprint: "fp",
      }),
    ).rejects.toThrow(/client blocked/);
  });

  it("surfaces non-JSON Reddit token exchange errors", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 403,
        body: "<html>forbidden by reddit</html>",
      },
    ]);
    const provider = createRedditProvider({
      clientId: "reddit-client",
      clientSecret: "reddit-secret",
      redirectUri: "https://example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code-1",
        state: "state",
        apiKeyFingerprint: "fp",
      }),
    ).rejects.toThrow(/forbidden by reddit/);
  });

  it("builds a Reddit OAuth authorization URL", async () => {
    const provider = createRedditProvider({
      clientId: "reddit-client",
      clientSecret: "reddit-secret",
      redirectUri: "https://example.com/v1/oauth/callback",
    });

    const started = await provider.startOAuth({
      apiKeyFingerprint: "fp",
      returnTo: "/dashboard",
    });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor.configured).toBe(true);
    expect(url.origin + url.pathname).toBe(
      "https://www.reddit.com/api/v1/authorize",
    );
    expect(url.searchParams.get("client_id")).toBe("reddit-client");
    expect(url.searchParams.get("duration")).toBe("permanent");
    expect(url.searchParams.get("scope")).toContain("identity");
    expect(url.searchParams.get("scope")).toContain("submit");
  });

  it("exchanges callback codes and stores Reddit credentials", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          access_token: "reddit-access",
          refresh_token: "reddit-refresh",
          expires_in: 3600,
          scope: "identity submit",
          token_type: "bearer",
        },
      },
      {
        ok: true,
        status: 200,
        body: { id: "user-id", name: "postfizz_user" },
      },
    ]);
    const provider = createRedditProvider({
      clientId: "reddit-client",
      clientSecret: "reddit-secret",
      redirectUri: "https://example.com/v1/oauth/callback",
      connectionsStore,
      fetchImpl,
    });

    const result = await provider.handleOAuthCallback({
      code: "code-1",
      state: "state",
      apiKeyFingerprint: "fp",
    });

    expect(result.connection).toMatchObject({
      provider: "reddit",
      handle: "postfizz_user",
    });
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(stored).toMatchObject({
      accessToken: "reddit-access",
      refreshToken: "reddit-refresh",
    });
    expect(result.token).not.toHaveProperty("access_token");
  });
});
