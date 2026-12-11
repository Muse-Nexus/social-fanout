import { describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryInstagramMessagesOperationStore } from "../src/lib/instagram-messages-operation-store.js";
import { INSTAGRAM_MESSAGES_OAUTH_SCOPES } from "../src/providers/instagram-messages.js";
import { resolveInstagramMessagesCredentials } from "../src/providers/instagram-messages-refresh.js";
import { runInstagramMessagesMaintenance } from "../src/lib/instagram-messages-maintenance.js";

const NOW = Date.now();
const OWNER = "messages-owner-fingerprint";
function credentials(patch: Record<string, unknown> = {}) {
  return {
    userId: "app-user", appScopedUserId: "app-user", instagramUserId: "professional-user",
    messagesAccessToken: "old-messages-token", messagesExpiresAt: NOW + 6 * 24 * 60 * 60 * 1000,
    messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES], messagesGrantedViaOAuth: true,
    messagesGrantState: "active", useCase: "messages",
    accessToken: "sibling-publishing-must-survive", commentsAccessToken: "sibling-comments-must-survive",
    ...patch,
  };
}
function providerFetch(options: {
  token?: Record<string, unknown>; user?: Record<string, unknown>; status?: number;
} = {}) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://graph.instagram.com");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url.pathname === "/refresh_access_token") {
      expect(url.searchParams.get("access_token")).toBe("old-messages-token");
      expect(url.searchParams.get("grant_type")).toBe("ig_refresh_token");
      return Response.json(options.token ?? { access_token: "renewed-messages-token", expires_in: 5_184_000 },
        { status: options.status ?? 200 });
    }
    expect(url.pathname).toBe("/v25.0/me");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer renewed-messages-token");
    return Response.json(options.user ?? { id: "app-user", user_id: "professional-user" });
  }) as unknown as ReturnType<typeof vi.fn> & typeof fetch;
}
async function fixture(patch: Record<string, unknown> = {}) {
  const store = createMemoryConnectionsStore();
  const row = await store.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "fixture", credentials: credentials(patch) });
  const operations = createMemoryInstagramMessagesOperationStore({ connectionsStore: store, now: () => NOW });
  const gate = await operations.claim({ connectionId: row.id, operation: "send", expectedApiKeyFingerprint: OWNER });
  if (gate.kind !== "claimed") throw new Error("fixture fence unavailable");
  const options = {
    connectionId: row.id, expectedApiKeyId: OWNER, expectedInstagramUserId: "professional-user",
    connectionsStore: store, operationStore: operations, reservation: gate.reservation,
    now: () => NOW, fetchImpl: providerFetch(),
  };
  return { store, row, operations, options };
}

describe("dedicated Instagram Messages renewal", () => {
  it("refreshes and durably confirms only the same owned Messages token before returning it", async () => {
    const context = await fixture();
    const cas = vi.spyOn(context.store, "compareAndUpdateCredentials");
    const renewed = await resolveInstagramMessagesCredentials(context.options);
    expect(renewed.messagesAccessToken).toBe("renewed-messages-token");
    expect(context.options.fetchImpl).toHaveBeenCalledTimes(2);
    expect(cas.mock.calls[0]?.[3]).toEqual({ apiKeyId: OWNER, provider: "instagram_messages" });
    expect(await context.store.getCredentials(context.row.id)).toMatchObject({
      ...credentials(), messagesAccessToken: "renewed-messages-token",
      messagesExpiresAt: NOW + 5_184_000_000, messagesRefreshedAt: NOW,
    });
  });

  it("uses a fresh grant without making provider requests", async () => {
    const context = await fixture({ messagesExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000 });
    expect((await resolveInstagramMessagesCredentials(context.options)).messagesAccessToken).toBe("old-messages-token");
    expect(context.options.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["expired", { messagesExpiresAt: NOW - 1 }],
    ["missing expiry", { messagesExpiresAt: undefined }],
    ["pending", { messagesGrantState: "pending" }],
    ["unverified", { messagesGrantedViaOAuth: false }],
    ["wrong lane", { useCase: "comments" }],
    ["missing scope", { messagesScopes: ["instagram_business_basic"] }],
    ["excess scope", { messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES, "instagram_business_content_publish"] }],
    ["pending replacement", { messagesPendingAccessToken: "oauth-candidate" }],
    ["ambiguous previous grant", { messagesPreviousAccessToken: "previous-token" }],
    ["identity mismatch", { userId: "other-user" }],
  ])("does not refresh a %s source grant", async (_name, patch) => {
    const context = await fixture(patch as Record<string, unknown>);
    await expect(resolveInstagramMessagesCredentials(context.options)).rejects.toMatchObject({ reason: "reconnect_required" });
    expect(context.options.fetchImpl).not.toHaveBeenCalled();
    expect((await context.store.getCredentials(context.row.id))?.messagesAccessToken).toBe("old-messages-token");
  });

  it.each([
    ["other professional account", { user: { id: "app-user", user_id: "other-professional" } }],
    ["other app identity", { user: { id: "other-app-user", user_id: "professional-user" } }],
    ["missing app identity", { user: { user_id: "professional-user" } }],
    ["missing professional identity", { user: { id: "app-user" } }],
    ["missing expiry", { token: { access_token: "renewed-messages-token" } }],
    ["invalid expiry", { token: { access_token: "renewed-messages-token", expires_in: -1 } }],
    ["overflow expiry", { token: { access_token: "renewed-messages-token", expires_in: Number.MAX_VALUE } }],
    ["lost permission", { token: { access_token: "renewed-messages-token", expires_in: 5_184_000, permissions: ["instagram_business_basic"] } }],
    ["extra permission", { token: { access_token: "renewed-messages-token", expires_in: 5_184_000, permissions: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES, "instagram_business_manage_comments"] } }],
    ["invalid provider token", { status: 400, token: { error: { code: 190, message: "must never leak" } } }],
  ])("fails closed on %s without replacing the source token", async (_name, providerOptions) => {
    const context = await fixture();
    await expect(resolveInstagramMessagesCredentials({ ...context.options, fetchImpl: providerFetch(providerOptions) }))
      .rejects.toMatchObject({ reason: "reconnect_required" });
    expect(await context.store.getCredentials(context.row.id)).toMatchObject({
      messagesAccessToken: "old-messages-token", messagesGrantState: "reconnect_required",
      messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES],
    });
  });

  it("bounds a stalled refresh without changing credentials or exposing provider details", async () => {
    const context = await fixture();
    let signal: AbortSignal | undefined;
    const stalled = vi.fn((_input, init) => { signal = init?.signal; return new Promise<Response>(() => {}); });
    await expect(resolveInstagramMessagesCredentials({ ...context.options, timeoutMs: 10, fetchImpl: stalled as typeof fetch }))
      .rejects.toMatchObject({ reason: "unavailable" });
    expect(signal?.aborted).toBe(true);
    expect(await context.store.getCredentials(context.row.id)).toEqual(credentials());
  });

  it("does not fall back to the old token on a transient provider failure", async () => {
    const context = await fixture();
    await expect(resolveInstagramMessagesCredentials({ ...context.options,
      fetchImpl: providerFetch({ status: 503, token: { error: { message: "provider-secret" } } }),
    })).rejects.toThrow("renewal is unavailable");
    expect(await context.store.getCredentials(context.row.id)).toEqual(credentials());
  });

  it.each(["owner", "token", "scope", "pending", "deleted"])("cannot overwrite a concurrent %s change", async (change) => {
    const context = await fixture();
    const originalCas = context.store.compareAndUpdateCredentials!.bind(context.store);
    vi.spyOn(context.store, "compareAndUpdateCredentials").mockImplementation(async (...args) => {
      if (change === "owner") await context.store.claim(context.row.id, "other-owner", [OWNER]);
      else if (change === "deleted") await context.store.delete(context.row.id, OWNER);
      else await context.store.updateCredentials!(context.row.id,
        change === "token" ? { messagesAccessToken: "new-oauth-token" }
          : change === "scope" ? { messagesScopes: ["instagram_business_basic"] }
            : { messagesPendingAccessToken: "new-oauth-candidate" });
      return originalCas(...args);
    });
    await expect(resolveInstagramMessagesCredentials(context.options)).rejects.toMatchObject({ reason: "grant_changed" });
    expect((await context.store.getCredentials(context.row.id))?.messagesAccessToken).not.toBe("renewed-messages-token");
  });

  it("rejects missing CAS and a lying/no-op persistence result", async () => {
    const context = await fixture();
    await expect(resolveInstagramMessagesCredentials({ ...context.options,
      connectionsStore: { ...context.store, compareAndUpdateCredentials: undefined },
    })).rejects.toMatchObject({ reason: "unavailable" });
    expect(context.options.fetchImpl).not.toHaveBeenCalled();
    await expect(resolveInstagramMessagesCredentials({ ...context.options,
      connectionsStore: { ...context.store, compareAndUpdateCredentials: async () => true },
    })).rejects.toMatchObject({ reason: "grant_changed" });
  });

  it("compares an absent legacy app-scoped identity so a concurrent addition cannot change the grant", async () => {
    const context = await fixture({ appScopedUserId: undefined });
    const raw = (await context.store.getCredentials(context.row.id))!;
    delete raw.appScopedUserId;
    expect(Object.hasOwn(raw, "appScopedUserId")).toBe(false);
    const cas = context.store.compareAndUpdateCredentials!.bind(context.store);
    vi.spyOn(context.store, "compareAndUpdateCredentials").mockImplementation(async (...args) => {
      await context.store.updateCredentials!(context.row.id, { appScopedUserId: "new-app-scoped-id" });
      return cas(...args);
    });
    await expect(resolveInstagramMessagesCredentials(context.options)).rejects.toMatchObject({ reason: "grant_changed" });
    expect((await context.store.getCredentials(context.row.id))?.messagesAccessToken).toBe("old-messages-token");
  });

  it("blocks renewal after the fence is released, owner key is revoked, or receiving account differs", async () => {
    const context = await fixture();
    await expect(resolveInstagramMessagesCredentials({ ...context.options, isOwnerActive: async () => false }))
      .rejects.toMatchObject({ reason: "grant_changed" });
    await expect(resolveInstagramMessagesCredentials({ ...context.options, expectedInstagramUserId: "other-account" }))
      .rejects.toMatchObject({ reason: "reconnect_required" });
    await context.operations.release(context.options.reservation);
    await expect(resolveInstagramMessagesCredentials(context.options)).rejects.toMatchObject({ reason: "grant_changed" });
    expect(context.options.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("bounded Instagram Messages maintenance", () => {
  async function maintenanceFixture() {
    const context = await fixture();
    await context.operations.release(context.options.reservation);
    return { ...context, maintenance: {
      connectionsStore: context.store, operationStore: context.operations,
      apiKeyStore: { list: vi.fn(async () => [{ userId: "customer" }] as never),
        listFingerprints: vi.fn(async () => [OWNER]) },
      now: () => NOW, fetchImpl: providerFetch(),
    } };
  }

  it("renews the grant and releases its activation fence without subscribing or sending", async () => {
    const context = await maintenanceFixture();
    expect(await runInstagramMessagesMaintenance(context.maintenance)).toMatchObject({ scanned: 1, maintained: 1, unavailable: 0 });
    expect(context.maintenance.fetchImpl).toHaveBeenCalledTimes(2);
    expect((await context.operations.claim({ connectionId: context.row.id, operation: "send", expectedApiKeyFingerprint: OWNER })).kind).toBe("claimed");
  });

  it.each(["activation", "send", "deletion"] as const)("skips a concurrent %s fence", async (operation) => {
    const context = await maintenanceFixture();
    await context.operations.claim({ connectionId: context.row.id, operation, expectedApiKeyFingerprint: OWNER });
    expect(await runInstagramMessagesMaintenance(context.maintenance)).toMatchObject({ scanned: 1, maintained: 0 });
    expect(context.maintenance.fetchImpl).not.toHaveBeenCalled();
  });

  it("skips unowned/revoked keys and rechecks key revocation before persistence", async () => {
    const context = await maintenanceFixture();
    context.maintenance.apiKeyStore.listFingerprints.mockResolvedValue([]);
    expect((await runInstagramMessagesMaintenance(context.maintenance)).maintained).toBe(0);
    expect(context.maintenance.fetchImpl).not.toHaveBeenCalled();
    let calls = 0;
    context.maintenance.apiKeyStore.listFingerprints.mockImplementation(async () => ++calls < 4 ? [OWNER] : []);
    expect((await runInstagramMessagesMaintenance(context.maintenance)).unavailable).toBe(1);
    expect((await context.store.getCredentials(context.row.id))?.messagesAccessToken).toBe("old-messages-token");
  });

  it("bounds each pass and services remaining due rows after successful renewal", async () => {
    const context = await maintenanceFixture();
    await context.store.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "second",
      credentials: credentials({ instagramUserId: "other-professional", messagesExpiresAt: NOW + 7 * 24 * 60 * 60 * 1000 }) });
    const first = await runInstagramMessagesMaintenance({ ...context.maintenance, maxPerRun: 1 });
    const second = await runInstagramMessagesMaintenance({ ...context.maintenance, maxPerRun: 1 });
    expect(first.scanned).toBe(1); expect(second.scanned).toBe(1);
    expect(first.maintained + second.maintained).toBe(1);
    expect(second.reconnectRequired).toBe(1);
  });

  it("does not spend the renewal budget on more than one hundred fresh grants", async () => {
    const context = await maintenanceFixture();
    for (let index = 0; index < 110; index++) {
      await context.store.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "fresh fixture",
        credentials: credentials({ instagramUserId: `fresh-${index}`, messagesExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000 }) });
    }
    expect(await runInstagramMessagesMaintenance({ ...context.maintenance, maxPerRun: 1 }))
      .toMatchObject({ scanned: 1, maintained: 1 });
    expect(context.maintenance.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["incomplete", "busy"])("does not let an earlier %s grant consume the renewal budget", async (kind) => {
    const context = await maintenanceFixture();
    const first = await context.store.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "earlier due",
      credentials: credentials({ instagramUserId: "earlier-professional", messagesExpiresAt: NOW + 60_000,
        ...(kind === "incomplete" ? { messagesScopes: [] } : {}) }) });
    if (kind === "busy") await context.operations.claim({ connectionId: first.id, operation: "send", expectedApiKeyFingerprint: OWNER });
    expect((await runInstagramMessagesMaintenance({ ...context.maintenance, maxPerRun: 1 })).maintained).toBe(1);
    expect(context.maintenance.fetchImpl).toHaveBeenCalledTimes(2);
    expect((await context.store.getCredentials(context.row.id))?.messagesAccessToken).toBe("renewed-messages-token");
  });

  it("continues a bounded scan beyond a busy earliest-expiry prefix", async () => {
    const context = await maintenanceFixture();
    const first = await context.store.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "earlier busy",
      credentials: credentials({ instagramUserId: "earlier-professional", messagesExpiresAt: NOW + 60_000 }) });
    await context.operations.claim({ connectionId: first.id, operation: "send", expectedApiKeyFingerprint: OWNER });
    const initial = await runInstagramMessagesMaintenance({ ...context.maintenance, maxPerRun: 1, maxScanPerRun: 1 });
    expect(initial).toMatchObject({ scanned: 1, maintained: 0, nextOffset: 1 });
    const next = await runInstagramMessagesMaintenance({ ...context.maintenance, maxPerRun: 1, maxScanPerRun: 1, offset: initial.nextOffset });
    expect(next).toMatchObject({ scanned: 1, maintained: 1, nextOffset: 0 });
  });

  it("continues beyond a failing earliest renewal after its attempt budget is exhausted", async () => {
    const context = await maintenanceFixture();
    await context.store.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "earlier unavailable",
      credentials: credentials({ instagramUserId: "earlier-professional", messagesAccessToken: "unavailable-token", messagesExpiresAt: NOW + 60_000 }) });
    const baseFetch = context.maintenance.fetchImpl;
    const fetchImpl = (async (input, init) => new URL(String(input)).searchParams.get("access_token") === "unavailable-token"
      ? Response.json({ error: { message: "retry later" } }, { status: 503 }) : baseFetch(input, init)) as typeof fetch;
    const initial = await runInstagramMessagesMaintenance({ ...context.maintenance, fetchImpl, maxPerRun: 1 });
    expect(initial).toMatchObject({ scanned: 1, maintained: 0, unavailable: 1, nextOffset: 1 });
    const next = await runInstagramMessagesMaintenance({ ...context.maintenance, fetchImpl, maxPerRun: 1, offset: initial.nextOffset });
    expect(next).toMatchObject({ scanned: 1, maintained: 1, nextOffset: 0 });
  });

  it("does not begin another provider boundary or row after stopping mid-refresh", async () => {
    const context = await maintenanceFixture();
    await context.store.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "second due",
      credentials: credentials({ instagramUserId: "second-professional" }) });
    let stopped = false;
    const fetchImpl = vi.fn(async () => {
      stopped = true;
      return Response.json({ access_token: "renewed-messages-token", expires_in: 5_184_000 });
    }) as unknown as typeof fetch;
    const result = await runInstagramMessagesMaintenance({ ...context.maintenance, fetchImpl, shouldStop: () => stopped });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.scanned).toBe(1);
    expect(result.maintained).toBe(0);
  });
});
