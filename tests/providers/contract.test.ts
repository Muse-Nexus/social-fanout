import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createMemoryConnectionsStore } from "../../src/lib/connections-store.js";
import { createProviderRegistry } from "../../src/providers/index.js";
import type { Provider } from "../../src/providers/types.js";
import { createTestAdapter } from "../helpers.js";

const apiKey = "test-key";

function createContractApp() {
  return createApp({ apiKeys: [apiKey], adapter: createTestAdapter() });
}

describe("HTTP API contract", () => {
  it("returns public service health", async () => {
    const response = await request(createContractApp())
      .get("/health")
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      service: "social-publisher-api",
      status: "live",
    });
    expect(response.body.timestamp).toEqual(expect.any(String));
    expect(response.body.uptimeSeconds).toEqual(expect.any(Number));
  });

  it("rejects protected endpoints without an API key", async () => {
    const response = await request(createContractApp())
      .get("/v1/accounts")
      .expect(401);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "unauthorized",
        message: "A valid API key is required.",
      },
    });
  });

  it("lists connected accounts with a valid API key", async () => {
    const response = await request(createContractApp())
      .get("/v1/accounts")
      .set("x-api-key", apiKey)
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      accounts: [
        {
          id: "acct_test",
          platform: "instagram",
          displayName: "Test Instagram",
          status: "connected",
        },
      ],
    });
  });

  it("queues valid publish requests", async () => {
    const response = await request(createContractApp())
      .post("/v1/publish")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Contract test post",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "mock",
      providerPostId: "test_acct_test",
      status: "queued",
    });
    expect(response.body.jobId).toEqual(expect.stringMatching(/^job_/));
  });

  it("publishes through a stored Bluesky connection", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      connectionsStore,
      providerRegistry: createProviderRegistry({
        providers: [
          createRecordingProvider({
            id: "bluesky",
            platforms: ["bluesky"],
            providerPostId: "at://did:example:mark/app.bsky.feed.post/test",
          }),
        ],
      }),
    });

    const connectionResponse = await request(app)
      .post("/v1/connections")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        provider: "bluesky",
        handle: "mark.example",
        credentials: {
          identifier: "mark.example",
          appPassword: "app-password",
        },
      })
      .expect(201);

    const response = await request(app)
      .post("/v1/publish")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        accountId: connectionResponse.body.connection.id,
        platform: "bluesky",
        text: "Live Bluesky contract test",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "bluesky",
      providerPostId: "at://did:example:mark/app.bsky.feed.post/test",
      status: "published",
    });
    expect(response.body.jobId).toEqual(expect.stringMatching(/^job_/));
  });

  it("publishes through a stored Discord webhook connection", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      connectionsStore,
      providerRegistry: createProviderRegistry({
        providers: [
          createRecordingProvider({
            id: "discord",
            platforms: ["discord"],
            providerPostId: "discord-message-1",
          }),
        ],
      }),
    });

    const connectionResponse = await request(app)
      .post("/v1/connections")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        provider: "discord",
        handle: "Discord announcements",
        credentials: {
          webhookUrl: "https://discord.com/api/webhooks/1/token",
        },
      })
      .expect(201);

    const response = await request(app)
      .post("/v1/publish")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        accountId: "discord-account-placeholder",
        connectionId: connectionResponse.body.connection.id,
        platform: "discord",
        text: "Live Discord contract test",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "discord",
      providerPostId: "discord-message-1",
      status: "published",
    });
  });

  it("publishes through a stored Reddit connection", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      connectionsStore,
      providerRegistry: createProviderRegistry({
        providers: [
          createRecordingProvider({
            id: "reddit",
            platforms: ["reddit"],
            providerPostId: "t3_reddit_1",
          }),
        ],
      }),
    });

    const connectionResponse = await request(app)
      .post("/v1/connections")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        provider: "reddit",
        handle: "postfizz_user",
        credentials: {
          accessToken: "reddit-access",
          refreshToken: "reddit-refresh",
        },
      })
      .expect(201);

    const response = await request(app)
      .post("/v1/publish")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        accountId: connectionResponse.body.connection.id,
        connectionId: connectionResponse.body.connection.id,
        platform: "reddit",
        pageId: "postfizz",
        text: "Live Reddit contract test",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "reddit",
      providerPostId: "t3_reddit_1",
      status: "published",
    });
  });

  it("returns connection_not_found instead of a provider 502 for missing Bluesky connections", async () => {
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
    });

    const response = await request(app)
      .post("/v1/publish")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        accountId: "missing-connection",
        platform: "bluesky",
        text: "Missing connection test",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(404);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "connection_not_found",
        message:
          'No active connection found for accountId "missing-connection".',
      },
    });
  });

  it("rejects invalid publish requests", async () => {
    const response = await request(createContractApp())
      .post("/v1/publish")
      .set("x-api-key", apiKey)
      .send({
        accountId: "acct_test",
        platform: "myspace",
        text: "Contract test post",
        mediaUrls: [],
        scheduledAt: null,
      })
      .expect(400);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "invalid_request",
        message: "platform is unsupported or missing.",
      },
    });
  });
});

function createRecordingProvider(options: {
  id: string;
  platforms: Provider["descriptor"]["capabilities"]["platforms"];
  providerPostId: string;
}): Provider {
  return {
    descriptor: {
      id: options.id,
      name: options.id,
      kind: "native",
      configured: true,
      capabilities: {
        platforms: options.platforms,
        supportsPublishText: true,
        supportsMedia: false,
        supportsSchedule: false,
      },
    },
    async listAccounts() {
      return [];
    },
    async publishPost(request) {
      return {
        ok: true,
        provider: options.id,
        providerPostId: options.providerPostId,
        status: request.scheduledAt ? "queued" : "published",
      };
    },
  };
}
