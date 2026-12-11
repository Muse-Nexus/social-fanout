import { describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../../src/lib/connections-store.js";
import {
  createTikTokCommentsProvider,
  listTikTokBusinessComments,
  listTikTokBusinessVideoIds,
  replyToTikTokBusinessComment,
  setTikTokBusinessCommentHidden,
  TIKTOK_COMMENTS_OAUTH_SCOPES,
} from "../../src/providers/tiktok-comments.js";

describe("TikTok Comments provider", () => {
  it("keeps comments in a separate API for Business OAuth lane", async () => {
    const provider = createTikTokCommentsProvider({
      clientId: "business-app-id",
      clientSecret: "business-app-secret",
      redirectUri:
        "https://api.example.com/v1/connections/tiktok_comments/callback",
      connectionsStore: createMemoryConnectionsStore(),
    });
    const started = await provider.startOAuth({
      apiKeyFingerprint: "fp",
      returnTo: "/dashboard/comments",
      useCase: "comments",
    });
    const url = new URL(started.authorizationUrl);

    expect(provider.descriptor).toMatchObject({
      id: "tiktok_comments",
      configured: true,
      capabilities: { platforms: [] },
    });
    expect(url.origin + url.pathname).toBe(
      "https://ads.tiktok.com/marketing_api/auth",
    );
    expect(url.searchParams.get("app_id")).toBe("business-app-id");
    expect(url.searchParams.get("scope")?.split(",")).toEqual(
      TIKTOK_COMMENTS_OAUTH_SCOPES,
    );
  });

  it("exchanges an auth_code and stores only the dedicated comments grant", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      const url = String(input);
      if (url.includes("/tt_user/oauth2/token/")) {
        return Response.json({
          code: 0,
          message: "OK",
          request_id: "token-request",
          data: {
            access_token: "business-access",
            expires_in: 86_400,
            open_id: "business-open-id",
            refresh_token: "business-refresh",
            refresh_token_expires_in: 31_536_000,
            scope: TIKTOK_COMMENTS_OAUTH_SCOPES.join(","),
            token_type: "Bearer",
          },
        });
      }
      return Response.json({
        code: 0,
        message: "OK",
        request_id: "profile-request",
        data: {
          display_name: "Muse Nexus",
          username: "musenexus.studio",
        },
      });
    }) as unknown as typeof fetch;
    const provider = createTikTokCommentsProvider({
      clientId: "business-app-id",
      clientSecret: "business-app-secret",
      redirectUri:
        "https://api.example.com/v1/connections/tiktok_comments/callback",
      connectionsStore,
      fetchImpl,
      now: () => 1_000,
    });

    const result = await provider.handleOAuthCallback({
      code: "auth-code",
      state: "signed-state",
      apiKeyFingerprint: "fp",
      useCase: "comments",
    });

    expect(result.connection).toMatchObject({
      provider: "tiktok_comments",
      handle: "Muse Nexus",
    });
    expect(result.token).not.toHaveProperty("accessToken");
    const stored = await connectionsStore.getCredentials(
      String(result.connection?.id),
    );
    expect(stored).toMatchObject({
      accessToken: "business-access",
      refreshToken: "business-refresh",
      businessId: "business-open-id",
      useCase: "comments",
      grantState: "active",
    });
  });

  it("uses official v1.3 video, comment, reply, and hide endpoints", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.includes("/business/video/list/")) {
          return Response.json({
            code: 0,
            message: "OK",
            request_id: "videos",
            data: { videos: [{ item_id: "video-1" }] },
          });
        }
        if (url.includes("/business/comment/list/")) {
          return Response.json({
            code: 0,
            message: "OK",
            request_id: "comments",
            data: {
              comments: [
                {
                  comment_id: "comment-1",
                  text: "hello",
                  username: "viewer",
                  create_time: 1_700_000_000,
                  status: "PUBLIC",
                },
              ],
            },
          });
        }
        if (url.includes("/business/comment/reply/create/")) {
          return Response.json({
            code: 0,
            message: "OK",
            request_id: "reply",
            data: { comment_id: "reply-1" },
          });
        }
        return Response.json({
          code: 0,
          message: "OK",
          request_id: "hide",
          data: {},
        });
      },
    ) as unknown as typeof fetch;

    await expect(
      listTikTokBusinessVideoIds({
        accessToken: "access",
        businessId: "business",
        fetchImpl,
      }),
    ).resolves.toEqual(["video-1"]);
    await expect(
      listTikTokBusinessComments({
        accessToken: "access",
        businessId: "business",
        videoId: "video-1",
        fetchImpl,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: "comment-1",
        videoId: "video-1",
        authorName: "viewer",
        hidden: false,
      }),
    ]);
    await expect(
      replyToTikTokBusinessComment({
        accessToken: "access",
        businessId: "business",
        videoId: "video-1",
        commentId: "comment-1",
        text: "thanks",
        fetchImpl,
      }),
    ).resolves.toBe("reply-1");
    await setTikTokBusinessCommentHidden({
      accessToken: "access",
      businessId: "business",
      videoId: "video-1",
      commentId: "comment-1",
      hidden: true,
      fetchImpl,
    });

    expect(calls).toHaveLength(4);
    expect(calls.every((call) => call.url.includes("/open_api/v1.3/"))).toBe(
      true,
    );
    expect(calls[2]?.init?.headers).toMatchObject({
      "Access-Token": "access",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calls[3]?.init?.body))).toMatchObject({
      action: "HIDE",
      business_id: "business",
      video_id: "video-1",
      comment_id: "comment-1",
    });
  });
});

describe("TikTok request deadline", () => {
  it.each(["headers", "body"])("bounds stalled %s even if transport ignores abort", async (phase) => {
    let capturedSignal: AbortSignal | undefined;
    let finishLate!: (value: Response) => void;
    const stalledResponse = new Promise<Response>((resolve) => { finishLate = resolve; });
    const fetchImpl: typeof fetch = async (_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      expect(init?.redirect).toBe("error");
      if (phase === "headers") return stalledResponse;
      const response = new Response();
      response.json = () => new Promise(() => {});
      return response;
    };
    const pending = replyToTikTokBusinessComment({
      accessToken: "private-token", businessId: "business", videoId: "video",
      commentId: "comment", text: "Explicit reply", fetchImpl, timeoutMs: 10,
    });
    await expect(pending).rejects.toMatchObject({ name: "TikTokCommentsRequestError", outcome: "unknown" });
    expect(capturedSignal?.aborted).toBe(true);
    // A late accepted response must never turn the already returned unknown
    // result into a safe-retry rejection or a confirmed local receipt.
    finishLate(Response.json({ code: 0, data: { comment_id: "late-reply" } }));
    await expect(pending).rejects.toMatchObject({ outcome: "unknown" });
  });
});
