import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

describe("GET /v1/accounts", () => {
  it("returns connected accounts", async () => {
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });

    const response = await request(app).get("/v1/accounts").set("Authorization", "Bearer test-key").expect(200);

    expect(response.body).toEqual({
      ok: true,
      accounts: [
        {
          id: "acct_test",
          platform: "instagram",
          displayName: "Test Instagram",
          status: "connected"
        }
      ]
    });
  });
});
