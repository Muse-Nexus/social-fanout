import { describe, expect, it, vi } from "vitest";
import {
  createBlueskyProvider,
  type BlueskyPublishAdapter,
} from "../src/providers/bluesky.js";
import { buildImageEmbed } from "../src/providers/bluesky-live.js";
import { BlockedUrlError } from "../src/lib/ssrf.js";

describe("bluesky provider media support", () => {
  it("declares media support", () => {
    const provider = createBlueskyProvider();
    expect(provider.descriptor.capabilities.supportsMedia).toBe(true);
  });

  it("threads mediaUrls through to the publish adapter", async () => {
    const captured: { text?: string; mediaUrls?: string[] } = {};
    const adapter: BlueskyPublishAdapter = {
      async publishText({ text, mediaUrls }) {
        captured.text = text;
        captured.mediaUrls = mediaUrls;
        return { uri: "at://did:plc:test/app.bsky.feed.post/abc" };
      },
    };

    const provider = createBlueskyProvider({
      publishAdapter: adapter,
      resolveCredentials: async () => ({
        identifier: "test.bsky.social",
        appPassword: "app-pw",
      }),
    });

    const result = await provider.publishPost({
      platform: "bluesky",
      accountId: "acct-1",
      text: "hello with media",
      connectionId: "conn-1",
      mediaUrls: ["https://socialfanout.com/og-image.png"],
    });

    expect(result.ok).toBe(true);
    expect(result.providerPostId).toContain("at://");
    expect(captured.text).toBe("hello with media");
    expect(captured.mediaUrls).toEqual([
      "https://socialfanout.com/og-image.png",
    ]);
  });

  it("omits mediaUrls when none are provided", async () => {
    let received: string[] | undefined = ["sentinel"];
    const adapter: BlueskyPublishAdapter = {
      async publishText({ mediaUrls }) {
        received = mediaUrls;
        return { uri: "at://did:plc:test/app.bsky.feed.post/xyz" };
      },
    };

    const provider = createBlueskyProvider({
      publishAdapter: adapter,
      resolveCredentials: async () => ({
        identifier: "test.bsky.social",
        appPassword: "app-pw",
      }),
    });

    await provider.publishPost({
      platform: "bluesky",
      accountId: "acct-1",
      text: "text only",
      connectionId: "conn-1",
    });

    expect(received).toBeUndefined();
  });
});

describe("bluesky buildImageEmbed SSRF guard", () => {
  // The guard runs before any fetch/upload, so the agent is never touched.
  const fakeAgent = {} as never;

  it.each([
    { status: 500, type: "image/png", message: "media fetch failed" },
    { status: 200, type: "text/plain", message: "only support images" },
  ])("cancels unused media for $status/$type", async ({ status, type, message }) => {
    const cancel = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(
      new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1])); },
        cancel,
      }),
      { status, headers: { "content-type": type } },
    ));
    await expect(buildImageEmbed(fakeAgent, ["https://media.example.com/fixture"], fetchImpl))
      .rejects.toThrow(message);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects internal, metadata, and private-network media URLs before fetching", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(((): never => {
      throw new Error("fetch must not be called for a blocked URL");
    }) as never);
    try {
      for (const url of [
        "http://169.254.169.254/latest/meta-data/", // cloud metadata
        "http://localhost:8080/admin",
        "https://127.0.0.1/x.png",
        "https://10.0.0.5/x.png",
        "https://192.168.1.10/x.png",
        "https://metadata.google.internal/computeMetadata/v1/",
      ]) {
        await expect(buildImageEmbed(fakeAgent, [url])).rejects.toThrow(
          BlockedUrlError,
        );
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects non-https schemes even for public hosts (https-only)", async () => {
    await expect(
      buildImageEmbed(fakeAgent, ["http://example.com/image.png"]),
    ).rejects.toThrow(BlockedUrlError);
  });

  it("returns undefined when there are no media URLs (nothing to guard)", async () => {
    expect(await buildImageEmbed(fakeAgent, undefined)).toBeUndefined();
    expect(await buildImageEmbed(fakeAgent, [])).toBeUndefined();
  });
});
