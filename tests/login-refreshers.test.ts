import { describe, expect, it, vi } from "vitest";
import {
  createLinkedInLoginRefresher,
  createPinterestLoginRefresher,
  createRedditLoginRefresher,
  createTikTokLoginRefresher,
  createTwitterLoginRefresher,
  createYouTubeLoginRefresher,
} from "../src/providers/index.js";
import {
  withRefreshTimeout,
  type LoginRefresher,
} from "../src/providers/credential-refresh.js";

const NOW = Date.parse("2026-10-29T12:00:00.000Z");

function tokenEndpoint(body: Record<string, unknown>, status = 200) {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch & { mock: { calls: Array<[string | URL, RequestInit]> } };
}

const refreshed = { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 };

describe("background login refreshers", () => {
  const cases: Array<{
    name: string;
    endpoint: string;
    make: (fetchImpl: typeof fetch) => LoginRefresher | undefined;
    unconfigured: () => LoginRefresher | undefined;
  }> = [
    {
      name: "YouTube",
      endpoint: "https://oauth2.googleapis.com/token",
      make: (fetchImpl) => createYouTubeLoginRefresher({ clientId: "id", clientSecret: "s", fetchImpl }),
      unconfigured: () => createYouTubeLoginRefresher({ clientId: "id" }),
    },
    {
      name: "X",
      endpoint: "https://api.twitter.com/2/oauth2/token",
      make: (fetchImpl) => createTwitterLoginRefresher({ clientId: "id", clientSecret: "s", fetchImpl }),
      unconfigured: () => createTwitterLoginRefresher({}),
    },
    {
      name: "Reddit",
      endpoint: "https://www.reddit.com/api/v1/access_token",
      make: (fetchImpl) => createRedditLoginRefresher({ clientId: "id", clientSecret: "s", fetchImpl }),
      unconfigured: () => createRedditLoginRefresher({ clientSecret: "s" }),
    },
    {
      name: "TikTok",
      endpoint: "https://open.tiktokapis.com/v2/oauth/token/",
      make: (fetchImpl) => createTikTokLoginRefresher({ clientKey: "key", clientSecret: "s", fetchImpl }),
      unconfigured: () => createTikTokLoginRefresher({ clientKey: "key" }),
    },
    {
      name: "LinkedIn",
      endpoint: "https://www.linkedin.com/oauth/v2/accessToken",
      make: (fetchImpl) => createLinkedInLoginRefresher({ clientId: "id", clientSecret: "s", fetchImpl }),
      unconfigured: () => createLinkedInLoginRefresher({}),
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name} exchanges the stored refresh token and returns the publish path's patch`, async () => {
      const fetchImpl = tokenEndpoint(refreshed);
      const patch = await testCase.make(fetchImpl)!("stored-refresh", NOW);
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(String(url)).toBe(testCase.endpoint);
      expect(String(init.body)).toContain("refresh_token=stored-refresh");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(patch).toMatchObject({
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresAt: NOW + 3_600_000,
        refreshedAt: NOW,
      });
      expect(testCase.unconfigured()).toBeUndefined();
    });
  }

  it("Pinterest keeps its own refreshedAt freshness clock", async () => {
    const fetchImpl = tokenEndpoint({ access_token: "new-access", expires_in: 2_592_000 });
    const patch = await createPinterestLoginRefresher({
      appId: "app",
      appSecret: "s",
      apiBaseUrl: "https://api.pinterest.com",
      fetchImpl,
    })!("stored-refresh", NOW);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("https://api.pinterest.com/v5/oauth/token");
    expect(patch).toEqual({ accessToken: "new-access", refreshedAt: NOW });
    expect(createPinterestLoginRefresher({ appId: "app" })).toBeUndefined();
  });

  it("gives up on a stalled token endpoint instead of holding the maintenance pass", async () => {
    const stalled = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    await expect(withRefreshTimeout(stalled, 20)("https://oauth2.googleapis.com/token")).rejects.toThrow();
  });

  it("keeps Google's error code when YouTube refuses a dead refresh token", async () => {
    await expect(
      createYouTubeLoginRefresher({
        clientId: "id",
        clientSecret: "s",
        fetchImpl: tokenEndpoint({ error: "invalid_grant", error_description: "Bad Request" }, 400),
      })!("dead", NOW),
    ).rejects.toThrow("YouTube token refresh failed: 400 (invalid_grant: Bad Request)");
  });

  it("surfaces each provider's refusal text so a dead refresh token is recognized", async () => {
    await expect(
      createPinterestLoginRefresher({
        appId: "app",
        appSecret: "s",
        apiBaseUrl: "https://api.pinterest.com",
        fetchImpl: tokenEndpoint({ code: 1, message: "Invalid refresh token." }, 400),
      })!("dead", NOW),
    ).rejects.toThrow("Pinterest token refresh failed: 400 (Invalid refresh token.)");
    await expect(
      createLinkedInLoginRefresher({
        clientId: "id",
        clientSecret: "s",
        fetchImpl: tokenEndpoint(
          {
            error: "invalid_request",
            error_description: "The provided authorization grant or refresh token is invalid, expired or revoked",
          },
          400,
        ),
      })!("dead", NOW),
    ).rejects.toThrow("refresh token is invalid, expired or revoked");
  });
});
