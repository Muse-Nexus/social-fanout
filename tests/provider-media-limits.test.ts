import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInstagramProvider } from "../src/providers/instagram.js";
import { createThreadsProvider } from "../src/providers/threads.js";
import { createTikTokProvider } from "../src/providers/tiktok.js";
import { createPinterestProvider } from "../src/providers/pinterest.js";
import { isTransientPublishError, publishWithRetry } from "../src/lib/publish-retry.js";
import {
  buildImageEmbed,
  createLiveBlueskyPublishAdapter,
} from "../src/providers/bluesky-live.js";

const bsky = vi.hoisted(() => ({
  construct: vi.fn(),
  login: vi.fn(),
  post: vi.fn(),
  uploadBlob: vi.fn(),
}));
vi.mock("../src/providers/bluesky-client.js", () => ({
  BlueskyClient: class {
    constructor() {
      bsky.construct();
    }
    login = bsky.login;
    post = bsky.post;
    uploadBlob = bsky.uploadBlob;
  },
}));

const media = (count: number) =>
  Array.from({ length: count }, (_, i) => `https://cdn.example.com/${i}.png`);

beforeEach(() => {
  vi.resetAllMocks();
  bsky.login.mockResolvedValue(undefined);
  bsky.post.mockResolvedValue({
    uri: "at://did:plc:fixture/app.bsky.feed.post/fixture",
  });
  bsky.uploadBlob.mockResolvedValue({
    data: { blob: { ref: "synthetic-blob" } },
  });
});
afterEach(() => vi.restoreAllMocks());

describe("instagram carousel boundary", () => {
  it.each([21, 500])(
    "rejects %i assets before credential refresh or provider HTTP",
    async (count) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("HTTP must not run"));
      const resolveCredentials = vi.fn(async () => ({ accessToken: "synthetic" }));
      const failure: unknown = await createInstagramProvider({ fetchImpl, resolveCredentials })
        .publishPost({
          accountId: "conn_fixture",
          connectionId: "conn_fixture",
          platform: "instagram",
          text: "Synthetic post",
          mediaUrls: media(count),
        })
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ message: "Instagram publish supports at most 20 media URLs" });
      expect(isTransientPublishError(failure)).toBe(false);
      expect(resolveCredentials).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([1, 2, 10, 11, 20])("allows %i assets through to existing credential validation", async (count) => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("HTTP must not run"));
    const resolveCredentials = vi.fn(async () => undefined);
    await expect(
      createInstagramProvider({ fetchImpl, resolveCredentials }).publishPost({
        accountId: "conn_fixture",
        connectionId: "conn_fixture",
        platform: "instagram",
        text: "Synthetic post",
        mediaUrls: media(count),
      }),
    ).rejects.toThrow("credentials not found");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("tiktok photo and video boundaries", () => {
  const fixture = (mediaUrls: string[]) => ({
    accountId: "conn_fixture",
    connectionId: "conn_fixture",
    platform: "tiktok" as const,
    text: "Synthetic post",
    mediaUrls, privacyLevel: "SELF_ONLY",
  });
  it.each([
    [[...media(36)], "at most 35 media URLs"],
    [["https://cdn.example.com/a.mp4", "https://cdn.example.com/b.jpg"], "photo posts take 1 to 35 images and no video"],
    [["https://cdn.example.com/a.mp4", "https://cdn.example.com/b.mp4"], "photo posts take 1 to 35 images and no video"],
  ])("rejects %j before credential refresh or provider HTTP", async (mediaUrls, message) => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("HTTP must not run"));
    const resolveCredentials = vi.fn(async () => ({ accessToken: "synthetic" }));
    const failure: unknown = await createTikTokProvider({ fetchImpl, resolveCredentials, photoUrlSigner: (u) => u })
      .publishPost(fixture(mediaUrls))
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: expect.stringContaining(message) });
    expect(isTransientPublishError(failure)).toBe(false);
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("refuses photo posts when no relay signer is configured", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const resolveCredentials = vi.fn(async () => undefined);
    await expect(createTikTokProvider({ fetchImpl, resolveCredentials }).publishPost(fixture(media(2)))).rejects.toThrow("photo posts are not configured");
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([1, 2, 35])("allows %i images through to existing credential validation", async (count) => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("HTTP must not run"));
    const resolveCredentials = vi.fn(async () => undefined);
    await expect(createTikTokProvider({ fetchImpl, resolveCredentials, photoUrlSigner: (u) => u }).publishPost(fixture(media(count)))).rejects.toThrow("credentials not found");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("threads carousel boundary", () => {
  it.each([21, 500])("rejects %i assets before credential refresh or provider HTTP", async (count) => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("HTTP must not run"));
    const resolveCredentials = vi.fn(async () => ({ accessToken: "synthetic", expiresAt: 1 }));
    const failure: unknown = await createThreadsProvider({ fetchImpl, resolveCredentials })
      .publishPost({ accountId: "conn_fixture", connectionId: "conn_fixture", platform: "threads", text: "Synthetic post", mediaUrls: media(count) })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: expect.stringContaining("supports at most 20 media URLs") });
    expect(isTransientPublishError(failure)).toBe(false);
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe.each([
  { platform: "pinterest" as const, create: createPinterestProvider },
])("$platform single-asset boundary", ({ platform, create }) => {
  it.each([2, 20, 500])(
    "rejects %i assets before credential refresh or provider HTTP",
    async (count) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("HTTP must not run"));
      const resolveCredentials = vi.fn(async () => ({
        accessToken: "synthetic",
        expiresAt: 1,
      }));
      const provider = create({ fetchImpl, resolveCredentials });
      const failure: unknown = await provider.publishPost({
          accountId: "conn_fixture",
          connectionId: "conn_fixture",
          platform,
          text: "Synthetic post",
          mediaUrls: media(count),
        }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({ message: expect.stringContaining("supports at most 1 media URL") });
      expect(isTransientPublishError(failure)).toBe(false);
      expect(resolveCredentials).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("allows exactly one asset through to existing credential validation", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("HTTP must not run"));
    const resolveCredentials = vi.fn(async () => undefined);
    const provider = create({ fetchImpl, resolveCredentials });
    await expect(
      provider.publishPost({
        accountId: "conn_fixture",
        connectionId: "conn_fixture",
        platform,
        text: "Synthetic post",
        mediaUrls: media(1),
      }),
    ).rejects.toThrow("credentials not found");
    expect(resolveCredentials).toHaveBeenCalledExactlyOnceWith("conn_fixture");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("existing empty-media behavior", () => {
  it.each([
    {
      platform: "instagram" as const,
      create: createInstagramProvider,
      message: "at least one image or video URL",
    },
    {
      platform: "tiktok" as const,
      create: createTikTokProvider,
      message: "at least one video URL",
    },
    {
      platform: "pinterest" as const,
      create: createPinterestProvider,
      message: "at least one image or video URL",
    },
  ])(
    "$platform still requires media",
    async ({ platform, create, message }) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("HTTP must not run"));
      const provider = create({
        fetchImpl,
        resolveCredentials: async () => ({
          accessToken: "synthetic",
          userId: "fixture",
          instagramUserId: "fixture",
          expiresAt: Date.now() + 86400000,
        }),
      });
      await expect(
        provider.publishPost({
          accountId: "conn_fixture",
          connectionId: "conn_fixture",
          platform,
          text: "Synthetic",
          mediaUrls: [],
        }),
      ).rejects.toThrow(message);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("Threads keeps its existing text-only publish behavior", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "thread_fixture" }));
    const provider = createThreadsProvider({
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "synthetic",
        userId: "fixture",
      }),
    });
    await expect(
      provider.publishPost({
        accountId: "conn_fixture",
        connectionId: "conn_fixture",
        platform: "threads",
        text: "Synthetic",
        mediaUrls: [],
      }),
    ).resolves.toMatchObject({
      providerPostId: "thread_fixture",
      status: "published",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][1]?.body)).toContain(
      "media_type=TEXT",
    );
  });
});

describe("Bluesky image count boundary", () => {
  const credentials = {
    identifier: "fixture.example",
    appPassword: "synthetic",
  };
  it.each([11, 500])("rejects %i images without retry before constructing/logging in, downloading or uploading", async (count) => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("HTTP must not run"));
    const failure: unknown = await createLiveBlueskyPublishAdapter({ fetchImpl: fetchSpy }).publishText({
        credentials,
        text: "Synthetic",
        mediaUrls: media(count),
      }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: "Bluesky publish supports at most 10 media URLs" });
    expect(isTransientPublishError(failure)).toBe(false);
    expect(bsky.construct).not.toHaveBeenCalled();
    expect(bsky.login).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bsky.uploadBlob).not.toHaveBeenCalled();
    expect(bsky.post).not.toHaveBeenCalled();
  });
  it("also rejects oversized direct embed calls before any download", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("HTTP must not run"));
    await expect(
      buildImageEmbed({ uploadBlob: bsky.uploadBlob } as never, media(11)),
    ).rejects.toThrow("supports at most 10 media URLs");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bsky.uploadBlob).not.toHaveBeenCalled();
  });
  it("publishes all four allowed images in request order", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () =>
          new Response(new Uint8Array([1, 2]), {
            headers: { "content-type": "image/png" },
          }),
      );
    await createLiveBlueskyPublishAdapter({ fetchImpl: fetchSpy }).publishText({
      credentials,
      text: "Synthetic",
      mediaUrls: media(4),
    });
    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual(media(4));
    expect(bsky.uploadBlob).toHaveBeenCalledTimes(4);
    expect(bsky.post.mock.calls[0][0].embed.images).toHaveLength(4);
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4AWP8DwQMQMDEAAUAPfgEADYYS7QAAAAASUVORK5CYII=", "base64");
  const galleryFetch = () => vi.fn<typeof fetch>(async () => new Response(new Uint8Array(png), {
    headers: { "content-type": "image/png" },
  }));

  it("uploads ten ordered images and includes required gallery dimensions", async () => {
    const fetchImpl = galleryFetch();
    let index = 0;
    bsky.uploadBlob.mockImplementation(async () => ({ data: { blob: { ref: `blob-${index++}` } } }));
    await createLiveBlueskyPublishAdapter({ fetchImpl }).publishText({ credentials, text: "Synthetic", mediaUrls: media(10) });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(media(10));
    expect(bsky.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      embed: {
        $type: "app.bsky.embed.gallery",
        items: media(10).map((_, position) => ({
          $type: "app.bsky.embed.gallery#image", image: { ref: `blob-${position}` }, alt: "", aspectRatio: { width: 2, height: 2 },
        })),
      },
    }));
  });

  it("does not publish a gallery if image dimensions are unavailable", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png" } }));
    await expect(createLiveBlueskyPublishAdapter({ fetchImpl }).publishText({
      credentials, text: "Synthetic", mediaUrls: media(5),
    })).rejects.toThrow("invalid dimensions");
    expect(bsky.uploadBlob).not.toHaveBeenCalled();
    expect(bsky.post).not.toHaveBeenCalled();
  });

  it("does not replay the gallery when the final post outcome is uncertain", async () => {
    const adapter = createLiveBlueskyPublishAdapter({ fetchImpl: galleryFetch() });
    bsky.post.mockRejectedValueOnce(Object.assign(new Error("Network response lost"), { status: 503 }));
    await expect(publishWithRetry(() => adapter.publishText({
      credentials, text: "Synthetic", mediaUrls: media(5),
    }), { sleep: async () => {} })).rejects.toThrow("gallery publication could not be confirmed");
    expect(bsky.post).toHaveBeenCalledOnce();
  });

  it("accepts a public URL image at Bluesky's 2,000,000-byte limit", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(2_000_000), {
      headers: { "content-type": "image/png", "content-length": "2000000" },
    }));
    await expect(buildImageEmbed({ uploadBlob: bsky.uploadBlob }, media(1), fetchImpl)).resolves.toMatchObject({
      $type: "app.bsky.embed.images", images: [{ alt: "" }],
    });
    expect(bsky.uploadBlob.mock.calls[0][0].byteLength).toBe(2_000_000);
  });

  it("keeps text-only publishing without downloads or an embed", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("HTTP must not run"));
    await createLiveBlueskyPublishAdapter({ fetchImpl: fetchSpy }).publishText({
      credentials,
      text: "Synthetic",
      mediaUrls: [],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bsky.uploadBlob).not.toHaveBeenCalled();
    expect(bsky.post.mock.calls[0][0]).not.toHaveProperty("embed");
    expect(bsky.post.mock.calls[0][0]).not.toHaveProperty("facets");
  });
  it("passes real native link facets without changing the text or resolving mentions", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("HTTP must not run"));
    const text = "Explore https://musa.events/event/fixture.";
    await createLiveBlueskyPublishAdapter({ fetchImpl: fetchSpy }).publishText({ credentials, text });
    expect(bsky.post.mock.calls[0][0]).toMatchObject({
      text,
      facets: [
        {
          index: { byteStart: 8, byteEnd: text.length - 1 },
          features: [
            {
              $type: "app.bsky.richtext.facet#link",
              uri: "https://musa.events/event/fixture",
            },
          ],
        },
      ],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
