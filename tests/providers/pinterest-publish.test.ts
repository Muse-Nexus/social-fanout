import { afterEach, describe, expect, it, vi } from "vitest";
import { publishWithRetry } from "../../src/lib/publish-retry.js";
import { createPinterestProvider } from "../../src/providers/pinterest.js";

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
    return {
      ok: r.ok,
      status: r.status,
      headers: new Headers(r.headers),
      json: async () => r.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const originalPinterestApiBaseUrl = process.env.PINTEREST_API_BASE_URL;

afterEach(() => {
  if (originalPinterestApiBaseUrl === undefined) {
    delete process.env.PINTEREST_API_BASE_URL;
  } else {
    process.env.PINTEREST_API_BASE_URL = originalPinterestApiBaseUrl;
  }
});

describe("Pinterest native publish", () => {
  it("lists safe Board targets live for explicit destination selection", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          items: [
            { id: "111222333", name: "Launches", privacy: "SECRET" },
            {
              id: "444555666",
              name: "Product",
              privacy: "PUBLIC",
              owner: { username: "brand_owner" },
            },
            { id: "777888999", name: "Unknown visibility" },
          ],
        },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(provider.listPublishingTargets?.("conn-boards")).resolves.toEqual(
      [
        {
          id: "444555666",
          name: "Product",
          ownerUsername: "brand_owner",
        },
      ],
    );
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(String(calls[0][0])).toContain("/v5/boards?page_size=25");
    expect(calls[0][1].headers.Authorization).toBe("Bearer tok");
  });

  it("filters provider-confirmed Sandbox Boards leaked by the production list", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          items: [
            {
              id: "100000000000000001",
              name: "Postfizz Sandbox",
              privacy: "PUBLIC",
            },
            {
              id: "444555666",
              name: "Production Board",
              privacy: "PUBLIC",
            },
          ],
        },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      sandboxBoardIds: ["100000000000000001"],
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(provider.listPublishingTargets?.("conn-boards")).resolves.toEqual(
      [{ id: "444555666", name: "Production Board" }],
    );
  });

  it("paginates Board targets so destinations beyond the first page are selectable", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          items: [
            {
              id: "111222333",
              name: "First page",
              privacy: "PUBLIC",
              owner: { username: "owner_one" },
            },
          ],
          bookmark: "next page",
        },
      },
      {
        ok: true,
        status: 200,
        body: {
          items: [
            {
              id: "444555666",
              name: "Second page",
              privacy: "PUBLIC",
              owner: { username: "owner_two" },
            },
          ],
        },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(provider.listPublishingTargets?.("conn-boards")).resolves.toEqual(
      [
        {
          id: "111222333",
          name: "First page",
          ownerUsername: "owner_one",
        },
        {
          id: "444555666",
          name: "Second page",
          ownerUsername: "owner_two",
        },
      ],
    );
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(String(calls[1][0])).toContain(
      "/v5/boards?page_size=25&bookmark=next+page",
    );
  });

  it("reads a returned Pin exactly once and returns only safe metadata proof", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          id: "654321654321654321",
          board_id: "123456123456123456",
          board_owner: { username: "MuseNexus" },
          is_owner: true,
          title: "SocialFanout Standard access verification",
          description:
            "Published through SocialFanout after Pinterest Standard access approval.",
          link: "https://socialfanout.com/",
          media: { media_type: "image" },
        },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "secret-token",
        refreshToken: "secret-refresh",
      }),
    });

    const receipt = await provider.verifyPinterestPin?.({
      connectionId: "conn_123",
      pinId: "654321654321654321",
      expectedBoardId: "123456123456123456",
      expectedOwnerUsername: "musenexus",
      expectedTitle: "SocialFanout Standard access verification",
      expectedDescription:
        "Published through SocialFanout after Pinterest Standard access approval.",
    });

    expect(receipt?.ok).toBe(true);
    expect(receipt?.requestCount).toBe(1);
    expect(receipt?.proofScope).toBe("metadata_only");
    expect(receipt?.requiresNativeImageVerification).toBe(true);
    expect(
      (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls,
    ).toHaveLength(1);
    expect(JSON.stringify(receipt)).not.toContain("secret-token");
    expect(JSON.stringify(receipt)).not.toContain("secret-refresh");
  });

  it("fails verification closed on mismatches without retrying", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          id: "654321654321654321",
          board_id: "999999999",
          board_owner: { username: "someone_else" },
          is_owner: false,
          title: "Expected title",
          description: "Expected description",
          media: { media_type: "image" },
        },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "secret-token" }),
    });
    const receipt = await provider.verifyPinterestPin?.({
      connectionId: "conn_123",
      pinId: "654321654321654321",
      expectedBoardId: "123456123456123456",
      expectedOwnerUsername: "musenexus",
      expectedTitle: "Expected title",
      expectedDescription: "Expected description",
    });
    expect(receipt?.ok).toBe(false);
    expect(receipt?.matches.boardId).toBe(false);
    expect(receipt?.matches.ownerUsername).toBe(false);
    expect(receipt?.matches.isOwner).toBe(false);
    expect(
      (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls,
    ).toHaveLength(1);
  });

  it("refuses non-production hosts before resolving credentials", async () => {
    for (const apiBaseUrl of [
      "https://api-sandbox.pinterest.com",
      "http://api.pinterest.com",
      "https://api.pinterest.com.evil.example",
    ]) {
      const resolveCredentials = vi.fn();
      const fetchImpl = vi.fn();
      const provider = createPinterestProvider({
        appId: "a",
        appSecret: "s",
        redirectUri: "https://example.com/cb",
        apiBaseUrl,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        resolveCredentials,
      });
      await expect(
        provider.verifyPinterestPin?.({
          connectionId: "conn_123",
          pinId: "654321654321654321",
          expectedBoardId: "123456123456123456",
          expectedOwnerUsername: "musenexus",
          expectedTitle: "Expected title",
          expectedDescription: "Expected description",
        }),
      ).rejects.toThrow(/non-production API host/i);
      expect(resolveCredentials).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("makes no provider request when verification credentials are missing", async () => {
    const fetchImpl = vi.fn();
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveCredentials: async () => undefined,
    });
    await expect(
      provider.verifyPinterestPin?.({
        connectionId: "conn_123",
        pinId: "654321654321654321",
        expectedBoardId: "123456123456123456",
        expectedOwnerUsername: "musenexus",
        expectedTitle: "Expected title",
        expectedDescription: "Expected description",
      }),
    ).rejects.toThrow(/fresh production OAuth reconnect/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces only the status after one failed verification read", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 401,
        body: { message: "token secret-token invalid" },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "secret-token" }),
    });
    await expect(
      provider.verifyPinterestPin?.({
        connectionId: "conn_123",
        pinId: "654321654321654321",
        expectedBoardId: "123456123456123456",
        expectedOwnerUsername: "musenexus",
        expectedTitle: "Expected title",
        expectedDescription: "Expected description",
      }),
    ).rejects.toThrow("Pinterest Pin read-back failed: 401");
    expect(
      (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls,
    ).toHaveLength(1);
  });

  it("creates a Pin against the explicit numeric Board id passed via pageId", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 201, body: { id: "pin_123" } },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    const result = await provider.publishPost({
      accountId: "conn-1",
      platform: "pinterest",
      pageId: "549755885175",
      text: "Pretty cat",
      subject: "Cat launch",
      mediaUrls: ["https://cdn.example.com/cat.jpg"],
      connectionId: "conn-1",
    });

    expect(result).toEqual({
      ok: true,
      provider: "pinterest",
      providerPostId: "pin_123",
      status: "published",
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    // The explicit Board id is used directly — no extra /v5/boards lookup.
    expect(calls.length).toBe(1);
    expect(String(calls[0][0])).toBe("https://api.pinterest.com/v5/pins");
    expect(calls[0][1].method).toBe("POST");
    expect(calls[0][1].headers.Authorization).toBe("Bearer tok");
    expect(calls[0][1].headers.Accept).toBe("application/json");
    const body = JSON.parse(String(calls[0][1].body));
    expect(body.board_id).toBe("549755885175");
    expect(body.media_source).toEqual({
      source_type: "image_url",
      url: "https://cdn.example.com/cat.jpg",
    });
    expect(body.description).toBe("Pretty cat");
    expect(body.title).toBe("Cat launch");
    // No destination link was requested, so none is sent.
    expect(Object.hasOwn(body, "link")).toBe(false);
  });

  it("sends the requested destination link with the Pin", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 201, body: { id: "pin_456" } },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await provider.publishPost({
      accountId: "conn-1",
      platform: "pinterest",
      pageId: "549755885175",
      text: "Pretty cat",
      subject: "Cat launch",
      link: "https://shop.example.com/cats?utm_source=pinterest",
      mediaUrls: ["https://cdn.example.com/cat.jpg"],
      connectionId: "conn-1",
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    const body = JSON.parse(String(calls[0][1].body));
    expect(body.link).toBe("https://shop.example.com/cats?utm_source=pinterest");
  });

  it("blocks direct production publication to a confirmed Sandbox Board", async () => {
    const fetchImpl = makeFetch([]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      sandboxBoardIds: ["100000000000000001"],
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.publishPost({
        accountId: "conn-production",
        platform: "pinterest",
        pageId: "100000000000000001",
        text: "Do not cross environments",
        mediaUrls: ["https://cdn.example.com/image.jpg"],
        connectionId: "conn-production",
      }),
    ).rejects.toThrow(/Sandbox Board exposed by Pinterest's production listing/);
    expect(
      (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls,
    ).toHaveLength(0);
  });

  it("uses the sandbox API base URL when configured by env", async () => {
    process.env.PINTEREST_API_BASE_URL = "https://api-sandbox.pinterest.com";
    const fetchImpl = makeFetch([
      { ok: true, status: 201, body: { id: "pin_sandbox" } },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      sandboxBoardIds: ["549755885175"],
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    const result = await provider.publishPost({
      accountId: "conn-sandbox",
      platform: "pinterest",
      pageId: "549755885175",
      text: "Sandbox pin",
      mediaUrls: ["https://cdn.example.com/sandbox.jpg"],
      connectionId: "conn-sandbox",
    });

    expect(result.providerPostId).toBe("pin_sandbox");
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(String(calls[0][0])).toBe(
      "https://api-sandbox.pinterest.com/v5/pins",
    );
  });

  it("uses an explicit API base URL option before env", async () => {
    process.env.PINTEREST_API_BASE_URL = "https://api-sandbox.pinterest.com";
    const fetchImpl = makeFetch([
      { ok: true, status: 201, body: { id: "pin_option" } },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      apiBaseUrl: "https://api.example.test/",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await provider.publishPost({
      accountId: "conn-option",
      platform: "pinterest",
      pageId: "549755885175",
      text: "Option pin",
      mediaUrls: ["https://cdn.example.com/option.jpg"],
      connectionId: "conn-option",
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(String(calls[0][0])).toBe("https://api.example.test/v5/pins");
  });

  it("does not use a stored defaultBoardId without a fresh explicit selection", async () => {
    const fetchImpl = makeFetch([]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "tok",
        defaultBoardId: "111222333",
      }),
    });

    await expect(
      provider.publishPost({
        accountId: "conn-2",
        platform: "pinterest",
        text: "hi",
        mediaUrls: ["https://cdn.example.com/x.jpg"],
        connectionId: "conn-2",
      }),
    ).rejects.toThrow(/explicit numeric Board id/);
    expect(
      (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls,
    ).toHaveLength(0);
  });

  it("prefers a numeric board id passed via pageId", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 201, body: { id: "pin_page_id" } },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    const result = await provider.publishPost({
      accountId: "conn-3",
      platform: "pinterest",
      pageId: "777888999",
      text: "hi",
      mediaUrls: ["https://cdn.example.com/x.jpg"],
      connectionId: "conn-3",
    });

    expect(result.providerPostId).toBe("pin_page_id");
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    const body = JSON.parse(String(calls[0][1].body));
    expect(body.board_id).toBe("777888999");
  });

  it("rejects a non-numeric connection id instead of choosing a Board silently", async () => {
    const fetchImpl = makeFetch([]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.publishPost({
        accountId: "00000000-0000-4000-8000-0000000000c2",
        platform: "pinterest",
        text: "no silent fallback",
        mediaUrls: ["https://cdn.example.com/x.jpg"],
        connectionId: "conn-uuid",
      }),
    ).rejects.toThrow(/explicit numeric Board id/);
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(calls).toHaveLength(0);
  });

  it("rejects publish to non-pinterest platform", async () => {
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "x" }),
    });
    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "facebook",
        text: "no",
        mediaUrls: ["https://x/y.jpg"],
        connectionId: "c",
      }),
    ).rejects.toThrow(/cannot publish/);
  });

  it("requires at least one image or video URL", async () => {
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      resolveCredentials: async () => ({ accessToken: "x" }),
    });
    await expect(
      provider.publishPost({
        accountId: "549755885175",
        platform: "pinterest",
        text: "no media",
        connectionId: "c",
      }),
    ).rejects.toThrow(/image or video URL/);
  });

  it("errors clearly when no explicit Board target is supplied", async () => {
    const fetchImpl = makeFetch([]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "x" }),
    });
    await expect(
      provider.publishPost({
        accountId: "default",
        platform: "pinterest",
        text: "x",
        mediaUrls: ["https://x/y.jpg"],
        connectionId: "c",
      }),
    ).rejects.toThrow(/explicit numeric Board id/);
    expect(
      (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls,
    ).toHaveLength(0);
  });

  it("surfaces bounded Pinterest diagnostics without retaining provider message data", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 400,
        body: {
          code: 5,
          message:
            "Invalid media URL https://private.example.test/secret-image.png",
        },
        headers: { "x-pinterest-rid": "safe-request-123" },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });
    const failure = await provider
      .publishPost({
        accountId: "conn-error",
        platform: "pinterest",
        pageId: "549755885175",
        text: "x",
        mediaUrls: ["https://x/y.jpg"],
        connectionId: "c",
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toBe(
      "Pinterest pin creation failed: 400 [code=5 category=invalid_media_source request=safe-request-123]",
    );
    expect(message).not.toContain("private.example.test");
    expect(message).not.toContain("secret-image");
  });

  it.each(["Authorization failed", "Authorisation failed", "Insufficient permissions", "Missing scopes"])("classifies permission errors safely: %s", async (providerMessage) => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 400,
        body: {
          code: 5,
          message:
            `${providerMessage}: private-account-secret`,
        },
        headers: { "x-pinterest-rid": "safe-request-123" },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });
    const failure = await provider
      .publishPost({
        accountId: "conn-error",
        platform: "pinterest",
        pageId: "549755885175",
        text: "x",
        mediaUrls: ["https://x/y.jpg"],
        connectionId: "c",
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toBe(
      "Pinterest pin creation failed: 400 [code=5 category=permission_rejected request=safe-request-123]",
    );
    expect(message).not.toContain("private-account-secret");
    expect(message).not.toContain(providerMessage);
  });

  it("drops malformed Pinterest diagnostics instead of reflecting them", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 400,
        body: { code: "token-secret", message: { unsafe: true } },
        headers: { "x-request-id": "unsafe request id with spaces" },
      },
    ]);
    const provider = createPinterestProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.com/cb",
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.publishPost({
        accountId: "conn-error",
        platform: "pinterest",
        pageId: "549755885175",
        text: "x",
        mediaUrls: ["https://x/y.jpg"],
        connectionId: "c",
      }),
    ).rejects.toThrow(
      "Pinterest pin creation failed: 400 [category=invalid_pin_parameters]",
    );
  });
});


describe("Pinterest public video Pins", () => {
  const mediaUrl = "https://cdn.example.test/fixture.mp4?cache=1";
  const uploadHost = "https://pinterest-media-upload.s3-accelerate.amazonaws.com/";
  const videoRequest = {
    platform: "pinterest" as const, connectionId: "conn", accountId: "account", pageId: "12345",
    text: "Fixture", mediaUrls: [mediaUrl],
  };

  function videoFetch(options: { uploadUrl?: string; processingState?: string; finalResponse?: Response } = {}) {
    let polls = 0;
    return vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === mediaUrl) return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "video/mp4" } });
      if (url.endsWith("/v5/media")) {
        return Response.json({ media_id: "345", upload_url: options.uploadUrl ?? uploadHost,
          upload_parameters: { "Content-Type": "multipart/form-data", key: "uploads/fixture", policy: "fixture-policy" } });
      }
      if (url === uploadHost) {
        expect(new Headers(init?.headers).has("Authorization")).toBe(false);
        expect(init?.redirect).toBe("error");
        expect(init?.body).toBeInstanceOf(FormData);
        const multipart = init?.body as FormData;
        expect(multipart.get("policy")).toBe("fixture-policy");
        const file = multipart.get("file") as File;
        expect(file.name).toBe("video.mp4");
        expect(file.type).toBe("video/mp4");
        expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3]);
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/v5/media/345")) {
        return Response.json({ status: options.processingState ?? (++polls === 1 ? "processing" : "succeeded") });
      }
      if (url.endsWith("/v5/pins")) return options.finalResponse ?? Response.json({ id: "pin-1" });
      throw new Error(`Unexpected fixture request: ${url}`);
    });
  }
  const provider = (fetchImpl: typeof fetch) => createPinterestProvider({
    fetchImpl, waitForVideo: async () => {}, resolveCredentials: async () => ({ accessToken: "fixture" }),
  });

  it("uploads to Pinterest's signed bucket and creates one Pin on the selected Board after readiness", async () => {
    const fetchImpl = videoFetch();
    await expect(provider(fetchImpl).publishPost(videoRequest)).resolves.toMatchObject({ providerPostId: "pin-1" });
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      mediaUrl, "https://api.pinterest.com/v5/media", uploadHost,
      "https://api.pinterest.com/v5/media/345", "https://api.pinterest.com/v5/media/345", "https://api.pinterest.com/v5/pins",
    ]);
    const final = fetchImpl.mock.calls[5]?.[1];
    expect(JSON.parse(String(final?.body))).toMatchObject({ board_id: "12345",
      media_source: { source_type: "video_id", media_id: "345", cover_image_key_frame_time: 0 } });
  });

  it("rejects an unexpected upload destination without sending a file or creating a Pin", async () => {
    const fetchImpl = videoFetch({ uploadUrl: "https://uploads.example.test/" });
    await expect(provider(fetchImpl).publishPost(videoRequest)).rejects.toThrow("unexpected video upload destination");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("stops before Pin creation when Pinterest rejects the video or the request is reviewed", async () => {
    const fetchImpl = videoFetch({ processingState: "failed" });
    const pinterest = provider(fetchImpl);
    await expect(pinterest.publishStrictPost?.(videoRequest, { accessToken: "fixture" })).rejects.toThrow("requires an image");
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(pinterest.publishPost(videoRequest)).rejects.toThrow("rejected the uploaded video");
    expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith("/v5/pins"))).toBe(false);
  });

  it("does not retry Pin creation after an uncertain final response", async () => {
    const fetchImpl = videoFetch({ finalResponse: new Response(null, { status: 503 }) });
    await expect(publishWithRetry(() => provider(fetchImpl).publishPost(videoRequest), { sleep: async () => {} }))
      .rejects.toThrow("publication could not be confirmed");
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/v5/pins"))).toHaveLength(1);
  });
});
