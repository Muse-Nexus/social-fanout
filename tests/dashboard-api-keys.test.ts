import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  type ApiKeyBillingSource,
} from "../src/lib/api-key-store.js";
import { createTestAdapter } from "./helpers.js";

const SESSION = "Bearer eyJ.owner-session";
const OWNER = "owner-1";

function fixture(ownerScoped = true) {
  const apiKeyStore = createMemoryApiKeyStore();
  if (ownerScoped) {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        expect(String(input)).toBe("https://auth.example.test/auth/v1/user");
        return new Headers(init?.headers).get("authorization") === SESSION
          ? Response.json({ id: OWNER })
          : Response.json({ error: "invalid_session" }, { status: 401 });
      }),
    );
  }
  const app = createApp({
    apiKeys: ["test-admin-key"],
    adapter: createTestAdapter(),
    apiKeyStore,
    ...(ownerScoped
      ? {
          publicConfig: { supabaseUrl: "https://auth.example.test" },
          supabaseServiceRoleKey: "test-service-role",
        }
      : {}),
  });
  return { app, apiKeyStore };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("dashboard key inventory and retirement contract", () => {
  it.each([0, 4, 5])(
    "reports the same owner limit enforced by creation with %i active keys",
    async (activeCount) => {
      const { app, apiKeyStore } = fixture();
      const created = [];
      for (let index = 0; index < activeCount; index += 1) {
        created.push(await apiKeyStore.create(`Owner ${index}`, OWNER));
      }
      const other = await apiKeyStore.create("Other owner", "owner-2");
      const retired = await apiKeyStore.create("Already retired", OWNER);
      await apiKeyStore.revoke(retired.id, OWNER);
      const expectedKeys = await apiKeyStore.list(OWNER);

      const inventory = await request(app)
        .get("/dashboard/api/api-keys")
        .set("authorization", SESSION)
        .expect(200);
      expect(inventory.body).toEqual({ keys: expectedKeys, keyLimit: 5 });
      expect(inventory.body.keys).toHaveLength(activeCount);
      for (const key of [...created, other, retired]) {
        expect(JSON.stringify(inventory.body)).not.toContain(key.key);
      }

      const create = vi.spyOn(apiKeyStore, "create");
      const response = await request(app)
        .post("/dashboard/api/api-keys")
        .set("authorization", SESSION)
        .send({ name: "Next owner key" });
      if (activeCount === inventory.body.keyLimit) {
        expect(response.status).toBe(429);
        expect(response.body).toMatchObject({
          error: "key_limit_exceeded",
          activeKeys: activeCount,
          limit: inventory.body.keyLimit,
        });
        expect(create).not.toHaveBeenCalled();
      } else {
        expect(response.status).toBe(201);
        expect(response.body.userId).toBe(OWNER);
      }
      expect(await apiKeyStore.verify(other.key)).toBe(true);
    },
  );

  it("reports null without introducing a cap in single-tenant development", async () => {
    const { app, apiKeyStore } = fixture(false);
    for (let index = 0; index < 6; index += 1) {
      await apiKeyStore.create(`Development ${index}`);
    }
    const expectedKeys = await apiKeyStore.list();
    const inventory = await request(app)
      .get("/dashboard/api/api-keys")
      .set("x-api-key", "test-admin-key")
      .expect(200);
    expect(inventory.body).toEqual({ keys: expectedKeys, keyLimit: null });
    await request(app)
      .post("/dashboard/api/api-keys")
      .set("x-api-key", "test-admin-key")
      .send({ name: "Seventh development key" })
      .expect(201);
    expect(await apiKeyStore.list()).toHaveLength(7);
  });

  it.each(["", "Bearer eyJ.invalid-session"])(
    "does not expose inventory or permit creation/revocation without owner auth (%s)",
    async (authorization) => {
      const { app, apiKeyStore } = fixture();
      const key = await apiKeyStore.create("Owner key", OWNER);
      for (const method of ["get", "post", "delete"] as const) {
        const path =
          "/dashboard/api/api-keys" +
          (method === "delete" ? `/${key.id}?confirm=true` : "");
        const response = await request(app)[method](path)
          .set("x-api-key", "test-admin-key")
          .set("authorization", authorization)
          .send(method === "post" ? { name: "Unauthorized key" } : undefined)
          .expect(401);
        expect(response.body).not.toHaveProperty("keys");
        expect(response.body).not.toHaveProperty("keyLimit");
      }
      expect(await apiKeyStore.list(OWNER)).toHaveLength(1);
      expect(await apiKeyStore.verify(key.key)).toBe(true);
    },
  );

  it.each([
    { source: "stripe" as ApiKeyBillingSource, onlyKey: false },
    { source: "internal" as ApiKeyBillingSource, onlyKey: false },
    { source: "dashboard" as ApiKeyBillingSource, onlyKey: true },
  ])("preserves the confirmation guard for $source (only key: $onlyKey)", async ({ source, onlyKey }) => {
    const { app, apiKeyStore } = fixture();
    const key = await apiKeyStore.create("Guarded key", OWNER, {
      billing: {
        plan: source === "dashboard" ? "free" : "builder",
        status: "active",
        source,
      },
    });
    if (!onlyKey) await apiKeyStore.create("Other active key", OWNER);
    const original = await apiKeyStore.list(OWNER);
    const revoke = vi.spyOn(apiKeyStore, "revoke");

    for (const suffix of ["", "?confirm=false", "?confirm=yes"]) {
      const response = await request(app)
        .delete(`/dashboard/api/api-keys/${key.id}${suffix}`)
        .set("authorization", SESSION)
        .expect(409);
      expect(response.body).toMatchObject({
        error: "revoke_requires_confirmation",
        isOnlyKey: onlyKey,
        isActiveBilling: !onlyKey,
        billing: { source, status: "active" },
      });
      expect(response.body.message).toMatch(/disables integrations/i);
      expect(response.body.message).toMatch(
        /connections and history inaccessible/i,
      );
      expect(response.body.message).toMatch(
        /does not cancel billing or scheduled jobs/i,
      );
      expect(response.body.message).toContain("?confirm=true");
      expect(response.body.message).not.toMatch(
        /new key will be Free|active Stripe subscription/i,
      );
    }
    expect(revoke).not.toHaveBeenCalled();
    expect(await apiKeyStore.list(OWNER)).toEqual(original);
    expect(await apiKeyStore.verify(key.key)).toBe(true);

    const confirmed = await request(app)
      .delete(`/dashboard/api/api-keys/${key.id}?confirm=true`)
      .set("authorization", SESSION)
      .expect(200);
    expect(confirmed.body).toEqual({ deleted: true });
    expect(revoke).toHaveBeenCalledExactlyOnceWith(key.id, OWNER);
    expect(await apiKeyStore.verify(key.key)).toBe(false);
  });

  it("retains confirm=1 compatibility for the only-key guard", async () => {
    const { app, apiKeyStore } = fixture();
    const key = await apiKeyStore.create("Only key", OWNER);
    await request(app)
      .delete(`/dashboard/api/api-keys/${key.id}?confirm=1`)
      .set("authorization", SESSION)
      .expect(200);
    expect(await apiKeyStore.verify(key.key)).toBe(false);
  });

  it.each(["", "?confirm=true", "?confirm=1"])(
    "does not revoke another owner's key even with confirmation (%s)",
    async (suffix) => {
      const { app, apiKeyStore } = fixture();
      await apiKeyStore.create("Owner key", OWNER);
      const other = await apiKeyStore.create("Other owner's key", "owner-2");
      const original = await apiKeyStore.list();
      await request(app)
        .delete(`/dashboard/api/api-keys/${other.id}${suffix}`)
        .set("authorization", SESSION)
        .expect(404);
      expect(await apiKeyStore.list()).toEqual(original);
      expect(await apiKeyStore.verify(other.key)).toBe(true);
    },
  );

  it("still revokes an unguarded Free key without an extra confirmation", async () => {
    const { app, apiKeyStore } = fixture();
    const key = await apiKeyStore.create("Free key", OWNER);
    const other = await apiKeyStore.create("Keep key", OWNER);
    await request(app)
      .delete(`/dashboard/api/api-keys/${key.id}`)
      .set("authorization", SESSION)
      .expect(200);
    expect(await apiKeyStore.verify(key.key)).toBe(false);
    expect(await apiKeyStore.verify(other.key)).toBe(true);
  });
});
