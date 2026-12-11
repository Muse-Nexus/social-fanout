import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

describe("API key auth", () => {
  it("serves browser-safe public auth config", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      publicConfig: {
        supabaseUrl: "https://project.supabase.co",
        supabaseAnonKey: "anon-public-key",
      },
    });

    const response = await request(app).get("/config.js").expect(200);

    expect(response.headers["content-type"]).toContain(
      "application/javascript",
    );
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.text).toContain("https://project.supabase.co");
    expect(response.text).toContain("anon-public-key");
    expect(response.text).not.toContain("SERVICE_ROLE");
  });

  it("loads public auth config before the login module", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/login.html").expect(200);

    expect(
      response.text.indexOf('<script src="/config.js"></script>'),
    ).toBeGreaterThan(-1);
    expect(
      response.text.indexOf('<script src="/config.js"></script>'),
    ).toBeLessThan(response.text.indexOf('<script type="module">'));
  });

  it("serves login reset and account chooser support for review demos", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/login.html").expect(200);

    expect(response.text).toContain("clearBrowserAuthState");
    expect(response.text).toContain(
      'localStorage.removeItem("pf_pending_key")',
    );
    expect(response.text).toContain('prompt: "select_account"');
    expect(response.text).toContain("Forgot password?");
    expect(response.text).toContain("resetPasswordForEmail");
    expect(response.text).toContain("updateUser({ password })");
    expect(response.text).toContain('authModeUrl("recovery")');
  });

  it("returns paid signups to checkout after account authentication", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/login.html").expect(200);

    expect(response.text).toContain('next.startsWith("/signup?")');
    expect(response.text).toContain('next.startsWith("/signup.html?")');
    expect(response.text).toContain("authEmailRedirectUrl");
    expect(response.text).toContain("authModeUrl");
    expect(response.text).toContain('authModeUrl("signup")');
    expect(response.text).toContain(
      'sessionStorage.getItem(\n          "pf_checkout_email",',
    );
    expect(response.text).toContain(
      "emailRedirectTo: authEmailRedirectUrl()",
    );
    expect(response.text).toContain("redirectTo: authEmailRedirectUrl()");
  });

  it("rejects protected routes without a valid API key", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/v1/accounts").expect(401);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "unauthorized",
        message: "A valid API key is required.",
      },
    });
  });

  it("accepts protected routes with x-api-key", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    await request(app)
      .get("/v1/accounts")
      .set("x-api-key", "test-key")
      .expect(200);
  });
});
