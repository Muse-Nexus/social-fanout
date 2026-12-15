import { describe, expect, it, vi } from "vitest";
import {
  createTikTokProvider,
  fetchTikTokPublishStatus,
  normalizeTikTokPublishStatus,
} from "../../src/providers/tiktok.js";
import { parsePublishRequest } from "../../src/routes/publish.js";

type MockResponse = {
  ok?: boolean;
  status?: number;
  /** Returned from response.json(). */
  body?: unknown;
  /** When set, response.arrayBuffer() yields this many bytes (download step). */
  bytes?: number;
  /** content-type header value (download step). */
  contentType?: string;
  /** Returned from response.text() (error detail on a failed chunk PUT). */
  text?: string;
};

function makeFetch(responses: MockResponse[]): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const r = responses[i++];
    if (!r) throw new Error("unexpected fetch call");
    return {
      ok: r.ok ?? true,
      status: r.status ?? 200,
      json: async () => r.body ?? {},
      text: async () => r.text ?? "",
      arrayBuffer: async () => new Uint8Array(r.bytes ?? 0).buffer,
      headers: {
        get: (key: string) =>
          key.toLowerCase() === "content-type"
            ? (r.contentType ?? "video/mp4")
            : null,
      },
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

function callAt(
  fetchImpl: typeof fetch,
  index: number,
): [string, RequestInit] {
  return (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[
    index
  ] as [string, RequestInit];
}

describe("TikTok native publish", () => {
  it.each(["a".repeat(2201), "😀".repeat(1101)])("rejects an overlong direct caption before credentials or HTTP", async (text) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const resolveCredentials = vi.fn(async () => undefined);
    const provider = createTikTokProvider({ fetchImpl, resolveCredentials });
    await expect(provider.publishPost({ accountId: "fixture", connectionId: "fixture", platform: "tiktok", text, mediaUrls: ["https://example.test/video.mp4"] })).rejects.toThrow("exceeds 2200 UTF-16 code units");
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([true, false])("uses verified-host pull and never falls back after provider rejection (accepted=%s)", async (accepted) => {
    const fetchImpl = makeFetch([
      { body: { data: { privacy_level_options: ["SELF_ONLY"] } } },
      { body: accepted ? { data: { publish_id: "pull-video" } } : { error: { code: "url_ownership_unverified" } } },
    ]);
    const provider = createTikTokProvider({ fetchImpl, resolveCredentials: async () => ({ accessToken: "test" }) });
    const url = "https://socialfanout.com/assets/clip.mp4";
    const result = provider.publishPost({ accountId: "tt", connectionId: "fixture", platform: "tiktok",
      text: "Caption", mediaUrls: [url], privacyLevel: "SELF_ONLY" });
    if (accepted) await expect(result).resolves.toMatchObject({ status: "queued", providerPostId: "pull-video" });
    else await expect(result).rejects.toThrow("url_ownership_unverified");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(callAt(fetchImpl, 1)[1].body)).source_info).toEqual({ source: "PULL_FROM_URL", video_url: url });
  });

  it.each(["hello tiktok", "😀".repeat(1100)])("submits a Direct Post with the exact allowed caption via FILE_UPLOAD", async (caption) => {
    const fetchImpl = makeFetch([
      // 0: creator_info
      {
        body: {
          data: {
            privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
            comment_disabled: false,
            duet_disabled: false,
            stitch_disabled: true,
          },
          error: { code: "ok", message: "" },
        },
      },
      // 1: download the source video (1024 bytes -> single whole chunk)
      { bytes: 1024, contentType: "video/mp4" },
      // 2: init -> publish_id + upload_url
      {
        body: {
          data: { publish_id: "publish-123", upload_url: "https://upload.tiktok/abc" },
        },
      },
      // 3: chunk PUT
      { ok: true, status: 200 },
    ]);
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    const result = await provider.publishPost({
      accountId: "tt-acct",
      platform: "tiktok",
      text: caption,
      mediaUrls: ["https://cdn.example.com/v.mp4"],
      connectionId: "conn-1",
      privacyLevel: "SELF_ONLY",
      allowComment: true,
      allowDuet: true,
      allowStitch: true,
      brandOrganicToggle: true,
      isAiGenerated: true,
    });

    expect(result).toEqual({
      ok: true,
      provider: "tiktok",
      providerPostId: "publish-123",
      status: "queued",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);

    const [creatorUrl, creatorInit] = callAt(fetchImpl, 0);
    expect(creatorUrl).toBe(
      "https://open.tiktokapis.com/v2/post/publish/creator_info/query/",
    );
    expect(creatorInit.method).toBe("POST");

    const [downloadUrl] = callAt(fetchImpl, 1);
    expect(downloadUrl).toBe("https://cdn.example.com/v.mp4");

    const [url, init] = callAt(fetchImpl, 2);
    expect(url).toBe("https://open.tiktokapis.com/v2/post/publish/video/init/");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok");
    const body = JSON.parse(String(init.body));
    expect(body.source_info).toEqual({
      source: "FILE_UPLOAD",
      video_size: 1024,
      chunk_size: 1024,
      total_chunk_count: 1,
    });
    expect(body.post_info.title).toBe(caption);
    expect(body.post_info.privacy_level).toBe("SELF_ONLY");
    expect(body.post_info.disable_comment).toBe(false);
    expect(body.post_info.disable_duet).toBe(false);
    expect(body.post_info.disable_stitch).toBe(true);
    expect(body.post_info.brand_content_toggle).toBe(false);
    expect(body.post_info.brand_organic_toggle).toBe(true);
    expect(body.post_info.is_aigc).toBe(true);

    // The bytes are PUT to the TikTok-provided upload_url with a Content-Range.
    const [putUrl, putInit] = callAt(fetchImpl, 3);
    expect(putUrl).toBe("https://upload.tiktok/abc");
    expect(putInit.method).toBe("PUT");
    const putHeaders = putInit.headers as Record<string, string>;
    expect(putHeaders["Content-Range"]).toBe("bytes 0-1023/1024");
    expect(putHeaders["Content-Type"]).toBe("video/mp4");
  });

  it.each(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR"])(
    "rejects unaudited Direct Post visibility %s before contacting TikTok",
    async (privacyLevel) => {
      const fetchImpl = makeFetch([]);
      const resolveCredentials = vi.fn(async () => ({ accessToken: "tok" }));
      const provider = createTikTokProvider({ fetchImpl, resolveCredentials, photoUrlSigner: url => url });
      for (const mediaUrls of [["https://socialfanout.com/sample.mp4"], ["https://socialfanout.com/sample.jpg"]]) {
        await expect(provider.publishPost({
          accountId: "tt", connectionId: "c", platform: "tiktok", text: "caption", mediaUrls, privacyLevel,
        })).rejects.toThrow("private-only");
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(resolveCredentials).not.toHaveBeenCalled();
    },
  );

  it("honors an explicit self-only privacy choice", async () => {
    const fetchImpl = makeFetch([
      {
        body: {
          data: { privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"] },
          error: { code: "ok", message: "" },
        },
      },
      { bytes: 512, contentType: "video/mp4" },
      {
        body: {
          data: { publish_id: "publish-456", upload_url: "https://upload.tiktok/x" },
        },
      },
      { ok: true, status: 200 },
    ]);
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await provider.publishPost({
      accountId: "tt-acct",
      platform: "tiktok",
      text: "self only",
      mediaUrls: ["https://cdn.example.com/v.mp4"],
      connectionId: "conn-1",
      privacyLevel: "SELF_ONLY",
    });

    const [, init] = callAt(fetchImpl, 2);
    const body = JSON.parse(String(init.body));
    expect(body.post_info.privacy_level).toBe("SELF_ONLY");
  });

  it.each([undefined, "", " "])("rejects missing or blank direct privacy %j before media transfer", async (privacyLevel) => {
    const fetchImpl = makeFetch([{
      body: {
        data: { privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"] },
        error: { code: "ok", message: "" },
      },
    }]);
    const provider = createTikTokProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "synthetic" }),
    });
    await expect(provider.publishPost({
      accountId: "tt-acct", platform: "tiktok", text: "Synthetic",
      mediaUrls: ["https://cdn.example.com/v.mp4"], connectionId: "conn-1", privacyLevel,
    })).rejects.toThrow("requires an explicit privacyLevel");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uploads videos to TikTok drafts via the inbox endpoint using FILE_UPLOAD", async () => {
    const fetchImpl = makeFetch([
      // 0: download
      { bytes: 2048, contentType: "video/mp4" },
      // 1: inbox init
      {
        body: {
          data: {
            publish_id: "v_inbox_url~123",
            upload_url: "https://upload.tiktok/inbox",
          },
        },
      },
      // 2: chunk PUT
      { ok: true, status: 200 },
    ]);
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        scope: "user.info.basic,video.upload",
      }),
    });

    const result = await provider.publishPost({
      accountId: "tt-acct",
      platform: "tiktok",
      text: "draft upload",
      mediaUrls: ["https://cdn.example.com/v.mp4"],
      connectionId: "conn-1",
      publishMode: "draft",
    });

    expect(result).toEqual({
      ok: true,
      provider: "tiktok",
      providerPostId: "v_inbox_url~123",
      status: "queued",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const [downloadUrl] = callAt(fetchImpl, 0);
    expect(downloadUrl).toBe("https://cdn.example.com/v.mp4");

    const [url, init] = callAt(fetchImpl, 1);
    expect(url).toBe(
      "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/",
    );
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      source_info: {
        source: "FILE_UPLOAD",
        video_size: 2048,
        chunk_size: 2048,
        total_chunk_count: 1,
      },
    });

    const [putUrl, putInit] = callAt(fetchImpl, 2);
    expect(putUrl).toBe("https://upload.tiktok/inbox");
    expect(putInit.method).toBe("PUT");
    expect((putInit.headers as Record<string, string>)["Content-Range"]).toBe(
      "bytes 0-2047/2048",
    );
  });

  it("asks older TikTok connections to reconnect before draft uploads", async () => {
    const fetchImpl = makeFetch([]);
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        scope: "user.info.basic,video.publish",
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "tt-acct",
        platform: "tiktok",
        text: "draft upload",
        mediaUrls: ["https://cdn.example.com/v.mp4"],
        connectionId: "conn-1",
        publishMode: "draft",
      }),
    ).rejects.toThrow(/video.upload scope/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fetches TikTok publish status", async () => {
    const fetchImpl = makeFetch([
      {
        body: {
          data: {
            status: "SEND_TO_USER_INBOX",
            downloaded_bytes: 5956981,
            publicaly_available_post_id: [123],
          },
          error: { code: "ok", message: "" },
        },
      },
    ]);

    const status = await fetchTikTokPublishStatus({
      accessToken: "tok",
      publishId: "v_inbox_url~123",
      fetchImpl,
    });

    expect(status).toEqual({
      publishId: "v_inbox_url~123",
      status: "SEND_TO_USER_INBOX",
      publiclyAvailablePostIds: ["123"],
      downloadedBytes: 5956981,
    });
    const [url, init] = callAt(fetchImpl, 0);
    expect(url).toBe(
      "https://open.tiktokapis.com/v2/post/publish/status/fetch/",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      publish_id: "v_inbox_url~123",
    });
  });

  it("exposes normalized terminal status through the provider", async () => {
    const fetchImpl = makeFetch([
      {
        body: {
          data: { status: "PUBLISH_COMPLETE" },
          error: { code: "ok", message: "" },
        },
      },
    ]);
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.getPublishStatus?.({
        connectionId: "conn-1",
        providerPostId: "publish-123",
      }),
    ).resolves.toEqual({
      status: "published",
      providerStatus: "PUBLISH_COMPLETE",
    });
  });

  it("normalizes draft delivery and provider failure without guessing success", () => {
    expect(
      normalizeTikTokPublishStatus({
        publishId: "draft-1",
        status: "SEND_TO_USER_INBOX",
        publiclyAvailablePostIds: [],
      }),
    ).toEqual({
      status: "action_required",
      providerStatus: "SEND_TO_USER_INBOX",
      message:
        "TikTok delivered this draft to the connected account. Open TikTok Inbox/Activity and finish or dismiss it.",
    });
    expect(
      normalizeTikTokPublishStatus({
        publishId: "publish-2",
        status: "FAILED",
        failReason: "video_too_long",
        publiclyAvailablePostIds: [],
      }),
    ).toEqual({
      status: "failed",
      providerStatus: "FAILED",
      message: "video_too_long",
    });
  });

  it("rejects when no video URL is provided", async () => {
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.publishPost({
        accountId: "tt-acct",
        platform: "tiktok",
        text: "no media",
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/at least one video URL/i);
  });

  it("rejects when credentials are missing accessToken", async () => {
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({}),
    });

    await expect(
      provider.publishPost({
        accountId: "tt-acct",
        platform: "tiktok",
        text: "x",
        mediaUrls: ["https://cdn.example.com/v.mp4"],
        connectionId: "conn-1",
        privacyLevel: "SELF_ONLY",
      }),
    ).rejects.toThrow(/accessToken/);
  });

  it("surfaces TikTok API errors", async () => {
    const fetchImpl = makeFetch([
      // 0: creator_info
      {
        body: {
          data: { privacy_level_options: ["SELF_ONLY"] },
          error: { code: "ok", message: "" },
        },
      },
      // 1: download
      { bytes: 256, contentType: "video/mp4" },
      // 2: init fails
      {
        ok: false,
        status: 401,
        body: {
          error: {
            code: "access_token_invalid",
            message: "bad token",
            log_id: "log-1",
          },
        },
      },
    ]);
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.publishPost({
        accountId: "tt-acct",
        platform: "tiktok",
        text: "x",
        mediaUrls: ["https://cdn.example.com/v.mp4"],
        connectionId: "conn-1",
        privacyLevel: "SELF_ONLY",
      }),
    ).rejects.toThrow(
      /TikTok direct post failed: 401 \(access_token_invalid: bad token: log_id=log-1\)/,
    );
  });

  it("rejects a stale privacy choice instead of choosing the first creator-supported option", async () => {
    const fetchImpl = makeFetch([
      {
        body: {
          data: { privacy_level_options: ["MUTUAL_FOLLOW_FRIENDS"] },
          error: { code: "ok", message: "" },
        },
      },
      { bytes: 1000, contentType: "video/mp4" },
      {
        body: {
          data: { publish_id: "publish-789", upload_url: "https://upload.tiktok/y" },
        },
      },
      { ok: true, status: 200 },
    ]);
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(provider.publishPost({
      accountId: "tt-acct",
      platform: "tiktok",
      text: "fallback",
      mediaUrls: ["https://cdn.example.com/v.mp4"],
      connectionId: "conn-1",
      privacyLevel: "SELF_ONLY",
    })).rejects.toThrow("privacyLevel is no longer available");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(callAt(fetchImpl, 0)[0]).toBe("https://open.tiktokapis.com/v2/post/publish/creator_info/query/");
  });

  it("requires a connectionId", async () => {
    const provider = createTikTokProvider({
      clientKey: "k",
      clientSecret: "s",
      redirectUri: "https://example.com/cb",
    });

    await expect(
      provider.publishPost({
        accountId: "tt-acct",
        platform: "tiktok",
        text: "x",
        mediaUrls: ["https://cdn.example.com/v.mp4"],
      }),
    ).rejects.toThrow(/connectionId/);
  });
});

describe("TikTok photo posts", () => {
  const images = [
    "https://cdn.example.com/a.jpg?v=1",
    "https://cdn.example.com/b.jpg",
    "https://cdn.example.com/c.webp",
  ];
  const signer = (url: string) => `https://relay.example/p/${encodeURIComponent(url)}`;
  const creatorInfo = {
    body: {
      data: { privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"], comment_disabled: false },
      error: { code: "ok", message: "" },
    },
  };

  it("posts every image in order as one Direct Post photo carousel via relay URLs", async () => {
    const fetchImpl = makeFetch([
      creatorInfo,
      { body: { data: { publish_id: "p_pub_url~photo" }, error: { code: "ok", message: "" } } },
    ]);
    const provider = createTikTokProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
      photoUrlSigner: signer,
    });
    const result = await provider.publishPost({
      accountId: "tt",
      connectionId: "conn-1",
      platform: "tiktok",
      text: "Four shirts, one sale.",
      mediaUrls: images,
      privacyLevel: "SELF_ONLY",
    });
    expect(result).toEqual({ ok: true, provider: "tiktok", providerPostId: "p_pub_url~photo", status: "queued" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = callAt(fetchImpl, 1);
    expect(url).toBe("https://open.tiktokapis.com/v2/post/publish/content/init/");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      media_type: "PHOTO",
      post_mode: "DIRECT_POST",
      post_info: {
        description: "Four shirts, one sale.",
        privacy_level: "SELF_ONLY",
        disable_comment: true,
        auto_add_music: true,
      },
      source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: images.map(signer) },
    });
    // The customer's own URLs are never handed to TikTok directly.
    expect(String(init.body)).not.toContain("https://cdn.example.com");
  });

  it("requires an explicit privacy choice before any photo init", async () => {
    const fetchImpl = makeFetch([creatorInfo]);
    const provider = createTikTokProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
      photoUrlSigner: signer,
    });
    await expect(
      provider.publishPost({ accountId: "tt", connectionId: "conn-1", platform: "tiktok", text: "x", mediaUrls: images }),
    ).rejects.toThrow("explicit privacyLevel");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends photos to the TikTok inbox as MEDIA_UPLOAD in draft mode", async () => {
    const fetchImpl = makeFetch([
      { body: { data: { publish_id: "p_inbox" }, error: { code: "ok", message: "" } } },
    ]);
    const provider = createTikTokProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok", scope: "user.info.basic,video.publish,video.upload" }),
      photoUrlSigner: signer,
    });
    await provider.publishPost({
      accountId: "tt",
      connectionId: "conn-1",
      platform: "tiktok",
      text: "Draft me.",
      mediaUrls: images.slice(0, 2),
      publishMode: "draft",
    });
    const body = JSON.parse(String(callAt(fetchImpl, 0)[1].body));
    expect(body.post_mode).toBe("MEDIA_UPLOAD");
    expect(body.post_info).toEqual({ description: "Draft me." });
  });

  it("forwards a single extensionless dashboard photo and its optional title", async () => {
    const fetchImpl = makeFetch([
      creatorInfo,
      { body: { data: { publish_id: "single-photo" }, error: { code: "ok" } } },
    ]);
    const provider = createTikTokProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
      photoUrlSigner: signer,
    });
    const shape = {
      accountId: "tt", connectionId: "conn-1", platform: "tiktok", text: "",
      subject: "Photo title", tiktokMediaType: "photo", mediaUrls: ["https://cdn.example.com/media/123"],
      privacyLevel: "SELF_ONLY", publishMode: "direct",
    };
    const parsed = parsePublishRequest(shape);
    if (!parsed.ok) throw Error(parsed.message);
    await provider.publishPost(parsed.value);
    expect(callAt(fetchImpl, 1)[0]).toBe("https://open.tiktokapis.com/v2/post/publish/content/init/");
    const body = JSON.parse(String(callAt(fetchImpl, 1)[1].body));
    expect(body).toMatchObject({
      media_type: "PHOTO",
      post_info: { title: "Photo title", description: "", privacy_level: "SELF_ONLY" },
      source_info: { photo_cover_index: 0, photo_images: shape.mediaUrls.map(signer) },
    });
    expect(parsePublishRequest({ ...shape, platform: "instagram" }).ok).toBe(false);
    expect(parsePublishRequest({ ...shape, mediaAssetIds: [] }).ok).toBe(false);
    expect(parsePublishRequest({ ...shape, targets: ["tiktok"] }).ok).toBe(false);
  });

  it("rejects known video URLs and overlong titles in explicit photo mode before using credentials", async () => {
    const fetchImpl = makeFetch([]);
    const resolveCredentials = vi.fn(async () => ({ accessToken: "tok" }));
    const provider = createTikTokProvider({ fetchImpl, resolveCredentials, photoUrlSigner: signer });
    const fixture = { accountId: "tt", connectionId: "conn-1", platform: "tiktok" as const, text: "", tiktokMediaType: "photo" as const };
    await expect(provider.publishPost({ ...fixture, mediaUrls: ["https://cdn.example.com/clip.mp4"] })).rejects.toThrow("no video");
    await expect(provider.publishPost({ ...fixture, mediaUrls: images, subject: "😀".repeat(46) })).rejects.toThrow("title exceeds 90");
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces TikTok's error code, including unverified URL ownership", async () => {
    const fetchImpl = makeFetch([
      creatorInfo,
      {
        ok: false,
        status: 403,
        body: { error: { code: "url_ownership_unverified", message: "developer must verify the ownership of the URL prefix or domain", log_id: "L1" } },
      },
    ]);
    const provider = createTikTokProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
      photoUrlSigner: signer,
    });
    await expect(
      provider.publishPost({ accountId: "tt", connectionId: "conn-1", platform: "tiktok", text: "x", mediaUrls: images, privacyLevel: "SELF_ONLY" }),
    ).rejects.toThrow(/TikTok photo post failed: 403 \(url_ownership_unverified/);
  });
});

describe("TikTok single-URL routing", () => {
  it("keeps an extensionless single URL on the video upload path", async () => {
    const signer = vi.fn((url: string) => url);
    const fetchImpl = makeFetch([
      { body: { data: { privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } } },
      { bytes: 1024, contentType: "video/mp4" },
      { body: { data: { publish_id: "publish-v", upload_url: "https://upload.tiktok/v" } } },
      { ok: true, status: 200 },
    ]);
    const provider = createTikTokProvider({ fetchImpl, resolveCredentials: async () => ({ accessToken: "tok" }), photoUrlSigner: signer });
    await provider.publishPost({ accountId: "tt", connectionId: "c", platform: "tiktok", text: "v", mediaUrls: ["https://cdn.example.com/media/123"], privacyLevel: "SELF_ONLY" });
    expect(callAt(fetchImpl, 2)[0]).toBe("https://open.tiktokapis.com/v2/post/publish/video/init/");
    expect(signer).not.toHaveBeenCalled();
  });
});
