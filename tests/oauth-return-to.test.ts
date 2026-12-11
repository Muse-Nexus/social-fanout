import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { safeOAuthReturnTo } from "../src/lib/oauth-return-to.js";
import { renderOAuthPopupPage } from "../src/lib/oauth-popup.js";
import { createTestAdapter } from "./helpers.js";
import type { OAuthProvider } from "../src/providers/types.js";

const unsafePaths = ["//evil.example", "/\\evil.example", "/\n/evil.example", "/\t/evil.example", "/\r/evil.example", "/\u007f/evil.example", "https://evil.example"];

describe("OAuth browser return path", () => {
  it.each(unsafePaths)("rejects unsafe browser normalization: %j", path => {
    expect(safeOAuthReturnTo(path)).toBeUndefined();
    const page = renderOAuthPopupPage({ ok: true, provider: "twitter", connectionId: "fixture-connection", returnTo: path });
    expect(page).toContain('var redirectTo = "/dashboard?');
    expect(page).not.toContain("evil.example");
  });

  it.each(["/", "/dashboard", "/dashboard?tab=connections", "/dashboard#connections"])("accepts a local path: %s", path => {
    expect(safeOAuthReturnTo(path)).toBe(path);
    expect(new URL(path, "https://socialfanout.com").origin).toBe("https://socialfanout.com");
  });

  it("rejects unsafe return paths at both generic and dedicated Meta starts", async () => {
    const provider: OAuthProvider = {
      descriptor: { id: "twitter", name: "Fixture", kind: "native", configured: true, capabilities: { platforms: ["twitter"], supportsPublishText: true, supportsMedia: false, supportsSchedule: false } },
      listAccounts: async () => [], publishPost: async () => { throw new Error("Unexpected publish"); },
      startOAuth: async () => { throw new Error("Unsafe path reached provider"); },
      handleOAuthCallback: async () => { throw new Error("Unexpected callback"); },
    };
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter(),
      providerRegistry: { list: () => [provider.descriptor], get: id => id === "twitter" ? provider : undefined, resolve: () => provider },
      metaOAuth: { appId: "fixture-app", appSecret: "fixture-secret", redirectUri: "https://api.example.invalid/v1/oauth/callback" },
    });
    for (const provider of ["twitter", "meta"]) {
      for (const path of unsafePaths) {
        const result = await request(app).get(`/v1/connections/${provider}/start`).query({ returnTo: path }).set("x-api-key", "test-key");
        expect(result.status).toBe(400);
        expect(result.body).not.toHaveProperty("authorizationUrl");
      }
    }
  });
});
