import { describe, expect, it } from "vitest";
import * as providerFactories from "../src/providers/index.js";
import {
  CONNECTION_LIFECYCLES,
  GRANT_RENEWAL_WINDOW_MS,
  LOGIN_REJECTION_FIELD,
  assessConnectionGrant,
  grantTokenFingerprint,
  isProviderLoginRejection,
  lifecycleForProvider,
  recordProviderLoginRejection,
} from "../src/lib/connection-lifecycle.js";
import {
  REFRESH_KEEPALIVE_LANES,
  createConnectionMaintainers,
} from "../src/lib/connection-maintainers.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { parseMetaConnectionCredentials } from "../src/providers/meta.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-10-29T12:00:00.000Z");

function productionProviderIds(): string[] {
  const ids = new Set<string>();
  for (const [name, factory] of Object.entries(providerFactories)) {
    if (!/^create[A-Za-z]+Provider$/.test(name) || typeof factory !== "function") continue;
    try {
      const provider = (factory as (options: object) => { descriptor?: { id?: string } })({});
      if (provider?.descriptor?.id) ids.add(provider.descriptor.id);
    } catch {
      // Factories that need options are covered by their own ids below.
    }
  }
  // LinkedIn Pages reuses the LinkedIn factory with an explicit id.
  ids.add("linkedin-pages");
  return [...ids];
}

function stubMaintainers() {
  return createConnectionMaintainers({
    connectionsStore: createMemoryConnectionsStore(),
    instagram: {},
    threads: {},
    meta: {},
    facebookComments: {},
    facebookMessages: {},
    instagramComments: {},
    instagramMessages: {
      operationStore: {} as never,
      apiKeyStore: { list: async () => [], listFingerprints: async () => [] },
    },
  });
}

describe("connection lifecycle contract", () => {
  it("declares a lifecycle for every production provider", () => {
    const ids = productionProviderIds();
    expect(ids.length).toBeGreaterThanOrEqual(18);
    const missing = ids.filter((id) => !lifecycleForProvider(id));
    expect(missing).toEqual([]);
  });

  it("gives every lane that can silently lose its login a maintainer with a login check", () => {
    const maintainers = new Map(stubMaintainers().map((m) => [m.provider, m]));
    const needsMaintainer = Object.entries(CONNECTION_LIFECYCLES)
      .filter(([, spec]) => spec.kind === "sliding-window" || spec.kind === "page-token")
      .map(([provider]) => provider);
    expect(needsMaintainer.length).toBeGreaterThan(0);
    for (const provider of needsMaintainer) {
      expect(maintainers.get(provider), `${provider} needs a maintainer`).toBeDefined();
      expect(maintainers.get(provider)?.checkLogin, `${provider} needs a login check`).toBeTypeOf("function");
    }
  });

  it("exercises every released refresh-token lane in the background", () => {
    const maintainers = new Map(stubMaintainers().map((m) => [m.provider, m]));
    const refreshLanes = Object.entries(CONNECTION_LIFECYCLES)
      .filter(([, spec]) => spec.kind === "refresh-token")
      .map(([provider]) => provider)
      // Unreleased; its own refresh path re-verifies identity and scopes.
      .filter((provider) => provider !== "tiktok_comments");
    expect([...REFRESH_KEEPALIVE_LANES].sort()).toEqual(refreshLanes.sort());
    for (const provider of refreshLanes) {
      expect(maintainers.get(provider), `${provider} needs a keepalive`).toBeDefined();
    }
  });

  it("stores a grant-state field for every sliding-window lane that can be marked", () => {
    for (const provider of [
      "instagram",
      "instagram_comments",
      "instagram_messages",
      "facebook_comments",
      "facebook_messages",
    ]) {
      expect(lifecycleForProvider(provider)?.grantStateField).toBeTruthy();
    }
  });
});

describe("assessConnectionGrant", () => {
  const facebook = (expiresAt: string, grantState = "active") => ({
    userAccessToken: "fb-user",
    expiresAt,
    grantState,
    pages: [{ id: "page", name: "Page", accessToken: "page-token" }],
  });

  it("reports an expired Facebook engagement grant that still says active as expired", () => {
    expect(
      assessConnectionGrant("facebook_comments", facebook(new Date(NOW - DAY).toISOString()), NOW),
    ).toMatchObject({ status: "expired", reason: "token_expired" });
  });

  it("marks a Facebook grant inside its window as renewal_due, otherwise active", () => {
    expect(
      assessConnectionGrant("facebook_messages", facebook(new Date(NOW + 3 * DAY).toISOString()), NOW).status,
    ).toBe("renewal_due");
    expect(
      assessConnectionGrant(
        "facebook_messages",
        facebook(new Date(NOW + GRANT_RENEWAL_WINDOW_MS + DAY).toISOString()),
        NOW,
      ).status,
    ).toBe("active");
  });

  it("honors a stored reconnect_required state", () => {
    expect(
      assessConnectionGrant(
        "instagram_comments",
        {
          commentsAccessToken: "c",
          commentsExpiresAt: NOW + 30 * DAY,
          commentsGrantState: "reconnect_required",
        },
        NOW,
      ),
    ).toMatchObject({ status: "reconnect_required", reason: "grant_reconnect_required" });
  });

  it("catches the expired Instagram Messages grant that maintenance left active", () => {
    expect(
      assessConnectionGrant(
        "instagram_messages",
        {
          messagesAccessToken: "m",
          messagesExpiresAt: NOW - 60_000,
          messagesGrantState: "active",
        },
        NOW,
      ).status,
    ).toBe("expired");
  });

  it("pins a provider rejection to the token it refused", () => {
    const rejected = {
      accessToken: "ig-token",
      expiresAt: NOW + 30 * DAY,
      publishingGrantState: "active",
      [LOGIN_REJECTION_FIELD]: { tokenFingerprint: grantTokenFingerprint("ig-token"), at: NOW },
    };
    expect(assessConnectionGrant("instagram", rejected, NOW)).toMatchObject({
      status: "reconnect_required",
      reason: "provider_rejected_login",
    });
    // A reconnect or renewal replaces the token and clears the rejection.
    expect(
      assessConnectionGrant("instagram", { ...rejected, accessToken: "fresh-token" }, NOW).status,
    ).toBe("active");
  });

  it("keeps Meta Page publishing usable after the user token clock passes", () => {
    expect(
      assessConnectionGrant(
        "meta",
        {
          userAccessToken: "u",
          expiresAt: new Date(NOW - DAY).toISOString(),
          pages: [{ id: "p", name: "P", accessToken: "page" }],
        },
        NOW,
      ).status,
    ).toBe("active");
  });

  it("treats refresh-token lanes as renewable until refresh access runs out", () => {
    expect(
      assessConnectionGrant("twitter", { accessToken: "a", expiresAt: NOW - DAY, refreshToken: "r" }, NOW).status,
    ).toBe("active");
    expect(
      assessConnectionGrant("twitter", { accessToken: "a", expiresAt: NOW - DAY }, NOW),
    ).toMatchObject({ status: "expired", reason: "token_expired" });
    expect(
      assessConnectionGrant(
        "tiktok",
        { accessToken: "a", expiresAt: NOW - DAY, refreshToken: "r", refreshTokenExpiresAt: NOW - 1 },
        NOW,
      ),
    ).toMatchObject({ status: "expired", reason: "refresh_access_expired" });
  });

  it("warns before a LinkedIn member login reaches its fixed 60-day end", () => {
    const linkedin = (daysLeft: number) => ({
      accessToken: "member",
      expiresAt: NOW + daysLeft * DAY,
    });
    expect(assessConnectionGrant("linkedin", linkedin(3), NOW)).toEqual({
      status: "renewal_due",
      kind: "periodic-reconnect",
      reason: "reconnect_before_expiry",
      expiresAt: NOW + 3 * DAY,
    });
    expect(assessConnectionGrant("linkedin", linkedin(20), NOW).status).toBe("active");
    expect(assessConnectionGrant("linkedin", linkedin(-1), NOW)).toMatchObject({
      status: "expired",
      reason: "token_expired",
    });
  });

  it("warns before a refresh token's own fixed life ends, never while renewals can extend it", () => {
    const pages = {
      accessToken: "page",
      expiresAt: NOW - DAY,
      refreshToken: "page-refresh",
      refreshTokenExpiresAt: NOW + 4 * DAY,
    };
    expect(assessConnectionGrant("linkedin-pages", pages, NOW)).toMatchObject({
      status: "renewal_due",
      reason: "reconnect_before_expiry",
      expiresAt: NOW + 4 * DAY,
    });
    // An access token that outlives the refresh token sets the real deadline.
    expect(
      assessConnectionGrant(
        "linkedin-pages",
        { ...pages, expiresAt: NOW + 30 * DAY },
        NOW,
      ),
    ).toMatchObject({ status: "active" });
    // No stored refresh deadline (X, YouTube, Reddit): nothing to warn about.
    expect(
      assessConnectionGrant("youtube", { accessToken: "a", expiresAt: NOW - DAY, refreshToken: "r" }, NOW),
    ).toMatchObject({ status: "active" });
  });

  it("never calls token-less or unknown lanes broken", () => {
    expect(assessConnectionGrant("bluesky", { identifier: "me", appPassword: "pw" }, NOW).status).toBe("no_expiry");
    expect(assessConnectionGrant("future-network", {}, NOW).status).toBe("no_expiry");
  });
});

describe("provider login rejections", () => {
  it("recognizes the Oct 27 Instagram revocation and similar refusals", () => {
    expect(
      isProviderLoginRejection(
        "Instagram media container creation failed (401): Error validating access token: The session has been invalidated because the user changed their password or Facebook has changed the session for security reasons.",
      ),
    ).toBe(true);
    expect(isProviderLoginRejection("invalid_grant: Token has been expired or revoked.")).toBe(true);
    expect(isProviderLoginRejection("LinkedIn publish failed: Invalid access token")).toBe(true);
  });

  it("recognizes a refused refresh-token exchange on every keepalive lane", () => {
    for (const message of [
      "YouTube token refresh failed: 400 (Token has been expired or revoked.)",
      "Reddit token exchange failed: 400 (invalid_grant)",
      "Twitter token refresh failed: 400 (Value passed for the token was invalid.)",
      "TikTok token refresh failed: 400 (Refresh token is invalid or expired.)",
      "LinkedIn token refresh failed (400): invalid_request: The provided authorization grant or refresh token is invalid, expired or revoked",
      "Pinterest token refresh failed: 400 (Invalid refresh token.)",
      // Exact production keepalive failures from 2026-10-30/31.
      "YouTube token refresh failed: 400 (invalid_grant: Bad Request)",
      "Pinterest token refresh failed: 401 (Refresh token is expired.)",
      "Pinterest token refresh failed: 401 (The authorization grant is invalid)",
    ]) {
      expect(isProviderLoginRejection(message), message).toBe(true);
    }
    // Without Google's error code the same YouTube failure is unrecognizable,
    // which is why the refresher must keep it.
    expect(isProviderLoginRejection("YouTube token refresh failed: 400 (Bad Request)")).toBe(false);
    expect(isProviderLoginRejection("YouTube token refresh failed: 500 (backendError)")).toBe(false);
    expect(isProviderLoginRejection("Pinterest token refresh failed: 408")).toBe(false);
  });

  it("ignores scope, content, rate and transient failures", () => {
    for (const message of [
      "Twitter publish text exceeds 280 characters (got 388)",
      "Instagram media container creation failed (400): Only photo or video can be accepted as media type.",
      "missing scope boards:write",
      "Too Many Requests",
      "fetch failed",
    ]) {
      expect(isProviderLoginRejection(message)).toBe(false);
    }
  });

  it("records a rejection once per token and never against a replaced token", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: "key",
      provider: "instagram",
      handle: "muse",
      credentials: { accessToken: "ig-token", expiresAt: NOW + 30 * DAY },
    });
    const observed = (await store.getCredentials(connection.id))!;
    expect(await recordProviderLoginRejection(store, connection.id, "instagram", observed, NOW)).toBe(true);
    const after = (await store.getCredentials(connection.id))!;
    expect(await recordProviderLoginRejection(store, connection.id, "instagram", after, NOW)).toBe(false);
    const stored = await store.getCredentials(connection.id);
    expect(stored?.[LOGIN_REJECTION_FIELD]).toEqual({
      tokenFingerprint: grantTokenFingerprint("ig-token"),
      at: NOW,
    });
    expect(JSON.stringify(stored?.[LOGIN_REJECTION_FIELD])).not.toContain("ig-token");
  });
});

describe("rejection pinning", () => {
  it("pins Meta rejections to the publishing Page token, including Page-only connections", async () => {
    const store = createMemoryConnectionsStore();
    const pages = [
      { id: "other", name: "Other", accessToken: "other-page-token" },
      { id: "main", name: "Main", accessToken: "main-page-token" },
    ];
    const connection = await store.create({
      apiKeyId: "key",
      provider: "meta",
      handle: "Muse",
      credentials: { pages, defaultPageId: "main" },
    });
    const observed = (await store.getCredentials(connection.id))!;
    expect(await recordProviderLoginRejection(store, connection.id, "meta", observed, NOW)).toBe(true);
    const stored = (await store.getCredentials(connection.id))!;
    expect(stored[LOGIN_REJECTION_FIELD]).toMatchObject({
      tokenFingerprint: grantTokenFingerprint("main-page-token"),
    });
    expect(assessConnectionGrant("meta", stored, NOW)).toMatchObject({
      status: "reconnect_required",
      reason: "provider_rejected_login",
    });
    // Reconnecting issues new Page tokens, which clears the rejection.
    expect(
      assessConnectionGrant(
        "meta",
        { ...stored, pages: [{ id: "main", name: "Main", accessToken: "new-page-token" }] },
        NOW,
      ).status,
    ).toBe("active");
  });

  it("never marks a token that was renewed while the rejected operation was in flight", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: "key",
      provider: "instagram",
      handle: "muse",
      credentials: { accessToken: "old-token", expiresAt: NOW + 30 * DAY },
    });
    const observed = (await store.getCredentials(connection.id))!;
    await store.updateCredentials!(connection.id, { accessToken: "renewed-token" });
    expect(await recordProviderLoginRejection(store, connection.id, "instagram", observed, NOW)).toBe(false);
    const stored = (await store.getCredentials(connection.id))!;
    expect(stored[LOGIN_REJECTION_FIELD]).toBeUndefined();
    expect(assessConnectionGrant("instagram", stored, NOW).status).toBe("active");
  });
});

describe("Meta credential parsing", () => {
  it("reads back the renewed user-token expiry so publishes stop re-exchanging it", () => {
    const parsed = parseMetaConnectionCredentials({
      userAccessToken: "u",
      expiresAt: new Date(NOW + 5 * DAY).toISOString(),
      userAccessTokenExpiresAt: NOW + 55 * DAY,
      pages: [{ id: "p", name: "P", accessToken: "page" }],
    });
    expect(parsed?.userAccessTokenExpiresAt).toBe(NOW + 55 * DAY);
    expect(
      parseMetaConnectionCredentials({
        userAccessToken: "u",
        expiresAt: new Date(NOW + 5 * DAY).toISOString(),
        pages: [],
      })?.userAccessTokenExpiresAt,
    ).toBe(NOW + 5 * DAY);
  });
});
