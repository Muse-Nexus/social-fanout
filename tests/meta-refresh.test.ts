import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { refreshMetaCredentialsIfStale } from "../src/providers/meta.js";
import type { MetaConnectionCredentials } from "../src/providers/meta-live.js";
import type { ConnectionsStore } from "../src/lib/connections-store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    async text() {
      return JSON.stringify(body);
    },
  } as unknown as Response;
}

/**
 * Route the three Graph calls a refresh makes: fb_exchange_token (re-exchange
 * the user token), /me (user id), and /me/accounts (fresh page tokens).
 */
function graphFetchMock(opts?: {
  pages?: Array<{ id: string; name: string; access_token: string }>;
  exchangeOk?: boolean;
}) {
  const pages = opts?.pages ?? [
    { id: "page1", name: "Page One", access_token: "fresh-page-token" },
  ];
  return vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    if (url.includes("fb_exchange_token")) {
      if (opts?.exchangeOk === false) {
        return jsonResponse({ error: { message: "bad token" } }, false, 400);
      }
      return jsonResponse({
        access_token: "fresh-user-token",
        expires_in: 5184000,
      });
    }
    if (url.includes("/accounts")) {
      return jsonResponse({ data: pages });
    }
    if (url.includes("/me")) {
      return jsonResponse({ id: "user1", name: "User One" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

function fakeStore() {
  const calls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const updateCredentials = vi.fn(
    async (id: string, patch: Record<string, unknown>) => {
      calls.push({ id, patch });
    },
  );
  const store = { updateCredentials } as unknown as ConnectionsStore;
  return { store, calls, updateCredentials };
}

function baseCreds(
  overrides: Partial<MetaConnectionCredentials> = {},
): MetaConnectionCredentials {
  return {
    userAccessToken: "old-user-token",
    pages: [
      {
        id: "page1",
        name: "Page One",
        accessToken: "old-page-token",
        instagramBusinessAccount: { id: "ig1", username: "the_ig" },
      },
    ],
    defaultPageId: "page1",
    igAccountId: "ig1",
    ...overrides,
  };
}

describe("refreshMetaCredentialsIfStale", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("is a no-op when the token is still comfortably fresh", async () => {
    const now = 1_000_000_000_000;
    const creds = baseCreds({ userAccessTokenExpiresAt: now + 30 * DAY_MS });
    const fetchImpl = vi.fn();
    const { store, updateCredentials } = fakeStore();

    const result = await refreshMetaCredentialsIfStale(
      creds,
      "conn1",
      { appId: "a", appSecret: "s", connectionsStore: store, fetchImpl },
      now,
    );

    expect(result).toBe(creds);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(updateCredentials).not.toHaveBeenCalled();
  });

  it("is a no-op when there is no connections store to persist to", async () => {
    const creds = baseCreds(); // no expiry → would otherwise refresh
    const fetchImpl = vi.fn();

    const result = await refreshMetaCredentialsIfStale(creds, "conn1", {
      appId: "a",
      appSecret: "s",
      fetchImpl,
    });

    expect(result).toBe(creds);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refreshes the user token, re-pulls page tokens, and persists a patch", async () => {
    const now = 1_000_000_000_000;
    const creds = baseCreds(); // undefined expiry → refresh to stamp it
    const fetchImpl = graphFetchMock();
    const { store, calls, updateCredentials } = fakeStore();

    const result = await refreshMetaCredentialsIfStale(
      creds,
      "conn1",
      { appId: "a", appSecret: "s", connectionsStore: store, fetchImpl },
      now,
    );

    // Returned credentials carry the fresh user + page tokens.
    expect(result.userAccessToken).toBe("fresh-user-token");
    expect(result.pages[0].accessToken).toBe("fresh-page-token");
    expect(typeof result.userAccessTokenExpiresAt).toBe("number");
    expect(result.userAccessTokenExpiresAt!).toBeGreaterThan(now);

    // The IG business account linkage is preserved across the refresh.
    expect(result.pages[0].instagramBusinessAccount).toEqual({
      id: "ig1",
      username: "the_ig",
    });

    // Persisted a delta patch (not a full blob) with exactly the changed keys.
    expect(updateCredentials).toHaveBeenCalledTimes(1);
    expect(calls[0].id).toBe("conn1");
    expect(calls[0].patch.userAccessToken).toBe("fresh-user-token");
    expect(
      (calls[0].patch.pages as Array<{ accessToken: string }>)[0].accessToken,
    ).toBe("fresh-page-token");
    expect(typeof calls[0].patch.userAccessTokenExpiresAt).toBe("number");
  });

  it("falls back to existing credentials when the re-exchange fails (fail-safe)", async () => {
    const creds = baseCreds();
    const fetchImpl = graphFetchMock({ exchangeOk: false });
    const { store, updateCredentials } = fakeStore();

    const result = await refreshMetaCredentialsIfStale(creds, "conn1", {
      appId: "a",
      appSecret: "s",
      connectionsStore: store,
      fetchImpl,
    });

    expect(result).toBe(creds); // unchanged — no worse than before
    expect(updateCredentials).not.toHaveBeenCalled();
  });

  it("never wipes the page list when the accounts response is empty", async () => {
    const creds = baseCreds();
    const fetchImpl = graphFetchMock({ pages: [] });
    const { store, updateCredentials } = fakeStore();

    const result = await refreshMetaCredentialsIfStale(creds, "conn1", {
      appId: "a",
      appSecret: "s",
      connectionsStore: store,
      fetchImpl,
    });

    expect(result).toBe(creds);
    expect(result.pages[0].accessToken).toBe("old-page-token");
    expect(updateCredentials).not.toHaveBeenCalled();
  });
});
