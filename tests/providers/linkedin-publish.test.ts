import { describe, expect, it, vi } from "vitest";
import { createLinkedInProvider } from "../../src/providers/linkedin.js";
import { publishWithRetry } from "../../src/lib/publish-retry.js";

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

describe("LinkedIn native publish (UGC)", () => {
  it("posts to /v2/ugcPosts and returns the URN from x-restli-id", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 201,
        body: {},
        headers: { "x-restli-id": "urn:li:share:7000000000000000000" },
      },
    ]);
    const provider = createLinkedInProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        user: { sub: "abc123" },
      }),
    });

    const result = await provider.publishPost({
      accountId: "li-acct",
      platform: "linkedin",
      text: "hello world",
      connectionId: "conn-1",
    });

    expect(result).toEqual({
      ok: true,
      provider: "linkedin",
      providerPostId: "urn:li:share:7000000000000000000",
      status: "published",
    });
    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0] as [string, RequestInit];
    expect(call[0]).toBe("https://api.linkedin.com/v2/ugcPosts");
    expect((call[1].headers as Record<string, string>).Authorization).toBe(
      "Bearer tok",
    );
    expect(
      (call[1].headers as Record<string, string>)["X-Restli-Protocol-Version"],
    ).toBe("2.0.0");
    const body = JSON.parse(String(call[1].body));
    expect(body.author).toBe("urn:li:person:abc123");
    expect(
      body.specificContent["com.linkedin.ugc.ShareContent"].shareCommentary
        .text,
    ).toBe("hello world");
    expect(body.lifecycleState).toBe("PUBLISHED");
  });

  it("falls back to body.id when x-restli-id is absent", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 201, body: { id: "urn:li:share:42" } },
    ]);
    const provider = createLinkedInProvider({
      id: "linkedin-pages",
      name: "LinkedIn Pages",
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        user: { sub: "abc123" },
      }),
    });
    const result = await provider.publishPost({
      accountId: "li-acct",
      platform: "linkedin",
      text: "hi",
      connectionId: "conn-1",
    });
    expect(result.providerPostId).toBe("urn:li:share:42");
  });

  it("posts company Page text through the current Posts API", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 201,
        body: {},
        headers: { "x-restli-id": "urn:li:share:7100000000000000000" },
      },
    ]);
    const provider = createLinkedInProvider({
      id: "linkedin-pages",
      name: "LinkedIn Pages",
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      apiVersion: "202510",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        organizationUrn: "urn:li:organization:12345",
      }),
    });

    const result = await provider.publishPost({
      accountId: "li-page",
      platform: "linkedin",
      text: "company page update",
      connectionId: "conn-page",
    });

    expect(result.providerPostId).toBe("urn:li:share:7100000000000000000");
    expect(result.provider).toBe("linkedin-pages");
    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0] as [string, RequestInit];
    expect(call[0]).toBe("https://api.linkedin.com/rest/posts");
    expect(
      (call[1].headers as Record<string, string>)["Linkedin-Version"],
    ).toBe("202510");
    const body = JSON.parse(String(call[1].body));
    expect(body.author).toBe("urn:li:organization:12345");
    expect(body.commentary).toBe("company page update");
    expect(body.distribution.feedDistribution).toBe("MAIN_FEED");
    expect(body.lifecycleState).toBe("PUBLISHED");
  });

  it("rejects when credentials are missing the member sub", async () => {
    const provider = createLinkedInProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });
    await expect(
      provider.publishPost({
        accountId: "li-acct",
        platform: "linkedin",
        text: "hi",
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/member id/);
  });

  it("rejects when text is empty", async () => {
    const provider = createLinkedInProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({
        accessToken: "tok",
        user: { sub: "abc123" },
      }),
    });
    await expect(
      provider.publishPost({
        accountId: "li-acct",
        platform: "linkedin",
        text: "",
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/requires text/);
  });

  it("surfaces LinkedIn API errors with status and message", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 401,
        body: { message: "Invalid access token" },
      },
    ]);
    const provider = createLinkedInProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        user: { sub: "abc123" },
      }),
    });
    await expect(
      provider.publishPost({
        accountId: "li-acct",
        platform: "linkedin",
        text: "hi",
        connectionId: "conn-1",
      }),
    ).rejects.toThrow(/LinkedIn UGC post failed: 401/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Media publish (Images API → /rest/posts content block)
// ─────────────────────────────────────────────────────────────────────────────

function mediaResponse(r: {
  status: number;
  body?: unknown;
  contentType?: string;
  headers?: Record<string, string>;
}): Response {
  return new Response(
    r.contentType ? new Uint8Array(8) : JSON.stringify(r.body ?? {}),
    {
      status: r.status,
      headers: {
        ...(r.contentType ? { "content-type": r.contentType } : {}),
        ...(r.headers ?? {}),
      },
    },
  );
}

describe("LinkedIn media publish", () => {
  it("uploads an image and publishes a member post via /rest/posts with content.media", async () => {
    let imageCounter = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/rest/images?action=initializeUpload")) {
        imageCounter++;
        return mediaResponse({
          status: 200,
          body: {
            value: {
              uploadUrl: `https://media-upload.linkedin.com/u${imageCounter}`,
              image: `urn:li:image:img-${imageCounter}`,
            },
          },
        });
      }
      if (url.startsWith("https://cdn.example.com/")) {
        return mediaResponse({ status: 200, contentType: "image/png" });
      }
      if (url.startsWith("https://media-upload.linkedin.com/")) {
        return mediaResponse({ status: 201 });
      }
      if (url === "https://api.linkedin.com/rest/posts") {
        return mediaResponse({
          status: 201,
          headers: { "x-restli-id": "urn:li:share:9001" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const provider = createLinkedInProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        user: { sub: "abc123" },
      }),
    });

    const result = await provider.publishPost({
      accountId: "li-acct",
      platform: "linkedin",
      text: "with image",
      connectionId: "conn-1",
      mediaUrls: ["https://cdn.example.com/pic.png"],
    });

    expect(result.providerPostId).toBe("urn:li:share:9001");
    const calls = (
      fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }
    ).mock.calls;
    // Media posts must NOT go through legacy ugcPosts.
    expect(calls.some(([u]) => u.includes("ugcPosts"))).toBe(false);
    const postCall = calls.find(
      ([u]) => u === "https://api.linkedin.com/rest/posts",
    )!;
    const body = JSON.parse(String(postCall[1].body));
    expect(body.author).toBe("urn:li:person:abc123");
    expect(body.commentary).toBe("with image");
    expect(body.content).toEqual({ media: { id: "urn:li:image:img-1" } });
    // initializeUpload used the member URN as owner.
    const initCall = calls.find(([u]) =>
      u.includes("action=initializeUpload"),
    )!;
    const initBody = JSON.parse(String(initCall[1].body));
    expect(initBody.initializeUploadRequest.owner).toBe(
      "urn:li:person:abc123",
    );
  });

  it("publishes an organization post with two images as content.multiImage", async () => {
    let imageCounter = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/rest/images?action=initializeUpload")) {
        imageCounter++;
        return mediaResponse({
          status: 200,
          body: {
            value: {
              uploadUrl: `https://media-upload.linkedin.com/u${imageCounter}`,
              image: `urn:li:image:img-${imageCounter}`,
            },
          },
        });
      }
      if (url.startsWith("https://cdn.example.com/")) {
        return mediaResponse({ status: 200, contentType: "image/jpeg" });
      }
      if (url.startsWith("https://media-upload.linkedin.com/")) {
        return mediaResponse({ status: 201 });
      }
      if (url === "https://api.linkedin.com/rest/posts") {
        return mediaResponse({
          status: 201,
          headers: { "x-restli-id": "urn:li:share:9002" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const provider = createLinkedInProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        organizationUrn: "urn:li:organization:555",
      }),
    });

    const result = await provider.publishPost({
      accountId: "li-page",
      platform: "linkedin",
      text: "two images",
      connectionId: "conn-2",
      mediaUrls: [
        "https://cdn.example.com/a.jpg",
        "https://cdn.example.com/b.jpg",
      ],
    });

    expect(result.providerPostId).toBe("urn:li:share:9002");
    const calls = (
      fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }
    ).mock.calls;
    const postCall = calls.find(
      ([u]) => u === "https://api.linkedin.com/rest/posts",
    )!;
    const body = JSON.parse(String(postCall[1].body));
    expect(body.author).toBe("urn:li:organization:555");
    expect(body.content).toEqual({
      multiImage: {
        images: [{ id: "urn:li:image:img-1" }, { id: "urn:li:image:img-2" }],
      },
    });
  });

  it.each([
    { providerId: "linkedin", owner: "urn:li:person:abc", credentials: { user: { sub: "abc" } } },
    { providerId: "linkedin-pages", owner: "urn:li:organization:123", credentials: { organizationUrn: "urn:li:organization:123" } },
  ])("publishes 20 ordered images through $providerId with at most two uploads in flight", async ({ providerId, owner, credentials }) => {
    let nextImage = 0;
    let inFlight = 0;
    let peakInFlight = 0;
    let releaseFirst: () => void = () => {};
    const secondUploaded = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const postedIds: string[][] = [];
    const completionOrder: number[] = [];

    const fetchImpl: typeof fetch = async (request, init) => {
      const url = new URL(String(request));
      if (url.pathname === "/rest/images") {
        const index = nextImage++;
        peakInFlight = Math.max(peakInFlight, ++inFlight);
        expect(JSON.parse(String(init?.body)).initializeUploadRequest.owner).toBe(owner);
        return Response.json({ value: { uploadUrl: `https://media-upload.linkedin.com/${index}`, image: `urn:li:image:${index}` } });
      }
      if (url.hostname === "cdn.example.com") {
        const index = Number(url.pathname.slice(1).split(".")[0]);
        if (index === 0) await secondUploaded;
        return new Response(Uint8Array.of(index), { headers: { "content-type": "image/png" } });
      }
      if (url.hostname === "media-upload.linkedin.com") {
        const index = Number(url.pathname.slice(1));
        expect(init?.body).toBeInstanceOf(Blob);
        expect(init?.redirect).toBe("error");
        expect(Array.from(new Uint8Array(await (init?.body as Blob).arrayBuffer()))).toEqual([index]);
        inFlight--;
        completionOrder.push(index);
        if (index === 1) releaseFirst();
        return new Response(null, { status: 201 });
      }
      if (url.pathname === "/rest/posts") {
        const body = JSON.parse(String(init?.body));
        expect(body.author).toBe(owner);
        expect(inFlight).toBe(0);
        postedIds.push(body.content.multiImage.images.map(({ id }: { id: string }) => id));
        return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:fixture" } });
      }
      throw Error("Unexpected HTTP fixture request");
    };

    const provider = createLinkedInProvider({
      id: providerId,
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "synthetic", ...credentials }),
    });
    const req = {
      accountId: "li-acct",
      platform: "linkedin" as const,
      text: "Synthetic ordered gallery",
      connectionId: "conn-1",
      mediaUrls: Array.from({ length: 20 }, (_, index) => `https://cdn.example.com/${index}.png`),
    };
    await expect(provider.publishPost(req)).resolves.toMatchObject({ provider: providerId, providerPostId: "urn:li:share:fixture" });
    expect(peakInFlight).toBe(2);
    expect(completionOrder[0]).toBe(1);
    expect(postedIds).toEqual([req.mediaUrls.map((_, index) => `urn:li:image:${index}`)]);
  });

  it("rejects an invalid upload destination before sending image data or credentials to it", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (request) => {
      expect(new URL(String(request)).pathname).toBe("/rest/images");
      return Response.json({ value: { uploadUrl: "https://upload.example.net/fixture", image: "urn:li:image:fixture" } });
    });
    const provider = createLinkedInProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "synthetic", memberId: "abc" }),
    });

    await expect(provider.publishPost({
      accountId: "li-acct",
      platform: "linkedin",
      text: "Synthetic image gallery",
      connectionId: "conn-1",
      mediaUrls: ["https://cdn.example.com/1.png", "https://cdn.example.com/2.png"],
    })).rejects.toThrow("invalid image upload destination");
    expect(fetchImpl.mock.calls.map(([path]) => new URL(String(path)).hostname))
      .toEqual(["api.linkedin.com", "api.linkedin.com"]);
  });

  it("rejects 21 ordinary or 10 reviewed images before any network call", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createLinkedInProvider({ fetchImpl });
    const request = {
      accountId: "li-acct",
      platform: "linkedin" as const,
      text: "Synthetic image batch",
      connectionId: "conn-1",
      mediaUrls: Array.from({ length: 21 }, (_, index) => `https://cdn.example.com/${index}.png`),
    };
    await expect(provider.publishPost(request)).rejects.toThrow(/up to 20 images/);
    await expect(provider.publishStrictPost!(
      { ...request, mediaUrls: request.mediaUrls.slice(0, 10) },
      { accessToken: "synthetic", memberId: "abc" },
    )).rejects.toThrow(/up to 9 images/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["failed upload", "lost publish response", "missing post identifier"])(
    "never publishes or automatically resends an ordinary gallery after a %s",
    async (failure) => {
      const fetchImpl = vi.fn<typeof fetch>(async (request, init) => {
        const url = new URL(String(request));
        if (url.pathname === "/rest/images") {
          return Response.json({ value: { uploadUrl: "https://media-upload.linkedin.com/fixture", image: "urn:li:image:fixture" } });
        }
        if (url.hostname === "cdn.example.com") {
          return new Response(Uint8Array.of(1), { headers: { "content-type": "image/png" } });
        }
        if (url.hostname === "media-upload.linkedin.com") {
          expect(init?.signal).toBeDefined();
          return new Response(null, { status: failure === "failed upload" ? 400 : 201 });
        }
        if (url.pathname === "/rest/posts") {
          if (failure === "lost publish response") throw new Error("network connection reset");
          return new Response(null, { status: 201 });
        }
        throw Error("Unexpected HTTP fixture request");
      });
      const provider = createLinkedInProvider({
        fetchImpl,
        resolveCredentials: async () => ({ accessToken: "synthetic", memberId: "abc" }),
      });
      const send = () => provider.publishPost({
        accountId: "li-acct",
        platform: "linkedin",
        text: "Synthetic image gallery",
        connectionId: "conn-1",
        mediaUrls: ["https://cdn.example.com/1.png", "https://cdn.example.com/2.png"],
      });
      await expect(publishWithRetry(send, { sleep: async () => undefined }))
        .rejects.toThrow(failure === "failed upload" ? "binary upload failed" : "could not be confirmed");
      expect(fetchImpl.mock.calls.filter(([path]) => String(path) === "https://api.linkedin.com/rest/posts"))
        .toHaveLength(failure === "failed upload" ? 0 : 1);
      expect(fetchImpl.mock.calls.filter(([path]) => String(path).includes("initializeUpload"))).toHaveLength(2);
    },
  );

  it("rejects non-MP4 video URLs before any network call", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const provider = createLinkedInProvider({
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        user: { sub: "abc123" },
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "li-acct",
        platform: "linkedin",
        text: "video attempt",
        connectionId: "conn-1",
        mediaUrls: ["https://cdn.example.com/clip.mov"],
      }),
    ).rejects.toThrow(/one MP4 URL and no other media/);
    expect(
      (fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls,
    ).toHaveLength(0);
  });
});


describe("LinkedIn refresh failure diagnostics", () => {
  it("requests reconnect without inferring enrollment or logging provider data", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fetchImpl = makeFetch([{ ok: false, status: 503, body: { error: "private-refresh-secret" } }]);
      const provider = createLinkedInProvider({
        clientId: "id", clientSecret: "sec", redirectUri: "https://example.com/cb", fetchImpl,
        resolveCredentials: async () => ({ accessToken: "old", refreshToken: "refresh", expiresAt: 1, user: { sub: "abc123" } }),
      });
      const failure = await provider.publishPost({ accountId: "li-acct", platform: "linkedin", text: "hello", connectionId: "conn-1" }).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "linkedin_reconnect_required" });
      expect((failure as Error).message).not.toContain("not enrolled");
      expect((failure as Error).message).toContain("Reconnect");
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-refresh-secret");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally { log.mockRestore(); }
  });
});
