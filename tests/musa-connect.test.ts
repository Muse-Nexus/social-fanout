import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryMcpOAuthGrantStore } from "../src/lib/mcp-oauth-grant-store.js";
import { createMcpAccessTokenVerifier } from "../src/mcp/oauth-token.js";
import {
  createMusaConnectRouter,
  MUSA_SOCIAL_PROVIDERS,
  musaConnectionProviders,
} from "../src/routes/musa-connect.js";
import { createMcpInternalGrantBroker } from "../src/mcp/internal-grant.js";
const principal = {
  userId: "owner",
  clientId: "musa",
  apiKeyId: "key",
  apiKeyFingerprint: "fp",
  source: "other" as const,
  productSurface: "unknown" as const,
  expiresAt: 9999999999,
  scopes: [],
};
function setup(clientId = "musa") {
  const transport = vi.fn(
    async () =>
      new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      }),
  );
  const app = express();
  app.use(express.json());
  app.use(
    createMusaConnectRouter({
      resolveClientTenant: async (id) =>
        id === clientId ? "tenant" : undefined,
      verifier: {
        verifyAccessToken: async (token) => {
          if (token !== "valid") throw Error("no");
          return principal;
        },
      },
      broker: createMcpInternalGrantBroker(),
      publicOrigin: "https://socialfanout.com",
      fetchImpl: transport,
    }),
  );
  return { app, transport };
}
describe("Musa authorization bridge", () => {
  it("requires the exact configured client and an active verified OAuth grant", async () => {
    const { app, transport } = setup();
    await request(app).get("/mcp/musa/v1/connections").expect(401);
    await request(app)
      .get("/mcp/musa/v1/connections")
      .auth("wrong", { type: "bearer" })
      .expect(401);
    await request(setup("other").app)
      .get("/mcp/musa/v1/connections")
      .auth("valid", { type: "bearer" })
      .set("x-musa-tenant-id", "tenant")
      .set("x-musa-subject", "owner")
      .set("x-musa-key-id", "key")
      .expect(403);
    expect(transport).not.toHaveBeenCalled();
  });
  it("terminates the external credential and pins provider return navigation", async () => {
    const { app, transport } = setup();
    await request(app)
      .get("/mcp/musa/v1/connections/linkedin/start")
      .auth("valid", { type: "bearer" })
      .set("x-musa-tenant-id", "tenant")
      .set("x-musa-subject", "owner")
      .set("x-musa-key-id", "key")
      .expect(200);
    const [url, init] = transport.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.origin).toBe("https://socialfanout.com");
    expect(url.searchParams.get("returnTo")).toBe("/integrations/musa/return");
    expect(JSON.stringify(init)).not.toContain("valid");
    expect(init.headers).toMatchObject({ "x-api-key": "id:key" });
  });
  it("starts only fixed publishing OAuth providers in the bound workspace, never caller-selected returns or use cases", async () => {
    const { app, transport } = setup();
    for (const provider of MUSA_SOCIAL_PROVIDERS) {
      await request(app)
        .get(`/mcp/musa/v1/connections/${provider}/start`)
        .auth("valid", { type: "bearer" })
        .set("x-musa-tenant-id", "tenant")
        .set("x-musa-subject", "owner")
        .set("x-musa-key-id", "key")
        .expect(200);
      const [url, init] = transport.mock.calls.at(-1) as unknown as [
        URL,
        RequestInit,
      ];
      expect(url.pathname).toBe(`/v1/connections/${provider}/start`);
      expect([...url.searchParams.entries()]).toEqual(
        provider === "instagram"
          ? [
              ["returnTo", "/integrations/musa/return"],
              ["useCase", "publishing"],
            ]
          : [["returnTo", "/integrations/musa/return"]],
      );
      expect(init.headers).toMatchObject({ "x-api-key": "id:key" });
      expect(init.headers).not.toMatchObject({ authorization: "Bearer valid" });
    }
    const count = transport.mock.calls.length;
    for (const provider of [
      "instagram_comments",
      "instagram_messages",
      "facebook_comments",
      "facebook_messages",
      "tiktok_comments",
      "bluesky",
      "discord",
      "unknown",
      "linkedin_pages",
    ]) {
      await request(app)
        .get(`/mcp/musa/v1/connections/${provider}/start`)
        .auth("valid", { type: "bearer" })
        .set("x-musa-tenant-id", "tenant")
        .set("x-musa-subject", "owner")
        .set("x-musa-key-id", "key")
        .expect(403);
    }
    await request(app)
      .get("/mcp/musa/v1/connections/instagram/start?useCase=comments")
      .auth("valid", { type: "bearer" })
      .set("x-musa-tenant-id", "tenant")
      .set("x-musa-subject", "owner")
      .set("x-musa-key-id", "key")
      .expect(400);
    expect(transport).toHaveBeenCalledTimes(count);
  });
  it("projects only fixed connection choices and bounded availability; no registry details", () => {
    const descriptor = {
      id: "instagram",
      name: "Internal name",
      configured: true,
      kind: "native",
      capabilities: {
        platforms: ["instagram"],
        supportsPublishText: false,
        supportsMedia: true,
        supportsSchedule: false,
      },
    };
    const registry = {
      get: (id: string) =>
        id === "instagram"
          ? {
              descriptor,
              startOAuth() {},
              handleOAuthCallback() {},
              secret: "do-not-project",
            }
          : undefined,
    };
    const providers = musaConnectionProviders(registry as never);
    expect(providers).toHaveLength(10);
    expect(providers.find((p) => p.id === "instagram")).toMatchObject({
      available: true,
    });
    expect(providers.find((p) => p.id === "linkedin")).toEqual({
      id: "linkedin",
      available: false,
      readiness: "unconfigured",
    });
    expect(
      providers.every(
        (p) => Object.keys(p).join(",") === "id,available,readiness",
      ),
    ).toBe(true);
    expect(JSON.stringify(providers)).not.toContain("do-not-project");
  });
  it("refuses billing, key management, deletion, legacy publish and caller queries", async () => {
    const { app, transport } = setup();
    for (const path of [
      "/v1/billing/checkout",
      "/dashboard/api/api-keys",
      "/v1/publish",
      "/v1/connections/instagram/start",
    ])
      await request(app)
        .post(`/mcp/musa${path}`)
        .auth("valid", { type: "bearer" })
        .set("x-musa-tenant-id", "tenant")
        .set("x-musa-subject", "owner")
        .set("x-musa-key-id", "key")
        .send({})
        .expect(403);
    await request(app)
      .delete("/mcp/musa/v1/connections/id")
      .auth("valid", { type: "bearer" })
      .set("x-musa-tenant-id", "tenant")
      .set("x-musa-subject", "owner")
      .set("x-musa-key-id", "key")
      .expect(403);
    await request(app)
      .get("/mcp/musa/v1/connections?returnTo=https://evil.example")
      .auth("valid", { type: "bearer" })
      .set("x-musa-tenant-id", "tenant")
      .set("x-musa-subject", "owner")
      .set("x-musa-key-id", "key")
      .expect(400);
    expect(transport).not.toHaveBeenCalled();
  });
  it("passes the immutable strict body and same request key without retries", async () => {
    const { app, transport } = setup();
    const body = {
      text: "reviewed",
      mediaUrls: [],
      connectionId: "own",
      accountId: "own",
      connectionVersion: "v1",
      platform: "linkedin",
      scheduledAt: null,
    };
    await request(app)
      .post("/mcp/musa/v1/publish/strict")
      .auth("valid", { type: "bearer" })
      .set("x-musa-tenant-id", "tenant")
      .set("x-musa-subject", "owner")
      .set("x-musa-key-id", "key")
      .set("Idempotency-Key", "strict-v1:owned")
      .send(body)
      .expect(200);
    const [, init] = transport.mock.calls[0] as unknown as [URL, RequestInit];
    expect(init.body).toBe(JSON.stringify(body));
    expect(init.headers).toMatchObject({
      "idempotency-key": "strict-v1:owned",
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("refuses a token whose currently resolved key differs from the stored workspace binding", async () => {
    const { app, transport } = setup();
    await request(app)
      .get("/mcp/musa/v1/connections")
      .auth("valid", { type: "bearer" })
      .set("x-musa-tenant-id", "tenant")
      .set("x-musa-subject", "owner")
      .set("x-musa-key-id", "older-key")
      .expect(409);
    expect(transport).not.toHaveBeenCalled();
  });
  it("never lets the return page redirect to an arbitrary target", async () => {
    const { app } = setup();
    const r = await request(app)
      .get("/integrations/musa/return?next=https://evil.example")
      .expect(200);
    expect(r.text).toContain("https://bookmusa.com/dashboard/marketing");
    expect(r.text).not.toContain("evil.example");
    expect(r.text).toContain('outcome:"check_accounts"');
  });
  it("keeps workspace consents independent and refuses a retained token after its own key binding changes", async () => {
    const keys = createMemoryApiKeyStore();
    const userId = "11111111-1111-4111-8111-111111111111";
    const a = await keys.create("Workspace A", userId),
      b = await keys.create("Workspace B", userId);
    const grants = createMemoryMcpOAuthGrantStore({
      isOwnedApiKeyActive: async (u, k) =>
        Boolean(await keys.getOwnedRecord(u, k)),
    });
    await grants.upsertActive({
      userId,
      oauthClientId: "musa-a",
      apiKeyId: a.id,
      source: "other",
    });
    const verifier = createMcpAccessTokenVerifier({
      supabaseUrl: "https://sf.supabase.co",
      publicOrigin: "https://socialfanout.com",
      apiKeyStore: keys,
      grantStore: grants,
      verifyJwt: async (token) => ({
        sub: userId,
        client_id: token,
        iss: "https://sf.supabase.co/auth/v1",
        aud: "https://socialfanout.com/mcp",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
    const transport = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        }),
    );
    const app = express();
    app.use(
      createMusaConnectRouter({
        resolveClientTenant: async (id) =>
          id === "musa-a"
            ? "tenant-a"
            : id === "musa-b"
              ? "tenant-b"
              : undefined,
        verifier,
        broker: createMcpInternalGrantBroker(),
        publicOrigin: "https://socialfanout.com",
        fetchImpl: transport,
      }),
    );
    const read = (token: string, tenant: string, key: string) =>
      request(app)
        .get("/mcp/musa/v1/connections")
        .auth(token, { type: "bearer" })
        .set("x-musa-tenant-id", tenant)
        .set("x-musa-subject", userId)
        .set("x-musa-key-id", key);
    await grants.upsertActive({
      userId,
      oauthClientId: "musa-b",
      apiKeyId: b.id,
      source: "other",
    });
    await read("musa-a", "tenant-a", a.id).expect(200);
    await read("musa-b", "tenant-b", b.id).expect(200);
    await read("musa-a", "tenant-b", a.id).expect(403);
    await grants.upsertActive({
      userId,
      oauthClientId: "musa-a",
      apiKeyId: b.id,
      source: "other",
    });
    await read("musa-a", "tenant-a", a.id).expect(409);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
