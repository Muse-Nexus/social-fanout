import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createSupabaseConnectionsStore } from "../src/lib/supabase-connections-store.js";
import { createTestAdapter } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());
async function fixture() {
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const token = new Headers(init?.headers).get("authorization");
    return token === "Bearer eyJ.owner" ? Response.json({ id: "owner" }) : new Response("{}", { status: 401 });
  }));
  const keys = createMemoryApiKeyStore();
  const source = await keys.create("Main", "owner", { billing: { plan: "builder", source: "dashboard", status: "active", updatedAt: "2026-10-01T00:00:00Z" } });
  const target = await keys.create("Musa", "owner");
  const foreign = await keys.create("Foreign", "someone-else");
  const connections = createMemoryConnectionsStore();
  const runtime = createMemoryRuntimeStore();
  const src = (await keys.getOwnedRecord("owner", source.id))!.keyFingerprint!;
  const dst = (await keys.getOwnedRecord("owner", target.id))!.keyFingerprint!;
  const row = await connections.create({ provider: "meta", handle: "Page", apiKeyId: src, credentials: { accessToken: "synthetic-never-return" } });
  const app = createApp({ apiKeys: [], adapter: createTestAdapter(), apiKeyStore: keys, connectionsStore: connections, runtimeStore: runtime,
    publicConfig: { supabaseUrl: "https://fixture.supabase.co" }, supabaseServiceRoleKey: "synthetic-service" });
  const select = (req: request.Test, selected = target.id) => req.set("authorization", "Bearer eyJ.owner").set("x-api-key", `id:${selected}`);
  return { app, keys, source, target, foreign, connections, runtime, src, dst, row, select };
}

describe("owner plans and connection reuse", () => {
  it("inherits an existing server-granted Builder owner plan even while a free key is selected", async () => {
    const h = await fixture();
    const result = await h.select(request(h.app).post("/dashboard/api/api-keys")).send({ name: "Next project" }).expect(201);
    expect(result.body.billing).toMatchObject({ plan: "builder", status: "active", source: "dashboard" });
  });
  it.each(["trial", "inactive", "foreign"])("never turns %s access into an inheritable owner plan", async kind => {
    const h = await fixture();
    await h.keys.revoke(h.source.id, "owner");
    await h.keys.create("Not an owner grant", kind === "foreign" ? "someone-else" : "owner", {
      billing: { plan: "builder", source: "dashboard", status: kind === "inactive" ? "canceled" : "active", updatedAt: "2026-10-01T00:00:00Z",
        ...(kind === "trial" ? { trialExpiresAt: "2027-01-01T00:00:00Z" } : {}) },
    });
    const result = await h.select(request(h.app).post("/dashboard/api/api-keys")).send({ name: "Next project" }).expect(201);
    expect(result.body.billing.plan).toBe("free");
  });
  it("lists only other owned accounts and moves Facebook without provider login or returning credentials", async () => {
    const h = await fixture();
    const listed = await h.select(request(h.app).get("/dashboard/api/connections/available")).expect(200);
    expect(listed.body.accounts).toEqual([{ id: h.row.id, platform: "meta", handle: "Page", sourceKeyName: "Main", moveAllowed: true }]);
    expect(JSON.stringify(listed.body)).not.toMatch(/synthetic-never-return|apiKeyId|keyFingerprint/);
    const moved = await h.select(request(h.app).post(`/dashboard/api/connections/${h.row.id}/move`)).expect(200);
    expect(moved.body).toMatchObject({ moved: true, connectionId: h.row.id });
    expect(JSON.stringify(moved.body)).not.toContain("synthetic-never-return");
    expect(await h.connections.list(h.src)).toEqual([]);
    expect(await h.connections.list(h.dst)).toHaveLength(1);
    expect(await h.connections.getCredentials(h.row.id)).toEqual({ accessToken: "synthetic-never-return" });
  });
  it("refuses bare key access, another owner's destination, and foreign source rows", async () => {
    const h = await fixture();
    await request(h.app).get("/dashboard/api/connections/available").set("x-api-key", h.target.key).expect(401);
    await request(h.app).post(`/dashboard/api/connections/${h.row.id}/move`).set("x-api-key", h.target.key).expect(401);
    await request(h.app).post(`/dashboard/api/connections/${h.row.id}/move`).set("x-api-key", h.foreign.key).set("authorization", "Bearer eyJ.owner").expect(401);
    const foreignFp = (await h.keys.getOwnedRecord("someone-else", h.foreign.id))!.keyFingerprint!;
    const other = await h.connections.create({ provider: "meta", handle: "Foreign page", apiKeyId: foreignFp, credentials: {} });
    await h.select(request(h.app).post(`/dashboard/api/connections/${other.id}/move`)).expect(404);
    expect((await h.connections.list(foreignFp))[0]!.id).toBe(other.id);
  });
  it("never revokes or replaces a destination collision", async () => {
    const h = await fixture();
    const existing = await h.connections.create({ apiKeyId: h.dst, provider: "meta", handle: "Page", credentials: { accessToken: "existing" } });
    await h.select(request(h.app).post(`/dashboard/api/connections/${h.row.id}/move`)).expect(409);
    expect((await h.connections.list(h.src))[0]!.id).toBe(h.row.id);
    expect((await h.connections.list(h.dst))[0]!.id).toBe(existing.id);
  });
  it.each(["instagram_comments", "instagram_messages", "facebook_comments", "facebook_messages", "tiktok_comments", "youtube"])("preserves the existing %s history or migration boundary", async provider => {
    const h = await fixture();
    const row = await h.connections.create({ apiKeyId: h.src, provider, handle: "Restricted", credentials: {} });
    await h.select(request(h.app).post(`/dashboard/api/connections/${row.id}/move`)).expect(409);
    expect((await h.connections.list(h.src)).some(r => r.id === row.id)).toBe(true);
  });
  it("refuses to strand a pending post on the original key", async () => {
    const h = await fixture();
    await h.runtime.createPendingPublish({ accountId: h.row.id, connectionId: h.row.id, platform: "facebook", text: "Synthetic unsent", mediaUrls: [] }, { apiKeyId: h.source.id });
    const response = await h.select(request(h.app).post(`/dashboard/api/connections/${h.row.id}/move`)).expect(409);
    expect(response.body.error).toBe("connection_has_pending_jobs");
    expect((await h.connections.list(h.src))[0]!.id).toBe(h.row.id);
  });
  it("rejects a stale source snapshot without moving a connection", async () => {
    const h = await fixture();
    expect(await h.connections.moveOwned!(h.row.id, h.src, h.dst, "2000-01-01T00:00:00Z")).toBeUndefined();
    expect((await h.connections.list(h.src))[0]!.id).toBe(h.row.id);
  });
});

describe("durable move source fencing", () => {
  it("sends only a compare-and-swap ownership update, retaining credentials server-side", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const store = createSupabaseConnectionsStore({ url: "https://fixture.supabase.co", serviceRoleKey: "synthetic", fetchImpl: async (input, init) => {
      calls.push({ url: new URL(String(input)), init: init! });
      return Response.json([]); // Source ownership changed: no row matched.
    } });
    expect(await store.moveOwned!("c1", "source-fingerprint", "target-fingerprint", "original-snapshot")).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(calls[0]!.url.searchParams.get("api_key_id")).toBe("eq.source-fingerprint");
    expect(calls[0]!.url.searchParams.get("updated_at")).toBe("eq.original-snapshot");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ api_key_id: "target-fingerprint", updated_at: expect.any(String) });
  });
  it("treats a concurrent destination collision as a refused move without revoking data", async () => {
    const store = createSupabaseConnectionsStore({ url: "https://fixture.supabase.co", serviceRoleKey: "synthetic", fetchImpl: async () => Response.json({ code: "23505" }, { status: 409 }) });
    expect(await store.moveOwned!("c1", "src", "dst", "snapshot")).toBeUndefined();
  });
});
