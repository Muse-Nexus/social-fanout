import express, { type Request, type RequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createApiKeyAuth } from "../src/middleware/auth.js";
import { createMemoryApiKeyStore, fingerprintApiKey, type ApiKeyAuthRecord } from "../src/lib/api-key-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createTestAdapter } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

async function fixture() {
  const store = createMemoryApiKeyStore();
  const own = await store.create("Owned", "owner-a");
  const other = await store.create("Other", "owner-b");
  const getOwnedRecord = vi.spyOn(store, "getOwnedRecord");
  const lookup = vi.spyOn(store, "lookup");
  const resolveUserId = vi.fn(async (token: string) => token === "session-a" ? "owner-a" : undefined);
  const options = { staticApiKeys: ["static-key"], apiKeyStore: store, resolveUserId };
  return { store, own, other, getOwnedRecord, lookup, resolveUserId, options };
}

function context(req: Request) {
  return { id: req.apiKeyRecordId, fingerprint: req.apiKeyFingerprint, plan: req.apiKeyBilling?.plan };
}

function repeatedApp(auth: RequestHandler, between?: RequestHandler) {
  const app = express();
  app.use(auth);
  if (between) app.use(between);
  app.use(auth);
  app.get("/protected", (req, res) => res.json(context(req)));
  return app;
}

describe("request-local successful authentication reuse", () => {
  it("authenticates a dashboard request once despite root router traversal", async () => {
    const f = await fixture();
    const authFetch = vi.fn(async () => new Response(JSON.stringify({ id: "owner-a" }), { status: 200 }));
    vi.stubGlobal("fetch", authFetch);
    const app = createApp({
      apiKeys: [], adapter: createTestAdapter(), apiKeyStore: f.store,
      providerRegistry: createProviderRegistry({ providers: [] }),
      publicConfig: { supabaseUrl: "https://mock.invalid" },
      supabaseServiceRoleKey: "mock-service-key",
    });
    await request(app).get("/dashboard/api/summary")
      .set("Authorization", "Bearer eyJ-test-session")
      .set("x-api-key", `id:${f.own.id}`).expect(200);
    expect(authFetch).toHaveBeenCalledTimes(1);
    expect(f.getOwnedRecord).toHaveBeenCalledTimes(1);
  });

  it("revalidates on the next request so revocation takes effect immediately", async () => {
    const f = await fixture();
    const app = repeatedApp(createApiKeyAuth(f.options));
    await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.own.id}`).expect(200);
    expect(f.getOwnedRecord).toHaveBeenCalledTimes(1);
    await f.store.revoke(f.own.id, "owner-a");
    await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.own.id}`).expect(401);
    expect(f.resolveUserId).toHaveBeenCalledTimes(2);
    expect(f.getOwnedRecord).toHaveBeenCalledTimes(2);
  });

  it("never authorizes an owner mismatch", async () => {
    const f = await fixture();
    const app = repeatedApp(createApiKeyAuth(f.options));
    await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.other.id}`).expect(401);
    expect(f.getOwnedRecord).toHaveBeenCalledWith("owner-a", f.other.id);
  });

  it.each(["authorization", "x-api-key"])("revalidates when %s changes within a request", async (header) => {
    const f = await fixture();
    const app = repeatedApp(createApiKeyAuth(f.options), (req, _res, next) => {
      req.headers[header] = header === "authorization" ? "Bearer wrong-session" : `id:${f.other.id}`;
      next();
    });
    await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.own.id}`).expect(401);
    expect(f.resolveUserId).toHaveBeenCalledTimes(2);
  });

  it("does not reuse another middleware instance's successful authentication", async () => {
    const f = await fixture();
    const app = express();
    app.use(createApiKeyAuth(f.options));
    app.use(createApiKeyAuth({ ...f.options, resolveUserId: async () => "owner-b" }));
    app.get("/protected", (_req, res) => res.sendStatus(200));
    await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.own.id}`).expect(401);
    expect(f.getOwnedRecord).toHaveBeenCalledTimes(2);
    expect(f.getOwnedRecord).toHaveBeenLastCalledWith("owner-b", f.own.id);
  });

  it("ignores forged request fields and restores a private authenticated snapshot", async () => {
    const f = await fixture();
    const auth = createApiKeyAuth(f.options);
    const forged = express();
    forged.use((req, _res, next) => {
      req.apiKeyFingerprint = "forged";
      req.apiKeyRecordId = f.own.id;
      next();
    });
    forged.use(auth);
    forged.get("/protected", (_req, res) => res.sendStatus(200));
    await request(forged).get("/protected").set("x-api-key", "invalid").expect(401);

    const app = repeatedApp(auth, (req, _res, next) => {
      req.apiKeyRecordId = f.other.id;
      req.apiKeyFingerprint = "forged";
      if (req.apiKeyBilling) req.apiKeyBilling.plan = "scale";
      next();
    });
    const result = await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.own.id}`).expect(200);
    expect(result.body).toEqual({ id: f.own.id, fingerprint: fingerprintApiKey(f.own.key), plan: "free" });
    expect(f.getOwnedRecord).toHaveBeenCalledTimes(1);
  });

  it("never caches optional-auth fallthrough or lets it authorize a protected path", async () => {
    const f = await fixture();
    const auth = createApiKeyAuth({ ...f.options, optionalPaths: [/^\/optional$/] });
    const app = express();
    app.use(auth, auth);
    app.use((req, _res, next) => {
      // Optional matching deliberately checks both mounted and original paths.
      req.url = "/protected";
      req.originalUrl = "/protected";
      next();
    });
    app.use(auth);
    app.get("/protected", (_req, res) => res.sendStatus(200));
    await request(app).get("/optional").set("x-api-key", "invalid").expect(401);
    expect(f.lookup).toHaveBeenCalledTimes(3);
  });

  it("clears previous attachments when changed credentials fall through optional auth", async () => {
    const f = await fixture();
    const auth = createApiKeyAuth({ ...f.options, optionalPaths: [/^\/protected$/] });
    const app = repeatedApp(auth, (req, _res, next) => {
      req.headers["x-api-key"] = "invalid";
      next();
    });
    const result = await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.own.id}`).expect(200);
    expect(result.body).toEqual({});
    expect(f.lookup).toHaveBeenCalledWith("invalid");
  });

  it("retains legacy 409 gating and plaintext activation/lookup semantics", async () => {
    const f = await fixture();
    f.getOwnedRecord.mockImplementation(async () => {
      const record = await f.store.lookup(f.own.key);
      const { keyFingerprint: _fingerprint, ...legacy } = record!;
      return legacy as ApiKeyAuthRecord;
    });
    const app = repeatedApp(createApiKeyAuth(f.options));
    const legacy = await request(app).get("/protected").set("Authorization", "Bearer session-a")
      .set("x-api-key", `id:${f.own.id}`).expect(409);
    expect(legacy.body.error.code).toBe("key_fingerprint_unknown");
    f.lookup.mockClear();
    await request(app).get("/protected").set("x-api-key", f.own.key).expect(200);
    expect(f.lookup).toHaveBeenCalledTimes(1);
    const staticResult = await request(app).get("/protected").set("x-api-key", "static-key").expect(200);
    expect(staticResult.body).toEqual({ fingerprint: fingerprintApiKey("static-key") });
  });
});
