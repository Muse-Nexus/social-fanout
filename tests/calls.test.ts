import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

describe("GET /v1/calls", () => {
  it("requires authentication", async () => {
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
    await request(app).get("/v1/calls").expect(401);
  });

  it("records successful and failed calls scoped to the API key", async () => {
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });

    // Successful call
    await request(app)
      .get("/v1/accounts")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    // Failed call (bad publish payload)
    await request(app)
      .post("/v1/publish")
      .set("Authorization", "Bearer test-key")
      .send({})
      .expect(400);

    const response = await request(app)
      .get("/v1/calls")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    expect(response.body.ok).toBe(true);
    expect(Array.isArray(response.body.calls)).toBe(true);
    expect(response.body.calls.length).toBeGreaterThanOrEqual(2);

    const paths = response.body.calls.map((c: { path: string }) => c.path);
    expect(paths).toContain("/v1/accounts");
    expect(paths).toContain("/v1/publish");

    const failed = response.body.calls.find(
      (c: { path: string; ok: boolean }) => c.path === "/v1/publish" && !c.ok,
    );
    expect(failed).toBeDefined();
    expect(failed.status).toBe(400);
    expect(failed.hint).toBeTruthy();
  });

  it("supports filtering by ok=false", async () => {
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });

    await request(app).get("/v1/accounts").set("Authorization", "Bearer test-key");
    await request(app).post("/v1/publish").set("Authorization", "Bearer test-key").send({});

    const response = await request(app)
      .get("/v1/calls?failures=true")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    const allFailed = response.body.calls.every((c: { ok: boolean }) => c.ok === false);
    expect(allFailed).toBe(true);
  });
});
