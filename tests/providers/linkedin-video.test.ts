import { describe, expect, it, vi } from "vitest";
import type { PublishRequest } from "../../src/adapters/types.js";
import { PublishOutcomeUnknown } from "../../src/lib/publish-outcome-unknown.js";
import { publishWithRetry } from "../../src/lib/publish-retry.js";
import { createLinkedInProvider } from "../../src/providers/linkedin.js";

const firstPartSize = 4 * 1024 * 1024;
const videoBytes = new Uint8Array(firstPartSize + 12);
videoBytes[0] = 1;
videoBytes[firstPartSize - 1] = 2;
videoBytes[firstPartSize] = 3;
videoBytes[videoBytes.length - 1] = 4;
const request: PublishRequest = {
  accountId: "saved-connection",
  connectionId: "saved-connection",
  platform: "linkedin",
  text: "Synthetic video",
  mediaUrls: ["https://media.example.com/clip.MP4?signature=fixture"],
};
const videoUrn = "urn:li:video:fixture";
const member = { id: "linkedin", owner: "urn:li:person:member", credentials: { memberId: "member" } };
const page = { id: "linkedin-pages", owner: "urn:li:organization:123", credentials: { organizationUrn: "urn:li:organization:123" } };

type VideoFailure = "bad-ranges" | "foreign-upload" | "no-etag" | "processing-failed" | "wrong-owner" | "status-grant-denied" | "lost-post" | "oversize";
function fixture(account: typeof member | typeof page, failure?: VideoFailure, pollProcessing = false) {
  const events: string[] = [];
  let statusReads = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (raw, init) => {
    const url = new URL(String(raw));
    const headers = new Headers(init?.headers);
    if (url.hostname === "media.example.com") {
      events.push("download");
      expect(headers.has("Authorization")).toBe(false);
      return new Response(videoBytes, { headers: {
        "Content-Type": "video/mp4",
        "Content-Length": String(failure === "oversize" ? 500_000_001 : videoBytes.length),
      } });
    }

    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeDefined();
    if (url.hostname === "www.linkedin.com") {
      expect(init?.method).toBe("PUT");
      expect(headers.has("Authorization")).toBe(false);
      expect(headers.get("Content-Type")).toBe("application/octet-stream");
      const first = url.pathname.endsWith("/first");
      const body = init?.body as Blob;
      expect(body.size).toBe(first ? firstPartSize : 12);
      expect(Array.from(new Uint8Array(await body.slice(0, 1).arrayBuffer())))
        .toEqual([first ? 1 : 3]);
      expect(Array.from(new Uint8Array(await body.slice(-1).arrayBuffer())))
        .toEqual([first ? 2 : 4]);
      events.push(first ? "part-1" : "part-2");
      return new Response(null, { status: 200, headers: failure === "no-etag" ? {} : {
        ETag: first ? '"first-tag"' : "/ambry-video/signedId/second.bin",
      } });
    }
    expect(url.hostname).toBe("api.linkedin.com");
    expect(headers.get("Authorization")).toBe("Bearer synthetic-token");
    expect(headers.get("LinkedIn-Version")).toBe("202610");
    expect(headers.get("X-Restli-Protocol-Version")).toBe("2.0.0");
    if (url.searchParams.get("action") === "initializeUpload") {
      events.push("initialize");
      expect(JSON.parse(String(init?.body))).toEqual({
        initializeUploadRequest: {
          owner: account.owner,
          fileSizeBytes: videoBytes.length,
          uploadCaptions: false,
          uploadThumbnail: false,
        },
      });
      return Response.json({ value: {
        video: videoUrn,
        uploadToken: "fixture-upload-token",
        uploadInstructions: [
          { uploadUrl: "https://www.linkedin.com/dms-uploads/first", firstByte: 0, lastByte: firstPartSize - 1 },
          {
            uploadUrl: failure === "foreign-upload" ? "https://unexpected.example.com/second" : "https://www.linkedin.com/dms-uploads/second",
            firstByte: failure === "bad-ranges" ? firstPartSize + 1 : firstPartSize,
            lastByte: 2 * firstPartSize - 1,
          },
        ],
      } });
    }
    if (url.searchParams.get("action") === "finalizeUpload") {
      events.push("finalize");
      expect(JSON.parse(String(init?.body))).toEqual({
        finalizeUploadRequest: {
          video: videoUrn,
          uploadToken: "fixture-upload-token",
          uploadedPartIds: ["first-tag", "/ambry-video/signedId/second.bin"],
        },
      });
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/rest/videos/" + encodeURIComponent(videoUrn)) {
      events.push("status");
      statusReads++;
      if (failure === "status-grant-denied") return new Response(null, { status: 403 });
      return Response.json({
        id: videoUrn,
        owner: failure === "wrong-owner" ? "urn:li:organization:other" : account.owner,
        status: failure === "processing-failed" ? "PROCESSING_FAILED"
          : pollProcessing && statusReads === 1 ? "PROCESSING" : "AVAILABLE",
      });
    }
    expect(url.pathname).toBe("/rest/posts");
    expect(init?.method).toBe("POST");
    events.push("post");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      author: account.owner,
      commentary: request.text,
      content: { media: { id: videoUrn } },
    });
    if (failure === "lost-post") throw new Error("network interrupted");
    return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:fixture" } });
  });

  const provider = createLinkedInProvider({
    id: account.id,
    resolveCredentials: async () => ({ ...account.credentials, accessToken: "synthetic-token" }),
    fetchImpl,
  });
  return { events, fetchImpl, provider };
}

describe("LinkedIn ordinary video publishing", () => {
  it.each([member, page])("initializes, uploads, finalizes, waits, and posts for $id", async (account) => {
    const processing = account.id === "linkedin-pages";
    const { events, provider } = fixture(account, undefined, processing);
    await expect(provider.publishPost(request)).resolves.toMatchObject({
      provider: account.id,
      providerPostId: "urn:li:share:fixture",
    });
    expect(events).toEqual([
      "download", "initialize", "part-1", "part-2", "finalize", "status",
      ...(processing ? ["status"] : []), "post",
    ]);
  });

  it.each([
    ["bad-ranges", "invalid video upload ranges", ["download", "initialize"]],
    ["foreign-upload", "invalid video upload destination", ["download", "initialize"]],
    ["no-etag", "did not confirm a video upload part", ["download", "initialize", "part-1"]],
    ["processing-failed", "unavailable for publication", ["download", "initialize", "part-1", "part-2", "finalize", "status"]],
    ["wrong-owner", "could not verify the selected author's video", ["download", "initialize", "part-1", "part-2", "finalize", "status"]],
    ["status-grant-denied", "readiness check failed (403)", ["download", "initialize", "part-1", "part-2", "finalize", "status"]],
    ["oversize", "exceeds the allowed size", ["download"]],
  ] as const)("does not publish a video after %s", async (failure, message, expected) => {
    const { events, provider } = fixture(member, failure);
    await expect(provider.publishPost(request)).rejects.toThrow(message);
    expect(events).toEqual(expected);
  });

  it("preserves the unknown-outcome fence after a lost final post response", async () => {
    const { events, provider } = fixture(member, "lost-post");
    await expect(publishWithRetry(() => provider.publishPost(request), { sleep: async () => {} }))
      .rejects.toBeInstanceOf(PublishOutcomeUnknown);
    expect(events.filter((event) => event === "post")).toEqual(["post"]);
  });

  it("does not fall back from a Page to its signing member when the Page identity is absent", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createLinkedInProvider({
      id: "linkedin-pages",
      fetchImpl,
      resolveCredentials: async () => ({ memberId: "signer", accessToken: "synthetic-token" }),
    });
    await expect(provider.publishPost(request)).rejects.toThrow("connected Page's organization id");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects mixed ordinary media and reviewed video before provider requests", async () => {
    const { fetchImpl, provider } = fixture(page);
    await expect(provider.publishPost({
      ...request,
      mediaUrls: [...request.mediaUrls!, "https://media.example.com/image.jpg"],
    })).rejects.toThrow("one MP4 URL and no other media");
    await expect(provider.publishStrictPost!(request, {
      ...page.credentials,
      accessToken: "synthetic-token",
    })).rejects.toThrow("accepts image URLs only");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
