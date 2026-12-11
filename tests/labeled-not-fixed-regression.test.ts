import { describe, expect, it, vi } from "vitest";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createMetaProvider } from "../src/providers/meta.js";
import { createThreadsProvider } from "../src/providers/threads.js";
import { createLinkedInProvider } from "../src/providers/linkedin.js";
import { createIdempotencyStore } from "../src/lib/idempotency.js";
import { createSupabaseIdempotencyStore } from "../src/lib/supabase-idempotency-store.js";
import { runScheduledPublishTick } from "../src/lib/scheduled-publish.js";

const OAUTH = { appId: "a", appSecret: "s", redirectUri: "https://x.test/cb" };

// #4 — Meta must not hijack Threads routing.
describe("provider routing (#4)", () => {
  it("resolves platform 'threads' to the Threads provider, not Meta", () => {
    const registry = createProviderRegistry({
      providers: [
        createMetaProvider(OAUTH), // registered first — used to win threads
        createThreadsProvider({
          appId: "t",
          appSecret: "ts",
          redirectUri: "https://x.test/cb",
        }),
      ],
    });
    expect(registry.resolve("threads")?.descriptor.id).toBe("threads");
    // Meta still owns facebook/instagram.
    expect(registry.resolve("facebook")?.descriptor.id).toBe("meta");
  });

  it("Meta no longer advertises the threads platform", () => {
    const meta = createMetaProvider(OAUTH);
    expect(meta.descriptor.capabilities.platforms).not.toContain("threads");
  });
});

// #6 — opt-in idempotency store.
describe("idempotency store (#6)", () => {
  it("returns the cached response until the TTL expires", async () => {
    let t = 1_000;
    const store = createIdempotencyStore({ ttlMs: 100, now: () => t });
    expect(await store.get("k")).toBeUndefined();
    await store.set("k", { status: 200, body: { ok: true } });
    expect(await store.get("k")).toEqual({ status: 200, body: { ok: true } });
    t += 101;
    expect(await store.get("k")).toBeUndefined();
  });

  it("evicts old entries past the cap", async () => {
    let t = 0;
    const store = createIdempotencyStore({ maxEntries: 2, now: () => t });
    await store.set("a", { status: 200, body: 1 });
    t += 1;
    await store.set("b", { status: 200, body: 2 });
    t += 1;
    await store.set("c", { status: 200, body: 3 }); // triggers eviction of oldest
    expect(await store.get("c")).toEqual({ status: 200, body: 3 });
    expect(await store.get("a")).toBeUndefined();
  });
});

// Durable (Supabase-backed) idempotency store — the hard guarantee for slow
// retries the in-memory TTL store can't cover (restarts, redeploys, multiple
// instances, retries hours apart).
describe("supabase idempotency store (durable)", () => {
  type Call = { url: string; method: string; body: unknown; prefer?: string };

  function stubFetch(getRows: () => unknown[]) {
    const calls: Call[] = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      const i = (init ?? {}) as {
        method?: string;
        body?: string;
        headers?: Record<string, string>;
      };
      calls.push({
        url: String(url),
        method: i.method ?? "GET",
        body: i.body ? JSON.parse(i.body) : undefined,
        prefer: i.headers?.Prefer,
      });
      const payload = (i.method ?? "GET") === "GET" ? getRows() : [];
      return {
        ok: true,
        status: 200,
        json: async () => payload,
        text: async () => "",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("misses when no live row exists and filters on expires_at", async () => {
    const { calls, fetchImpl } = stubFetch(() => []);
    const store = createSupabaseIdempotencyStore({
      url: "https://x.supabase.co",
      serviceRoleKey: "svc",
      fetchImpl,
      now: () => 1_000,
    });
    expect(await store.get("owner:k")).toBeUndefined();
    expect(calls[0]?.url).toContain("publish_idempotency");
    expect(calls[0]?.url).toContain("expires_at=gt.");
    expect(calls[0]?.url).toContain("idempotency_key=eq.owner%3Ak");
  });

  it("returns the stored response and writes with ignore-duplicates", async () => {
    const { calls, fetchImpl } = stubFetch(() => [
      { status: 200, body: { ok: true } },
    ]);
    const store = createSupabaseIdempotencyStore({
      url: "https://x.supabase.co",
      serviceRoleKey: "svc",
      fetchImpl,
      now: () => 1_000,
    });
    await store.set("owner:k", { status: 200, body: { ok: true } });
    const post = calls.find((c) => c.method === "POST");
    expect(post?.prefer).toContain("resolution=ignore-duplicates");
    expect((post?.body as unknown[])[0]).toMatchObject({
      idempotency_key: "owner:k",
      status: 200,
    });
    expect(await store.get("owner:k")).toEqual({
      status: 200,
      body: { ok: true },
    });
  });

  it("degrades to undefined on a read error (never blocks a publish)", async () => {
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const store = createSupabaseIdempotencyStore({
      url: "https://x.supabase.co",
      serviceRoleKey: "svc",
      fetchImpl,
    });
    expect(await store.get("owner:k")).toBeUndefined();
  });
});

// #3 / #7 — LinkedIn: no silent death, honest media.
describe("LinkedIn publish guards (#3, #7)", () => {
  it("rejects unsupported video media instead of silently dropping it (#7)", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createLinkedInProvider({
      clientId: "c",
      clientSecret: "s",
      redirectUri: "https://x.test/cb",
      resolveCredentials: async () => ({ accessToken: "tok", memberId: "m" }),
      fetchImpl,
    });
    await expect(
      provider.publishPost({
        accountId: "a",
        connectionId: "c",
        platform: "linkedin",
        text: "hi",
        mediaUrls: ["https://img.test/a.mov"],
      }),
    ).rejects.toThrow(/requires one MP4 URL/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces a reconnect error when the token is expired and unrefreshable (#3)", async () => {
    const provider = createLinkedInProvider({
      clientId: "c",
      clientSecret: "s",
      redirectUri: "https://x.test/cb",
      // Expired access token, no refresh token → must not silently 401.
      resolveCredentials: async () => ({
        accessToken: "stale",
        memberId: "m",
        expiresAt: Date.now() - 60_000,
      }),
    });
    await expect(
      provider.publishPost({
        accountId: "a",
        connectionId: "c",
        platform: "linkedin",
        text: "hi",
      }),
    ).rejects.toThrow(/reconnect/i);
  });
});

// #2 — scheduled dispatch must consume the plan quota.
describe("scheduled publish quota (#2)", () => {
  it("records usage when a scheduled job dispatches", async () => {
    const job = {
      id: "job_1",
      accountId: "acct_1",
      platform: "bluesky" as const,
      text: "scheduled hello",
      mediaUrls: [] as string[],
      scheduledAt: null,
      status: "scheduled" as const,
      provider: "pending" as const,
      providerPostId: null,
      errorMessage: null,
      apiKeyId: "key_123",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const runtimeStore = {
      listDueScheduled: vi.fn(async () => [job]),
      claimScheduledPublish: vi.fn(async () => job),
      markPublishSucceeded: vi.fn(async () => job),
      markPublishFailed: vi.fn(async () => job),
    } as unknown as Parameters<typeof runScheduledPublishTick>[0]["runtimeStore"];
    const adapter = {
      publishPost: vi.fn(async () => ({
        ok: true as const,
        provider: "mock",
        providerPostId: "p_1",
        status: "published" as const,
      })),
    } as unknown as Parameters<typeof runScheduledPublishTick>[0]["adapter"];
    const recordPublishSuccess = vi.fn(async () => ({}) as never);

    const result = await runScheduledPublishTick({
      runtimeStore,
      adapter,
      apiKeyStore: { recordPublishSuccess } as never,
    });

    expect(result.dispatched).toBe(1);
    expect(recordPublishSuccess).toHaveBeenCalledWith("key_123", "bluesky");
  });

  it("does not record usage when the dispatch fails", async () => {
    const job = {
      id: "job_2",
      accountId: "acct_2",
      platform: "bluesky" as const,
      text: "boom",
      mediaUrls: [] as string[],
      scheduledAt: null,
      status: "scheduled" as const,
      provider: "pending" as const,
      providerPostId: null,
      errorMessage: null,
      apiKeyId: "key_123",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const runtimeStore = {
      listDueScheduled: vi.fn(async () => [job]),
      claimScheduledPublish: vi.fn(async () => job),
      markPublishSucceeded: vi.fn(async () => job),
      markPublishFailed: vi.fn(async () => job),
    } as unknown as Parameters<typeof runScheduledPublishTick>[0]["runtimeStore"];
    const adapter = {
      publishPost: vi.fn(async () => {
        throw new Error("provider boom");
      }),
    } as unknown as Parameters<typeof runScheduledPublishTick>[0]["adapter"];
    const recordPublishSuccess = vi.fn(async () => ({}) as never);

    const result = await runScheduledPublishTick({
      runtimeStore,
      adapter,
      apiKeyStore: { recordPublishSuccess } as never,
    });

    expect(result.failed).toBe(1);
    expect(recordPublishSuccess).not.toHaveBeenCalled();
  });
});
