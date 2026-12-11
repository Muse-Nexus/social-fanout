import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import { createTestAdapter } from "./helpers.js";

const tempDirs: string[] = [];

async function tempContactStorePath(): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "postfizz-marketing-"));
  tempDirs.push(tempDir);
  return join(tempDir, "contacts.jsonl");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((tempDir) =>
      rm(tempDir, { recursive: true, force: true }),
    ),
  );
});

function testApp(marketing: Parameters<typeof createApp>[0]["marketing"]) {
  return createApp({
    apiKeys: ["test-key"],
    adapter: createTestAdapter(),
    marketing,
  });
}

describe("marketing subscribe route", () => {
  it("captures launch-update emails to the local contact store", async () => {
    const contactStorePath = await tempContactStorePath();
    const app = testApp({
      contactStorePath,
      klaviyoPrivateApiKey: undefined,
      klaviyoListId: undefined,
      now: () => new Date("2026-05-27T10:00:00.000Z"),
    });

    const response = await request(app)
      .post("/v1/marketing/subscribe")
      .send({ email: "  Builder@Example.COM ", source: "homepage-test" })
      .expect(202);

    expect(response.body).toEqual({
      ok: true,
      subscribed: true,
      delivery: { local: "captured", klaviyo: "not_configured" },
    });

    const saved = await readFile(contactStorePath, "utf8");
    expect(JSON.parse(saved)).toMatchObject({
      email: "builder@example.com",
      source: "homepage-test",
      createdAt: "2026-05-27T10:00:00.000Z",
    });
  });

  it("records a durable analytics event for each captured lead", async () => {
    const records: AnalyticsEvent[] = [];
    const app = testApp({
      contactStorePath: await tempContactStorePath(),
      analytics: {
        isConfigured: () => true,
        record: (event) => {
          records.push(event);
        },
      },
    });

    await request(app)
      .post("/v1/marketing/subscribe")
      .send({
        email: "lead@example.com",
        source: "homepage",
        plan: "builder",
        attribution: {
          utm_source: "linkedin",
          utm_campaign: "api_launch",
          unexpected: "drop-me",
        },
      })
      .expect(202);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      eventType: "launch_subscribe",
      userEmail: "lead@example.com",
      properties: {
        source: "homepage",
        planInterest: "builder",
        attribution: {
          utm_source: "linkedin",
          utm_campaign: "api_launch",
        },
      },
    });
  });

  it("rejects invalid email addresses", async () => {
    const app = testApp({ contactStorePath: await tempContactStorePath() });

    const response = await request(app)
      .post("/v1/marketing/subscribe")
      .send({ email: "not-an-email", source: "homepage-test" })
      .expect(400);

    expect(response.body.error).toMatchObject({
      code: "invalid_request",
      message: "A valid email address is required.",
    });
  });

  it("quietly ignores honeypot submissions", async () => {
    const contactStorePath = await tempContactStorePath();
    const app = testApp({ contactStorePath });

    await request(app)
      .post("/v1/marketing/subscribe")
      .send({ email: "bot@example.com", company: "Spam Co" })
      .expect(202);

    await expect(stat(contactStorePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("mirrors captured contacts to Klaviyo when configured", async () => {
    const contactStorePath = await tempContactStorePath();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const app = testApp({
      contactStorePath,
      klaviyoPrivateApiKey: "klaviyo-private-key",
      klaviyoListId: "list_123",
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(null, { status: 202 });
      },
    });

    const response = await request(app)
      .post("/v1/marketing/subscribe")
      .send({
        email: "launch@example.com",
        source: "homepage-test",
        planInterest: "builder",
      })
      .expect(202);

    expect(response.body.delivery.klaviyo).toBe("synced");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://a.klaviyo.com/api/profile-subscription-bulk-create-jobs/",
    );
    expect(calls[0].init.headers).toMatchObject({
      Authorization: "Klaviyo-API-Key klaviyo-private-key",
      revision: "2024-10-15",
    });

    const body = JSON.parse(String(calls[0].init.body));
    expect(body.data.relationships.list.data.id).toBe("list_123");
    expect(
      body.data.attributes.profiles.data[0].attributes.properties.plan_interest,
    ).toBe("builder");
  });
});

describe("marketing subscribe rate limiting", () => {
  it("returns 429 after the per-minute limit is exceeded", async () => {
    const contactStorePath = await tempContactStorePath();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      enableRateLimiting: true,
      marketing: { contactStorePath },
    });

    for (let i = 0; i < 10; i++) {
      await request(app)
        .post("/v1/marketing/subscribe")
        .send({ email: `user${i}@example.com`, source: "rl-test" })
        .expect(202);
    }

    const limited = await request(app)
      .post("/v1/marketing/subscribe")
      .send({ email: "overflow@example.com", source: "rl-test" })
      .expect(429);
    expect(limited.body.error.code).toBe("rate_limited");
  });
});
