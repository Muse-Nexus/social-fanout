import { describe, expect, it, vi } from "vitest";
import { createYouTubeProvider } from "../../src/providers/youtube.js";

function makeFetch(
  responses: Array<{
    ok: boolean;
    status: number;
    body?: unknown;
    headers?: Record<string, string>;
    arrayBufferBody?: ArrayBuffer;
  }>,
): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const r = responses[i++];
    if (!r) throw new Error("unexpected fetch call");
    const headerStore = new Map(
      Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return {
      ok: r.ok,
      status: r.status,
      json: async () => r.body ?? {},
      arrayBuffer: async () => r.arrayBufferBody ?? new ArrayBuffer(0),
      headers: {
        get: (name: string) => headerStore.get(name.toLowerCase()) ?? null,
      },
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("YouTube native publish", () => {
  it("uploads a video using a 3-step fetch / init / put flow", async () => {
    const fakeBytes = new TextEncoder().encode("fake-mp4-bytes").buffer;
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        headers: { "content-type": "video/mp4" },
        arrayBufferBody: fakeBytes,
      },
      {
        ok: true,
        status: 200,
        headers: {
          location:
            "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=xyz",
        },
      },
      { ok: true, status: 200, body: { id: "VIDEO123" } },
    ]);

    const provider = createYouTubeProvider({
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "ya29.token",
        channelId: "UCxxxx",
      }),
    });

    const result = await provider.publishPost({
      accountId: "yt-acct",
      platform: "youtube",
      text: "My Video Title\n\nLong description here",
      mediaUrls: ["https://cdn.example.com/video.mp4"],
      connectionId: "conn-yt",
    });

    expect(result).toEqual({
      ok: true,
      provider: "youtube",
      providerPostId: "VIDEO123",
      status: "published",
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(calls).toHaveLength(3);
    // step 1: fetch source video
    expect(String(calls[0][0])).toBe("https://cdn.example.com/video.mp4");
    // step 2: init resumable upload
    expect(String(calls[1][0])).toContain(
      "/upload/youtube/v3/videos?uploadType=resumable",
    );
    expect(calls[1][1].method).toBe("POST");
    const initBody = JSON.parse(String(calls[1][1].body));
    expect(initBody.snippet.title).toBe("My Video Title");
    expect(initBody.status.privacyStatus).toBe("private");
    // step 3: PUT bytes to upload url
    expect(String(calls[2][0])).toContain("upload_id=xyz");
    expect(calls[2][1].method).toBe("PUT");
  });

  it("honors an explicit public privacy level", async () => {
    const fakeBytes = new TextEncoder().encode("fake-mp4-bytes").buffer;
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        headers: { "content-type": "video/mp4" },
        arrayBufferBody: fakeBytes,
      },
      {
        ok: true,
        status: 200,
        headers: {
          location:
            "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=xyz",
        },
      },
      { ok: true, status: 200, body: { id: "VIDEO_PUBLIC" } },
    ]);

    const provider = createYouTubeProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "ya29.token" }),
    });

    await provider.publishPost({
      accountId: "yt-acct",
      platform: "youtube",
      text: "Public Video",
      mediaUrls: ["https://cdn.example.com/video.mp4"],
      connectionId: "conn-yt",
      privacyLevel: "public",
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    const initBody = JSON.parse(String(calls[1][1].body));
    expect(initBody.status.privacyStatus).toBe("public");
  });

  it("refreshes the access token before publishing when a refresh token is stored", async () => {
    const fakeBytes = new TextEncoder().encode("fake-mp4-bytes").buffer;
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: { access_token: "ya29.fresh", expires_in: 3600 },
      },
      {
        ok: true,
        status: 200,
        headers: { "content-type": "video/mp4" },
        arrayBufferBody: fakeBytes,
      },
      {
        ok: true,
        status: 200,
        headers: {
          location:
            "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=xyz",
        },
      },
      { ok: true, status: 200, body: { id: "VIDEO_REFRESHED" } },
    ]);

    const provider = createYouTubeProvider({
      clientId: "yt-client",
      clientSecret: "yt-secret",
      fetchImpl,
      resolveCredentials: async () => ({
        accessToken: "ya29.expired",
        refreshToken: "1//refresh",
        channelId: "UCxxxx",
      }),
    });

    const result = await provider.publishPost({
      accountId: "yt-acct",
      platform: "youtube",
      text: "My Video Title",
      mediaUrls: ["https://cdn.example.com/video.mp4"],
      connectionId: "conn-yt",
    });

    expect(result.providerPostId).toBe("VIDEO_REFRESHED");
    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock
      .calls;
    expect(String(calls[0][0])).toBe("https://oauth2.googleapis.com/token");
    expect(String(calls[0][1].body)).toContain("grant_type=refresh_token");
    expect(calls[2][1].headers.Authorization).toBe("Bearer ya29.fresh");
  });

  it("rejects publish without mediaUrls", async () => {
    const provider = createYouTubeProvider({
      fetchImpl: makeFetch([]),
      resolveCredentials: async () => ({ accessToken: "tok" }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "youtube",
        text: "no video",
        connectionId: "c1",
      }),
    ).rejects.toThrow(/video URL in mediaUrls/);
  });

  it("rejects publish without connectionId", async () => {
    const provider = createYouTubeProvider({
      fetchImpl: makeFetch([]),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "youtube",
        text: "t",
        mediaUrls: ["https://cdn.example.com/v.mp4"],
      }),
    ).rejects.toThrow(/connectionId/);
  });

  it("rejects publish with missing accessToken", async () => {
    const provider = createYouTubeProvider({
      fetchImpl: makeFetch([]),
      resolveCredentials: async () => ({}),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "youtube",
        text: "t",
        mediaUrls: ["https://cdn.example.com/v.mp4"],
        connectionId: "c1",
      }),
    ).rejects.toThrow(/accessToken/);
  });

  it("surfaces upload init error from YouTube", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        headers: { "content-type": "video/mp4" },
        arrayBufferBody: new ArrayBuffer(8),
      },
      {
        ok: false,
        status: 401,
        body: { error: { message: "Invalid Credentials" } },
      },
    ]);
    const provider = createYouTubeProvider({
      fetchImpl,
      resolveCredentials: async () => ({ accessToken: "bad" }),
    });

    await expect(
      provider.publishPost({
        accountId: "x",
        platform: "youtube",
        text: "t",
        mediaUrls: ["https://cdn.example.com/v.mp4"],
        connectionId: "c1",
      }),
    ).rejects.toThrow(/upload init failed.*Invalid Credentials/);
  });

  it("startOAuth builds a Google authorization URL with offline access", async () => {
    const provider = createYouTubeProvider({
      clientId: "yt-client",
      clientSecret: "yt-secret",
      redirectUri: "https://app.example.com/oauth/youtube/callback",
    });

    const result = await provider.startOAuth({
      apiKeyFingerprint: "fp1",
      returnTo: "/dashboard",
    });

    expect(result.authorizationUrl).toContain(
      "accounts.google.com/o/oauth2/v2/auth",
    );
    expect(result.authorizationUrl).toContain("client_id=yt-client");
    expect(result.authorizationUrl).toContain("access_type=offline");
    expect(result.authorizationUrl).toContain("prompt=consent");
    expect(result.authorizationUrl).toContain("youtube.upload");
    expect(result.state).toBeTruthy();
  });

  it("handleOAuthCallback exchanges code, fetches channel, and stores connection", async () => {
    const fetchImpl = makeFetch([
      {
        ok: true,
        status: 200,
        body: {
          access_token: "ya29.real",
          refresh_token: "1//refresh",
          expires_in: 3600,
          scope: "youtube.upload youtube.readonly",
          token_type: "Bearer",
        },
      },
      {
        ok: true,
        status: 200,
        body: {
          items: [
            {
              id: "UC_channel_id",
              snippet: { title: "My Channel" },
            },
          ],
        },
      },
    ]);

    const created: any[] = [];
    const fakeStore = {
      create: async (input: any) => {
        const conn = { id: "conn-yt-1", ...input };
        created.push(conn);
        return conn;
      },
      list: async () => [],
      get: async () => undefined,
      delete: async () => undefined,
      getCredentials: async () => undefined,
    };

    const provider = createYouTubeProvider({
      clientId: "yt-client",
      clientSecret: "yt-secret",
      redirectUri: "https://app.example.com/oauth/youtube/callback",
      fetchImpl,
      connectionsStore: fakeStore as any,
    });

    const result = await provider.handleOAuthCallback({
      code: "auth-code-123",
      state: "x",
      apiKeyFingerprint: "fp1",
    });

    expect(result.ok).toBe(true);
    expect((result.connection as any).provider).toBe("youtube");
    expect((result.connection as any).handle).toBe("My Channel");
    expect((created[0].credentials as any).channelId).toBe("UC_channel_id");
    expect((created[0].credentials as any).accessToken).toBe("ya29.real");
    expect((created[0].credentials as any).refreshToken).toBe("1//refresh");
    expect((result.token as any).hasRefreshToken).toBe(true);
  });
});
