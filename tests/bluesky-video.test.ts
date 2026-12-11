import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { describe, expect, it, vi } from "vitest";
import { PublishOutcomeUnknown } from "../src/lib/publish-outcome-unknown.js";
import { publishWithRetry } from "../src/lib/publish-retry.js";
import { createLiveBlueskyPublishAdapter } from "../src/providers/bluesky-live.js";

const did = "did:plc:fixture";
const cid = CID.createV1(0x55, await sha256.digest(new TextEncoder().encode("synthetic-video"))).toString();
const uri = `at://${did}/app.bsky.feed.post/video`;
const blob = { $type: "blob", ref: { $link: cid }, size: 80, mimeType: "video/mp4" };
const mediaUrl = "https://media.example.com/approved.MP4?signature=fixture";
const bytes = new Uint8Array([1, 2, 3, 4]);
const completed = { jobId: "video-job-1", did, state: "JOB_STATE_COMPLETED", blob };

function videoFixture(options: {
  sessionWithoutPds?: boolean;
  media?: () => Response;
  authorization?: () => Response;
  upload?: () => Response;
  status?: () => Response;
  post?: () => Response;
} = {}) {
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case "/xrpc/com.atproto.server.createSession":
        expect(url.host).toBe("bsky.social");
        return Response.json({
          did, handle: "fixture.example", accessJwt: "access-for-pds", refreshJwt: "unused-refresh",
          ...(options.sessionWithoutPds ? {} : {
            didDoc: { id: did, service: [{
              id: "#atproto_pds", type: "AtprotoPersonalDataServer",
              serviceEndpoint: "https://pds.example.com",
            }] },
          }),
        });
      case "/approved.MP4":
        expect(url.href).toBe(mediaUrl);
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return options.media?.() ?? new Response(bytes, { headers: { "content-type": "video/mp4" } });
      case "/xrpc/com.atproto.server.getServiceAuth":
        expect(url.host).toBe("pds.example.com");
        expect(url.searchParams.get("aud")).toBe("did:web:pds.example.com");
        expect(url.searchParams.get("lxm")).toBe("com.atproto.repo.uploadBlob");
        expect(Number(url.searchParams.get("exp")) - Math.floor(Date.now() / 1000)).toBeGreaterThan(29 * 60);
        expect(init?.method).toBe("GET");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-for-pds");
        return options.authorization?.() ?? Response.json({ token: "restricted-upload-token" });
      case "/xrpc/app.bsky.video.uploadVideo": {
        expect(url.host).toBe("video.bsky.app");
        expect(url.searchParams.get("did")).toBe(did);
        expect(url.searchParams.get("name")).toBe("video.mp4");
        expect(init?.method).toBe("POST");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer restricted-upload-token");
        expect(headers.get("content-type")).toBe("video/mp4");
        expect(headers.get("content-length")).toBe(String(bytes.byteLength));
        expect(init?.body).toBeInstanceOf(Blob);
        expect(new Uint8Array(await (init!.body as Blob).arrayBuffer())).toEqual(bytes);
        return options.upload?.() ?? Response.json({ jobStatus: completed });
      }
      case "/xrpc/app.bsky.video.getJobStatus":
        expect(url.host).toBe("video.bsky.app");
        expect(url.searchParams.get("jobId")).toBe(completed.jobId);
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return options.status?.() ?? Response.json({ jobStatus: completed });
      case "/xrpc/com.atproto.repo.createRecord":
        expect(url.host).toBe("pds.example.com");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-for-pds");
        expect(JSON.parse(String(init?.body))).toMatchObject({
          repo: did,
          collection: "app.bsky.feed.post",
          record: {
            $type: "app.bsky.feed.post",
            text: "🌺 Watch https://example.com",
            embed: { $type: "app.bsky.embed.video", video: blob },
            facets: [{ features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://example.com" }] }],
          },
        });
        return options.post?.() ?? Response.json({ uri, cid });
      default:
        throw new Error(`Unexpected fixture request: ${url.pathname}`);
    }
  });
  const publisher = createLiveBlueskyPublishAdapter({ fetchImpl });
  const publish = (mediaUrls = [mediaUrl]) => publisher.publishText({
    credentials: { identifier: "fixture.example", appPassword: "fixture-password" },
    text: "🌺 Watch https://example.com", mediaUrls,
  });
  const paths = () => fetchImpl.mock.calls.map(([input]) => new URL(String(input)).pathname);
  return { fetchImpl, paths, publish };
}

describe("ordinary Bluesky MP4 video publishing", () => {
  it("stages a chunked source, waits for the owner-bound blob, and writes the PDS post once", async () => {
    const h = videoFixture({
      upload: () => Response.json({ did, jobId: completed.jobId, state: "JOB_STATE_ENCODING" }),
    });
    await expect(h.publish()).resolves.toEqual({ uri });
    expect(h.paths()).toEqual([
      "/xrpc/com.atproto.server.createSession",
      "/approved.MP4",
      "/xrpc/com.atproto.server.getServiceAuth",
      "/xrpc/app.bsky.video.uploadVideo",
      "/xrpc/app.bsky.video.getJobStatus",
      "/xrpc/com.atproto.repo.createRecord",
    ]);
  });

  it("accepts a completed same-account duplicate-upload blob without another upload", async () => {
    const h = videoFixture({ upload: () => Response.json({ ...completed, error: "already_exists" }, { status: 409 }) });
    await expect(h.publish()).resolves.toEqual({ uri });
    expect(h.paths()).not.toContain("/xrpc/app.bsky.video.getJobStatus");
    expect(h.paths().filter((path) => path.endsWith("createRecord"))).toHaveLength(1);
  });

  it.each([
    [mediaUrl, "https://media.example.com/extra.jpg"],
    ["https://media.example.com/approved.mov"],
    ["https://127.0.0.1/video.mp4"],
  ])("rejects unsupported compositions or media locations before login", async (...mediaUrls) => {
    const h = videoFixture();
    await expect(h.publish(mediaUrls)).rejects.toThrow();
    expect(h.paths()).toEqual([]);
  });

  it.each([
    { media: () => new Response(bytes, { headers: { "content-type": "image/png" } }), error: /MP4 file/ },
    { media: () => new Response(null, { headers: { "content-length": "300000001" } }), error: /allowed size/ },
    { media: () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/blocked" } }), error: /private or internal/ },
  ])("rejects unsuitable source responses before requesting a service token", async ({ media, error }) => {
    const h = videoFixture({ media });
    await expect(h.publish()).rejects.toThrow(error);
    expect(h.paths()).toEqual(["/xrpc/com.atproto.server.createSession", "/approved.MP4"]);
  });

  it("requires the account's PDS when login used the gateway", async () => {
    const h = videoFixture({ sessionWithoutPds: true });
    await expect(h.publish()).rejects.toThrow(/did not identify this account's video upload server/);
    expect(h.paths()).toEqual(["/xrpc/com.atproto.server.createSession", "/approved.MP4"]);
  });

  it("refuses to forward the account credential through a PDS redirect", async () => {
    const h = videoFixture({
      authorization: () => new Response(null, { status: 302, headers: { location: "https://different.example.com/forward" } }),
    });
    await expect(h.publish()).rejects.toThrow(/redirect is not permitted/);
    expect(h.paths().at(-1)).toBe("/xrpc/com.atproto.server.getServiceAuth");
  });

  it.each([
    { upload: () => new Response(null, { status: 307, headers: { location: "https://different.example.com/forward" } }), error: /redirect is not permitted/ },
    { upload: () => Response.json({ jobStatus: { ...completed, did: "did:plc:another" } }), error: /invalid video processing receipt/ },
    { upload: () => Response.json({ ...completed, blob: { ...blob, mimeType: "image/png" } }), error: /invalid processed video blob/ },
    { upload: () => Response.json({ ...completed, state: "JOB_STATE_FAILED", blob: undefined, message: "sensitive-provider-message" }), error: /No post was sent/ },
    { upload: () => Response.json({ jobStatus: { error: "unconfirmed_email" } }, { status: 400 }), error: /Verify the email/ },
  ])("stops before posting if video preprocessing fails or the receipt is invalid", async ({ upload, error }) => {
    const h = videoFixture({ upload });
    await expect(h.publish()).rejects.toThrow(error);
    expect(h.paths().at(-1)).toBe("/xrpc/app.bsky.video.uploadVideo");
  });

  it.each([
    () => { throw new TypeError("fetch failed"); },
    () => Response.json({ error: "sensitive-provider-message" }, { status: 503 }),
    () => Response.json({ uri: "at://did:plc:other/app.bsky.feed.post/video", cid }),
  ])("never repeats createRecord after an uncertain response", async (post) => {
    const h = videoFixture({ post });
    await expect(publishWithRetry(h.publish, { sleep: async () => undefined }))
      .rejects.toBeInstanceOf(PublishOutcomeUnknown);
    expect(h.paths().filter((path) => path.endsWith("createRecord"))).toHaveLength(1);
    expect(h.paths().filter((path) => path.endsWith("uploadVideo"))).toHaveLength(1);
  });
});
