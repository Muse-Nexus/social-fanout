import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

describe("OpenAI app domain verification", () => {
  it("serves only the configured raw token without caching", async () => {
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      openAiAppsChallengeToken: "openai-domain-token-123",
    });

    const response = await request(app)
      .get("/.well-known/openai-apps-challenge")
      .expect(200);

    expect(response.text).toBe("openai-domain-token-123");
    expect(response.headers["content-type"]).toMatch(/^text\/plain/);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("returns 404 until the portal token is explicitly configured", async () => {
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
    });

    await request(app)
      .get("/.well-known/openai-apps-challenge")
      .expect(404);
  });
});
