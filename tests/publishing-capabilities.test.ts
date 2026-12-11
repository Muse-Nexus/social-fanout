import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryConnectionsStore, type ConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createPublishingCapabilitiesRouter } from "../src/routes/publishing-capabilities.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createLinkedInProvider } from "../src/providers/linkedin.js";
import { createInstagramCommentsProvider } from "../src/providers/instagram.js";
import { createTikTokProvider } from "../src/providers/tiktok.js";
import { PUBLISHING_CONTRACTS } from "../src/providers/publishing-capabilities.js";
import type { Provider } from "../src/providers/types.js";

const key = "capability-fixture-key";
const owner = createHmac("sha256", "social-publisher-api-key-fingerprint").update(key).digest("hex");
const fixture = { apiKeyId: owner, provider: "linkedin", handle: "Fixture", credentials: { accessToken: "do-not-return-token", expiresAt: 1 }, brandMetadata: { secret: "do-not-return-metadata" } };
const adapter = { listAccounts: vi.fn(async () => []), publishPost: vi.fn(async () => { throw new Error("no dispatch"); }) };

function localApp(store: ConnectionsStore, providers: Provider[] = [], opts: { durable?: boolean; enabled?: boolean; storedKey?: boolean } = {}) {
  const app = express();
  const runtimeStore = createMemoryRuntimeStore();
  if (opts.durable) Object.assign(runtimeStore, { strictPublishDurable: true, claimStrictPublish: vi.fn(), getStrictPublish: vi.fn(), finishStrictPublish: vi.fn(), markStrictUsageRecorded: vi.fn() });
  app.use((req, _res, next) => { req.apiKeyFingerprint = owner; if (opts.storedKey) req.apiKeyRecordId = "00000000-0000-4000-8000-000000000001"; next(); });
  app.use(createPublishingCapabilitiesRouter({ connectionsStore: store, runtimeStore, providerRegistry: createProviderRegistry({ providers }), strictPublishEnabled: opts.enabled }));
  return app;
}

describe("owned publishing capability discovery", () => {
  it("authenticates, exposes only active owned rows, and makes no provider calls", async () => {
    const store = createMemoryConnectionsStore();
    const own = await store.create(fixture);
    await store.create({ ...fixture, apiKeyId: "foreign-owner", handle: "foreign-private-handle" });
    const revoked = await store.create({ ...fixture, handle: "revoked-handle" });
    await store.delete(revoked.id, owner);
    const provider = createLinkedInProvider({ clientId: "fixture", clientSecret: "fixture", redirectUri: "https://example.test/callback" });
    const publish = vi.spyOn(provider, "publishPost");
    const accounts = vi.spyOn(provider, "listAccounts");
    const globalFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    const ownerless = vi.spyOn(store, "getCredentials");
    try {
      const app = createApp({ apiKeys: [key], adapter, connectionsStore: store, providerRegistry: createProviderRegistry({ providers: [provider] }) });
      await request(app).get("/v1/publishing/capabilities").expect(401);
      const result = await request(app).get("/v1/publishing/capabilities").set("x-api-key", key).expect(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.body.connections).toHaveLength(1);
      expect(result.body.connections[0]).toMatchObject({ connectionId: own.id, connectionVersion: own.updatedAt, configured: true, readiness: { status: "production", note: expect.stringMatching(/reconnects periodically/i), basis: "configuration_metadata", liveVerified: false }, storedHealth: { credentialState: "expired", liveVerified: false }, publishing: { status: "implemented" }, strict: { supported: true, enabled: false } });
      expect(result.body.providerRequestsMade).toBe(false);
      for (const privateValue of ["do-not-return-token", "do-not-return-metadata", "foreign-private-handle", "revoked-handle", owner, "credentials", "apiKeyId", "brandMetadata"]) expect(result.text).not.toContain(privateValue);
      expect(ownerless).not.toHaveBeenCalled(); expect(globalFetch).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); expect(accounts).not.toHaveBeenCalled();
      // The Action picker has its own bounded platform contract; readiness does
      // not expand it or treat this expired member connection as live-verified.
      const picker = await request(app).get("/v1/publishing/connections").set("x-api-key", key).expect(200);
      expect(picker.body.connections).toEqual([]);
    } finally { globalFetch.mockRestore(); }
  });

  it("retains unknown, unconfigured and nonpublishing owned connections with explanations", async () => {
    const store = createMemoryConnectionsStore();
    for (const provider of ["future-provider", "tiktok", "instagram_comments"]) await store.create({ ...fixture, provider });
    const result = await request(localApp(store, [createTikTokProvider(), createInstagramCommentsProvider()])).get("/v1/publishing/capabilities").expect(200);
    expect(result.body.connections).toHaveLength(3);
    const rows = Object.fromEntries(result.body.connections.map((row: {provider: string}) => [row.provider, row]));
    expect(rows["future-provider"]).toMatchObject({ configured: null, readiness: null, publishing: { status: "unknown", platforms: [] }, issues: expect.arrayContaining([expect.objectContaining({ code: "provider_unregistered" })]) });
    expect(rows.tiktok).toMatchObject({ configured: false, publishing: { status: "implemented" }, issues: expect.arrayContaining([expect.objectContaining({ code: "provider_unconfigured" })]) });
    expect(rows.instagram_comments).toMatchObject({ publishing: { status: "not_supported", platforms: [] }, strict: { supported: false } });
  });

  it("defensively filters foreign and revoked snapshots even if a store violates its scope", async () => {
    const store = createMemoryConnectionsStore();
    await store.create(fixture);
    const rows = await store.listManyWithCredentials!([owner]);
    const snapshot = vi.fn(async () => [rows[0]!, { ...rows[0]!, id: "foreign", apiKeyId: "foreign" }, { ...rows[0]!, id: "revoked", status: "revoked" as const }]);
    store.listManyWithCredentials = snapshot;
    const result = await request(localApp(store)).get("/v1/publishing/capabilities").expect(200);
    expect(snapshot).toHaveBeenCalledExactlyOnceWith([owner]); expect(result.body.connections).toHaveLength(1);
  });

  it("uses a public scoped fallback without reading credentials when atomic snapshots are unavailable", async () => {
    const store = createMemoryConnectionsStore(); await store.create(fixture);
    delete store.listManyWithCredentials;
    const read = vi.spyOn(store, "getCredentials");
    const result = await request(localApp(store)).get("/v1/publishing/capabilities").expect(200);
    expect(result.body.connections[0].storedHealth.credentialState).toBe("not_checked"); expect(read).not.toHaveBeenCalled();
  });

  it("fails closed and sanitizes store errors without fallback or provider requests", async () => {
    const store = createMemoryConnectionsStore();
    store.listManyWithCredentials = vi.fn(async () => { throw new Error("private database credential"); });
    const fallback = vi.spyOn(store, "list");
    const result = await request(localApp(store)).get("/v1/publishing/capabilities").expect(503);
    expect(result.body.error.code).toBe("publishing_capabilities_unavailable"); expect(result.text).not.toContain("private database credential"); expect(fallback).not.toHaveBeenCalled();
  });

  it.each([
    { durable: false, enabled: true, storedKey: true, global: false, connection: false },
    { durable: true, enabled: false, storedKey: true, global: false, connection: false },
    { durable: true, enabled: true, storedKey: false, global: true, connection: false },
    { durable: true, enabled: true, storedKey: true, global: true, connection: true },
  ])("separates strict support from configuration/storage/owner gates: %j", async (opts) => {
    const store = createMemoryConnectionsStore(); await store.create(fixture);
    const provider = createLinkedInProvider({ clientId: "fixture", clientSecret: "fixture", redirectUri: "https://example.test/callback" });
    const result = await request(localApp(store, [provider], opts)).get("/v1/publishing/capabilities").expect(200);
    expect(result.body.strict.enabled).toBe(opts.global);
    expect(result.body.connections[0].strict).toMatchObject({ supported: true, enabled: opts.connection });
  });

  it("keeps unknown expiry unknown and does not call an unexpired timestamp validated", async () => {
    const store = createMemoryConnectionsStore();
    for (const expiresAt of [undefined, "invalid-date", Date.now() + 86400000]) await store.create({ ...fixture, credentials: { expiresAt } });
    const result = await request(localApp(store)).get("/v1/publishing/capabilities").expect(200);
    expect(result.body.connections.map((c: {storedHealth: {credentialState: string}}) => c.storedHealth.credentialState).sort()).toEqual(["not_expired", "unknown", "unknown"]);
  });

  it("declares implemented limits and receipt caveats without inventing native support", () => {
    expect(PUBLISHING_CONTRACTS.tiktok[0]).toMatchObject({ requiredFields: [expect.objectContaining({ field: "privacyLevel", when: "publishMode_direct_or_omitted" })], receipt: { adapterStates: ["queued"] } });
    expect(PUBLISHING_CONTRACTS.linkedin[0]).toMatchObject({ textLimit: null, formats: [expect.objectContaining({ id: "text" }), expect.objectContaining({ id: "images", media: { min: 1, max: 20 } }), expect.objectContaining({ id: "video", media: { min: 1, max: 1 }, maxBytesPerMedia: 500_000_000 })] });
    expect(PUBLISHING_CONTRACTS.pinterest[0]?.scheduling.supported).toBe(false);
    expect(PUBLISHING_CONTRACTS.reddit[0]?.formats.map((f) => f.id)).toEqual(["text", "link"]);
    expect(PUBLISHING_CONTRACTS.discord[0]?.formats[1]).toMatchObject({ id: "image_embeds", media: { min: 1, max: 10 } });
    expect(PUBLISHING_CONTRACTS.threads[0]?.formats.map((f) => f.id)).toEqual(["text", "image", "video", "carousel"]);
    expect(PUBLISHING_CONTRACTS.instagram[0]?.formats.find(({ id }) => id === "carousel")?.media).toEqual({ min: 2, max: 20 });
    expect(PUBLISHING_CONTRACTS.meta.find(({ platform }) => platform === "instagram")?.formats.map(({ id }) => id)).toEqual(["image", "reel"]);
  });
});
