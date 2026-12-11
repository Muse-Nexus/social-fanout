import { describe, expect, it } from "vitest";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryMcpOAuthGrantStore } from "../src/lib/mcp-oauth-grant-store.js";
import { createMcpAccessTokenVerifier } from "../src/mcp/oauth-token.js";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const CLIENT_ID = "chatgpt-production-client";
const ISSUER = "https://project.supabase.co/auth/v1";
const AUDIENCE = "https://socialfanout.com/mcp";

async function fixture() {
  const apiKeyStore = createMemoryApiKeyStore();
  const key = await apiKeyStore.create("Connector", USER_ID);
  const grantStore = createMemoryMcpOAuthGrantStore({
    isOwnedApiKeyActive: async (userId, apiKeyId) =>
      Boolean(await apiKeyStore.getOwnedRecord(userId, apiKeyId)),
  });
  await grantStore.upsertActive({
    userId: USER_ID,
    oauthClientId: CLIENT_ID,
    apiKeyId: key.id,
    source: "openai",
  });
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: USER_ID,
    client_id: CLIENT_ID,
    exp: now + 600,
    nbf: now - 10,
    scope: "openid email",
  };
  return { apiKeyStore, grantStore, key, payload };
}

describe("resource-bound MCP access tokens", () => {
  it("resolves only the fixed active key and exact configured product surface", async () => {
    const f = await fixture();
    const verifier = createMcpAccessTokenVerifier({
      supabaseUrl: "https://project.supabase.co/",
      publicOrigin: "https://socialfanout.com/dashboard",
      grantStore: f.grantStore,
      apiKeyStore: f.apiKeyStore,
      clientSourceMap: { [CLIENT_ID]: "chatgpt" },
      verifyJwt: async (_token, expected) => {
        expect(expected).toEqual({ issuer: ISSUER, audience: AUDIENCE });
        return f.payload;
      },
    });

    await expect(verifier.verifyAccessToken("signed-token")).resolves.toEqual({
      userId: USER_ID,
      clientId: CLIENT_ID,
      apiKeyId: f.key.id,
      apiKeyFingerprint: expect.any(String),
      source: "openai",
      productSurface: "chatgpt",
      expiresAt: f.payload.exp,
      scopes: ["openid", "email"],
    });
  });

  it.each([
    ["wrong issuer", { iss: "https://attacker.invalid" }],
    ["wrong audience", { aud: "authenticated" }],
    ["expired", { exp: 1 }],
    ["not active", { nbf: Math.floor(Date.now() / 1000) + 120 }],
    ["missing subject", { sub: undefined }],
    ["missing client", { client_id: undefined }],
  ])("rejects a token with %s", async (_name, overrides) => {
    const f = await fixture();
    const verifier = createMcpAccessTokenVerifier({
      supabaseUrl: "https://project.supabase.co",
      publicOrigin: "https://socialfanout.com",
      grantStore: f.grantStore,
      apiKeyStore: f.apiKeyStore,
      verifyJwt: async () => ({ ...f.payload, ...overrides }),
    });

    await expect(verifier.verifyAccessToken("signed-token")).rejects.toThrow();
  });

  it("rejects revoked connector grants", async () => {
    const f = await fixture();
    await f.grantStore.revokeActive(USER_ID, CLIENT_ID);
    const verifier = createMcpAccessTokenVerifier({
      supabaseUrl: "https://project.supabase.co",
      publicOrigin: "https://socialfanout.com",
      grantStore: f.grantStore,
      apiKeyStore: f.apiKeyStore,
      verifyJwt: async () => f.payload,
    });

    await expect(verifier.verifyAccessToken("signed-token")).rejects.toThrow(
      /No active/,
    );
  });

  it("rejects grants whose bound API key was revoked", async () => {
    const f = await fixture();
    await f.apiKeyStore.revoke(f.key.id, USER_ID);
    const verifier = createMcpAccessTokenVerifier({
      supabaseUrl: "https://project.supabase.co",
      publicOrigin: "https://socialfanout.com",
      grantStore: f.grantStore,
      apiKeyStore: f.apiKeyStore,
      verifyJwt: async () => f.payload,
    });

    await expect(verifier.verifyAccessToken("signed-token")).rejects.toThrow();
  });
});
