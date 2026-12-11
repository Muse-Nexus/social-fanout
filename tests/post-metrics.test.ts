import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
} from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import type { Provider } from "../src/providers/types.js";
import { createTestAdapter } from "./helpers.js";

function metricsProvider(): Provider {
  return {
    descriptor: {
      id: "twitter",
      name: "X (Twitter)",
      kind: "native",
      configured: true,
      capabilities: {
        platforms: ["twitter"],
        supportsPublishText: true,
        supportsMedia: true,
        supportsSchedule: false,
        supportsPostMetrics: true,
      },
    },
    async listAccounts() {
      return [];
    },
    async publishPost() {
      return {
        ok: true,
        provider: "twitter",
        providerPostId: "1000000000000000001",
        status: "published",
      };
    },
    getPostMetrics: vi.fn(async ({ providerPostIds }) =>
      providerPostIds.map((providerPostId: string) => ({
        providerPostId,
        source: "x.public_metrics",
        metrics: {
          impressions: 41,
          likes: 3,
          saves: 1,
          comments: 2,
          shares: 4,
          clicks: null,
        },
      })),
    ),
  };
}

describe("post engagement metrics", () => {
  it("returns live provider metrics only for posts owned by the caller", async () => {
    const apiKey = "owner-key";
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey(apiKey),
      provider: "twitter",
      handle: "@MuseNexus",
      credentials: { accessToken: "secret" },
    });
    const runtimeStore = createMemoryRuntimeStore();
    const job = await runtimeStore.createPendingPublish({
      accountId: connection.id,
      connectionId: connection.id,
      platform: "twitter",
      text: "Measured post",
    });
    await runtimeStore.markPublishSucceeded(job.id, {
      ok: true,
      provider: "twitter",
      providerPostId: "1000000000000000001",
      status: "published",
    });
    const provider = metricsProvider();
    const app = createApp({
      apiKeys: [apiKey, "other-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      providerRegistry: createProviderRegistry({ providers: [provider] }),
    });

    const response = await request(app)
      .get("/v1/posts/metrics?limit=200")
      .set("x-api-key", apiKey)
      .expect(200);

    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.body.metrics).toEqual([
      {
        jobId: job.id,
        providerPostId: "1000000000000000001",
        platform: "twitter",
        provider: "twitter",
        source: "x.public_metrics",
        metrics: {
          impressions: 41,
          likes: 3,
          saves: 1,
          comments: 2,
          shares: 4,
          clicks: null,
        },
      },
    ]);
    expect(response.body.unavailable).toEqual([]);
    expect(provider.getPostMetrics).toHaveBeenCalledWith({
      connectionId: connection.id,
      providerPostIds: ["1000000000000000001"],
    });

    const otherResponse = await request(app)
      .get("/v1/posts/metrics")
      .set("x-api-key", "other-key")
      .expect(200);
    expect(otherResponse.body.metrics).toEqual([]);
    expect(otherResponse.body.unavailable).toEqual([]);
  });

  it("labels unsupported providers instead of returning fake zeroes", async () => {
    const apiKey = "owner-key";
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey(apiKey),
      provider: "facebook",
      handle: "Muse Nexus",
      credentials: { accessToken: "secret" },
    });
    const runtimeStore = createMemoryRuntimeStore();
    const job = await runtimeStore.createPendingPublish({
      accountId: connection.id,
      connectionId: connection.id,
      platform: "facebook",
      text: "Facebook post",
    });
    await runtimeStore.markPublishSucceeded(job.id, {
      ok: true,
      provider: "facebook",
      providerPostId: "page_post",
      status: "published",
    });
    const app = createApp({
      apiKeys: [apiKey],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      providerRegistry: createProviderRegistry({ providers: [] }),
    });

    const response = await request(app)
      .get("/v1/posts/metrics")
      .set("x-api-key", apiKey)
      .expect(200);

    expect(response.body.metrics).toEqual([]);
    expect(response.body.unavailable).toEqual([
      expect.objectContaining({
        jobId: job.id,
        providerPostId: "page_post",
        code: "provider_metrics_not_supported",
      }),
    ]);
  });

  it("uses the sole active same-provider connection for an owned historical receipt", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const createdKey = await apiKeyStore.create("Audience Engine", "owner-user");
    const connectionsStore = createMemoryConnectionsStore();
    const activeConnection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey(createdKey.key),
      provider: "twitter",
      handle: "@MuseNexus",
      credentials: { accessToken: "current-secret" },
    });
    const runtimeStore = createMemoryRuntimeStore();
    const job = await runtimeStore.createPendingPublish(
      {
        accountId: "retired-twitter-connection",
        connectionId: "retired-twitter-connection",
        platform: "twitter",
        text: "Published before reconnecting X",
      },
      { apiKeyId: createdKey.id },
    );
    await runtimeStore.markPublishSucceeded(job.id, {
      ok: true,
      provider: "twitter",
      providerPostId: "1000000000000000001",
      status: "published",
    });
    const provider = metricsProvider();
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      providerRegistry: createProviderRegistry({ providers: [provider] }),
    });

    const response = await request(app)
      .get("/v1/posts/metrics")
      .set("x-api-key", createdKey.key)
      .expect(200);

    expect(response.body.metrics).toHaveLength(1);
    expect(response.body.unavailable).toEqual([]);
    expect(provider.getPostMetrics).toHaveBeenCalledWith({
      connectionId: activeConnection.id,
      providerPostIds: ["1000000000000000001"],
    });
  });
});
