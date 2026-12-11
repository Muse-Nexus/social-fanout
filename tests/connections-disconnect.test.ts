import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import {
  createMemoryInstagramCommentModerationStore,
  fingerprintInstagramCommentModerationRequest,
  fingerprintInstagramCommentModerationTarget,
  InstagramCommentConnectionDeletingError,
} from "../src/lib/instagram-comment-moderation-store.js";
import {
  createMemoryInstagramMessagesOperationStore,
  fingerprintInstagramMessagesValue,
} from "../src/lib/instagram-messages-operation-store.js";
import { createMemoryInstagramMessagesSendStore } from "../src/lib/instagram-messages-send-store.js";
import {
  createInstagramProvider,
  createInstagramCommentsProvider,
  createInstagramMessagesProvider,
  createProviderRegistry,
  createRegistryAdapter,
} from "../src/providers/index.js";
import { INSTAGRAM_COMMENTS_OAUTH_SCOPES } from "../src/providers/instagram.js";
import { INSTAGRAM_MESSAGES_OAUTH_SCOPES } from "../src/providers/instagram-messages.js";

const KEY = "disconnect-owner-key";
const OWNER = fingerprintApiKey(KEY);

function registry() {
  return createProviderRegistry({
    providers: [
      createInstagramProvider(),
      createInstagramCommentsProvider(),
      createInstagramMessagesProvider(),
    ],
  });
}

describe("DELETE /v1/connections/:id engagement purge", () => {
  function activeCommentsCredentials(token: string) {
    return {
      accessToken: token,
      commentsAccessToken: token,
      commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      userId: "app-user",
      appScopedUserId: "app-user",
      instagramUserId: "ig-professional",
      scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
      useCase: "comments",
    };
  }

  function activeMessagesCredentials(token: string) {
    return {
      messagesAccessToken: token,
      messagesExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      userId: "messages-app-user",
      appScopedUserId: "messages-app-user",
      instagramUserId: "ig-professional",
      messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES],
      messagesGrantedViaOAuth: true,
      messagesGrantState: "active",
      useCase: "messages",
    };
  }

  it("purges linked and legacy account-only comments before removing credentials", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        accessToken: "protected-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig-professional",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    await engagementStore.ingest({
      connectionId: connection.id,
      apiKeyFingerprint: OWNER,
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "linked-comment",
      pageId: "ig-professional",
      text: "linked",
      raw: {},
    });
    await engagementStore.ingest({
      apiKeyFingerprint: OWNER,
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "legacy-account-only",
      pageId: "ig-professional",
      text: "legacy",
      raw: {},
    });
    await engagementStore.ingest({
      connectionId: "other-connection",
      apiKeyFingerprint: "other-owner",
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "other-comment",
      pageId: "other-account",
      text: "retain",
      raw: {},
    });
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
    });

    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);

    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
    expect(await engagementStore.list(OWNER)).toEqual([]);
    expect(await engagementStore.list("other-owner")).toEqual([
      expect.objectContaining({ externalId: "other-comment" }),
    ]);
  });

  it("keeps the connection when the engagement purge fails", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: {
        accessToken: "protected-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig-professional",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    engagementStore.deleteByConnectionIds = async () => {
      throw new Error("database unavailable");
    };
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(503);
    expect(response.body.error.code).toBe("connection_finalize_failed");
    expect(await connectionsStore.getCredentials(connection.id)).toBeDefined();
  });

  it("retains the fence after a post-ledger finalization failure and safely resumes", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: {
        userId: "app-user",
        instagramUserId: "ig-professional",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      connectionId: connection.id,
      apiKeyFingerprint: OWNER,
      provider: "instagram_comments",
      platform: "instagram",
      eventType: "comment",
      externalId: "post-purge-failure-comment",
      raw: {},
    });
    const moderationStore = createMemoryInstagramCommentModerationStore();
    const targetFingerprint = fingerprintInstagramCommentModerationTarget(
      "post-purge-failure-comment",
    );
    const requestFingerprint = fingerprintInstagramCommentModerationRequest([
      "reply_create",
      event!.id,
      targetFingerprint,
      "first reply",
    ]);
    const action = await moderationStore.claim({
      apiKeyFingerprint: OWNER,
      connectionId: connection.id,
      engagementEventId: event!.id,
      operation: "reply_create",
      targetFingerprint,
      idempotencyKey: "completed-before-disconnect",
      requestFingerprint,
    });
    await moderationStore.finish({
      actionId: action.action.id,
      apiKeyFingerprint: OWNER,
      status: "confirmed",
    });

    const deleteConnection = connectionsStore.delete.bind(connectionsStore);
    let failAfterLedgerPurge = true;
    connectionsStore.delete = async (id, apiKeyId) => {
      if (failAfterLedgerPurge) {
        failAfterLedgerPurge = false;
        return false;
      }
      return deleteConnection(id, apiKeyId);
    };
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
      instagramCommentModerationStore: moderationStore,
    });

    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(503);
    expect(await connectionsStore.getCredentials(connection.id)).toBeDefined();
    await expect(
      moderationStore.claim({
        apiKeyFingerprint: OWNER,
        connectionId: connection.id,
        engagementEventId: event!.id,
        operation: "reply_create",
        targetFingerprint,
        idempotencyKey: "replay-after-failed-delete",
        requestFingerprint,
      }),
    ).rejects.toBeInstanceOf(InstagramCommentConnectionDeletingError);

    const rotatedKey = "disconnect-owner-key-rotated";
    const rotatedOwner = fingerprintApiKey(rotatedKey);
    await expect(
      connectionsStore.claim(connection.id, rotatedOwner, [OWNER]),
    ).resolves.toMatchObject({ id: connection.id });
    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(404);
    const rotatedApp = createApp({
      apiKeys: [rotatedKey],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
      instagramCommentModerationStore: moderationStore,
    });
    await request(rotatedApp)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", rotatedKey)
      .expect(200);
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
  });

  it("does no provider or purge work when ownership changes before the gate", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: activeCommentsCredentials("comments-token"),
    });
    const rotatedOwner = fingerprintApiKey("rotated-before-gate");
    const runScoped =
      connectionsStore.runIfCurrentInstagramCommentDeletionScope!.bind(
        connectionsStore,
      );
    connectionsStore.runIfCurrentInstagramCommentDeletionScope = async (
      input,
      effect,
    ) => {
      await connectionsStore.claim(connection.id, rotatedOwner, [OWNER]);
      return runScoped(input, effect);
    };
    const moderationStore = createMemoryInstagramCommentModerationStore();
    const gateClaim = vi.spyOn(
      moderationStore,
      "claimConnectionDeletion",
    );
    const engagementStore = createMemoryEngagementStore();
    const purge = vi.spyOn(engagementStore, "deleteByConnectionIds");
    const providerFetch = vi.fn(async () => Response.json({ success: true })) as
      unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
      instagramCommentModerationStore: moderationStore,
      instagramCommentsOAuth: { fetchImpl: providerFetch },
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(409);
    expect(response.body.error.code).toBe("connection_ownership_changed");
    expect(gateClaim).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(providerFetch).not.toHaveBeenCalled();
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeDefined();
  });

  it("fences a rehome after scoped deletion begins until deletion completes", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: activeCommentsCredentials("comments-token"),
    });
    let releaseProvider!: () => void;
    const providerReleased = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    let providerEntered!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      providerEntered = resolve;
    });
    const providerFetch = vi.fn(async () => {
      providerEntered();
      await providerReleased;
      return Response.json({ success: true });
    }) as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramCommentModerationStore:
        createMemoryInstagramCommentModerationStore(),
      instagramCommentsOAuth: { fetchImpl: providerFetch },
    });

    const deletion = request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .then((response) => response);
    await providerStarted;
    const rotatedOwner = fingerprintApiKey("rotated-after-gate");
    await expect(
      connectionsStore.claim(connection.id, rotatedOwner, [OWNER]),
    ).resolves.toBeUndefined();
    releaseProvider();
    expect((await deletion).status).toBe(200);
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["false", "storage_error"] as const)(
    "fails closed before provider unsubscribe when deletion renewal returns %s",
    async (failureMode) => {
      const connectionsStore = createMemoryConnectionsStore();
      const connection = await connectionsStore.create({
        apiKeyId: OWNER,
        provider: "instagram_comments",
        handle: "comments",
        credentials: activeCommentsCredentials("comments-token"),
      });
      const moderationStore = createMemoryInstagramCommentModerationStore();
      const renewal = vi.spyOn(
        moderationStore,
        "renewConnectionDeletion",
      );
      if (failureMode === "false") renewal.mockResolvedValue(false);
      else renewal.mockRejectedValue(new Error("deletion gate unavailable"));
      const finalizer = vi.spyOn(
        moderationStore,
        "finalizeConnectionDeletion",
      );
      const engagementStore = createMemoryEngagementStore();
      const purge = vi.spyOn(engagementStore, "deleteByConnectionIds");
      const providerFetch = vi.fn(async () =>
        Response.json({ success: true }),
      ) as unknown as typeof fetch;
      const providers = registry();
      const app = createApp({
        apiKeys: [KEY],
        adapter: createRegistryAdapter(providers),
        providerRegistry: providers,
        connectionsStore,
        engagementStore,
        instagramCommentModerationStore: moderationStore,
        instagramCommentsOAuth: { fetchImpl: providerFetch },
      });

      const response = await request(app)
        .delete(`/v1/connections/${connection.id}`)
        .set("x-api-key", KEY)
        .expect(503);
      expect(response.body.error.code).toBe("connection_finalize_failed");
      expect(renewal).toHaveBeenCalledTimes(1);
      expect(providerFetch).not.toHaveBeenCalled();
      expect(purge).not.toHaveBeenCalled();
      expect(finalizer).not.toHaveBeenCalled();
      expect(
        await connectionsStore.getCredentials(connection.id),
      ).toBeDefined();
    },
  );

  it.each(["false", "storage_error"] as const)(
    "fails closed before unmatched engagement purge when deletion renewal returns %s",
    async (failureMode) => {
      const connectionsStore = createMemoryConnectionsStore();
      const connection = await connectionsStore.create({
        apiKeyId: OWNER,
        provider: "instagram_comments",
        handle: "comments",
        credentials: activeCommentsCredentials("comments-token"),
      });
      const moderationStore = createMemoryInstagramCommentModerationStore();
      const renewal = vi
        .spyOn(moderationStore, "renewConnectionDeletion")
        .mockResolvedValueOnce(true);
      if (failureMode === "false") renewal.mockResolvedValueOnce(false);
      else
        renewal.mockRejectedValueOnce(
          new Error("deletion gate unavailable"),
        );
      const finalizer = vi.spyOn(
        moderationStore,
        "finalizeConnectionDeletion",
      );
      const engagementStore = createMemoryEngagementStore();
      const purge = vi.spyOn(engagementStore, "deleteByConnectionIds");
      const providerFetch = vi.fn(async () =>
        Response.json({ success: true }),
      ) as unknown as typeof fetch;
      const providers = registry();
      const app = createApp({
        apiKeys: [KEY],
        adapter: createRegistryAdapter(providers),
        providerRegistry: providers,
        connectionsStore,
        engagementStore,
        instagramCommentModerationStore: moderationStore,
        instagramCommentsOAuth: { fetchImpl: providerFetch },
      });

      const response = await request(app)
        .delete(`/v1/connections/${connection.id}`)
        .set("x-api-key", KEY)
        .expect(503);
      expect(response.body.error.code).toBe("connection_finalize_failed");
      expect(renewal).toHaveBeenCalledTimes(2);
      expect(providerFetch).toHaveBeenCalledTimes(1);
      expect(purge).not.toHaveBeenCalled();
      expect(finalizer).not.toHaveBeenCalled();
      expect(
        await connectionsStore.getCredentials(connection.id),
      ).toBeDefined();
    },
  );

  it("fails closed when a configured engagement store cannot purge", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: {
        accessToken: "protected-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig-professional",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    delete engagementStore.deleteByConnectionIds;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(503);
    expect(response.body.error.code).toBe("engagement_purge_unavailable");
    expect(await connectionsStore.getCredentials(connection.id)).toBeDefined();
  });

  it("returns retry guidance without deleting an unresolved moderation receipt", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: { userId: "app-user", instagramUserId: "ig-professional" },
    });
    const moderationStore = createMemoryInstagramCommentModerationStore();
    const targetFingerprint = fingerprintInstagramCommentModerationTarget(
      "unknown-comment",
    );
    const requestFingerprint = fingerprintInstagramCommentModerationRequest([
      "reply_create",
      "unknown-event",
      targetFingerprint,
      "maybe sent",
    ]);
    const action = await moderationStore.claim({
      apiKeyFingerprint: OWNER,
      connectionId: connection.id,
      engagementEventId: "unknown-event",
      operation: "reply_create",
      targetFingerprint,
      idempotencyKey: "unknown-action",
      requestFingerprint,
    });
    await moderationStore.finish({
      actionId: action.action.id,
      apiKeyFingerprint: OWNER,
      status: "outcome_unknown",
    });
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramCommentModerationStore: moderationStore,
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(409);
    expect(response.body.error.code).toBe("connection_moderation_locked");
    expect(response.body.error.message).toMatch(/reconcile.*retry/i);
    expect(await connectionsStore.getCredentials(connection.id)).toBeDefined();
  });

  it("unsubscribes the standalone Instagram app before hard deletion", async () => {
    const token = "comments-token-secret";
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: activeCommentsCredentials(token),
    });
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true }),
    ) as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramCommentsOAuth: { apiVersion: "v25.0", fetchImpl },
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);

    expect(response.body).toEqual({ ok: true, providerUnsubscribed: true });
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (
      fetchImpl as unknown as {
        mock: { calls: [string, RequestInit][] };
      }
    ).mock.calls[0];
    expect(url).toBe(
      "https://graph.instagram.com/v25.0/ig-professional/subscribed_apps",
    );
    expect(url).not.toContain(token);
    expect(init).toMatchObject({
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
  });

  it("keeps Instagram webhooks on while another key still holds the account", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: activeCommentsCredentials("this-key-token"),
    });
    const other = await connectionsStore.create({
      apiKeyId: "another-key",
      provider: "instagram_comments",
      handle: "comments",
      credentials: activeCommentsCredentials("other-key-token"),
    });
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true }),
    ) as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramCommentsOAuth: { apiVersion: "v25.0", fetchImpl },
    });

    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);

    expect(await connectionsStore.getCredentials(connection.id)).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await connectionsStore.getCredentials(other.id)).toMatchObject({
      commentsAccessToken: "other-key-token",
    });
  });

  it("restores the subscription when another key connects the account mid-disconnect", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: activeCommentsCredentials("leaving-key-token"),
    });
    const calls: Array<{ method: string; token: string }> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const token = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      calls.push({ method, token });
      if (method === "DELETE") {
        // Another key saves its grant while our unsubscribe is in flight.
        await connectionsStore.create({
          apiKeyId: "joining-key",
          provider: "instagram_comments",
          handle: "comments",
          credentials: activeCommentsCredentials("joining-key-token"),
        });
      }
      return Response.json({ success: true });
    }) as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramCommentsOAuth: { apiVersion: "v25.0", fetchImpl },
    });

    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);

    expect(calls.map((call) => call.method)).toEqual(["DELETE", "POST"]);
    expect(calls[1]!.token).toContain("joining-key-token");
  });

  it("still hard-deletes locally when Instagram cannot confirm unsubscribe", async () => {
    const token = "comments-token-never-reflect";
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "comments",
      credentials: activeCommentsCredentials(token),
    });
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramCommentsOAuth: {
        fetchImpl: (async () =>
          Response.json(
            { error: { message: `provider exposed ${token}` } },
            { status: 503 },
          )) as typeof fetch,
      },
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);

    expect(response.body.providerUnsubscribed).toBe(false);
    expect(response.body.warning).toMatch(/revoke Social Fanout/i);
    expect(JSON.stringify(response.body)).not.toContain(token);
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
  });

  it("unsubscribes the isolated Messages app with only its dedicated credential", async () => {
    const token = "messages-token-secret";
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        ...activeMessagesCredentials(token),
        accessToken: "publishing-token-must-not-be-used",
        commentsAccessToken: "comments-token-must-not-be-used",
      },
    });
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true }),
    ) as unknown as typeof fetch;
    const providers = registry();
    const engagementStore = createMemoryEngagementStore();
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const sendStore = createMemoryInstagramMessagesSendStore({
      engagementStore,
      connectionsStore,
      operationStore,
    });
    const purgeSendLedger = vi.spyOn(sendStore, "deleteByConnectionIds");
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
      instagramMessagesOperationStore: operationStore,
      instagramMessagesSendStore: sendStore,
      instagramMessagesOAuth: { apiVersion: "v25.0", fetchImpl },
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);

    expect(response.body).toEqual({ ok: true, providerUnsubscribed: true });
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
    expect(purgeSendLedger).toHaveBeenCalledWith([connection.id]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (
      fetchImpl as unknown as {
        mock: { calls: [string, RequestInit][] };
      }
    ).mock.calls[0];
    expect(url).toBe(
      "https://graph.instagram.com/v25.0/ig-professional/subscribed_apps",
    );
    expect(init).toMatchObject({
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
  });

  it(
    "purges Messages locally when every dedicated credential is definitively invalid",
    async () => {
      const connectionsStore = createMemoryConnectionsStore();
      const connection = await connectionsStore.create({
        apiKeyId: OWNER,
        provider: "instagram_messages",
        handle: "messages",
        credentials: {
          ...activeMessagesCredentials("invalid-current-token"),
          messagesPreviousAccessToken: "invalid-previous-token",
        },
      });
      const fetchImpl = vi.fn(async () =>
        Response.json(
          {
            error: {
              message: "Invalid OAuth access token.",
              type: "OAuthException",
              code: 190,
            },
          },
          { status: 400 },
        ),
      ) as unknown as typeof fetch;
      const providers = registry();
      const app = createApp({
        apiKeys: [KEY],
        adapter: createRegistryAdapter(providers),
        providerRegistry: providers,
        connectionsStore,
        engagementStore: createMemoryEngagementStore(),
        instagramMessagesOAuth: { fetchImpl },
      });

      const response = await request(app)
        .delete(`/v1/connections/${connection.id}`)
        .set("x-api-key", KEY)
        .expect(200);

      expect(response.body).toEqual({
        ok: true,
        providerUnsubscribed: false,
        providerCredentialInvalid: true,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(
        await connectionsStore.getCredentials(connection.id),
      ).toBeUndefined();
    },
  );

  it(
    "retains Messages when invalid and ambiguous credential outcomes are mixed",
    async () => {
      const connectionsStore = createMemoryConnectionsStore();
      const connection = await connectionsStore.create({
        apiKeyId: OWNER,
        provider: "instagram_messages",
        handle: "messages",
        credentials: {
          ...activeMessagesCredentials("invalid-current-token"),
          messagesPreviousAccessToken: "ambiguous-previous-token",
        },
      });
      const fetchImpl = vi.fn(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const authorization = String(
            (init?.headers as Record<string, string> | undefined)
              ?.Authorization ?? "",
          );
          if (authorization.endsWith("invalid-current-token")) {
            return Response.json(
              { error: { type: "OAuthException", code: "190" } },
              { status: 400 },
            );
          }
          return Response.json({ error: { code: 2 } }, { status: 503 });
        },
      ) as unknown as typeof fetch;
      const providers = registry();
      const app = createApp({
        apiKeys: [KEY],
        adapter: createRegistryAdapter(providers),
        providerRegistry: providers,
        connectionsStore,
        engagementStore: createMemoryEngagementStore(),
        instagramMessagesOAuth: { fetchImpl },
      });

      const response = await request(app)
        .delete(`/v1/connections/${connection.id}`)
        .set("x-api-key", KEY)
        .expect(503);

      expect(response.body.error.code).toBe("connection_finalize_failed");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(
        await connectionsStore.getCredentials(connection.id),
      ).toBeTruthy();
    },
  );

  it("blocks manual Messages disconnect before effects during activation", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_messages",
      handle: "messages",
      credentials: activeMessagesCredentials("prior-messages-token"),
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const activation = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(activation.kind).toBe("claimed");
    if (activation.kind !== "claimed") {
      throw new Error("activation was not claimed");
    }
    await operationStore.beginSubscriptionAttempt({
      reservation: activation.reservation,
      expectedApiKeyFingerprint: OWNER,
      stateFingerprint: fingerprintInstagramMessagesValue("oauth-state"),
      tokenFingerprint: fingerprintInstagramMessagesValue("candidate-token"),
      preparedCredentials: {
        ...activeMessagesCredentials("prior-messages-token"),
        messagesPendingAccessToken: "candidate-token",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    await engagementStore.ingest({
      connectionId: connection.id,
      apiKeyFingerprint: OWNER,
      provider: "instagram_messages",
      platform: "instagram",
      eventType: "message",
      externalId: "message-in-flight",
      raw: {},
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
      instagramMessagesOperationStore: operationStore,
      instagramMessagesOAuth: { fetchImpl },
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(409);

    expect(response.body.error.code).toBe("connection_messages_locked");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await connectionsStore.getCredentials(connection.id)).toBeTruthy();
    expect(
      (await engagementStore.list(OWNER)).map((event) => event.externalId),
    ).toEqual(["message-in-flight"]);
  });

  it("deletes an outcome-unknown Messages grant only after a fenced unsubscribe", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_messages",
      handle: "messages",
      credentials: activeMessagesCredentials("prior-messages-token"),
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const activation = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(activation.kind).toBe("claimed");
    if (activation.kind !== "claimed") {
      throw new Error("activation was not claimed");
    }
    const stateFingerprint = fingerprintInstagramMessagesValue("oauth-state");
    const tokenFingerprint =
      fingerprintInstagramMessagesValue("candidate-token");
    await operationStore.beginSubscriptionAttempt({
      reservation: activation.reservation,
      expectedApiKeyFingerprint: OWNER,
      stateFingerprint,
      tokenFingerprint,
      preparedCredentials: {
        ...activeMessagesCredentials("prior-messages-token"),
        messagesPendingAccessToken: "candidate-token",
      },
    });
    await operationStore.finalizeActivation({
      reservation: activation.reservation,
      expectedApiKeyFingerprint: OWNER,
      stateFingerprint,
      tokenFingerprint,
      status: "outcome_unknown",
      credentials: {
        ...activeMessagesCredentials("candidate-token"),
        messagesGrantedViaOAuth: false,
        messagesGrantState: "reconnect_required",
        messagesPreviousAccessToken: "prior-messages-token",
      },
    });
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      messagesAccessToken: "candidate-token",
      messagesPreviousAccessToken: "prior-messages-token",
      messagesGrantState: "reconnect_required",
    });
    await expect(
      operationStore.claim({
        connectionId: connection.id,
        operation: "activation",
        expectedApiKeyFingerprint: OWNER,
      }),
    ).resolves.toMatchObject({
      kind: "blocked",
      blockingReason: "subscription_outcome_unknown",
    });

    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true }),
    ) as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramMessagesOperationStore: operationStore,
      instagramMessagesOAuth: { apiVersion: "v25.0", fetchImpl },
    });

    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(String(url)).toBe(
      "https://graph.instagram.com/v25.0/ig-professional/subscribed_apps",
    );
    expect(init).toMatchObject({
      method: "DELETE",
      headers: { Authorization: "Bearer candidate-token" },
    });
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
  });

  it("does not repeat a confirmed Messages unsubscribe after local-finalize recovery", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_messages",
      handle: "messages",
      credentials: activeMessagesCredentials("messages-token"),
    });
    const engagementStore = createMemoryEngagementStore();
    const deleteEvents = engagementStore.deleteByConnectionIds!.bind(
      engagementStore,
    );
    let failLocalFinalize = true;
    engagementStore.deleteByConnectionIds = vi.fn(
      async (
        connectionIds: readonly string[],
        platformAccountIds?: readonly string[],
        providers?: readonly string[],
      ) => {
        if (failLocalFinalize) {
          failLocalFinalize = false;
          throw new Error("local purge unavailable");
        }
        return deleteEvents(connectionIds, platformAccountIds, providers);
      },
    );
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true }),
    ) as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore,
      instagramMessagesOAuth: { fetchImpl },
    });

    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(503);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await connectionsStore.getCredentials(connection.id)).toBeTruthy();

    await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).toBeUndefined();
  });

  it("fails closed without deleting when Messages has no dedicated unsubscribe credential", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-app-user",
        instagramUserId: "ig-professional",
        accessToken: "publishing-token-must-not-be-used",
        commentsAccessToken: "comments-token-must-not-be-used",
        messagesGrantState: "active",
      },
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramMessagesOAuth: { fetchImpl },
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(503);

    expect(response.body.error.code).toBe("connection_finalize_failed");
    expect(JSON.stringify(response.body)).not.toContain(
      "publishing-token-must-not-be-used",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await connectionsStore.getCredentials(connection.id)).toBeTruthy();
  });

  it("does not call the unsubscribe edge for a publishing-only grant", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram",
      handle: "publishing",
      credentials: {
        accessToken: "publish-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig-professional",
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish",
        ],
        useCase: "publishing",
      },
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const moderationStore = createMemoryInstagramCommentModerationStore();
    const claimDeletion = vi.spyOn(
      moderationStore,
      "claimConnectionDeletion",
    );
    const providers = registry();
    const app = createApp({
      apiKeys: [KEY],
      adapter: createRegistryAdapter(providers),
      providerRegistry: providers,
      connectionsStore,
      engagementStore: createMemoryEngagementStore(),
      instagramCommentModerationStore: moderationStore,
      instagramOAuth: { fetchImpl },
    });

    const response = await request(app)
      .delete(`/v1/connections/${connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);
    expect(response.body).toEqual({ ok: true });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(claimDeletion).not.toHaveBeenCalled();
  });
});
