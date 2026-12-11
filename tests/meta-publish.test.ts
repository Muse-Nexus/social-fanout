import { describe, expect, it, vi } from "vitest";
import {
  createMetaProvider,
  buildMetaAuthorizationUrl,
  META_ENGAGEMENT_OAUTH_SCOPES,
  META_OAUTH_SCOPES,
  META_PUBLISHING_OAUTH_SCOPES,
} from "../src/providers/meta.js";
import type {
  MetaConnectionCredentials,
  MetaPublishAdapter,
} from "../src/providers/meta-live.js";

function baseConfiguredOptions() {
  return {
    appId: "test-app-id",
    appSecret: "test-app-secret",
    redirectUri: "https://example.test/callback",
  };
}

describe("Meta native Facebook publish", () => {
  it.each(["facebook", "instagram"] as const)("rejects an explicit unavailable Page for %s instead of publishing elsewhere", async (platform) => {
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn(), publishInstagramPost: vi.fn(),
    };
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createMetaProvider({
      ...baseConfiguredOptions(), fetchImpl, publishAdapter,
      resolveCredentials: async () => ({ userAccessToken: "fixture", defaultPageId: "owned", pages: [{ id: "owned", name: "Owned Page", accessToken: "fixture", instagramBusinessAccount: { id: "owned-ig" } }] }),
    });
    await expect(provider.publishPost({ accountId: "connection", connectionId: "connection", pageId: "unavailable", platform, text: "Exact destination fixture", mediaUrls: ["https://example.test/image.png"] })).rejects.toThrow("Selected Meta pageId is not available");
    expect(publishAdapter.publishFacebookPagePost).not.toHaveBeenCalled();
    expect(publishAdapter.publishInstagramPost).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("publishes to a Facebook Page via the resolved Page token", async () => {
    const credentials: MetaConnectionCredentials = {
      userAccessToken: "long-lived-user-token",
      pages: [
        {
          id: "100000000000001",
          name: "Test Page",
          accessToken: "page-token-abc",
        },
      ],
      defaultPageId: "100000000000001",
    };

    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi
        .fn()
        .mockResolvedValue({ id: "100000000000001_999" }),
      publishInstagramPost: vi.fn(),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credentials,
      publishAdapter,
    });

    const result = await provider.publishPost({
      accountId: "100000000000001",
      connectionId: "conn_meta_1",
      platform: "facebook",
      text: "Hello Facebook from native publish",
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "meta",
      providerPostId: "100000000000001_999",
      status: "published",
    });
    expect(publishAdapter.publishFacebookPagePost).toHaveBeenCalledWith({
      pageId: "100000000000001",
      pageAccessToken: "page-token-abc",
      text: "Hello Facebook from native publish",
    });
  });

  it("falls back to the first Page when accountId does not match a Page", async () => {
    const credentials: MetaConnectionCredentials = {
      userAccessToken: "u",
      pages: [
        { id: "page-A", name: "A", accessToken: "tok-A" },
        { id: "page-B", name: "B", accessToken: "tok-B" },
      ],
    };

    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn().mockResolvedValue({ id: "page-A_1" }),
      publishInstagramPost: vi.fn(),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credentials,
      publishAdapter,
    });

    await provider.publishPost({
      accountId: "unknown-account",
      connectionId: "conn_meta_2",
      platform: "facebook",
      text: "hi",
    });

    expect(publishAdapter.publishFacebookPagePost).toHaveBeenCalledWith({
      pageId: "page-A",
      pageAccessToken: "tok-A",
      text: "hi",
    });
  });

  it("uses pageId as the Facebook Page target when a connection id is accountId", async () => {
    const credentials: MetaConnectionCredentials = {
      userAccessToken: "u",
      pages: [
        { id: "page-A", name: "A", accessToken: "tok-A" },
        { id: "page-B", name: "B", accessToken: "tok-B" },
      ],
    };

    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn().mockResolvedValue({ id: "page-B_1" }),
      publishInstagramPost: vi.fn(),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credentials,
      publishAdapter,
    });

    await provider.publishPost({
      accountId: "conn_meta",
      connectionId: "conn_meta",
      pageId: "page-B",
      platform: "facebook",
      text: "target page B",
    });

    expect(publishAdapter.publishFacebookPagePost).toHaveBeenCalledWith({
      pageId: "page-B",
      pageAccessToken: "tok-B",
      text: "target page B",
    });
  });

  it("throws when no connectionId is provided", async () => {
    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => undefined,
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "facebook",
        text: "hi",
      }),
    ).rejects.toThrow(/connectionId/);
  });

  it("throws when credentials cannot be resolved", async () => {
    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => undefined,
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        connectionId: "conn_missing",
        platform: "facebook",
        text: "hi",
      }),
    ).rejects.toThrow(/credentials not found/);
  });

  it("throws when connection has no Pages", async () => {
    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => ({
        userAccessToken: "u",
        pages: [],
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        connectionId: "conn_no_pages",
        platform: "facebook",
        text: "hi",
      }),
    ).rejects.toThrow(/no Pages/);
  });

  it("throws when instagram is requested but connection has no igAccountId", async () => {
    // IG is now wired — but it requires igAccountId on the credentials.
    // A connection without igAccountId (old OAuth flow or no linked IG page) must throw.
    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => ({
        userAccessToken: "u",
        pages: [{ id: "p", name: "P", accessToken: "t" }],
        // no igAccountId
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        connectionId: "c",
        platform: "instagram",
        text: "hi",
        mediaUrls: ["https://example.com/img.jpg"],
      }),
    ).rejects.toThrow(/Instagram Business Account/i);
  });

  it("refuses threads and points to the dedicated Threads provider", async () => {
    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => ({
        userAccessToken: "u",
        pages: [{ id: "p", name: "P", accessToken: "t" }],
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        connectionId: "c",
        platform: "threads",
        text: "hi",
      }),
    ).rejects.toThrow(/its own provider/);
  });

  it("calls the live Graph API URL and parses the response when no publishAdapter is injected", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "page-X_42" }),
    } as Response);

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveCredentials: async () => ({
        userAccessToken: "u",
        pages: [{ id: "page-X", name: "X", accessToken: "tok-X" }],
      }),
    });

    const result = await provider.publishPost({
      accountId: "page-X",
      connectionId: "c",
      platform: "facebook",
      text: "live url test",
    });

    expect(result.providerPostId).toBe("page-X_42");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchImpl.mock.calls[0];
    expect(String(calledUrl)).toMatch(
      /graph\.facebook\.com\/v21\.0\/page-X\/feed/,
    );
    expect(calledInit?.method).toBe("POST");
    const parsedBody = JSON.parse(String(calledInit?.body));
    expect(parsedBody).toMatchObject({
      message: "live url test",
      access_token: "tok-X",
    });
  });

  it("publishes an image to /photos (url + message) when mediaUrls is set", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "photo-1", post_id: "page-X_77" }),
    } as Response);

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveCredentials: async () => ({
        userAccessToken: "u",
        pages: [{ id: "page-X", name: "X", accessToken: "tok-X" }],
      }),
    });

    const result = await provider.publishPost({
      accountId: "page-X",
      connectionId: "c",
      platform: "facebook",
      text: "photo caption",
      mediaUrls: ["https://example.com/pic.jpg"],
    });

    // /photos returns a post_id; prefer it over the photo id.
    expect(result.providerPostId).toBe("page-X_77");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchImpl.mock.calls[0];
    expect(String(calledUrl)).toMatch(
      /graph\.facebook\.com\/v21\.0\/page-X\/photos/,
    );
    const parsedBody = JSON.parse(String(calledInit?.body));
    expect(parsedBody).toMatchObject({
      url: "https://example.com/pic.jpg",
      message: "photo caption",
      access_token: "tok-X",
    });
  });

  it("surfaces Graph API errors with status + body on the thrown error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error: { message: "Invalid OAuth access token", code: 190 },
        }),
    } as Response);

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveCredentials: async () => ({
        userAccessToken: "u",
        pages: [{ id: "p", name: "P", accessToken: "bad-token" }],
      }),
    });

    let thrown: any;
    try {
      await provider.publishPost({
        accountId: "p",
        connectionId: "c",
        platform: "facebook",
        text: "err test",
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeDefined();
    expect(String(thrown.message)).toMatch(/400/);
    expect(thrown.status).toBe(400);
    expect(thrown.body).toMatchObject({
      error: { message: "Invalid OAuth access token", code: 190 },
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Meta native Instagram publish tests
// ─────────────────────────────────────────────────────────────────────────────

describe("Meta native Instagram publish", () => {
  const igCredentials: MetaConnectionCredentials = {
    userAccessToken: "long-lived-user-token",
    pages: [
      { id: "page-id-001", name: "Test Page", accessToken: "page-token-ig" },
    ],
    defaultPageId: "page-id-001",
    igAccountId: "ig-biz-account-001",
    igUsername: "test_ig_account",
  };

  it("publishes a photo to Instagram via the two-step container/publish flow", async () => {
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn(),
      publishInstagramPost: vi.fn().mockResolvedValue({ id: "ig-media-999" }),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => igCredentials,
      publishAdapter,
    });

    const result = await provider.publishPost({
      accountId: "page-id-001",
      connectionId: "conn_meta_ig_1",
      platform: "instagram",
      text: "Caption for IG post #test",
      mediaUrls: ["https://example.com/image.jpg"],
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "meta",
      providerPostId: "ig-media-999",
      status: "published",
    });

    expect(publishAdapter.publishInstagramPost).toHaveBeenCalledWith({
      igAccountId: "ig-biz-account-001",
      pageAccessToken: "page-token-ig",
      imageUrl: "https://example.com/image.jpg",
      caption: "Caption for IG post #test",
    });

    // FB publish should NOT have been called
    expect(publishAdapter.publishFacebookPagePost).not.toHaveBeenCalled();
  });

  it("uses the Instagram account linked to the selected Page", async () => {
    const credentials: MetaConnectionCredentials = {
      userAccessToken: "long-lived-user-token",
      pages: [
        {
          id: "page-a",
          name: "A",
          accessToken: "page-token-a",
          instagramBusinessAccount: { id: "ig-a", username: "a_ig" },
        },
        {
          id: "page-b",
          name: "B",
          accessToken: "page-token-b",
          instagramBusinessAccount: { id: "ig-b", username: "b_ig" },
        },
      ],
      igAccountId: "ig-a",
    };

    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn(),
      publishInstagramPost: vi
        .fn()
        .mockResolvedValue({ id: "ig-media-page-b" }),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credentials,
      publishAdapter,
    });

    await provider.publishPost({
      accountId: "conn_meta_ig",
      connectionId: "conn_meta_ig",
      pageId: "page-b",
      platform: "instagram",
      text: "Caption for page B",
      mediaUrls: ["https://example.com/page-b.jpg"],
    });

    expect(publishAdapter.publishInstagramPost).toHaveBeenCalledWith({
      igAccountId: "ig-b",
      pageAccessToken: "page-token-b",
      imageUrl: "https://example.com/page-b.jpg",
      caption: "Caption for page B",
    });
  });

  it("throws when no igAccountId is stored in the connection credentials", async () => {
    const credsMissingIg: MetaConnectionCredentials = {
      userAccessToken: "u",
      pages: [{ id: "page-id-001", name: "P", accessToken: "tok" }],
      // no igAccountId
    };

    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn(),
      publishInstagramPost: vi.fn(),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credsMissingIg,
      publishAdapter,
    });

    await expect(
      provider.publishPost({
        accountId: "page-id-001",
        connectionId: "conn_no_ig",
        platform: "instagram",
        text: "will fail",
        mediaUrls: ["https://example.com/image.jpg"],
      }),
    ).rejects.toThrow(/Instagram Business Account/i);
  });

  it("throws when no mediaUrls provided for Instagram", async () => {
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn(),
      publishInstagramPost: vi.fn(),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => igCredentials,
      publishAdapter,
    });

    await expect(
      provider.publishPost({
        accountId: "page-id-001",
        connectionId: "conn_meta_ig_1",
        platform: "instagram",
        text: "no image attached",
        // no mediaUrls
      }),
    ).rejects.toThrow(/image.?url|mediaUrls/i);
  });

  it("publishes with empty caption when text is empty string", async () => {
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn(),
      publishInstagramPost: vi
        .fn()
        .mockResolvedValue({ id: "ig-no-caption-001" }),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => igCredentials,
      publishAdapter,
    });

    const result = await provider.publishPost({
      accountId: "page-id-001",
      connectionId: "conn_meta_ig_1",
      platform: "instagram",
      text: "",
      mediaUrls: ["https://example.com/no-caption.jpg"],
    });

    expect(result.ok).toBe(true);
    expect(publishAdapter.publishInstagramPost).toHaveBeenCalledWith({
      igAccountId: "ig-biz-account-001",
      pageAccessToken: "page-token-ig",
      imageUrl: "https://example.com/no-caption.jpg",
      caption: undefined,
    });
  });
});

describe("MetaPublishAdapter.publishInstagramPost (live adapter unit)", () => {
  it("calls media, waits for the container, then media_publish and returns the published id", async () => {
    const calls: { url: string; body: string }[] = [];

    const mockFetch = vi
      .fn()
      .mockImplementation(async (url: string, init: RequestInit) => {
        calls.push({ url, body: init.body as string });
        if (url.includes("/media_publish")) {
          return new Response(JSON.stringify({ id: "ig-published-001" }), {
            status: 200,
          });
        }
        if (url.includes("status_code")) {
          return new Response(JSON.stringify({ status_code: "FINISHED" }), {
            status: 200,
          });
        }
        // container creation
        return new Response(JSON.stringify({ id: "ig-container-001" }), {
          status: 200,
        });
      });

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep: async () => {},
    });

    const result = await adapter.publishInstagramPost({
      igAccountId: "ig-biz-001",
      pageAccessToken: "page-tok",
      imageUrl: "https://example.com/photo.jpg",
      caption: "Hello IG",
    });

    expect(result.id).toBe("ig-published-001");
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toContain("/ig-biz-001/media");
    expect(calls[1].url).toContain("status_code");
    expect(calls[2].url).toContain("/ig-biz-001/media_publish");

    const containerBody = JSON.parse(calls[0].body);
    expect(containerBody.image_url).toBe("https://example.com/photo.jpg");
    expect(containerBody.caption).toBe("Hello IG");

    const publishBody = JSON.parse(calls[2].body);
    expect(publishBody.creation_id).toBe("ig-container-001");
  });

  it("throws when container creation fails", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "Invalid token" } }), {
          status: 400,
        }),
      );

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(
      adapter.publishInstagramPost({
        igAccountId: "ig-biz-001",
        pageAccessToken: "page-tok",
        imageUrl: "https://example.com/photo.jpg",
      }),
    ).rejects.toThrow(/container creation failed/i);
  });

  it("throws when media_publish fails", async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/media_publish")) {
        return new Response(
          JSON.stringify({ error: { message: "rate limit" } }),
          { status: 429 },
        );
      }
      if (url.includes("status_code")) {
        return new Response(JSON.stringify({ status_code: "FINISHED" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ id: "ig-container-001" }), {
        status: 200,
      });
    });

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep: async () => {},
    });

    await expect(
      adapter.publishInstagramPost({
        igAccountId: "ig-biz-001",
        pageAccessToken: "page-tok",
        imageUrl: "https://example.com/photo.jpg",
      }),
    ).rejects.toThrow(/media_publish failed/i);
  });

  it("waits for an IN_PROGRESS container to finish before publishing", async () => {
    let statusPolls = 0;
    const order: string[] = [];
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/media_publish")) {
        order.push("publish");
        return new Response(JSON.stringify({ id: "ig-published-002" }), {
          status: 200,
        });
      }
      if (url.includes("status_code")) {
        statusPolls += 1;
        order.push(`status:${statusPolls}`);
        // Not ready on the first poll, ready on the second.
        return new Response(
          JSON.stringify({
            status_code: statusPolls < 2 ? "IN_PROGRESS" : "FINISHED",
          }),
          { status: 200 },
        );
      }
      order.push("container");
      return new Response(JSON.stringify({ id: "ig-container-002" }), {
        status: 200,
      });
    });

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep: async () => {},
    });

    const result = await adapter.publishInstagramPost({
      igAccountId: "ig-biz-001",
      pageAccessToken: "page-tok",
      imageUrl: "https://example.com/photo.jpg",
    });

    expect(result.id).toBe("ig-published-002");
    expect(statusPolls).toBe(2);
    // Publish must come only after the container reported FINISHED.
    expect(order).toEqual(["container", "status:1", "status:2", "publish"]);
  });

  it("throws (and never calls media_publish) if the container never finishes", async () => {
    let publishCalled = false;
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/media_publish")) {
        publishCalled = true;
        return new Response(JSON.stringify({ id: "should-not-happen" }), {
          status: 200,
        });
      }
      if (url.includes("status_code")) {
        return new Response(JSON.stringify({ status_code: "IN_PROGRESS" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ id: "ig-container-003" }), {
        status: 200,
      });
    });

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep: async () => {},
      instagramReadyMaxAttempts: 3,
    });

    await expect(
      adapter.publishInstagramPost({
        igAccountId: "ig-biz-001",
        pageAccessToken: "page-tok",
        imageUrl: "https://example.com/photo.jpg",
      }),
    ).rejects.toThrow(/not ready after 3 attempts/i);
    expect(publishCalled).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Meta video publish (IG Reels + Facebook Page video)
// ─────────────────────────────────────────────────────────────────────────────

describe("Meta native video publish routing", () => {
  const credentials: MetaConnectionCredentials = {
    userAccessToken: "long-lived-user-token",
    pages: [
      { id: "page-id-001", name: "Test Page", accessToken: "page-token-vid" },
    ],
    defaultPageId: "page-id-001",
    igAccountId: "ig-biz-account-001",
  };

  it("declares media support on the descriptor", () => {
    const provider = createMetaProvider(baseConfiguredOptions());
    expect(provider.descriptor.capabilities.supportsMedia).toBe(true);
  });

  it("routes a video mediaUrl to an Instagram Reel publish", async () => {
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn(),
      publishInstagramPost: vi.fn().mockResolvedValue({ id: "ig-reel-001" }),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credentials,
      publishAdapter,
    });

    const result = await provider.publishPost({
      accountId: "page-id-001",
      connectionId: "conn_meta_vid_1",
      platform: "instagram",
      text: "Reel caption",
      mediaUrls: ["https://cdn.example.com/clip.mp4?sig=abc"],
    });

    expect(result.providerPostId).toBe("ig-reel-001");
    expect(publishAdapter.publishInstagramPost).toHaveBeenCalledWith({
      igAccountId: "ig-biz-account-001",
      pageAccessToken: "page-token-vid",
      videoUrl: "https://cdn.example.com/clip.mp4?sig=abc",
      caption: "Reel caption",
    });
  });

  it("routes a video mediaUrl (case-insensitive extension) to a Facebook Page video publish", async () => {
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn().mockResolvedValue({ id: "fb-video-001" }),
      publishInstagramPost: vi.fn(),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credentials,
      publishAdapter,
    });

    await provider.publishPost({
      accountId: "page-id-001",
      connectionId: "conn_meta_vid_2",
      platform: "facebook",
      text: "Watch this",
      mediaUrls: ["https://cdn.example.com/promo.MOV"],
    });

    expect(publishAdapter.publishFacebookPagePost).toHaveBeenCalledWith({
      pageId: "page-id-001",
      pageAccessToken: "page-token-vid",
      text: "Watch this",
      videoUrl: "https://cdn.example.com/promo.MOV",
    });
  });

  it("keeps routing non-video mediaUrls as images", async () => {
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn().mockResolvedValue({ id: "fb-photo-001" }),
      publishInstagramPost: vi.fn(),
    };

    const provider = createMetaProvider({
      ...baseConfiguredOptions(),
      resolveCredentials: async () => credentials,
      publishAdapter,
    });

    await provider.publishPost({
      accountId: "page-id-001",
      connectionId: "conn_meta_vid_3",
      platform: "facebook",
      text: "Photo post",
      mediaUrls: ["https://cdn.example.com/pic.jpg?width=1080"],
    });

    expect(publishAdapter.publishFacebookPagePost).toHaveBeenCalledWith({
      pageId: "page-id-001",
      pageAccessToken: "page-token-vid",
      text: "Photo post",
      imageUrl: "https://cdn.example.com/pic.jpg?width=1080",
    });
  });
});

describe("MetaPublishAdapter video publishing (live adapter unit)", () => {
  it("publishes an Instagram Reel: REELS container with video_url, then media_publish", async () => {
    const calls: { url: string; body: string }[] = [];
    const mockFetch = vi
      .fn()
      .mockImplementation(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: (init?.body as string) ?? "" });
        if (url.includes("/media_publish")) {
          return new Response(JSON.stringify({ id: "ig-reel-published-001" }), {
            status: 200,
          });
        }
        if (url.includes("status_code")) {
          return new Response(JSON.stringify({ status_code: "FINISHED" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ id: "ig-reel-container-001" }), {
          status: 200,
        });
      });

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep: async () => {},
    });

    const result = await adapter.publishInstagramPost({
      igAccountId: "ig-biz-001",
      pageAccessToken: "page-tok",
      videoUrl: "https://example.com/reel.mp4",
      caption: "Hello Reels",
    });

    expect(result.id).toBe("ig-reel-published-001");
    const containerBody = JSON.parse(calls[0].body);
    expect(containerBody.media_type).toBe("REELS");
    expect(containerBody.video_url).toBe("https://example.com/reel.mp4");
    expect(containerBody.share_to_feed).toBe(true);
    expect(containerBody.image_url).toBeUndefined();
  });

  it("gives video containers the longer readiness budget", async () => {
    let statusPolls = 0;
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/media_publish")) {
        return new Response(JSON.stringify({ id: "ig-reel-published-002" }), {
          status: 200,
        });
      }
      if (url.includes("status_code")) {
        statusPolls += 1;
        return new Response(
          JSON.stringify({
            status_code: statusPolls < 3 ? "IN_PROGRESS" : "FINISHED",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: "ig-reel-container-002" }), {
        status: 200,
      });
    });

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep: async () => {},
      // Image budget would give up after 1 poll; the video budget must win.
      instagramReadyMaxAttempts: 1,
      instagramVideoReadyMaxAttempts: 5,
    });

    const result = await adapter.publishInstagramPost({
      igAccountId: "ig-biz-001",
      pageAccessToken: "page-tok",
      videoUrl: "https://example.com/reel.mp4",
    });

    expect(result.id).toBe("ig-reel-published-002");
    expect(statusPolls).toBe(3);
  });

  it("rejects when both imageUrl and videoUrl are provided", async () => {
    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    await expect(
      adapter.publishInstagramPost({
        igAccountId: "ig-biz-001",
        pageAccessToken: "page-tok",
        imageUrl: "https://example.com/photo.jpg",
        videoUrl: "https://example.com/reel.mp4",
      }),
    ).rejects.toThrow(/not both/i);
  });

  it("publishes a Facebook Page video via /videos with file_url", async () => {
    const calls: { url: string; body: string }[] = [];
    const mockFetch = vi
      .fn()
      .mockImplementation(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: (init?.body as string) ?? "" });
        return new Response(JSON.stringify({ id: "987654321" }), {
          status: 200,
        });
      });

    const { createMetaPublishAdapter } =
      await import("../src/providers/meta-live.js");
    const adapter = createMetaPublishAdapter({
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const result = await adapter.publishFacebookPagePost({
      pageId: "page-1",
      pageAccessToken: "page-tok",
      text: "New video drop",
      videoUrl: "https://example.com/promo.mp4",
    });

    expect(result.id).toBe("987654321");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/page-1/videos");
    const body = JSON.parse(calls[0].body);
    expect(body.file_url).toBe("https://example.com/promo.mp4");
    expect(body.description).toBe("New video drop");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Regression: publish_video is not a valid Facebook Login scope. Requesting
// it makes the OAuth dialog reject the ENTIRE authorization ("Invalid
// Scopes"), breaking Meta connect for every platform — not just video. Page
// video publishing is already covered by pages_manage_posts.
// ─────────────────────────────────────────────────────────────────────────────

describe("Meta OAuth scopes never include the retired publish_video permission", () => {
  it("META_OAUTH_SCOPES excludes publish_video", () => {
    expect(META_OAUTH_SCOPES).not.toContain("publish_video");
    expect(META_OAUTH_SCOPES).toContain("pages_manage_posts");
  });

  it("the built authorization URL's scope param excludes publish_video", () => {
    const authUrl = buildMetaAuthorizationUrl({
      appId: "test-app-id",
      redirectUri: "https://example.test/callback",
      state: "test-state",
    });
    const scope = new URL(authUrl).searchParams.get("scope") ?? "";
    const granted = scope.split(",");
    expect(granted).not.toContain("publish_video");
    expect(granted).toContain("pages_manage_posts");
  });

  // Pinned exact lists — every entry here MUST be a current, valid Facebook
  // Login permission (verified against developers.facebook.com/docs/permissions
  // at the time each scope was added). Adding a scope means: (1) verify it on
  // that reference page first, (2) update this list, (3) confirm the full
  // suite still passes. Never add a scope "because a feature needs it"
  // without that verification — that's exactly how publish_video happened.
  it("uses the deliberately-verified publishing list by default", () => {
    expect(META_OAUTH_SCOPES).toEqual([
      "pages_show_list",
      "pages_read_engagement",
      "pages_manage_posts",
    ]);
    expect(META_OAUTH_SCOPES).not.toContain("instagram_basic");
    expect(META_OAUTH_SCOPES).not.toContain("instagram_content_publish");
    expect(META_OAUTH_SCOPES).toBe(META_PUBLISHING_OAUTH_SCOPES);
  });

  it("requests engagement permissions only for the explicit engagement flow", () => {
    expect(META_ENGAGEMENT_OAUTH_SCOPES).toEqual([
      ...META_PUBLISHING_OAUTH_SCOPES,
      "pages_read_user_content",
      "pages_manage_metadata",
      "pages_manage_engagement",
    ]);

    const publishingUrl = buildMetaAuthorizationUrl({
      appId: "test-app-id",
      redirectUri: "https://example.test/callback",
      state: "publishing-state",
    });
    expect(new URL(publishingUrl).searchParams.get("scope")).not.toContain(
      "instagram_manage_comments",
    );
    expect(new URL(publishingUrl).searchParams.get("scope")).not.toContain(
      "instagram_basic",
    );
    expect(new URL(publishingUrl).searchParams.get("scope")).not.toContain(
      "instagram_content_publish",
    );

    const engagementUrl = buildMetaAuthorizationUrl({
      appId: "test-app-id",
      redirectUri: "https://example.test/callback",
      state: "engagement-state",
      useCase: "engagement",
    });
    expect(new URL(engagementUrl).searchParams.get("scope")).not.toContain(
      "instagram_manage_comments",
    );
    expect(new URL(engagementUrl).searchParams.get("scope")).not.toContain(
      "instagram_basic",
    );
    expect(new URL(engagementUrl).searchParams.get("scope")).not.toContain(
      "instagram_content_publish",
    );
  });
});
