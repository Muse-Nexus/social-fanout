import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { runInstagramCommentsMaintenance } from "../src/lib/instagram-comments-maintenance.js";
import { INSTAGRAM_COMMENTS_OAUTH_SCOPES } from "../src/providers/instagram.js";

const NOW = Date.parse("2026-07-15T12:00:00.000Z");

function commentsCredentials(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    accessToken: "compat-comments-token",
    commentsAccessToken: "comments-token",
    userId: "app-user",
    appScopedUserId: "app-user",
    instagramUserId: "professional-user",
    scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
    commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
    commentsGrantedViaOAuth: true,
    commentsGrantState: "active",
    commentsExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
    useCase: "comments",
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Instagram comments token maintenance", () => {
  it("keeps a fresh active grant without refreshing", async () => {
    const store = createMemoryConnectionsStore();
    await store.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "fresh",
      credentials: commentsCredentials(),
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    await expect(
      runInstagramCommentsMaintenance({
        connectionsStore: store,
        fetchImpl,
        now: () => NOW,
      }),
    ).resolves.toEqual({ scanned: 1, maintained: 1, reconnectRequired: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refreshes a near-expiry grant and persists the comments token only", async () => {
    const store = createMemoryConnectionsStore();
    const row = await store.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "near-expiry",
      credentials: commentsCredentials({
        accessToken: "comments-compat-token-preserved",
        commentsExpiresAt: NOW + 60_000,
        useCase: "publishing",
      }),
    });
    const fetchImpl = vi.fn(async () =>
      Response.json({
        access_token: "comments-token-refreshed",
        expires_in: 5_184_000,
        token_type: "bearer",
      }),
    ) as unknown as typeof fetch;

    await expect(
      runInstagramCommentsMaintenance({
        connectionsStore: store,
        fetchImpl,
        now: () => NOW,
      }),
    ).resolves.toEqual({ scanned: 1, maintained: 1, reconnectRequired: 0 });
    expect(await store.getCredentials(row.id)).toMatchObject({
      accessToken: "comments-compat-token-preserved",
      commentsAccessToken: "comments-token-refreshed",
      commentsExpiresAt: NOW + 5_184_000 * 1000,
      commentsGrantState: "active",
    });
  });

  it("marks an expired unrecoverable grant reconnect_required", async () => {
    const store = createMemoryConnectionsStore();
    const row = await store.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "expired",
      credentials: commentsCredentials({ commentsExpiresAt: NOW - 1 }),
    });
    const fetchImpl = vi.fn(async () =>
      Response.json({ error: { message: "expired" } }, { status: 400 }),
    ) as unknown as typeof fetch;

    await expect(
      runInstagramCommentsMaintenance({
        connectionsStore: store,
        fetchImpl,
        now: () => NOW,
      }),
    ).resolves.toEqual({ scanned: 1, maintained: 0, reconnectRequired: 1 });
    expect(await store.getCredentials(row.id)).toMatchObject({
      commentsGrantState: "reconnect_required",
    });
  });

  it("ignores publishing-only Instagram connections", async () => {
    const store = createMemoryConnectionsStore();
    await store.create({
      apiKeyId: "owner",
      provider: "instagram",
      handle: "publishing",
      credentials: {
        accessToken: "publish-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "professional-user",
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish",
        ],
        useCase: "publishing",
      },
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    await expect(
      runInstagramCommentsMaintenance({
        connectionsStore: store,
        fetchImpl,
        now: () => NOW,
      }),
    ).resolves.toEqual({ scanned: 0, maintained: 0, reconnectRequired: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
