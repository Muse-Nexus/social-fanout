import { describe, expect, it } from "vitest";
import {
  createSocialFanoutClient,
  SocialFanoutApiError,
} from "../src/mcp/fanout-client.js";

describe("Social Fanout MCP client", () => {
  it("reads publishing capabilities using only the configured key and a noncached GET", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const payload = { ok: true, contract: "publishing-capabilities-v1", providerRequestsMade: false, connections: [] };
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com", apiKey: "capabilities-test-key",
      fetchImpl: async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return jsonResponse(payload);
      },
    });
    await expect(client.publishingCapabilities()).resolves.toEqual(payload);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://socialfanout.com/v1/publishing/capabilities", init: { cache: "no-store", headers: { "x-api-key": "capabilities-test-key" } } });
    expect(calls[0].init.method ?? "GET").toBe("GET");
    expect(calls[0].init.body).toBeUndefined();
  });
  it("lists connections with the configured API key", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com/",
      apiKey: "test-key",
      fetchImpl: async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return jsonResponse({ ok: true, connections: [{ id: "conn_1" }] });
      },
    });

    await expect(client.listConnections()).resolves.toEqual({
      ok: true,
      connections: [{ id: "conn_1" }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://socialfanout.com/v1/connections");
    expect(calls[0]?.init.headers).toMatchObject({ "x-api-key": "test-key" });
  });

  it("lists recent post history with a bounded limit", async () => {
    const calls: string[] = [];
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com/",
      apiKey: "test-key",
      fetchImpl: async (url) => {
        calls.push(String(url));
        return jsonResponse({ ok: true, posts: [{ jobId: "job_1" }] });
      },
    });

    await expect(client.listPosts(25)).resolves.toEqual({
      ok: true,
      posts: [{ jobId: "job_1" }],
    });
    await client.listPosts(500);

    expect(calls).toEqual([
      "https://socialfanout.com/dashboard/api/posts?limit=25",
      "https://socialfanout.com/dashboard/api/posts?limit=200",
    ]);
  });

  it("reads and cancels jobs through the key-scoped lifecycle routes", async () => {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com",
      apiKey: "stored-key",
      fetchImpl: async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method });
        return jsonResponse({
          ok: true,
          job: {
            id: "job_with/slash",
            status: init.method === "DELETE" ? "canceled" : "scheduled",
          },
        });
      },
    });

    await expect(client.getJob("job_with/slash")).resolves.toMatchObject({
      job: { status: "scheduled" },
    });
    await expect(client.cancelJob("job_with/slash")).resolves.toMatchObject({
      job: { status: "canceled" },
    });
    expect(calls).toEqual([
      {
        url: "https://socialfanout.com/v1/jobs/job_with%2Fslash",
        method: undefined,
      },
      {
        url: "https://socialfanout.com/v1/jobs/job_with%2Fslash",
        method: "DELETE",
      },
    ]);
  });

  it("publishes posts through the existing REST contract", async () => {
    let requestBody: unknown;
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com",
      apiKey: "test-key",
      fetchImpl: async (_url, init = {}) => {
        requestBody = JSON.parse(String(init.body));
        return jsonResponse({
          ok: true,
          provider: "youtube",
          providerPostId: "video_1",
          status: "published",
          jobId: "job_1",
        });
      },
    });

    await expect(
      client.publishPost({
        accountId: "conn_youtube",
        connectionId: "conn_youtube",
        platform: "youtube",
        text: "Hello from MCP",
        privacyLevel: "public",
      }),
    ).resolves.toMatchObject({ ok: true, providerPostId: "video_1" });
    expect(requestBody).toMatchObject({
      accountId: "conn_youtube",
      connectionId: "conn_youtube",
      platform: "youtube",
      text: "Hello from MCP",
      mediaUrls: [],
      privacyLevel: "public",
      scheduledAt: null,
    });
    expect(requestBody).not.toHaveProperty("dryRun");
  });

  it("sends connector retry keys only as headers, never publish fields", async () => {
    let requestBody: Record<string, unknown> = {};
    let requestHeaders = new Headers();
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com",
      apiKey: "test-key",
      fetchImpl: async (_url, init = {}) => {
        requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        requestHeaders = new Headers(init.headers);
        return jsonResponse({ ok: true, jobId: "job_1" });
      },
    });

    await client.publishPost({
      accountId: "conn_1",
      platform: "bluesky",
      text: "Approved",
      idempotencyKey: "mcp-confirm:fixture",
    });

    expect(requestHeaders.get("idempotency-key")).toBe(
      "mcp-confirm:fixture",
    );
    expect(requestBody).not.toHaveProperty("idempotencyKey");
  });

  it("returns OAuth authorization URLs without putting the API key in the URL", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com",
      apiKey: "secret-key",
      fetchImpl: async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          ok: true,
          authorizationUrl: "https://provider.example/oauth",
        });
      },
    });

    await expect(
      client.startOAuth({
        provider: "youtube",
        returnTo: "/dashboard/connections",
      }),
    ).resolves.toEqual({
      ok: true,
      authorizationUrl: "https://provider.example/oauth",
    });
    expect(calls[0]?.url).toBe(
      "https://socialfanout.com/v1/connections/youtube/start?returnTo=%2Fdashboard%2Fconnections",
    );
    expect(calls[0]?.url).not.toContain("secret-key");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-key",
    });
  });

  it("throws safe API errors", async () => {
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.com",
      apiKey: "test-key",
      fetchImpl: async () =>
        jsonResponse(
          {
            ok: false,
            error: {
              code: "connection_not_found",
              message: "Connection not found.",
            },
          },
          404,
        ),
    });

    await expect(client.listConnections()).rejects.toMatchObject({
      name: "SocialFanoutApiError",
      message: "Connection not found.",
      status: 404,
    } satisfies Partial<SocialFanoutApiError>);
  });
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}
