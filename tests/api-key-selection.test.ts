import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
  type ApiKeyAuthRecord,
  type ApiKeyStore,
} from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import type { ProviderRegistry } from "../src/providers/types.js";
import { createTestAdapter } from "./helpers.js";

const emptyRegistry: ProviderRegistry = {
  list: () => [],
  get: () => undefined,
  resolve: () => undefined,
} as unknown as ProviderRegistry;

const SB_TOKEN = "eyJ-test-supabase-token";
const USER_ID = "user-123";

function appWith(
  apiKeyStore: ApiKeyStore,
  connectionsStore = createMemoryConnectionsStore(),
) {
  const app = createApp({
    apiKeys: [],
    adapter: createTestAdapter(),
    apiKeyStore,
    connectionsStore,
    providerRegistry: emptyRegistry,
    publicConfig: { supabaseUrl: "https://stub.supabase.co" },
    supabaseServiceRoleKey: "service-role",
  });
  return app;
}

/** Stubs global fetch for the Supabase /auth/v1/user verification call. */
function stubSupabaseUser(validToken: string) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("/auth/v1/user")) {
      const auth = init?.headers?.Authorization ?? "";
      if (auth === `Bearer ${validToken}`) {
        return new Response(JSON.stringify({ id: USER_ID }), { status: 200 });
      }
      return new Response("{}", { status: 401 });
    }
    return original(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

describe("API key selection (x-api-key: id:<keyId>)", () => {
  it("resolves an owned key to its stored fingerprint", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const created = await apiKeyStore.create("prod", USER_ID);
      const connectionsStore = createMemoryConnectionsStore();
      await connectionsStore.create({
        apiKeyId: fingerprintApiKey(created.key),
        provider: "bluesky",
        handle: "demo",
        credentials: {},
      });

      const app = appWith(apiKeyStore, connectionsStore);
      const response = await request(app)
        .get("/v1/connections")
        .set("Authorization", `Bearer ${SB_TOKEN}`)
        .set("x-api-key", `id:${created.id}`)
        .expect(200);

      expect(response.body.connections).toHaveLength(1);
      expect(response.body.connections[0].provider).toBe("bluesky");
    } finally {
      restore();
    }
  });

  it("rejects selection of keys owned by someone else", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const created = await apiKeyStore.create("theirs", "other-user");

      const app = appWith(apiKeyStore);
      await request(app)
        .get("/v1/connections")
        .set("Authorization", `Bearer ${SB_TOKEN}`)
        .set("x-api-key", `id:${created.id}`)
        .expect(401);
    } finally {
      restore();
    }
  });

  it("rejects selection without a valid session", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const created = await apiKeyStore.create("prod", USER_ID);

      const app = appWith(apiKeyStore);
      await request(app)
        .get("/v1/connections")
        .set("Authorization", "Bearer eyJ-wrong-token")
        .set("x-api-key", `id:${created.id}`)
        .expect(401);
    } finally {
      restore();
    }
  });

  it("returns 409 for keys created before fingerprints existed", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const base = createMemoryApiKeyStore();
      const created = await base.create("legacy", USER_ID);
      const legacyStore: ApiKeyStore = {
        ...base,
        async getOwnedRecord(userId, id) {
          const record = await base.getOwnedRecord(userId, id);
          if (!record) return undefined;
          const { keyFingerprint: _omit, ...withoutFingerprint } = record;
          return withoutFingerprint as ApiKeyAuthRecord;
        },
      };

      const app = appWith(legacyStore);
      const response = await request(app)
        .get("/v1/connections")
        .set("Authorization", `Bearer ${SB_TOKEN}`)
        .set("x-api-key", `id:${created.id}`)
        .expect(409);

      expect(response.body.error.code).toBe("key_fingerprint_unknown");
    } finally {
      restore();
    }
  });

  it("backfills fingerprints when the plaintext key is used", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const created = await apiKeyStore.create("k", USER_ID);
    const record = await apiKeyStore.lookup(created.key);
    expect(record?.keyFingerprint).toBe(fingerprintApiKey(created.key));
  });
});

describe("dashboard connection listing is scoped to the signed-in user", () => {
  it("returns connections across ALL the user's keys (not just the active one)", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const keyA = await apiKeyStore.create("a", USER_ID);
      const keyB = await apiKeyStore.create("b", USER_ID);
      const connectionsStore = createMemoryConnectionsStore();
      // One connection filed under each key — the exact "scattered across keys"
      // situation that made connections vanish when the active key changed.
      await connectionsStore.create({
        apiKeyId: fingerprintApiKey(keyA.key),
        provider: "bluesky",
        handle: "alpha",
        credentials: {},
      });
      await connectionsStore.create({
        apiKeyId: fingerprintApiKey(keyB.key),
        provider: "threads",
        handle: "beta",
        credentials: {},
      });

      const app = appWith(apiKeyStore, connectionsStore);
      // Active on key A only — yet both connections must come back.
      const response = await request(app)
        .get("/dashboard/api/connections")
        .set("Authorization", `Bearer ${SB_TOKEN}`)
        .set("x-api-key", `id:${keyA.id}`)
        .expect(200);

      const providers = response.body.connections
        .map((connection: { provider: string }) => connection.provider)
        .sort();
      expect(providers).toEqual(["bluesky", "threads"]);
    } finally {
      restore();
    }
  });

  it("returns only the selected key's connections when explicitly scoped", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const keyA = await apiKeyStore.create("a", USER_ID);
      const keyB = await apiKeyStore.create("b", USER_ID);
      const connectionsStore = createMemoryConnectionsStore();
      await connectionsStore.create({
        apiKeyId: fingerprintApiKey(keyA.key),
        provider: "bluesky",
        handle: "alpha",
        credentials: {},
      });
      await connectionsStore.create({
        apiKeyId: fingerprintApiKey(keyB.key),
        provider: "threads",
        handle: "beta",
        credentials: {},
      });

      const app = appWith(apiKeyStore, connectionsStore);
      const response = await request(app)
        .get("/dashboard/api/connections?scope=selected")
        .set("Authorization", `Bearer ${SB_TOKEN}`)
        .set("x-api-key", `id:${keyA.id}`)
        .expect(200);

      expect(response.body.connections).toHaveLength(1);
      expect(response.body.connections[0]).toMatchObject({
        provider: "bluesky",
        handle: "alpha",
      });
    } finally {
      restore();
    }
  });

  it("rejects selected scope when no API key is selected", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const app = appWith(apiKeyStore);

      const response = await request(app)
        .get("/dashboard/api/connections?scope=selected")
        .set("Authorization", `Bearer ${SB_TOKEN}`)
        .expect(401);

      expect(response.body).toEqual({ error: "unauthorized" });
    } finally {
      restore();
    }
  });

  it("shows connections on a session-only login with no active key (the reviewer case)", async () => {
    const restore = stubSupabaseUser(SB_TOKEN);
    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const keyA = await apiKeyStore.create("a", USER_ID);
      const connectionsStore = createMemoryConnectionsStore();
      await connectionsStore.create({
        apiKeyId: fingerprintApiKey(keyA.key),
        provider: "meta",
        handle: "Sample Person",
        credentials: {},
      });

      const app = appWith(apiKeyStore, connectionsStore);
      // No x-api-key at all — only the Supabase session.
      const response = await request(app)
        .get("/dashboard/api/connections")
        .set("Authorization", `Bearer ${SB_TOKEN}`)
        .expect(200);

      expect(response.body.connections).toHaveLength(1);
      expect(response.body.connections[0].provider).toBe("meta");
    } finally {
      restore();
    }
  });

  it("401s a fully anonymous request (no key and no session)", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const app = appWith(apiKeyStore);
    await request(app).get("/dashboard/api/connections").expect(401);
  });
});
