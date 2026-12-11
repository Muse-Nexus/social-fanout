import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
} from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import type { Provider } from "../src/providers/types.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import { createTestAdapter } from "./helpers.js";

function textProvider(id: string, platform: "bluesky" | "discord"): Provider {
  return {
    descriptor: {
      id,
      name: id,
      kind: "native",
      configured: true,
      capabilities: {
        platforms: [platform],
        supportsPublishText: true,
        supportsMedia: false,
        supportsSchedule: false,
      },
    },
    async listAccounts() {
      return [];
    },
    async publishPost(input) {
      return {
        ok: true,
        provider: id,
        providerPostId: `${id}_${input.accountId}`,
        status: "published",
      };
    },
  };
}

describe("guided activation funnel", () => {
  it("runs key -> two connections -> private validation -> real fan-out with one joinable identity", async () => {
    const events: AnalyticsEvent[] = [];
    const connectionsStore = createMemoryConnectionsStore();
    const runtimeStore = createMemoryRuntimeStore();
    const apiKeyStore = createMemoryApiKeyStore();
    const bluesky = textProvider("bluesky", "bluesky");
    const discord = textProvider("discord", "discord");
    const app = createApp({
      apiKeys: ["admin-key"],
      adapter: createTestAdapter(),
      apiKeyStore,
      connectionsStore,
      runtimeStore,
      providerRegistry: createProviderRegistry({
        providers: [bluesky, discord],
      }),
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    });

    const keyResponse = await request(app)
      .post("/dashboard/api/api-keys")
      .set("x-api-key", "admin-key")
      .send({ name: "Guided activation" })
      .expect(201);
    const customerKey = String(keyResponse.body.key);
    const customerFingerprint = fingerprintApiKey(customerKey);

    const blueskyConnection = await request(app)
      .post("/v1/connections")
      .set("x-api-key", customerKey)
      .send({
        provider: "bluesky",
        handle: "builder.test",
        credentials: { token: "test-only" },
      })
      .expect(201);
    const discordConnection = await request(app)
      .post("/v1/connections")
      .set("x-api-key", customerKey)
      .send({
        provider: "discord",
        handle: "Launch room",
        credentials: { webhookUrl: "https://example.invalid/test-only" },
      })
      .expect(201);
    const targets = [
      {
        platform: "bluesky",
        accountId: blueskyConnection.body.connection.id,
        connectionId: blueskyConnection.body.connection.id,
      },
      {
        platform: "discord",
        accountId: discordConnection.body.connection.id,
        connectionId: discordConnection.body.connection.id,
      },
    ];

    await request(app)
      .post("/dashboard/api/activation/events")
      .set("x-api-key", customerKey)
      .send({
        name: "activation_wizard_viewed",
        step: "validate",
        source: "dashboard_wizard",
        connectionCount: 2,
      })
      .expect(202);

    const validateResponse = await request(app)
      .post("/v1/publish")
      .set("x-api-key", customerKey)
      .set("idempotency-key", "activation-validate-test")
      .send({
        text: "Private activation check",
        mediaUrls: [],
        targets,
        dryRun: true,
      })
      .expect(200);
    expect(validateResponse.body).toMatchObject({
      ok: true,
      summary: { requested: 2, succeeded: 2, failed: 0 },
    });
    expect(validateResponse.body.results).toHaveLength(2);

    const publishResponse = await request(app)
      .post("/v1/publish")
      .set("x-api-key", customerKey)
      .set("idempotency-key", "activation-publish-test")
      .send({
        text: "One request, two receipts",
        mediaUrls: [],
        targets,
        dryRun: false,
      })
      .expect(200);
    expect(publishResponse.body).toMatchObject({
      ok: true,
      summary: { requested: 2, succeeded: 2, failed: 0 },
    });
    expect(
      publishResponse.body.results.map(
        (result: { providerPostId: string }) => result.providerPostId,
      ),
    ).toEqual([
      expect.stringMatching(/^bluesky_/),
      expect.stringMatching(/^discord_/),
    ]);

    const fingerprinted = events.filter(
      (event) => event.apiKeyFingerprint === customerFingerprint,
    );
    expect(fingerprinted.map((event) => event.eventType)).toEqual(
      expect.arrayContaining([
        "key_created",
        "connection_created",
        "activation_wizard_viewed",
        "fanout_validation_completed",
        "publish_succeeded",
        "fanout_completed",
      ]),
    );
    expect(
      fingerprinted.every((event) => event.apiKeyId === keyResponse.body.id),
    ).toBe(true);
    expect(
      events.find((event) => event.eventType === "activation_wizard_viewed"),
    ).toMatchObject({
      apiKeyId: keyResponse.body.id,
      apiKeyFingerprint: customerFingerprint,
      properties: {
        step: "validate",
        source: "dashboard_wizard",
        connectionCount: 2,
      },
    });
    expect(events.find((event) => event.eventType === "key_created")).toMatchObject(
      {
        apiKeyId: keyResponse.body.id,
        apiKeyFingerprint: customerFingerprint,
        properties: {
          apiKeyRecordId: keyResponse.body.id,
          plan: "free",
          source: "dashboard",
        },
      },
    );
    expect(
      events.find(
        (event) => event.eventType === "fanout_validation_completed",
      ),
    ).toMatchObject({
      apiKeyId: keyResponse.body.id,
      apiKeyFingerprint: customerFingerprint,
      properties: {
        requested: 2,
        succeeded: 2,
        failed: 0,
        dryRun: true,
      },
    });
    expect(
      events.find((event) => event.eventType === "fanout_completed"),
    ).toMatchObject({
      apiKeyId: keyResponse.body.id,
      apiKeyFingerprint: customerFingerprint,
      properties: {
        requested: 2,
        succeeded: 2,
        failed: 0,
        dryRun: false,
      },
    });
  });

  it("bounds activation telemetry and drops unapproved fields", async () => {
    const events: AnalyticsEvent[] = [];
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    });

    await request(app)
      .post("/dashboard/api/activation/events")
      .set("x-api-key", "test-key")
      .send({
        name: "activation_upgrade_clicked",
        step: "../../bad",
        source: "dashboard_wizard",
        connectionCount: 999,
        targetCount: -4,
        email: "must-not-be-recorded@example.com",
      })
      .expect(202);
    await request(app)
      .post("/dashboard/api/activation/events")
      .set("x-api-key", "test-key")
      .send({ name: "arbitrary_event" })
      .expect(202);

    expect(events).toEqual([
      {
        eventType: "activation_upgrade_clicked",
        properties: {
          plan: "unknown",
          source: "dashboard_wizard",
          connectionCount: 20,
          targetCount: 0,
        },
      },
    ]);
  });
});
