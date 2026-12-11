import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createApiKeyAuth } from "../src/middleware/auth.js";

const USER_ID = "11111111-1111-4111-8111-111111111111";

function result(req: Request) {
  return {
    keyId: req.apiKeyRecordId,
    owner: req.apiKeyOwnerUserId,
    mcpInternalGrant: req.mcpInternalGrant === true,
  };
}

async function fixture() {
  const apiKeyStore = createMemoryApiKeyStore();
  const own = await apiKeyStore.create("MCP", USER_ID);
  const other = await apiKeyStore.create(
    "Other",
    "22222222-2222-4222-8222-222222222222",
  );
  const resolveMcpGrant = vi.fn(
    async (token: string, apiKeyId: string) =>
      token === "mcp-token" && apiKeyId === own.id ? USER_ID : undefined,
  );
  const resolveUserId = vi.fn(async () => undefined);
  const auth = createApiKeyAuth({
    staticApiKeys: [],
    apiKeyStore,
    resolveMcpGrant,
    resolveUserId,
    mcpAllowedRequests: [
      { method: "GET", path: /^\/v1\/providers$/ },
      { method: "POST", path: /^\/v1\/publish$/ },
    ],
  });
  const app = express();
  app.use(auth);
  app.all("/{*path}", (req, res) => res.json(result(req)));
  return { app, own, other, resolveMcpGrant, resolveUserId };
}

describe("MCP bearer privilege boundary", () => {
  it("allows an exact method/path with the one key bound to the token", async () => {
    const f = await fixture();
    const response = await request(f.app)
      .get("/v1/providers")
      .set("Authorization", "Bearer mcp-token")
      .set("x-api-key", `id:${f.own.id}`)
      .expect(200);

    expect(response.body).toEqual({
      keyId: f.own.id,
      owner: USER_ID,
      mcpInternalGrant: true,
    });
    expect(f.resolveMcpGrant).toHaveBeenCalledWith("mcp-token", f.own.id);
  });

  it.each([
    ["GET", "/dashboard/api/api-keys"],
    ["POST", "/v1/providers"],
    ["GET", "/v1/providers/extra"],
  ])("rejects %s %s outside the MCP allowlist", async (method, path) => {
    const f = await fixture();
    await request(f.app)
      [method.toLowerCase() as "get" | "post"](path)
      .set("Authorization", "Bearer mcp-token")
      .set("x-api-key", `id:${f.own.id}`)
      .expect(401);

    expect(f.resolveMcpGrant).not.toHaveBeenCalled();
    expect(f.resolveUserId).toHaveBeenCalledWith("mcp-token");
  });

  it("rejects selecting any key other than the token-bound key", async () => {
    const f = await fixture();
    await request(f.app)
      .get("/v1/providers")
      .set("Authorization", "Bearer mcp-token")
      .set("x-api-key", `id:${f.other.id}`)
      .expect(401);

    expect(f.resolveMcpGrant).toHaveBeenCalledWith("mcp-token", f.other.id);
  });
});
