import { describe, expect, it, vi } from "vitest";
import { createTwitterProvider } from "../../src/providers/twitter.js";
import { createMemoryConnectionsStore } from "../../src/lib/connections-store.js";

function makeFetch(
  responses: Array<{
    ok: boolean;
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  }>,
): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const r = responses[i++];
    if (!r) throw new Error("unexpected fetch call");
    const headers = new Headers(r.headers ?? {});
    return {
      ok: r.ok,
      status: r.status,
      headers,
      json: async () => r.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("Twitter (X) native publish", () => {
  it("reads public engagement metrics for up to 100 authored posts", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          data: [
            {
              id: "1000000000000000001",
              public_metrics: {
                impression_count: 101,
                like_count: 7,
                bookmark_count: 2,
                reply_count: 3,
                retweet_count: 4,
                quote_count: 1,
              },
            },
          ],
        },
      },
    ]);
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    const result = await provider.getPostMetrics!({
      connectionId: "conn-1",
      providerPostIds: ["1000000000000000001"],
    });

    expect(result).toEqual([
      {
        providerPostId: "1000000000000000001",
        source: "x.public_metrics",
        metrics: {
          impressions: 101,
          likes: 7,
          saves: 2,
          comments: 3,
          shares: 5,
          clicks: null,
        },
      },
    ]);
    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } })
      .mock.calls[0] as [URL, RequestInit];
    expect(call[0].origin + call[0].pathname).toBe(
      "https://api.x.com/2/tweets",
    );
    expect(call[0].searchParams.get("ids")).toBe("1000000000000000001");
    expect(call[0].searchParams.get("tweet.fields")).toBe("public_metrics");
    expect((call[1].headers as Record<string, string>).Authorization).toBe(
      "Bearer tok",
    );
  });

  it("keeps absent public metric fields null instead of fabricating zeroes", async () => {
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl: makeFetch([
        {
          ok: true,
          status: 200,
          body: {
            data: [
              {
                id: "1000000000000000001",
                public_metrics: { like_count: 0 },
              },
            ],
          },
        },
      ]),
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.getPostMetrics!({
        connectionId: "conn-1",
        providerPostIds: ["1000000000000000001"],
      }),
    ).resolves.toEqual([
      {
        providerPostId: "1000000000000000001",
        source: "x.public_metrics",
        metrics: {
          impressions: null,
          likes: 0,
          saves: null,
          comments: null,
          shares: null,
          clicks: null,
        },
      },
    ]);
  });

  it("posts to /2/tweets and returns the tweet id", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 201,
        body: { data: { id: "1881234567890123456", text: "hello world" } },
      },
    ]);
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    const result = await provider.publishPost({
      accountId: "x-acct",
      platform: "twitter",
      text: "hello world",
      connectionId: "conn-1",
    });

    expect(result).toEqual({
      ok: true,
      provider: "twitter",
      providerPostId: "1881234567890123456",
      status: "published",
    });
    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } })
      .mock.calls[0] as [string, RequestInit];
    expect(call[0]).toBe("https://api.twitter.com/2/tweets");
    expect((call[1].headers as Record<string, string>).Authorization).toBe(
      "Bearer tok",
    );
    const body = JSON.parse(String(call[1].body));
    expect(body.text).toBe("hello world");
  });

  it("refreshes an expiring token, persists the rotated refresh token, then posts", async () => {
    const store = createMemoryConnectionsStore();
    const conn = await store.create({
      apiKeyId: "key1",
      provider: "twitter",
      handle: "me",
      credentials: { accessToken: "stale", refreshToken: "r1" },
    });
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          access_token: "fresh",
          refresh_token: "r2",
          expires_in: 7200,
          token_type: "bearer",
        },
      },
      {
        ok: true,
        status: 201,
        body: { data: { id: "999", text: "hi" } },
      },
    ]);
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
    });

    const result = await provider.publishPost({
      accountId: conn.id,
      platform: "twitter",
      text: "hi",
      connectionId: conn.id,
    });
    expect(result.status).toBe("published");

    const calls = (fetchImpl as unknown as { mock: { calls: unknown[][] } })
      .mock.calls as Array<[string, RequestInit]>;
    expect(calls[0][0]).toBe("https://api.twitter.com/2/oauth2/token");
    expect((calls[0][1].body as URLSearchParams).get("grant_type")).toBe(
      "refresh_token",
    );
    expect((calls[1][1].headers as Record<string, string>).Authorization).toBe(
      "Bearer fresh",
    );

    const creds = await store.getCredentials(conn.id);
    expect(creds?.accessToken).toBe("fresh");
    expect(creds?.refreshToken).toBe("r2");
  });

  it("rejects when text exceeds 280 weighted characters", async () => {
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });
    await expect(
      provider.publishPost({
        accountId: "x-acct",
        platform: "twitter",
        text: "a".repeat(281),
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/280 weighted characters/);
  });

  it.each([
    "漢".repeat(140),
    "👨‍👩‍👧‍👦".repeat(140),
    "e\u0301".repeat(280),
    "a".repeat(256) + " https://example.com/" + "x".repeat(500),
  ])("publishes weighted-boundary text unchanged", async (text) => {
    const fetchImpl = makeFetch([{ ok: true, status: 201, body: { data: { id: "999", text } } }]);
    const provider = createTwitterProvider({ fetchImpl, resolveCredentials: async () => ({ accessToken: "tok" }) });
    await expect(provider.publishPost({ accountId: "x-acct", platform: "twitter", text, connectionId: "conn-1" })).resolves.toMatchObject({ status: "published" });
    const call = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(JSON.parse(String(call[1].body)).text).toBe(text);
  });

  it.each(["漢".repeat(141), "a\uFFFE", " \n\t"])("rejects invalid text before credential lookup, refresh or media upload", async (text) => {
    const fetchImpl = makeFetch([]);
    const resolveCredentials = vi.fn(async () => ({ accessToken: "old", refreshToken: "refresh", expiresAt: 1 }));
    const provider = createTwitterProvider({ clientId: "id", clientSecret: "sec", fetchImpl, resolveCredentials });
    await expect(provider.publishPost({
      accountId: "x-acct", platform: "twitter", text, connectionId: "conn-1", mediaUrls: ["https://example.com/image.jpg"],
    })).rejects.toThrow();
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the same weighted limit for strict publishing without a provider request", async () => {
    const fetchImpl = makeFetch([]);
    const provider = createTwitterProvider({ fetchImpl });
    await expect(provider.publishStrictPost!({
      accountId: "x-acct", platform: "twitter", text: "漢".repeat(141), connectionId: "conn-1",
    }, { accessToken: "tok" })).rejects.toThrow(/282\/280/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects when text is empty", async () => {
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });
    await expect(
      provider.publishPost({
        accountId: "x-acct",
        platform: "twitter",
        text: "",
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/requires text/);
  });

  it("rejects when accessToken is missing", async () => {
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({}),
    });
    await expect(
      provider.publishPost({
        accountId: "x-acct",
        platform: "twitter",
        text: "hi",
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/accessToken/);
  });

  it("surfaces Twitter API errors with status and detail", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 403,
        body: { detail: "You are not permitted to perform this action." },
      },
    ]);
    const provider = createTwitterProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });
    await expect(
      provider.publishPost({
        accountId: "x-acct",
        platform: "twitter",
        text: "hi",
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/Twitter tweet post failed: 403/);
  });

  it("builds an OAuth2 authorization URL with PKCE S256", async () => {
    const provider = createTwitterProvider({
      clientId: "client123",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
    });
    const result = await provider.startOAuth!({
      apiKeyFingerprint: "fp-1",
      returnTo: "https://example.com/done",
    });
    const url = new URL(result.authorizationUrl);
    expect(url.origin + url.pathname).toBe(
      "https://x.com/i/oauth2/authorize",
    );
    expect(url.searchParams.get("client_id")).toBe("client123");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("scope")).toContain("tweet.write");
    expect(url.searchParams.get("scope")).toContain("offline.access");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Media publish (v2 chunked upload → media_ids)
// ─────────────────────────────────────────────────────────────────────────────

type RouteResponse = {
  ok: boolean;
  status: number;
  body?: unknown;
  contentType?: string;
  bytes?: number;
};

function routedResponse(r: RouteResponse): Response {
  return {
    ok: r.ok,
    status: r.status,
    headers: new Headers(r.contentType ? { "content-type": r.contentType } : {}),
    json: async () => r.body ?? {},
    arrayBuffer: async () => new ArrayBuffer(r.bytes ?? 8),
  } as unknown as Response;
}

function mediaProvider(fetchImpl: typeof fetch) {
  return createTwitterProvider({
    clientId: "id",
    clientSecret: "sec",
    redirectUri: "https://example.com/cb",
    fetchImpl,
    sleep: async () => {},
    resolveCredentials: async () => ({ accessToken: "tok" }),
  });
}

describe("Twitter (X) media publish", () => {
  it("uploads a static image in one v2 media request and attaches media_ids on the tweet", async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://cdn.example.com/")) {
        return routedResponse({
          ok: true,
          status: 200,
          contentType: "image/png; charset=binary",
        });
      }
      if (url.startsWith("https://api.x.com/2/media/upload")) {
        return routedResponse({
          ok: true,
          status: 200,
          body: { data: { id: "media-001" } },
        });
      }
      if (url === "https://api.twitter.com/2/tweets") {
        return routedResponse({ ok: true, status: 201, body: { data: { id: "tw-1" } } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const result = await mediaProvider(fetchImpl).publishPost({
      accountId: "x-acct",
      platform: "twitter",
      text: "with pic",
      connectionId: "conn-1",
      mediaUrls: ["https://cdn.example.com/pic.jpg"],
    });

    expect(result.providerPostId).toBe("tw-1");
    const calls = (
      fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }
    ).mock.calls;
    const mediaCall = calls.find(
      ([u]) => u === "https://api.x.com/2/media/upload",
    )!;
    expect(mediaCall[1].headers).toMatchObject({
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(mediaCall[1].body))).toEqual({
      media: "AAAAAAAAAAA=",
      media_category: "tweet_image",
      media_type: "image/png",
    });
    const tweetCall = calls.find(
      ([u]) => u === "https://api.twitter.com/2/tweets",
    )!;
    const body = JSON.parse(String(tweetCall[1].body));
    expect(body.media).toEqual({ media_ids: ["media-001"] });
  });

  it("polls STATUS until video processing succeeds before tweeting", async () => {
    let statusPolls = 0;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://cdn.example.com/")) {
        return routedResponse({ ok: true, status: 200, contentType: "video/mp4" });
      }
      if (url.includes("command=STATUS")) {
        statusPolls++;
        return routedResponse({
          ok: true,
          status: 200,
          body: {
            data: {
              id: "media-vid",
              processing_info:
                statusPolls < 2
                  ? { state: "in_progress", check_after_secs: 1 }
                  : { state: "succeeded" },
            },
          },
        });
      }
      if (url.startsWith("https://api.x.com/2/media/upload")) {
        const command = String((init?.body as FormData).get("command"));
        return routedResponse({
          ok: true,
          status: 200,
          body:
            command === "FINALIZE"
              ? {
                  data: {
                    id: "media-vid",
                    processing_info: { state: "pending", check_after_secs: 1 },
                  },
                }
              : { data: { id: "media-vid" } },
        });
      }
      if (url === "https://api.twitter.com/2/tweets") {
        return routedResponse({ ok: true, status: 201, body: { data: { id: "tw-2" } } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const result = await mediaProvider(fetchImpl).publishPost({
      accountId: "x-acct",
      platform: "twitter",
      text: "with video",
      connectionId: "conn-1",
      mediaUrls: ["https://cdn.example.com/clip.mp4"],
    });

    expect(result.providerPostId).toBe("tw-2");
    expect(statusPolls).toBe(2);
  });

  it("surfaces a clear error when media upload is forbidden (missing media.write / tier)", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith("https://cdn.example.com/")) {
        return routedResponse({ ok: true, status: 200, contentType: "image/jpeg" });
      }
      return routedResponse({
        ok: false,
        status: 403,
        body: { detail: "Forbidden" },
      });
    }) as unknown as typeof fetch;

    await expect(
      mediaProvider(fetchImpl).publishPost({
        accountId: "x-acct",
        platform: "twitter",
        text: "pic",
        connectionId: "conn-1",
        mediaUrls: ["https://cdn.example.com/pic.jpg"],
      }),
    ).rejects.toThrow(/media\.write|access tier/);
  });

  it("rejects a video mixed with other media, and more than 4 images", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const provider = mediaProvider(fetchImpl);

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "twitter",
        text: "t",
        connectionId: "c",
        mediaUrls: [
          "https://cdn.example.com/clip.mp4",
          "https://cdn.example.com/pic.jpg",
        ],
      }),
    ).rejects.toThrow(/one video or up to 4 images/);

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "twitter",
        text: "t",
        connectionId: "c",
        mediaUrls: Array.from(
          { length: 5 },
          (_, i) => `https://cdn.example.com/p${i}.jpg`,
        ),
      }),
    ).rejects.toThrow(/at most 4 images/);
    expect(
      (fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls,
    ).toHaveLength(0);
  });
});
