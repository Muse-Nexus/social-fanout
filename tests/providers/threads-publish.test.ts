import { describe, expect, it, vi } from "vitest";
import { createThreadsProvider } from "../../src/providers/threads.js";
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

describe("Threads native publish", () => {
  it("publishes a TEXT post directly from the container call", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "thread-789" } },
    ]);
    const provider = createThreadsProvider({
      appId: "app",
      appSecret: "secret",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        userId: "1234567890",
      }),
    });

    const result = await provider.publishPost({
      accountId: "th-acct",
      platform: "threads",
      text: "hello threads",
      connectionId: "conn-1",
    });

    expect(result).toEqual({
      ok: true,
      provider: "threads",
      providerPostId: "thread-789",
      status: "published",
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(calls.length).toBe(1);
    expect(String(calls[0][0])).toContain(
      "graph.threads.net/v1.0/1234567890/threads",
    );
    const containerBody = String(calls[0][1].body);
    expect(containerBody).toContain("media_type=TEXT");
    expect(containerBody).toContain("text=hello+threads");
    expect(containerBody).toContain("auto_publish_text=true");
  });

  it("falls back to the app-scoped me endpoint for text publishing", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 400,
        body: { error: { message: "Unsupported post request" } },
      },
      { ok: true, status: 200, body: { id: "thread-me" } },
    ]);
    const provider = createThreadsProvider({
      appId: "app",
      appSecret: "secret",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        userId: "36000000000000530",
      }),
    });

    const result = await provider.publishPost({
      accountId: "th-acct",
      platform: "threads",
      text: "hello threads",
      connectionId: "conn-1",
    });

    expect(result.providerPostId).toBe("thread-me");
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(String(calls[0][0])).toContain(
      "graph.threads.net/v1.0/36000000000000530/threads",
    );
    expect(String(calls[1][0])).toContain("graph.threads.net/v1.0/me/threads");
    expect(calls).toHaveLength(2);
  });

  it("recreates an image container under me when publish rejects the numeric identity", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "container-numeric" } },
      {
        ok: false,
        status: 400,
        body: { error: { message: "The requested resource does not exist" } },
      },
      { ok: true, status: 200, body: { id: "container-me" } },
      { ok: true, status: 200, body: { id: "thread-me" } },
    ]);
    const provider = createThreadsProvider({
      appId: "app",
      appSecret: "secret",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        userId: "36000000000000530",
      }),
    });

    const result = await provider.publishPost({
      accountId: "th-acct",
      platform: "threads",
      text: "hello threads",
      mediaUrls: ["https://cdn.example.com/retry.jpg"],
      connectionId: "conn-1",
    });

    expect(result.providerPostId).toBe("thread-me");
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(String(calls[0][0])).toContain("/36000000000000530/threads");
    expect(String(calls[1][0])).toContain("/36000000000000530/threads_publish");
    expect(String(calls[2][0])).toContain("/me/threads");
    expect(String(calls[3][0])).toContain("/me/threads_publish");
  });

  it("creates an IMAGE container when mediaUrls is provided", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "ctr-img" } },
      { ok: true, status: 200, body: { id: "thread-img-ok" } },
    ]);
    const provider = createThreadsProvider({
      appId: "app",
      appSecret: "secret",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        user: { id: "555" },
      }),
    });

    const result = await provider.publishPost({
      accountId: "th-acct",
      platform: "threads",
      text: "with image",
      mediaUrls: ["https://cdn.example.com/cat.jpg?caption=clip.mp4"],
      connectionId: "conn-2",
    });

    expect(result.providerPostId).toBe("thread-img-ok");
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    const containerBody = String(calls[0][1].body);
    expect(containerBody).toContain("media_type=IMAGE");
    expect(containerBody).toContain(
      "image_url=https%3A%2F%2Fcdn.example.com%2Fcat.jpg",
    );
  });

  it("rejects publish to non-threads platform", async () => {
    const provider = createThreadsProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "x", userId: "1" }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "facebook",
        text: "no",
        connectionId: "c",
      }),
    ).rejects.toThrow(/cannot publish/);
  });

  it("requires a connectionId", async () => {
    const provider = createThreadsProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "x", userId: "1" }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "threads",
        text: "hello",
      } as any),
    ).rejects.toThrow(/connectionId/);
  });

  it("requires text or media", async () => {
    const provider = createThreadsProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "x", userId: "1" }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "threads",
        text: "",
        connectionId: "c",
      }),
    ).rejects.toThrow(/text or .* mediaUrl/i);
  });

  it("publishes a reviewed image with the exact profile id when the stored id was rounded", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "container-1" } },
      { ok: true, status: 200, body: { id: "18000000000000001" } },
    ]);
    const provider = createThreadsProvider({ appId: "a", appSecret: "s", redirectUri: "https://example.com/cb", fetchImpl });
    // Rows saved before the fix: userId lost precision, user.id from /me is exact.
    const credentials = { accessToken: "tok", userId: "36000000000000530", user: { id: "36000000000000526" } };

    expect(provider.resolveStrictPublishTarget!(credentials)).toEqual({ platform: "threads", kind: "account", id: "36000000000000526" });
    const result = await provider.publishStrictPost!(
      { accountId: "c", connectionId: "c", platform: "threads", text: "Reviewed", mediaUrls: ["https://media.example/a.jpg"] },
      credentials,
    );

    expect(result.providerPostId).toBe("18000000000000001");
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls;
    expect(String(calls[0][0])).toContain("/v1.0/36000000000000526/threads");
    expect(String(calls[1][0])).toContain("/v1.0/36000000000000526/threads_publish");
  });

  it("keeps a stored Threads id that is a different number from the profile id", async () => {
    const provider = createThreadsProvider({ appId: "a", appSecret: "s", redirectUri: "https://example.com/cb" });
    expect(provider.resolveStrictPublishTarget!({ accessToken: "tok", userId: "1234567890", user: { id: "1234567891" } }))
      .toEqual({ platform: "threads", kind: "account", id: "1234567890" });
  });

  it("surfaces Threads API errors with the provider message", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 400,
        body: { error: { message: "Invalid media_type" } },
      },
    ]);
    const provider = createThreadsProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok", userId: "9" }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "threads",
        text: "hello",
        connectionId: "c",
      }),
    ).rejects.toThrow(/container creation failed: 400.*Invalid media_type/);
  });
});

it("publishes one Threads video after the container is finished", async () => {
  const fetchImpl = makeFetch([
    { ok: true, status: 200, body: { id: "video-container" } },
    { ok: true, status: 200, body: { status: "FINISHED" } },
    { ok: true, status: 200, body: { id: "video-post" } },
  ]);
  const threads = createThreadsProvider({
    fetchImpl,
    resolveCredentials: async () => ({ accessToken: "fixture", userId: "123" }),
  });
  const mediaUrl = "https://cdn.example.test/clip.mp4?v=1";
  await expect(threads.publishPost({
    accountId: "a", connectionId: "c", platform: "threads", text: "Fixture", mediaUrls: [mediaUrl],
  })).resolves.toMatchObject({ providerPostId: "video-post", status: "published" });
  const calls = vi.mocked(fetchImpl).mock.calls;
  const params = new URLSearchParams(String(calls[0]?.[1]?.body));
  expect(params.get("media_type")).toBe("VIDEO");
  expect(params.get("video_url")).toBe(mediaUrl);
  expect(params.get("is_carousel_item")).toBeNull();
  expect(String(calls[1]?.[0])).toContain("/video-container?");
  expect(String(calls[2]?.[0])).toContain("/threads_publish");
});

describe("Threads carousel publish", () => {
  function carouselFetch(opts: { statuses?: string[]; statusResponse?: Response; publishResponse?: Response } = {}) {
    const statuses = [...(opts.statuses ?? [])];
    let child = 0;
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (url.endsWith("/threads") && body.get("is_carousel_item") === "true") {
        child += 1;
        return Response.json({ id: `item-${child}` });
      }
      if (url.endsWith("/threads") && body.get("media_type") === "CAROUSEL") {
        return Response.json({ id: "parent-1" });
      }
      if (url.endsWith("/threads_publish")) return opts.publishResponse ?? Response.json({ id: "post-99" });
      if (url.includes("fields=status")) {
        return opts.statusResponse ?? Response.json({ status: statuses.shift() ?? "FINISHED" });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as ReturnType<typeof vi.fn> & typeof fetch;
  }

  const provider = (fetchImpl: typeof fetch) =>
    createThreadsProvider({
      fetchImpl,
      sleep: async () => {},
      resolveCredentials: async () => ({ accessToken: "tok", userId: "1234567890" }),
    });

  it("publishes 2+ images as one CAROUSEL with the text on the parent", async () => {
    const fetchImpl = carouselFetch();
    const urls = ["https://cdn.example.com/a.jpg?v=1", "https://cdn.example.com/b.jpg", "https://cdn.example.com/c.mp4"];
    const result = await provider(fetchImpl).publishPost({
      accountId: "a", connectionId: "c", platform: "threads", text: "Black Friday", mediaUrls: urls,
    });
    expect(result).toEqual({ ok: true, provider: "threads", providerPostId: "post-99", status: "published" });

    const calls = (fetchImpl as any).mock.calls as any[][];
    const posts = calls.filter((c) => c[1]?.method === "POST").map((c) => ({ url: String(c[0]), body: new URLSearchParams(String(c[1].body)) }));
    const items = posts.filter((p) => p.body.get("is_carousel_item") === "true");
    expect(items).toHaveLength(3);
    expect(items.every((p) => !p.body.has("text"))).toBe(true);
    expect(items.map((p) => p.body.get("image_url") ?? p.body.get("video_url")).sort()).toEqual([...urls].sort());
    expect(items.find((p) => p.body.get("video_url"))?.body.get("media_type")).toBe("VIDEO");
    const parent = posts.find((p) => p.body.get("media_type") === "CAROUSEL")!;
    expect(parent.url).toContain("/v1.0/1234567890/threads");
    expect(parent.body.get("children")).toBe("item-1,item-2,item-3");
    expect(parent.body.get("text")).toBe("Black Friday");
    const publish = posts.find((p) => p.url.endsWith("/threads_publish"))!;
    expect(publish.body.get("creation_id")).toBe("parent-1");
  });

  it("publishes all 20 carousel children in input order", async () => {
    const fetchImpl = carouselFetch();
    const mediaUrls = Array.from({ length: 20 }, (_, index) => `https://cdn.example.test/${index}.jpg`);
    await expect(provider(fetchImpl).publishPost({
      accountId: "a", connectionId: "c", platform: "threads", text: "Fixture", mediaUrls,
    })).resolves.toMatchObject({ providerPostId: "post-99" });
    const submittedBodies = fetchImpl.mock.calls.flatMap(([, init]) =>
      init?.method === "POST" ? [new URLSearchParams(String(init.body))] : [],
    );
    expect(submittedBodies.filter((body) => body.get("is_carousel_item") === "true")
      .map((body) => body.get("image_url"))).toEqual(mediaUrls);
    expect(submittedBodies.find((body) => body.get("media_type") === "CAROUSEL")?.get("children"))
      .toBe(Array.from({ length: 20 }, (_, index) => `item-${index + 1}`).join(","));
    expect(submittedBodies.filter((body) => body.has("creation_id"))).toHaveLength(1);
  });

  it("waits for IN_PROGRESS items before creating the parent", async () => {
    const fetchImpl = carouselFetch({ statuses: ["IN_PROGRESS", "IN_PROGRESS"] });
    await provider(fetchImpl).publishPost({
      accountId: "a", connectionId: "c", platform: "threads", text: "t", mediaUrls: ["https://x/a.jpg", "https://x/b.jpg"],
    });
    const statusReads = ((fetchImpl as any).mock.calls as any[][]).filter((c) => String(c[0]).includes("fields=status"));
    expect(statusReads.length).toBeGreaterThanOrEqual(5);
  });

  it("requires a successful readiness lookup before creating the parent", async () => {
    const fetchImpl = carouselFetch({ statusResponse: Response.json({}, { status: 429 }) });
    await expect(provider(fetchImpl).publishPost({
      accountId: "a", connectionId: "c", platform: "threads", text: "Synthetic carousel",
      mediaUrls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
    })).rejects.toThrow("Threads media status lookup failed: 429");
    expect(fetchImpl.mock.calls).toHaveLength(4);
    expect(fetchImpl.mock.calls.every(([url]) => !String(url).endsWith("/threads_publish"))).toBe(true);
  });

  it.each([400, 503])("does not replay an ambiguous carousel publish response (%i)", async (status) => {
    const fetchImpl = carouselFetch({
      publishResponse: Response.json({ id: "possible-post", error: { message: "Unsupported post request" } }, { status }),
    });
    const threads = provider(fetchImpl);
    await expect(publishWithRetry(() => threads.publishPost({
      accountId: "a", connectionId: "c", platform: "threads", text: "Synthetic carousel",
      mediaUrls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
    }), { sleep: async () => {} })).rejects.toThrow("Threads media publication could not be confirmed");
    expect(fetchImpl.mock.calls).toHaveLength(7);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/threads_publish"))).toHaveLength(1);
  });

  it("fails with Threads' reason when an item container errors", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("fields=status")) return Response.json({ status: "ERROR", error_message: "Unsupported image" });
      if (init?.method === "POST" && url.endsWith("/threads")) return Response.json({ id: "item" });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    await expect(
      provider(fetchImpl).publishPost({ accountId: "a", connectionId: "c", platform: "threads", text: "t", mediaUrls: ["https://x/a.jpg", "https://x/b.jpg"] }),
    ).rejects.toThrow("Threads media container error before publish: Unsupported image");
  });
});

describe("Threads container creation retry", () => {
  const unknown = Response.json({ error: { message: "An unknown error occurred", code: 1 } }, { status: 400 });
  const urls = ["https://x/a.jpg", "https://x/b.jpg"];
  function flakyCarouselFetch(failures: number) {
    let left = failures;
    let child = 0;
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (url.endsWith("/threads") && body.get("is_carousel_item") === "true") {
        if (left > 0) { left -= 1; return unknown.clone(); }
        child += 1;
        return Response.json({ id: `item-${child}` });
      }
      if (url.endsWith("/threads") && body.get("media_type") === "CAROUSEL") return Response.json({ id: "parent-1" });
      if (url.endsWith("/threads_publish")) return Response.json({ id: "post-1" });
      if (url.includes("fields=status")) return Response.json({ status: "FINISHED" });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
  }
  const make = (fetchImpl: typeof fetch, sleep = vi.fn(async () => {})) => ({
    sleep,
    provider: createThreadsProvider({ fetchImpl, sleep, resolveCredentials: async () => ({ accessToken: "tok", userId: "123" }) }),
  });

  it("retries Threads' one-off unknown error while setting up a carousel and publishes once", async () => {
    const fetchImpl = flakyCarouselFetch(2);
    const { provider, sleep } = make(fetchImpl);
    const result = await provider.publishPost({ accountId: "a", connectionId: "c", platform: "threads", text: "t", mediaUrls: urls });
    expect(result.providerPostId).toBe("post-1");
    expect(sleep).toHaveBeenCalledWith(2_000);
    expect(sleep).toHaveBeenCalledWith(5_000);
    const publishes = ((fetchImpl as any).mock.calls as any[][]).filter((c) => String(c[0]).endsWith("/threads_publish"));
    expect(publishes).toHaveLength(1);
  });

  it("gives up after three attempts with Threads' message", async () => {
    const { provider } = make(flakyCarouselFetch(3));
    await expect(provider.publishPost({ accountId: "a", connectionId: "c", platform: "threads", text: "t", mediaUrls: urls }))
      .rejects.toThrow("Threads container creation failed: 400 (An unknown error occurred)");
  });

  it("does not retry a single-attempt request", async () => {
    const fetchImpl = flakyCarouselFetch(1);
    const { provider, sleep } = make(fetchImpl);
    await expect(provider.publishPost({ accountId: "a", connectionId: "c", platform: "threads", text: "t", mediaUrls: urls, connectorRetryPolicy: "single-attempt" } as any))
      .rejects.toThrow("unknown error");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry a permanent error", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ error: { message: "Invalid parameter", code: 100 } }, { status: 400 })) as unknown as typeof fetch;
    const { provider, sleep } = make(fetchImpl);
    await expect(provider.publishPost({ accountId: "a", connectionId: "c", platform: "threads", text: "t", mediaUrls: urls })).rejects.toThrow("Invalid parameter");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("never retries a text post, which publishes on creation", async () => {
    const fetchImpl = vi.fn(async () => unknown.clone()) as unknown as typeof fetch;
    const { provider, sleep } = make(fetchImpl);
    await expect(provider.publishPost({ accountId: "a", connectionId: "c", platform: "threads", text: "hello" })).rejects.toThrow("unknown error");
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("Threads container failure detail", () => {
  it("names the failing carousel item and Meta's codes", async () => {
    let n = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (String(input).endsWith("/threads") && body.get("is_carousel_item") === "true") {
        n += 1;
        if (n === 1) return Response.json({ id: "item-1" });
        return Response.json({ error: { message: "Invalid parameter", code: 100, error_subcode: 2207052, fbtrace_id: "AbC", error_user_msg: "Media download failed" } }, { status: 400 });
      }
      throw new Error(`unexpected ${String(input)}`);
    }) as unknown as typeof fetch;
    const provider = createThreadsProvider({ fetchImpl, sleep: async () => {}, resolveCredentials: async () => ({ accessToken: "tok", userId: "123" }) });
    await expect(provider.publishPost({ accountId: "a", connectionId: "c", platform: "threads", text: "t", mediaUrls: ["https://x/a.jpg", "https://x/b.jpg"] }))
      .rejects.toThrow("Threads container creation failed: 400 (Invalid parameter) [carousel item 2 of 2; detail: Media download failed; code 100; subcode 2207052; trace AbC]");
  });
});
