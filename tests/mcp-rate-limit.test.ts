import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

describe("connector rate limiting", () => {
  it("limits unauthenticated /mcp work before token verification", async () => {
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      enableRateLimiting: true,
    });

    for (let attempt = 0; attempt < 60; attempt += 1) {
      await request(app).post("/mcp").send({}).expect(401);
    }
    const limited = await request(app).post("/mcp").send({}).expect(429);
    expect(limited.body.error.code).toBe("rate_limited");
  });
});
