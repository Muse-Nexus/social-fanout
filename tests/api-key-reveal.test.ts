import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  type ApiKeyStore,
} from "../src/lib/api-key-store.js";
import { createApiKeyVault } from "../src/lib/api-key-vault.js";
import { createSupabaseApiKeyStore } from "../src/lib/supabase-api-key-store.js";
import { createTestAdapter } from "./helpers.js";

const SECRET = "test-reveal-secret-0123456789abcdef0123456789";
const SESSION = "Bearer eyJ.owner-session";
const OTHER_SESSION = "Bearer eyJ.other-session";
const OWNER = "owner-1";

function vault() {
  const created = createApiKeyVault(SECRET);
  if (!created) throw new Error("vault not created");
  return created;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("api key vault", () => {
  it("round-trips a key bound to its row id", () => {
    const v = vault();
    const sealed = v.seal("spk_abc", "row-1");
    expect(sealed).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sealed).not.toContain("spk_abc");
    expect(v.open(sealed, "row-1")).toBe("spk_abc");
  });

  it("refuses another row id, a tampered value and another secret", () => {
    const v = vault();
    const sealed = v.seal("spk_abc", "row-1");
    expect(v.open(sealed, "row-2")).toBeUndefined();
    const [version, iv, tag, body] = sealed.split(".");
    const flipped = body!.startsWith("A") ? "B" + body!.slice(1) : "A" + body!.slice(1);
    expect(v.open([version, iv, tag, flipped].join("."), "row-1")).toBeUndefined();
    expect(v.open("not-a-sealed-value", "row-1")).toBeUndefined();
    const other = createApiKeyVault(SECRET.replace("test", "else"))!;
    expect(other.open(sealed, "row-1")).toBeUndefined();
  });

  it("is off without a secret and rejects a short one", () => {
    expect(createApiKeyVault(undefined)).toBeUndefined();
    expect(createApiKeyVault("   ")).toBeUndefined();
    expect(() => createApiKeyVault("too-short")).toThrow(/at least 32/);
  });
});

describe("memory key store viewing", () => {
  it("seals new keys and reveals them only to their owner", async () => {
    const store = createMemoryApiKeyStore({ vault: vault() });
    const created = await store.create("Mine", OWNER);
    expect(created.revealReady).toBe(true);
    const [listed] = await store.list(OWNER);
    expect(listed?.revealReady).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(created.key);

    await expect(store.revealOwnedKey!(OWNER, created.id)).resolves.toEqual({
      status: "revealed",
      key: created.key,
    });
    await expect(store.revealOwnedKey!("owner-2", created.id)).resolves.toEqual({
      status: "not_found",
    });
    await store.revoke(created.id, OWNER);
    await expect(store.revealOwnedKey!(OWNER, created.id)).resolves.toEqual({
      status: "not_found",
    });
  });

  it("stays hash-only without a vault", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("Mine", OWNER);
    expect(created).not.toHaveProperty("revealReady");
    const [listed] = await store.list(OWNER);
    expect(listed).not.toHaveProperty("revealReady");
    await expect(store.revealOwnedKey!(OWNER, created.id)).resolves.toEqual({
      status: "disabled",
    });
  });
});

type Row = Record<string, unknown> & { id: string };

function fakeSupabase(rows: Row[]) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const params = new URL(url).searchParams;
    const eq = (name: string) => params.get(name)?.replace(/^eq\./, "");
    if (method === "POST") {
      const inserted = (body as Row[]).map((row) => ({ revoked_at: null, ...row }));
      rows.push(...inserted);
      return Response.json(inserted, { status: 201 });
    }
    const matching = rows.filter(
      (row) =>
        (!eq("id") || row.id === eq("id")) &&
        (!eq("key_hash") || row.key_hash === eq("key_hash")) &&
        (!eq("user_id") || row.user_id === eq("user_id")) &&
        !row.revoked_at &&
        (params.get("key_ciphertext") !== "is.null" || !row.key_ciphertext),
    );
    if (method === "PATCH") {
      for (const row of matching) Object.assign(row, body);
      return new Response(null, { status: 204 });
    }
    return Response.json(matching);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("supabase key store viewing", () => {
  it("only writes key_ciphertext when a vault is configured", async () => {
    const plain = fakeSupabase([]);
    const store = createSupabaseApiKeyStore({
      url: "https://db.example.test",
      serviceRoleKey: "service",
      fetchImpl: plain.fetchImpl,
    });
    await store.create("Plain", OWNER);
    expect(plain.calls[0]?.body).toEqual([
      expect.not.objectContaining({ key_ciphertext: expect.anything() }),
    ]);

    const sealedRows: Row[] = [];
    const sealed = fakeSupabase(sealedRows);
    const sealedStore = createSupabaseApiKeyStore({
      url: "https://db.example.test",
      serviceRoleKey: "service",
      fetchImpl: sealed.fetchImpl,
      vault: vault(),
    });
    const created = await sealedStore.create("Sealed", OWNER);
    expect(created.revealReady).toBe(true);
    expect(String(sealedRows[0]?.key_ciphertext)).toMatch(/^v1\./);
    expect(JSON.stringify(sealedRows[0])).not.toContain(created.key);
    await expect(sealedStore.revealOwnedKey!(OWNER, created.id)).resolves.toEqual({
      status: "revealed",
      key: created.key,
    });
    await expect(sealedStore.revealOwnedKey!("owner-2", created.id)).resolves.toEqual({
      status: "not_found",
    });
  });

  it("backfills an older key's sealed copy on its first authenticated use", async () => {
    const legacy = await createMemoryApiKeyStore().create("Legacy", OWNER);
    const { createHash } = await import("node:crypto");
    const rows: Row[] = [
      {
        id: legacy.id,
        user_id: OWNER,
        name: "Legacy",
        key_hash: createHash("sha256").update(legacy.key).digest("hex"),
        key_fingerprint: "existing-fingerprint",
        key_prefix: legacy.keyPrefix,
        created_at: legacy.createdAt,
        revoked_at: null,
        billing: null,
        usage: null,
        acquisition_attribution: null,
        acquisition_attribution_recorded_at: null,
      },
    ];
    const fake = fakeSupabase(rows);
    const store = createSupabaseApiKeyStore({
      url: "https://db.example.test",
      serviceRoleKey: "service",
      fetchImpl: fake.fetchImpl,
      vault: vault(),
    });
    await expect(store.revealOwnedKey!(OWNER, legacy.id)).resolves.toEqual({
      status: "not_stored",
    });
    expect(await store.lookup(legacy.key)).toMatchObject({ id: legacy.id });
    const patch = fake.calls.find((call) => call.method === "PATCH");
    expect(patch?.url).toContain("key_ciphertext=is.null");
    expect(patch?.body).toEqual({ key_ciphertext: expect.stringMatching(/^v1\./) });
    await expect(store.revealOwnedKey!(OWNER, legacy.id)).resolves.toEqual({
      status: "revealed",
      key: legacy.key,
    });

    const patches = fake.calls.filter((call) => call.method === "PATCH").length;
    await store.lookup(legacy.key);
    expect(fake.calls.filter((call) => call.method === "PATCH")).toHaveLength(patches);
  });
});

function appWith(apiKeyStore: ApiKeyStore) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === SESSION) return Response.json({ id: OWNER });
      if (auth === OTHER_SESSION) return Response.json({ id: "owner-2" });
      return Response.json({ error: "invalid_session" }, { status: 401 });
    }),
  );
  return createApp({
    apiKeys: ["test-admin-key"],
    adapter: createTestAdapter(),
    apiKeyStore,
    publicConfig: { supabaseUrl: "https://auth.example.test" },
    supabaseServiceRoleKey: "test-service-role",
  });
}

describe("POST /dashboard/api/api-keys/:id/reveal", () => {
  it("returns the key to its signed-in owner with no-store", async () => {
    const store = createMemoryApiKeyStore({ vault: vault() });
    const created = await store.create("Mine", OWNER);
    const response = await request(appWith(store))
      .post(`/dashboard/api/api-keys/${created.id}/reveal`)
      .set("authorization", SESSION)
      .expect(200);
    expect(response.body).toEqual({ id: created.id, key: created.key });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("refuses other owners, bare API keys and missing sessions", async () => {
    const store = createMemoryApiKeyStore({ vault: vault() });
    const created = await store.create("Mine", OWNER);
    const app = appWith(store);
    await request(app)
      .post(`/dashboard/api/api-keys/${created.id}/reveal`)
      .set("authorization", OTHER_SESSION)
      .expect(404);
    await request(app)
      .post(`/dashboard/api/api-keys/${created.id}/reveal`)
      .set("x-api-key", created.key)
      .expect(401);
    const anonymous = await request(app)
      .post(`/dashboard/api/api-keys/${created.id}/reveal`)
      .expect(401);
    expect(JSON.stringify(anonymous.body)).not.toContain(created.key);
  });

  it("explains keys that are not viewable yet and deployments without viewing", async () => {
    const legacyStore = createMemoryApiKeyStore();
    const legacy = await legacyStore.create("Legacy", OWNER);
    const disabled = await request(appWith(legacyStore))
      .post(`/dashboard/api/api-keys/${legacy.id}/reveal`)
      .set("authorization", SESSION)
      .expect(503);
    expect(disabled.body.error).toBe("key_viewing_unavailable");

    const vaultStore = createMemoryApiKeyStore({ vault: vault() });
    const created = await vaultStore.create("Mine", OWNER);
    vi.spyOn(vaultStore, "revealOwnedKey").mockResolvedValueOnce({
      status: "not_stored",
    });
    const notYet = await request(appWith(vaultStore))
      .post(`/dashboard/api/api-keys/${created.id}/reveal`)
      .set("authorization", SESSION)
      .expect(409);
    expect(notYet.body.error).toBe("key_not_viewable_yet");
  });
});
