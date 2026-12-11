import { createHmac } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  LOGIN_REJECTION_FIELD,
  grantTokenFingerprint,
} from "../src/lib/connection-lifecycle.js";
import {
  LOGIN_KEEPALIVE_INTERVAL_MS,
  checkGraphLogin,
  createConnectionMaintainers,
  type ConnectionMaintainer,
  type RefreshKeepaliveLane,
} from "../src/lib/connection-maintainers.js";
import {
  formatMaintenanceSummary,
  runConnectionMaintenance,
  startConnectionMaintenance,
  type ReconnectCandidate,
} from "../src/lib/connection-maintenance.js";
import {
  RECONNECT_NOTICE_FIELD,
  createReconnectNotifier,
} from "../src/lib/connection-reconnect-notice.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import type { Mailer, SendEmailRequest } from "../src/lib/mailer.js";
import type { LoginRefresher } from "../src/providers/credential-refresh.js";
import { withGrantFeedback } from "../src/providers/grant-feedback.js";
import {
  createProviderRegistry,
  createRegistryAdapter,
} from "../src/providers/index.js";
import type { Provider } from "../src/providers/types.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-10-29T12:00:00.000Z");

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

function graphResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeMailer() {
  const sent: SendEmailRequest[] = [];
  const mailer: Mailer = {
    isConfigured: () => true,
    async send(message) {
      sent.push(message);
      return { id: `email_${sent.length}` };
    },
  };
  return { mailer, sent };
}

describe("runConnectionMaintenance", () => {
  it("persists reconnect_required on idle engagement grants that expired while still marked active", async () => {
    const store = createMemoryConnectionsStore();
    const comments = await store.create({
      apiKeyId: "owner-key",
      provider: "facebook_comments",
      handle: "Muse Nexus",
      credentials: {
        userAccessToken: "fb-user",
        expiresAt: new Date(NOW - 5 * DAY).toISOString(),
        grantState: "active",
        scopes: [],
        useCase: "comments",
        userId: "u1",
        pages: [{ id: "page", name: "Muse", accessToken: "page-token" }],
      },
    });
    const messages = await store.create({
      apiKeyId: "owner-key",
      provider: "instagram_messages",
      handle: "@muse · Messages",
      credentials: {
        messagesAccessToken: "ig-msg",
        messagesExpiresAt: NOW - 60_000,
        messagesGrantState: "active",
      },
    });

    const notified: ReconnectCandidate[][] = [];
    const summary = await runConnectionMaintenance({
      connectionsStore: store,
      maintainers: [],
      now: () => NOW,
      notifier: {
        async notify(candidates) {
          notified.push([...candidates]);
          return 1;
        },
      },
    });

    expect((await store.getCredentials(comments.id))?.grantState).toBe("reconnect_required");
    expect((await store.getCredentials(messages.id))?.messagesGrantState).toBe("reconnect_required");
    expect(summary.lanes.facebook_comments?.markedReconnect).toBe(1);
    expect(summary.lanes.instagram_messages?.markedReconnect).toBe(1);
    expect(summary.needsReconnect).toBe(2);
    expect(notified[0]?.map((c) => c.provider).sort()).toEqual([
      "facebook_comments",
      "instagram_messages",
    ]);
    expect(formatMaintenanceSummary(summary)).toContain("needs_reconnect=2 notified=1");
  });

  it("learns a revoked login from the login check without waiting for a failed post", async () => {
    const store = createMemoryConnectionsStore();
    const instagram = await store.create({
      apiKeyId: "owner-key",
      provider: "instagram",
      handle: "musenexus.studio",
      credentials: {
        accessToken: "revoked-token",
        expiresAt: NOW + 30 * DAY,
        publishingGrantState: "active",
      },
    });
    const checkLogin = vi.fn(async () => "rejected" as const);
    const maintainer: ConnectionMaintainer = {
      provider: "instagram",
      renew: async () => ({ maintained: 0, failed: 0, reconnectRequired: 0 }),
      checkLogin,
    };

    const summary = await runConnectionMaintenance({
      connectionsStore: store,
      maintainers: [maintainer],
      now: () => NOW,
    });

    expect(checkLogin).toHaveBeenCalledTimes(1);
    expect((await store.getCredentials(instagram.id))?.[LOGIN_REJECTION_FIELD]).toMatchObject({
      tokenFingerprint: grantTokenFingerprint("revoked-token"),
    });
    expect(summary.lanes.instagram?.rejected).toBe(1);
    expect(summary.lanes.instagram?.statuses.reconnect_required).toBe(1);

    // If the provider later accepts the same login again, the flag clears.
    checkLogin.mockResolvedValue("accepted" as never);
    const recovered = await runConnectionMaintenance({
      connectionsStore: store,
      maintainers: [maintainer],
      now: () => NOW,
    });
    expect((await store.getCredentials(instagram.id))?.[LOGIN_REJECTION_FIELD]).toBeNull();
    expect(recovered.lanes.instagram?.statuses.active).toBe(1);
  });

  it("keeps a lane's other failures from stopping the pass", async () => {
    const store = createMemoryConnectionsStore();
    const summary = await runConnectionMaintenance({
      connectionsStore: store,
      maintainers: [
        {
          provider: "threads",
          renew: async () => {
            throw new Error("boom");
          },
        },
      ],
      now: () => NOW,
    });
    expect(summary.lanes.threads?.failed).toBe(1);
  });
});

describe("startConnectionMaintenance", () => {
  it("never overlaps passes while a provider is stalled and stops future passes", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const stalled = new Promise<void>((resolve) => {
        release = resolve;
      });
      const renew = vi.fn(async () => {
        await stalled;
        return { maintained: 0, failed: 0, reconnectRequired: 0 };
      });
      const stop = startConnectionMaintenance({
        connectionsStore: createMemoryConnectionsStore(),
        maintainers: [{ provider: "threads", renew }],
        intervalMs: 10,
        log: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(renew).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(10);
      expect(renew).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(100);
      expect(renew).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the shutdown signal into a running pass so it stops starting work", async () => {
    vi.useFakeTimers();
    try {
      let stop: () => void = () => undefined;
      const signals: boolean[] = [];
      const second = vi.fn(async () => ({ maintained: 0, failed: 0, reconnectRequired: 0 }));
      stop = startConnectionMaintenance({
        connectionsStore: createMemoryConnectionsStore(),
        maintainers: [
          {
            provider: "instagram_messages",
            async renew(_now, shouldStop) {
              await Promise.resolve();
              stop();
              signals.push(Boolean(shouldStop?.()));
              return { maintained: 0, failed: 0, reconnectRequired: 0 };
            },
          },
          { provider: "threads", renew: second },
        ],
        intervalMs: 1_000,
        log: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toEqual([true]);
      expect(second).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("connection maintainers", () => {
  it("renews an idle Threads token inside its window", async () => {
    const store = createMemoryConnectionsStore();
    const threads = await store.create({
      apiKeyId: "owner-key",
      provider: "threads",
      handle: "musenexus.studio",
      credentials: { accessToken: "old-threads", expiresAt: Date.now() + 3 * DAY },
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toContain("graph.threads.net/refresh_access_token");
      return graphResponse(200, { access_token: "new-threads", expires_in: 60 * 24 * 60 * 60 });
    }) as unknown as typeof fetch;
    const maintainers = createConnectionMaintainers({
      connectionsStore: store,
      instagram: {},
      threads: { connectionsStore: store, fetchImpl },
      meta: {},
      facebookComments: {},
      facebookMessages: {},
      instagramComments: {},
      instagramMessages: {
        operationStore: {} as never,
        apiKeyStore: { list: async () => [], listFingerprints: async () => [] },
      },
    });
    const result = await maintainers
      .find((maintainer) => maintainer.provider === "threads")!
      .renew(Date.now());
    expect(result.maintained).toBe(1);
    expect((await store.getCredentials(threads.id))?.accessToken).toBe("new-threads");
  });

  it("only counts an explicit OAuth refusal as a rejected login", async () => {
    const respond = (status: number, body: unknown) =>
      (async () => graphResponse(status, body)) as unknown as typeof fetch;
    expect(await checkGraphLogin("https://graph.facebook.com/v21.0/me", "t", respond(200, { id: "1" }))).toBe("accepted");
    expect(
      await checkGraphLogin(
        "https://graph.facebook.com/v21.0/me",
        "t",
        respond(400, { error: { code: 190, message: "Error validating access token" } }),
      ),
    ).toBe("rejected");
    expect(
      await checkGraphLogin(
        "https://graph.facebook.com/v21.0/me",
        "t",
        respond(400, { error: { code: 4, message: "Application request limit reached" } }),
      ),
    ).toBe("unknown");
    expect(await checkGraphLogin("https://graph.facebook.com/v21.0/me", "t", respond(503, {}))).toBe("unknown");
    const offline = (async () => {
      throw new Error("fetch failed");
    }) as unknown as typeof fetch;
    expect(await checkGraphLogin("https://graph.facebook.com/v21.0/me", "t", offline)).toBe("unknown");
  });
});

describe("reconnect notices", () => {
  async function setup() {
    const store = createMemoryConnectionsStore();
    const owned = await store.create({
      apiKeyId: "owned-key",
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: { commentsAccessToken: "c", commentsGrantState: "reconnect_required" },
    });
    const ownedTwo = await store.create({
      apiKeyId: "owned-key",
      provider: "facebook_messages",
      handle: "Muse Nexus",
      credentials: { userAccessToken: "m", grantState: "reconnect_required" },
    });
    const orphan = await store.create({
      apiKeyId: "revoked-key",
      provider: "threads",
      handle: "old",
      credentials: { accessToken: "x", expiresAt: NOW - DAY },
    });
    const { mailer, sent } = fakeMailer();
    const notifier = createReconnectNotifier({
      connectionsStore: store,
      apiKeyStore: {
        list: async () => [{ userId: "owner-1" } as never],
        listFingerprints: async (owner) => (owner === "owner-1" ? ["owned-key"] : []),
      },
      resolveUser: async () => ({ email: "owner@example.com", emailConfirmed: true }),
      mailer,
      dashboardUrl: "https://socialfanout.com/dashboard",
      providerName: (id) =>
        ({ instagram_comments: "Instagram Comments", facebook_messages: "Facebook Messenger" })[id] ?? id,
    });
    return { store, owned, ownedTwo, orphan, notifier, sent };
  }

  it("sends one email per owner, skips orphaned keys, and does not repeat", async () => {
    const { store, owned, ownedTwo, orphan, notifier, sent } = await setup();
    const candidates = async (): Promise<ReconnectCandidate[]> =>
      Promise.all(
        [
          [owned, "instagram_comments", "grant_reconnect_required"],
          [ownedTwo, "facebook_messages", "grant_reconnect_required"],
          [orphan, "threads", "token_expired"],
        ].map(async ([row, provider, reason]) => {
          const connection = row as { id: string; apiKeyId: string };
          return {
            connectionId: connection.id,
            apiKeyId: connection.apiKeyId,
            provider: provider as string,
            credentials: (await store.getCredentials(connection.id))!,
            assessment: { status: "reconnect_required", kind: "sliding-window", reason } as never,
          };
        }),
      );

    expect(await notifier.notify(await candidates(), NOW)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("owner@example.com");
    expect(sent[0]?.subject).toBe("Reconnect needed: 2 Social Fanout connections");
    expect(sent[0]?.text).toContain("Instagram Comments (@musenexus.studio · Comments)");
    expect(sent[0]?.text).toContain("Facebook Messenger (Muse Nexus)");
    expect(sent[0]?.text).not.toContain("old");
    expect(sent[0]?.text).toContain("https://socialfanout.com/dashboard");
    expect(sent[0]?.headers).toEqual({ "Auto-Submitted": "auto-generated" });
    expect((await store.getCredentials(owned.id))?.[RECONNECT_NOTICE_FIELD]).toBeTruthy();

    expect(await notifier.notify(await candidates(), NOW)).toBe(0);
    expect(sent).toHaveLength(1);
  });
});

describe("reconnect notice deduplication", () => {
  it("sends one email for one broken login across repeated maintenance passes", async () => {
    const store = createMemoryConnectionsStore();
    await store.create({
      apiKeyId: "owned-key",
      provider: "facebook_comments",
      handle: "Muse Nexus",
      credentials: {
        userAccessToken: "fb-user",
        expiresAt: new Date(NOW - DAY).toISOString(),
        grantState: "active",
        pages: [{ id: "page", name: "Muse", accessToken: "page-token" }],
      },
    });
    const { mailer, sent } = fakeMailer();
    const notifier = createReconnectNotifier({
      connectionsStore: store,
      apiKeyStore: {
        list: async () => [{ userId: "owner-1" } as never],
        listFingerprints: async () => ["owned-key"],
      },
      resolveUser: async () => ({ email: "owner@example.com", emailConfirmed: true }),
      mailer,
      dashboardUrl: "https://socialfanout.com/dashboard",
      providerName: () => "Facebook Comments",
    });
    const pass = () =>
      runConnectionMaintenance({ connectionsStore: store, maintainers: [], notifier, now: () => NOW });

    // Pass 1 sees "expired" and marks reconnect_required; pass 2 sees the
    // stored state. Same broken token, so still one email.
    expect((await pass()).notified).toBe(1);
    expect((await pass()).notified).toBe(0);
    expect(sent).toHaveLength(1);
  });
});

describe("publish feedback", () => {
  function failingThenWorkingProvider(failures: string[]): Provider {
    return {
      descriptor: {
        id: "instagram",
        name: "Instagram",
        kind: "native",
        configured: true,
        capabilities: {
          platforms: ["instagram"],
          supportsPublishText: false,
          supportsMedia: true,
          supportsSchedule: false,
        },
      },
      async listAccounts() {
        return [];
      },
      async publishPost() {
        const failure = failures.shift();
        if (failure) throw new Error(failure);
        return { ok: true, provider: "instagram", providerPostId: "ig_1", status: "published" };
      },
    } as unknown as Provider;
  }

  async function health(app: ReturnType<typeof createApp>, id: string) {
    const response = await request(app)
      .get(`/v1/connections/${id}/health`)
      .set("Authorization", "Bearer test-key")
      .expect(200);
    return response.body.health;
  }

  it("turns a revoked login on publish into reconnect guidance, and clears it on the next success", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "instagram",
      handle: "musenexus.studio",
      credentials: {
        accessToken: "ig-token",
        expiresAt: Date.now() + 30 * DAY,
        publishingGrantState: "active",
      },
    });
    const rejected = vi.fn();
    const provider = withGrantFeedback(
      failingThenWorkingProvider([
        "Instagram media container creation failed (401): Error validating access token: The session has been invalidated because the user changed their password.",
      ]),
      { connectionsStore: store, onLoginRejected: rejected },
    );
    const registry = createProviderRegistry({ providers: [provider] });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    await expect(
      provider.publishPost({
        accountId: connection.id,
        connectionId: connection.id,
        platform: "instagram",
        text: "launch",
      }),
    ).rejects.toThrow(/session has been invalidated/);
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledTimes(1));
    expect(await health(app, connection.id)).toMatchObject({
      status: "unauthorized",
      reason: "provider_rejected_login",
    });

    await provider.publishPost({
      accountId: connection.id,
      connectionId: connection.id,
      platform: "instagram",
      text: "retry",
    });
    await vi.waitFor(async () =>
      expect((await health(app, connection.id)).status).toBe("healthy"),
    );
  });

  it("leaves content and rate-limit failures alone", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: "k",
      provider: "instagram",
      handle: "muse",
      credentials: { accessToken: "ig-token", expiresAt: Date.now() + 30 * DAY },
    });
    const provider = withGrantFeedback(
      failingThenWorkingProvider(["Only photo or video can be accepted as media type."]),
      { connectionsStore: store },
    );
    await expect(
      provider.publishPost({ accountId: connection.id, connectionId: connection.id, platform: "instagram", text: "x" }),
    ).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await store.getCredentials(connection.id))?.[LOGIN_REJECTION_FIELD]).toBeUndefined();
  });
});

describe("refresh-token keepalive", () => {
  function keepalive(
    store: ReturnType<typeof createMemoryConnectionsStore>,
    refresher: LoginRefresher | undefined,
    provider: RefreshKeepaliveLane = "youtube",
  ) {
    return createConnectionMaintainers({
      connectionsStore: store,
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
      loginRefreshers: { [provider]: refresher },
    }).find((maintainer) => maintainer.provider === provider)!;
  }

  const idleYouTube = {
    accessToken: "old-access",
    expiresAt: NOW - 120 * DAY,
    refreshToken: "yt-refresh",
  };

  it("exercises an idle login, saves the provider's patch, and leaves recent ones alone", async () => {
    const store = createMemoryConnectionsStore();
    const idle = await store.create({ apiKeyId: "k", provider: "youtube", handle: "Mark", credentials: idleYouTube });
    const recent = await store.create({
      apiKeyId: "k",
      provider: "youtube",
      handle: "Recent",
      credentials: { ...idleYouTube, refreshToken: "recent-refresh", refreshedAt: NOW - 2 * DAY },
    });
    const refresher = vi.fn(async (_token: string, now: number) => ({
      accessToken: "new-access",
      expiresAt: now + 3_600_000,
      refreshedAt: now,
    }));

    const result = await keepalive(store, refresher).renew(NOW);

    expect(result).toEqual({ maintained: 1, failed: 0, reconnectRequired: 0 });
    expect(refresher).toHaveBeenCalledWith("yt-refresh", NOW);
    expect(await store.getCredentials(idle.id)).toMatchObject({
      accessToken: "new-access",
      refreshToken: "yt-refresh",
      refreshedAt: NOW,
    });
    expect((await store.getCredentials(recent.id))?.accessToken).toBe("old-access");
    // A week later the same login is exercised again.
    await keepalive(store, refresher).renew(NOW + LOGIN_KEEPALIVE_INTERVAL_MS);
    expect(refresher).toHaveBeenCalledTimes(3);
  });

  it("leaves a refresh token past its own expiry alone while the access token still works", async () => {
    const store = createMemoryConnectionsStore();
    const page = await store.create({
      apiKeyId: "k",
      provider: "linkedin-pages",
      handle: "Muse Nexus",
      credentials: {
        accessToken: "still-valid",
        expiresAt: NOW + 30 * DAY,
        refreshToken: "past-its-life",
        refreshTokenExpiresAt: NOW - DAY,
        refreshedAt: NOW - 20 * DAY,
      },
    });
    const refresher = vi.fn(async () => {
      throw new Error("LinkedIn token refresh failed (400): invalid_grant");
    });
    const summary = await runConnectionMaintenance({
      connectionsStore: store,
      maintainers: [keepalive(store, refresher, "linkedin-pages")],
      now: () => NOW,
    });
    expect(refresher).not.toHaveBeenCalled();
    expect((await store.getCredentials(page.id))?.[LOGIN_REJECTION_FIELD]).toBeUndefined();
    expect(summary.needsReconnect).toBe(0);
  });

  it("does nothing for an unconfigured provider app", async () => {
    const store = createMemoryConnectionsStore();
    await store.create({ apiKeyId: "k", provider: "youtube", handle: "Mark", credentials: idleYouTube });
    expect(await keepalive(store, undefined).renew(NOW)).toEqual({ maintained: 0, failed: 0, reconnectRequired: 0 });
  });

  it("reports a refused refresh token to its owner before any post depends on it", async () => {
    const store = createMemoryConnectionsStore();
    const row = await store.create({ apiKeyId: "k", provider: "youtube", handle: "Mark", credentials: idleYouTube });
    const notified: ReconnectCandidate[][] = [];
    const refresher: LoginRefresher = async () => {
      throw new Error("YouTube token refresh failed: 400 (Token has been expired or revoked.)");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const summary = await runConnectionMaintenance({
      connectionsStore: store,
      maintainers: [keepalive(store, refresher)],
      now: () => NOW,
      notifier: {
        async notify(candidates) {
          notified.push([...candidates]);
          return 1;
        },
      },
    });

    expect(warn).toHaveBeenCalledWith(
      `[connection-maintenance] youtube keepalive refused for connection ${row.id}: YouTube token refresh failed: 400 (Token has been expired or revoked.)`,
    );
    warn.mockRestore();
    expect(summary.lanes.youtube?.reconnectRequired).toBe(1);
    expect(summary.needsReconnect).toBe(1);
    expect(notified[0]?.[0]).toMatchObject({
      connectionId: row.id,
      provider: "youtube",
      assessment: { status: "reconnect_required", reason: "provider_rejected_login" },
    });
    // Reported once; the dead refresh token is not retried every pass.
    const again = vi.fn(refresher);
    await keepalive(store, again).renew(NOW + 2 * LOGIN_KEEPALIVE_INTERVAL_MS);
    expect(again).not.toHaveBeenCalled();
  });

  it("treats network and server failures as unknown and retries on a later pass", async () => {
    const store = createMemoryConnectionsStore();
    const row = await store.create({ apiKeyId: "k", provider: "youtube", handle: "Mark", credentials: idleYouTube });
    const refresher = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect((await keepalive(store, refresher).renew(NOW)).failed).toBe(1);
    // The reason is logged so an outage or a misconfigured app is visible.
    expect(warn).toHaveBeenCalledWith(
      `[connection-maintenance] youtube keepalive failed for connection ${row.id}: fetch failed`,
    );
    expect(warn.mock.calls.flat().join(" ")).not.toContain("yt-refresh");
    warn.mockRestore();
    expect((await store.getCredentials(row.id))?.[LOGIN_REJECTION_FIELD]).toBeUndefined();
    // Within the claim window nothing re-runs; on the next six-hourly pass it does.
    await keepalive(store, refresher).renew(NOW + 10 * 60_000);
    expect(refresher).toHaveBeenCalledTimes(1);
    await keepalive(store, refresher).renew(NOW + 6 * 60 * 60_000);
    expect(refresher).toHaveBeenCalledTimes(2);
  });

  it("never blames a login another writer rotated or replaced mid-check", async () => {
    const store = createMemoryConnectionsStore();
    const rotated = await store.create({
      apiKeyId: "k",
      provider: "twitter",
      handle: "rotated",
      credentials: { accessToken: "a1", expiresAt: NOW - 30 * DAY, refreshToken: "r1" },
    });
    // A publish rotated the X refresh token first, so ours is refused.
    const refusedAfterRotation: LoginRefresher = async () => {
      await store.updateCredentials!(rotated.id, { accessToken: "a2", refreshToken: "r2", refreshedAt: NOW });
      throw new Error("Twitter token refresh failed: 400 (Value passed for the token was invalid.)");
    };
    const result = await keepalive(store, refusedAfterRotation, "twitter").renew(NOW);
    expect(result.reconnectRequired).toBe(0);
    expect((await store.getCredentials(rotated.id))?.[LOGIN_REJECTION_FIELD]).toBeUndefined();

    const reconnected = await store.create({
      apiKeyId: "k",
      provider: "twitter",
      handle: "reconnected",
      credentials: { accessToken: "b1", expiresAt: NOW - 30 * DAY, refreshToken: "s1" },
    });
    // The owner reconnected while our refresh was in flight: theirs wins.
    const staleSuccess: LoginRefresher = async () => {
      await store.updateCredentials!(reconnected.id, { accessToken: "fresh", refreshToken: "fresh-refresh" });
      return { accessToken: "from-old-grant", refreshToken: "old-chain", refreshedAt: NOW };
    };
    expect((await keepalive(store, staleSuccess, "twitter").renew(NOW)).failed).toBe(1);
    expect(await store.getCredentials(reconnected.id)).toMatchObject({
      accessToken: "fresh",
      refreshToken: "fresh-refresh",
    });
  });

  it("exercises a login once when two instances run at the same time", async () => {
    const store = createMemoryConnectionsStore();
    await store.create({ apiKeyId: "k", provider: "youtube", handle: "Mark", credentials: idleYouTube });
    const refresher = vi.fn(async (_token: string, now: number) => ({ accessToken: "n", refreshedAt: now }));
    await Promise.all([
      keepalive(store, refresher).renew(NOW),
      keepalive(store, refresher).renew(NOW),
    ]);
    expect(refresher).toHaveBeenCalledTimes(1);
  });
});

describe("early reconnect warning", () => {
  it("emails once a week before a LinkedIn login ends, then again when it does", async () => {
    const store = createMemoryConnectionsStore();
    await store.create({
      apiKeyId: "owned-key",
      provider: "linkedin",
      handle: "Sample Person",
      credentials: { accessToken: "member", expiresAt: NOW + 3 * DAY },
    });
    const { mailer, sent } = fakeMailer();
    const notifier = createReconnectNotifier({
      connectionsStore: store,
      apiKeyStore: {
        list: async () => [{ userId: "owner-1" } as never],
        listFingerprints: async () => ["owned-key"],
      },
      resolveUser: async () => ({ email: "owner@example.com", emailConfirmed: true }),
      mailer,
      dashboardUrl: "https://socialfanout.com/dashboard",
      providerName: () => "LinkedIn",
    });
    const pass = (now: number) =>
      runConnectionMaintenance({ connectionsStore: store, maintainers: [], notifier, now: () => now });

    const first = await pass(NOW);
    expect(first).toMatchObject({ needsReconnect: 0, reconnectSoon: 1, notified: 1 });
    expect(sent[0]?.subject).toBe("Reconnect soon: LinkedIn (Sample Person) on Social Fanout");
    expect(sent[0]?.text).toContain("expires on November 1, 2026 (UTC)");
    expect(sent[0]?.text).toContain("Everything still works today");
    expect(sent[0]?.headers).toEqual({ "Auto-Submitted": "auto-generated" });
    expect(formatMaintenanceSummary(first)).toContain("linkedin reconnect_soon=1");

    expect((await pass(NOW + DAY)).notified).toBe(0);

    const expired = await pass(NOW + 4 * DAY);
    expect(expired).toMatchObject({ needsReconnect: 1, notified: 1 });
    expect(sent[1]?.subject).toBe("Reconnect needed: LinkedIn (Sample Person) on Social Fanout");
    expect(sent).toHaveLength(2);
  });
});
