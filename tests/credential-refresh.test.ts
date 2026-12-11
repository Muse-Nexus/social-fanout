import { describe, expect, it, vi } from "vitest";
import {
  accessTokenIsFresh,
  credentialRefreshPatch,
  expiresAtFromSeconds,
  mergeRefreshedCredentials,
  persistRefreshedCredentials,
  refreshTokenIsFresh,
  refreshTokenLifetimeSeconds,
} from "../src/providers/credential-refresh.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import type { ConnectionsStore } from "../src/lib/connections-store.js";

describe("accessTokenIsFresh", () => {
  it("is true when a token has a future expiry beyond the skew window", () => {
    expect(
      accessTokenIsFresh({
        accessToken: "tok",
        expiresAt: Date.now() + 10 * 60_000,
      }),
    ).toBe(true);
  });

  it("is false when there is no access token", () => {
    expect(accessTokenIsFresh({ expiresAt: Date.now() + 10 * 60_000 })).toBe(
      false,
    );
  });

  it("is false when expiry is unknown (forces a refresh by default)", () => {
    expect(accessTokenIsFresh({ accessToken: "tok" })).toBe(false);
  });

  it("is false when the token expires within the skew window", () => {
    expect(
      accessTokenIsFresh({ accessToken: "tok", expiresAt: Date.now() + 30_000 }),
    ).toBe(false);
  });
});

describe("mergeRefreshedCredentials", () => {
  const now = 1_000_000_000_000;

  it("updates the access token and stamps expiry, preserving other fields", () => {
    const merged = mergeRefreshedCredentials(
      { accessToken: "old", refreshToken: "r1", user: { id: "u1" } },
      { access_token: "new", expires_in: 3600 },
      now,
    );
    expect(merged.accessToken).toBe("new");
    expect(merged.refreshToken).toBe("r1"); // unchanged — not echoed back
    expect(merged.expiresIn).toBe(3600);
    expect(merged.expiresAt).toBe(now + 3600 * 1000);
    expect(merged.user).toEqual({ id: "u1" });
    expect(merged.refreshedAt).toBe(now);
  });

  it("rotates the refresh token when the response includes a new one", () => {
    const merged = mergeRefreshedCredentials(
      { accessToken: "old", refreshToken: "r1" },
      { access_token: "new", refresh_token: "r2", expires_in: 7200 },
      now,
    );
    expect(merged.refreshToken).toBe("r2");
  });

  it("never drops the existing refresh token when the response omits it", () => {
    const merged = mergeRefreshedCredentials(
      { accessToken: "old", refreshToken: "keepme" },
      { access_token: "new" },
      now,
    );
    expect(merged.refreshToken).toBe("keepme");
  });

  it("stamps the refresh-token expiry from Pinterest's refresh_token_expires_in (seconds)", () => {
    const merged = mergeRefreshedCredentials(
      { accessToken: "old", refreshToken: "r1" },
      { access_token: "new", expires_in: 3600, refresh_token_expires_in: 86400 },
      now,
    );
    expect(merged.refreshExpiresIn).toBe(86400);
    expect(merged.refreshTokenExpiresAt).toBe(now + 86400 * 1000);
  });

  it("stamps the refresh-token expiry from TikTok's refresh_expires_in (seconds)", () => {
    const merged = mergeRefreshedCredentials(
      { accessToken: "old", refreshToken: "r1" },
      { access_token: "new", refresh_token: "r2", refresh_expires_in: 31536000 },
      now,
    );
    expect(merged.refreshExpiresIn).toBe(31536000);
    expect(merged.refreshTokenExpiresAt).toBe(now + 31536000 * 1000);
  });

  it("leaves the refresh-token expiry untouched when the response omits it", () => {
    const merged = mergeRefreshedCredentials(
      { accessToken: "old", refreshToken: "r1", refreshTokenExpiresAt: 42 },
      { access_token: "new" },
      now,
    );
    expect(merged.refreshTokenExpiresAt).toBe(42);
  });
});

describe("credentialRefreshPatch", () => {
  const now = 1_000_000_000_000;

  it("returns only the changed keys, never a copy of existing credentials", () => {
    const patch = credentialRefreshPatch(
      { access_token: "new", expires_in: 3600 },
      now,
    );
    expect(patch).toEqual({
      accessToken: "new",
      expiresIn: 3600,
      expiresAt: now + 3600 * 1000,
      refreshedAt: now,
    });
  });

  it("includes a rotated refresh token and its expiry when present", () => {
    const patch = credentialRefreshPatch(
      { access_token: "a", refresh_token: "r2", refresh_expires_in: 100 },
      now,
    );
    expect(patch.refreshToken).toBe("r2");
    expect(patch.refreshExpiresIn).toBe(100);
    expect(patch.refreshTokenExpiresAt).toBe(now + 100 * 1000);
  });

  it("omits the refresh token when the response doesn't echo one", () => {
    const patch = credentialRefreshPatch({ access_token: "a" }, now);
    expect("refreshToken" in patch).toBe(false);
  });
});

describe("refreshTokenLifetimeSeconds", () => {
  it("reads Pinterest's refresh_token_expires_in", () => {
    expect(
      refreshTokenLifetimeSeconds({ refresh_token_expires_in: 100 }),
    ).toBe(100);
  });

  it("reads TikTok's refresh_expires_in", () => {
    expect(refreshTokenLifetimeSeconds({ refresh_expires_in: 200 })).toBe(200);
  });

  it("is undefined when neither field is present", () => {
    expect(refreshTokenLifetimeSeconds({ expires_in: 3600 })).toBeUndefined();
  });
});

describe("expiresAtFromSeconds", () => {
  const now = 1_000_000_000_000;

  it("converts a lifetime in seconds to an absolute epoch-ms expiry", () => {
    expect(expiresAtFromSeconds(3600, now)).toBe(now + 3600 * 1000);
  });

  it("is undefined for a missing or non-numeric lifetime", () => {
    expect(expiresAtFromSeconds(undefined, now)).toBeUndefined();
    expect(expiresAtFromSeconds("nope", now)).toBeUndefined();
  });
});

describe("refreshTokenIsFresh", () => {
  it("is true when the refresh token expires beyond the skew window", () => {
    expect(
      refreshTokenIsFresh({
        refreshToken: "r1",
        refreshTokenExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      }),
    ).toBe(true);
  });

  it("is false when there is no refresh token", () => {
    expect(
      refreshTokenIsFresh({ refreshTokenExpiresAt: Date.now() + 60_000 }),
    ).toBe(false);
  });

  it("is false when the refresh token has expired", () => {
    expect(
      refreshTokenIsFresh({
        refreshToken: "r1",
        refreshTokenExpiresAt: Date.now() - 60_000,
      }),
    ).toBe(false);
  });

  it("is true when the expiry is unknown (attempt refresh; let the endpoint decide)", () => {
    expect(refreshTokenIsFresh({ refreshToken: "r1" })).toBe(true);
  });
});

describe("persistRefreshedCredentials", () => {
  it("writes the credentials back through the store", async () => {
    const store = createMemoryConnectionsStore();
    const conn = await store.create({
      apiKeyId: "key1",
      provider: "reddit",
      handle: "me",
      credentials: { accessToken: "old", refreshToken: "r1" },
    });

    await persistRefreshedCredentials(store, conn.id, {
      accessToken: "new",
      refreshToken: "r2",
      expiresAt: 123,
    });

    await expect(store.getCredentials(conn.id)).resolves.toEqual({
      accessToken: "new",
      refreshToken: "r2",
      expiresAt: 123,
    });
  });

  it("merges the patch into existing credentials, preserving untouched fields", async () => {
    const store = createMemoryConnectionsStore();
    const conn = await store.create({
      apiKeyId: "key1",
      provider: "pinterest",
      handle: "me",
      credentials: {
        accessToken: "old",
        refreshToken: "r1",
        scope: "pins:write",
        defaultBoardId: "b1",
      },
    });

    // A refresh that only rotates the access token must not drop scope/board.
    await persistRefreshedCredentials(store, conn.id, {
      accessToken: "new",
      refreshedAt: 42,
    });

    await expect(store.getCredentials(conn.id)).resolves.toEqual({
      accessToken: "new",
      refreshToken: "r1",
      scope: "pins:write",
      defaultBoardId: "b1",
      refreshedAt: 42,
    });
  });

  it("is a no-op without a connection id or update capability", async () => {
    const update = vi.fn();
    const store = { updateCredentials: update } as unknown as ConnectionsStore;
    await persistRefreshedCredentials(store, undefined, { accessToken: "x" });
    await persistRefreshedCredentials(undefined, "conn", { accessToken: "x" });
    expect(update).not.toHaveBeenCalled();
  });

  it("swallows store errors so a publish is never blocked by a failed write", async () => {
    const store = {
      updateCredentials: vi.fn().mockRejectedValue(new Error("db down")),
    } as unknown as ConnectionsStore;
    await expect(
      persistRefreshedCredentials(store, "conn", { accessToken: "x" }),
    ).resolves.toBeUndefined();
  });
});
