import { createHmac } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import {
  createMemoryInstagramCommentModerationStore,
  fingerprintInstagramCommentModerationRequest,
  fingerprintInstagramCommentModerationTarget,
} from "../src/lib/instagram-comment-moderation-store.js";
import {
  createMemoryInstagramMessagesOperationStore,
  fingerprintInstagramMessagesValue,
} from "../src/lib/instagram-messages-operation-store.js";
import {
  createMemoryInstagramMessagesSendStore,
  fingerprintInstagramMessagesSendRequest,
  fingerprintInstagramMessagesSendValue,
} from "../src/lib/instagram-messages-send-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createTestAdapter } from "./helpers.js";

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function signRequest(payload: Record<string, unknown>, secret: string): string {
  const encodedPayload = base64Url(JSON.stringify(payload));
  const signature = createHmac("sha256", secret)
    .update(encodedPayload)
    .digest();
  return `${base64Url(signature)}.${encodedPayload}`;
}

describe("Meta data-deletion callback", () => {
  it("verifies the signed_request, deletes the user's connections, and returns the confirmation contract", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const runtimeStore = createMemoryRuntimeStore();
    const engagementStore = createMemoryEngagementStore();
    const threadsConnection = await connectionsStore.create({
      apiKeyId: "fp_1",
      provider: "threads",
      handle: "@musenexus.studio",
      credentials: { userId: "meta_user_42", accessToken: "tok" },
    });
    const metaConnection = await connectionsStore.create({
      apiKeyId: "fp_1",
      provider: "meta",
      handle: "Mark",
      credentials: {
        userId: "meta_user_42",
        accessToken: "tok2",
        defaultPageId: "page_target_123",
        igAccountId: "ig_account_456",
        pages: [
          {
            id: "page_target_123",
            instagramBusinessAccount: { id: "ig_account_456" },
          },
        ],
      },
    });
    const blueskyConnection = await connectionsStore.create({
      apiKeyId: "fp_1",
      provider: "bluesky",
      handle: "team@musenexus.studio",
      credentials: { userId: "meta_user_42" },
    });

    for (const [connection, platform, text] of [
      [threadsConnection, "threads", "Threads copy"],
      [metaConnection, "instagram", "Instagram copy"],
      [blueskyConnection, "bluesky", "Unrelated copy"],
    ] as const) {
      const job = await runtimeStore.createPendingPublish({
        accountId: connection.id,
        connectionId: connection.id,
        platform,
        text,
        mediaUrls: [`https://example.com/${platform}.jpg`],
      });
      await runtimeStore.markPublishSucceeded(job.id, {
        ok: true,
        provider: connection.provider,
        providerPostId: `${platform}_post`,
        status: "published",
      });
    }
    const pageTargetJob = await runtimeStore.createPendingPublish({
      accountId: "page_target_123",
      connectionId: metaConnection.id,
      pageId: "page_target_123",
      platform: "facebook",
      text: "Page-targeted Meta copy",
      mediaUrls: ["https://example.com/page-target.jpg"],
    });
    await runtimeStore.markPublishSucceeded(pageTargetJob.id, {
      ok: true,
      provider: "meta",
      providerPostId: "facebook_page_post",
      status: "published",
    });
    const legacyPageJob = await runtimeStore.createPendingPublish({
      accountId: "page_target_123",
      pageId: "page_target_123",
      platform: "facebook",
      text: "Legacy Page copy without connection id",
      mediaUrls: ["https://example.com/legacy-page.jpg"],
    });
    await runtimeStore.markPublishSucceeded(legacyPageJob.id, {
      ok: true,
      provider: "meta",
      providerPostId: "facebook_legacy_page_post",
      status: "published",
    });
    const coincidentalNonMetaJob = await runtimeStore.createPendingPublish({
      accountId: "page_target_123",
      platform: "bluesky",
      text: "Non-Meta copy with coincidental account id",
      mediaUrls: [],
    });
    await runtimeStore.markPublishSucceeded(coincidentalNonMetaJob.id, {
      ok: true,
      provider: "bluesky",
      providerPostId: "bluesky_coincidental_account",
      status: "published",
    });

    await engagementStore.ingest({
      connectionId: metaConnection.id,
      apiKeyFingerprint: "fp_1",
      provider: "meta",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_comment_1",
      text: "delete this comment",
      raw: { id: "ig_comment_1", from: { id: "author_1" } },
    });
    await engagementStore.ingest({
      connectionId: blueskyConnection.id,
      apiKeyFingerprint: "fp_1",
      provider: "bluesky",
      platform: "bluesky",
      eventType: "mention",
      externalId: "bluesky_mention_1",
      text: "keep this mention",
      raw: { id: "bluesky_mention_1" },
    });
    await engagementStore.ingest({
      provider: "meta",
      platform: "instagram",
      eventType: "comment",
      externalId: "unmatched_ig_comment",
      pageId: "ig_account_456",
      text: "delete this unmatched comment",
      raw: { id: "unmatched_ig_comment" },
    });

    const commentsModerationStore =
      createMemoryInstagramCommentModerationStore();
    const commentsGateClaim = vi.spyOn(
      commentsModerationStore,
      "claimConnectionDeletion",
    );
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      engagementStore,
      instagramCommentModerationStore: commentsModerationStore,
      metaOAuth: { appSecret: "meta-secret" },
      metaDataDeletionSecrets: { threads: "threads-secret" },
    });

    const response = await request(app)
      .post("/v1/meta/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest({ user_id: "meta_user_42" }, "meta-secret"),
      })
      .expect(200);

    expect(response.body.confirmation_code).toMatch(/^[a-f0-9]{16}$/);
    expect(response.body.url).toContain("/v1/meta/data-deletion/status?code=");
    expect(commentsGateClaim).not.toHaveBeenCalled();

    // The Meta app secret deletes only Meta/Facebook rows. The same app-scoped
    // id string in Threads or an unrelated provider is a different namespace.
    const remaining = await connectionsStore.list("fp_1");
    expect(remaining.map((c) => c.provider).sort()).toEqual([
      "bluesky",
      "threads",
    ]);
    expect((await runtimeStore.listJobs()).map((job) => job.text)).toEqual(
      expect.arrayContaining([
        "Threads copy",
        "Non-Meta copy with coincidental account id",
        "Unrelated copy",
      ]),
    );
    expect(await runtimeStore.listJobs()).toHaveLength(3);
    expect((await runtimeStore.listPosts()).map((post) => post.text)).toEqual(
      expect.arrayContaining([
        "Threads copy",
        "Non-Meta copy with coincidental account id",
        "Unrelated copy",
      ]),
    );
    expect(await runtimeStore.listPosts()).toHaveLength(3);
    expect(
      (await engagementStore.list("fp_1")).map((event) => event.text),
    ).toEqual(["keep this mention"]);

    // The in-memory dedupe key is part of the stored engagement reference and
    // must be removed too, so no hidden marker survives the privacy purge.
    await expect(
      engagementStore.ingest({
        connectionId: metaConnection.id,
        apiKeyFingerprint: "fp_1",
        provider: "meta",
        platform: "instagram",
        eventType: "comment",
        externalId: "ig_comment_1",
        raw: {},
      }),
    ).resolves.toBeDefined();
    await expect(
      engagementStore.ingest({
        provider: "meta",
        platform: "instagram",
        eventType: "comment",
        externalId: "unmatched_ig_comment",
        pageId: "ig_account_456",
        raw: {},
      }),
    ).resolves.toBeDefined();
  });

  it("rejects signed_requests with bad signatures", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaOAuth: { appSecret: "meta-secret" },
    });

    const response = await request(app)
      .post("/v1/meta/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "meta_user_42" },
          "wrong-secret",
        ),
      })
      .expect(400);

    expect(response.body.error.code).toBe("invalid_signed_request");
  });

  it("isolates the Instagram Comments callback, deletion scope, and app secret from Publishing", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const runtimeStore = createMemoryRuntimeStore();
    const engagementStore = createMemoryEngagementStore();
    const sharedProfessionalAccountId = "17841400000000001";
    const sharedAppScopedIdString = "same-looking-app-user";
    const publishingConnection = await connectionsStore.create({
      apiKeyId: "fp_instagram_split",
      provider: "instagram",
      handle: "@musenexus.studio",
      credentials: {
        userId: sharedAppScopedIdString,
        appScopedUserId: sharedAppScopedIdString,
        instagramUserId: sharedProfessionalAccountId,
        accessToken: "publishing-token",
      },
    });
    const commentsConnection = await connectionsStore.create({
      apiKeyId: "fp_instagram_split",
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        userId: sharedAppScopedIdString,
        appScopedUserId: sharedAppScopedIdString,
        instagramUserId: sharedProfessionalAccountId,
        accessToken: "comments-token",
        commentsAccessToken: "comments-token",
      },
    });

    for (const [connection, text] of [
      [publishingConnection, "publishing history"],
      [commentsConnection, "comments capability history"],
    ] as const) {
      const job = await runtimeStore.createPendingPublish({
        accountId: sharedProfessionalAccountId,
        connectionId: connection.id,
        platform: "instagram",
        text,
        mediaUrls: [],
      });
      await runtimeStore.markPublishSucceeded(job.id, {
        ok: true,
        provider: connection.provider,
        providerPostId: `${connection.provider}_record`,
        status: "published",
      });
      await engagementStore.ingest({
        apiKeyFingerprint: "fp_instagram_split",
        connectionId: connection.id,
        provider: connection.provider,
        platform: "instagram",
        eventType: "comment",
        externalId: `${connection.provider}_event`,
        pageId: sharedProfessionalAccountId,
        raw: {},
      });
    }

    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      engagementStore,
      instagramOAuth: { appSecret: "publishing-secret" },
      instagramCommentsOAuth: { appSecret: "comments-secret" },
    });

    await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: sharedAppScopedIdString },
          "publishing-secret",
        ),
      })
      .expect(400);
    expect(await connectionsStore.list("fp_instagram_split")).toHaveLength(2);

    const response = await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: sharedAppScopedIdString },
          "comments-secret",
        ),
      })
      .expect(200);

    expect(response.body.url).toContain(
      "/v1/meta/instagram-comments/data-deletion/status?code=",
    );
    expect(
      (await connectionsStore.list("fp_instagram_split")).map(
        (row) => row.provider,
      ),
    ).toEqual(["instagram"]);
    expect((await runtimeStore.listJobs()).map((job) => job.text)).toEqual([
      "publishing history",
    ]);
    expect((await runtimeStore.listPosts()).map((post) => post.text)).toEqual([
      "publishing history",
    ]);
    expect(
      (await engagementStore.list("fp_instagram_split")).map(
        (event) => event.externalId,
      ),
    ).toEqual(["instagram_event"]);
  });

  it("keeps Instagram Messages deletion and deauthorization provider-only", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const engagementStore = createMemoryEngagementStore();
    const sharedUserId = "same-looking-app-user";
    const publishing = await connectionsStore.create({
      apiKeyId: "fp_instagram_messages_split",
      provider: "instagram",
      handle: "publishing",
      credentials: {
        userId: sharedUserId,
        instagramUserId: "ig-professional",
        accessToken: "publishing-token",
      },
    });
    const messages = await connectionsStore.create({
      apiKeyId: "fp_instagram_messages_split",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: sharedUserId,
        appScopedUserId: sharedUserId,
        instagramUserId: "ig-professional",
        messagesAccessToken: "messages-token",
      },
    });
    for (const connection of [publishing, messages]) {
      await engagementStore.ingest({
        apiKeyFingerprint: "fp_instagram_messages_split",
        connectionId: connection.id,
        provider: connection.provider,
        platform: "instagram",
        eventType: "message",
        externalId: `${connection.provider}-event`,
        raw: {},
      });
    }
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramOAuth: { appSecret: "publishing-secret" },
      instagramMessagesOAuth: { appSecret: "messages-secret" },
    });

    await request(app)
      .post("/v1/meta/instagram-messages/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: sharedUserId },
          "publishing-secret",
        ),
      })
      .expect(400);
    await request(app)
      .post("/v1/meta/instagram-messages/deauthorize")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: sharedUserId },
          "messages-secret",
        ),
      })
      .expect(200);

    expect(
      (await connectionsStore.list("fp_instagram_messages_split")).map(
        (row) => row.provider,
      ),
    ).toEqual(["instagram"]);
    expect(
      (await engagementStore.list("fp_instagram_messages_split")).map(
        (event) => event.externalId,
      ),
    ).toEqual(["instagram-event"]);
  });

  it("deletes an exact signed-subject revoked Messages row without a provider call", async () => {
    const now = Date.now();
    const connectionsStore = createMemoryConnectionsStore();
    const target = await connectionsStore.create({
      apiKeyId: "fp_messages_revoked",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-revoked-user",
        appScopedUserId: "messages-revoked-user",
        instagramUserId: "ig-revoked-account",
        messagesAccessToken: "revoked-token",
        messagesExpiresAt: now + 60_000,
        messagesScopes: [
          "instagram_business_basic",
          "instagram_business_manage_messages",
        ],
        messagesGrantedViaOAuth: true,
        messagesGrantState: "active",
        useCase: "messages",
      },
    });
    const publishingSibling = await connectionsStore.create({
      apiKeyId: "fp_messages_revoked",
      provider: "instagram",
      handle: "publishing",
      credentials: {
        userId: "messages-revoked-user",
        instagramUserId: "ig-revoked-account",
        accessToken: "publishing-token",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
      now: () => now,
    });
    const engagementStore = createMemoryEngagementStore();
    const event = await engagementStore.ingest({
      apiKeyFingerprint: "fp_messages_revoked",
      connectionId: target.id,
      provider: "instagram_messages",
      platform: "instagram",
      eventType: "message",
      externalId: "revoked-message-event",
      pageId: "ig-revoked-account",
      authorId: "revoked-message-sender",
      text: "delete this message",
      raw: {},
      providerOccurredAt: new Date(now - 2_000).toISOString(),
      receivedAt: new Date(now - 1_000).toISOString(),
    });
    expect(event).toBeTruthy();
    if (!event) throw new Error("message event was not ingested");
    const sendStore = createMemoryInstagramMessagesSendStore({
      engagementStore,
      connectionsStore,
      operationStore,
      now: () => now,
    });
    const sendFence = await operationStore.claim({
      connectionId: target.id,
      operation: "send",
      expectedApiKeyFingerprint: "fp_messages_revoked",
    });
    expect(sendFence.kind).toBe("claimed");
    if (sendFence.kind !== "claimed") throw new Error("send was not claimed");
    const sendClaim = await sendStore.claim({
      reservation: sendFence.reservation,
      apiKeyFingerprint: "fp_messages_revoked",
      engagementEventId: event.id,
      recipientFingerprint: fingerprintInstagramMessagesSendValue(
        "revoked-message-sender",
      ),
      idempotencyKey: "revoked-ledger-seed",
      requestFingerprint: fingerprintInstagramMessagesSendRequest([
        event.id,
        "delete this message",
      ]),
    });
    expect(sendClaim.kind).toBe("claimed");
    if (sendClaim.kind !== "claimed") {
      throw new Error("send ledger was not seeded");
    }
    await expect(
      sendStore.finish({
        reservation: sendFence.reservation,
        actionId: sendClaim.action.id,
        apiKeyFingerprint: "fp_messages_revoked",
        status: "rejected",
        providerHttpStatus: 400,
        errorCode: "seed_rejected",
      }),
    ).resolves.toMatchObject({ status: "rejected" });

    const runtimeStore = createMemoryRuntimeStore();
    await runtimeStore.createPendingPublish({
      accountId: target.id,
      connectionId: target.id,
      platform: "instagram",
      text: "delete this runtime record",
      mediaUrls: [],
    });
    const replacement = await connectionsStore.create({
      apiKeyId: "fp_messages_replacement",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "replacement-user",
        instagramUserId: "ig-replacement-account",
        messagesAccessToken: "replacement-token",
      },
    });
    await expect(
      connectionsStore.claim(replacement.id, "fp_messages_revoked", [
        "fp_messages_replacement",
      ]),
    ).resolves.toBeTruthy();
    expect(
      await connectionsStore.listByProviderUser?.(
        ["instagram_messages"],
        "messages-revoked-user",
      ),
    ).toHaveLength(1);

    const purgeSendLedger = vi.spyOn(sendStore, "deleteByConnectionIds");
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      engagementStore,
      instagramMessagesOperationStore: operationStore,
      instagramMessagesSendStore: sendStore,
      instagramMessagesOAuth: {
        appSecret: "messages-secret",
        fetchImpl,
      },
    });

    const response = await request(app)
      .post("/v1/meta/instagram-messages/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "messages-revoked-user" },
          "messages-secret",
        ),
      })
      .expect(200);

    expect(response.body.confirmation_code).toMatch(/^[a-f0-9]{16}$/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(purgeSendLedger).toHaveBeenCalledWith([target.id]);
    await expect(sendStore.deleteByConnectionIds([target.id])).resolves.toBe(0);
    expect(await runtimeStore.listJobs()).toEqual([]);
    expect(await engagementStore.list("fp_messages_revoked")).toEqual([]);
    expect(
      await connectionsStore.listByProviderUser?.(
        ["instagram_messages"],
        "messages-revoked-user",
      ),
    ).toEqual([]);
    expect(await connectionsStore.list("fp_messages_revoked")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: publishingSibling.id }),
        expect.objectContaining({ id: replacement.id }),
      ]),
    );
  });

  it("blocks signed Messages deletion effects during activation", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp_messages_privacy_fence",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-privacy-user",
        appScopedUserId: "messages-privacy-user",
        instagramUserId: "ig-messages-account",
        messagesAccessToken: "prior-messages-token",
        messagesGrantState: "active",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const activation = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: "fp_messages_privacy_fence",
    });
    expect(activation.kind).toBe("claimed");
    if (activation.kind !== "claimed") {
      throw new Error("activation was not claimed");
    }
    await operationStore.beginSubscriptionAttempt({
      reservation: activation.reservation,
      expectedApiKeyFingerprint: "fp_messages_privacy_fence",
      stateFingerprint: fingerprintInstagramMessagesValue("oauth-state"),
      tokenFingerprint: fingerprintInstagramMessagesValue("candidate-token"),
      preparedCredentials: {
        userId: "messages-privacy-user",
        appScopedUserId: "messages-privacy-user",
        instagramUserId: "ig-messages-account",
        messagesAccessToken: "prior-messages-token",
        messagesPendingAccessToken: "candidate-token",
        messagesGrantState: "active",
      },
    });
    const runtimeStore = createMemoryRuntimeStore();
    const runtimePurge = vi.spyOn(runtimeStore, "deleteByAccountIds");
    const engagementStore = createMemoryEngagementStore();
    const sendStore = createMemoryInstagramMessagesSendStore({
      engagementStore,
      connectionsStore,
      operationStore,
    });
    const purgeSendLedger = vi.spyOn(sendStore, "deleteByConnectionIds");
    await engagementStore.ingest({
      apiKeyFingerprint: "fp_messages_privacy_fence",
      connectionId: connection.id,
      provider: "instagram_messages",
      platform: "instagram",
      eventType: "message",
      externalId: "message-in-flight",
      raw: {},
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      engagementStore,
      instagramMessagesOperationStore: operationStore,
      instagramMessagesSendStore: sendStore,
      instagramMessagesOAuth: {
        appSecret: "messages-secret",
        fetchImpl,
      },
    });

    const response = await request(app)
      .post("/v1/meta/instagram-messages/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "messages-privacy-user" },
          "messages-secret",
        ),
      })
      .expect(503);

    expect(response.headers["retry-after"]).toBe("5");
    expect(response.body.error.code).toBe("deletion_temporarily_locked");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(runtimePurge).not.toHaveBeenCalled();
    expect(await connectionsStore.getCredentials(connection.id)).toBeTruthy();
    expect(
      (await engagementStore.list("fp_messages_privacy_fence")).map(
        (event) => event.externalId,
      ),
    ).toEqual(["message-in-flight"]);
    expect(purgeSendLedger).not.toHaveBeenCalled();
  });

  it("locally erases a settled unknown Messages grant despite unsubscribe failure", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp_messages_unknown_privacy",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-unknown-user",
        appScopedUserId: "messages-unknown-user",
        instagramUserId: "ig-messages-account",
        messagesAccessToken: "prior-messages-token",
        messagesGrantState: "active",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const activation = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: "fp_messages_unknown_privacy",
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
      expectedApiKeyFingerprint: "fp_messages_unknown_privacy",
      stateFingerprint,
      tokenFingerprint,
      preparedCredentials: {
        userId: "messages-unknown-user",
        appScopedUserId: "messages-unknown-user",
        instagramUserId: "ig-messages-account",
        messagesAccessToken: "prior-messages-token",
        messagesPendingAccessToken: "candidate-token",
        messagesGrantState: "active",
      },
    });
    await operationStore.finalizeActivation({
      reservation: activation.reservation,
      expectedApiKeyFingerprint: "fp_messages_unknown_privacy",
      stateFingerprint,
      tokenFingerprint,
      status: "outcome_unknown",
      credentials: {
        userId: "messages-unknown-user",
        appScopedUserId: "messages-unknown-user",
        instagramUserId: "ig-messages-account",
        messagesAccessToken: "candidate-token",
        messagesPreviousAccessToken: "prior-messages-token",
        messagesGrantState: "reconnect_required",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const sendStore = createMemoryInstagramMessagesSendStore({
      engagementStore,
      connectionsStore,
      operationStore,
    });
    const purgeSendLedger = vi.spyOn(sendStore, "deleteByConnectionIds");
    await engagementStore.ingest({
      apiKeyFingerprint: "fp_messages_unknown_privacy",
      connectionId: connection.id,
      provider: "instagram_messages",
      platform: "instagram",
      eventType: "message",
      externalId: "unknown-message-event",
      raw: {},
    });
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { message: "provider unavailable" } },
        { status: 503 },
      ),
    ) as unknown as typeof fetch;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramMessagesOperationStore: operationStore,
      instagramMessagesSendStore: sendStore,
      instagramMessagesOAuth: {
        appSecret: "messages-secret",
        fetchImpl,
      },
    });

    const response = await request(app)
      .post("/v1/meta/instagram-messages/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "messages-unknown-user" },
          "messages-secret",
        ),
      })
      .expect(200);

    expect(response.body.confirmation_code).toMatch(/^[a-f0-9]{16}$/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await connectionsStore.list("fp_messages_unknown_privacy")).toEqual(
      [],
    );
    expect(await engagementStore.list("fp_messages_unknown_privacy")).toEqual(
      [],
    );
    expect(purgeSendLedger).toHaveBeenCalledWith([connection.id]);
  });

  it("returns retryable 5xx while a Comments action is claimed, then deletes after rejection", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const runtimeStore = createMemoryRuntimeStore();
    const moderationStore = createMemoryInstagramCommentModerationStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp_comments_privacy",
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        userId: "comments-privacy-user",
        instagramUserId: "ig-comments-account",
        commentsAccessToken: "never-reflect-this-token",
      },
    });
    const targetFingerprint = fingerprintInstagramCommentModerationTarget(
      "privacy-in-flight-comment",
    );
    const action = await moderationStore.claim({
      apiKeyFingerprint: "fp_comments_privacy",
      connectionId: connection.id,
      engagementEventId: "privacy-event",
      operation: "reply_create",
      targetFingerprint,
      idempotencyKey: "privacy-in-flight",
      requestFingerprint: fingerprintInstagramCommentModerationRequest([
        "reply_create",
        "privacy-event",
        targetFingerprint,
        "reply",
      ]),
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      instagramCommentModerationStore: moderationStore,
      instagramCommentsOAuth: { appSecret: "comments-secret" },
    });
    const signedRequest = signRequest(
      { user_id: "comments-privacy-user" },
      "comments-secret",
    );

    const blocked = await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({ signed_request: signedRequest })
      .expect(503);
    expect(blocked.headers["retry-after"]).toBe("5");
    expect(blocked.body.error.code).toBe("deletion_temporarily_locked");
    expect(blocked.body).not.toHaveProperty("confirmation_code");
    expect(JSON.stringify(blocked.body)).not.toContain(
      "never-reflect-this-token",
    );
    await moderationStore.finish({
      actionId: action.action.id,
      apiKeyFingerprint: "fp_comments_privacy",
      status: "rejected",
    });

    await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({ signed_request: signedRequest })
      .expect(200);
    expect(await connectionsStore.list("fp_comments_privacy")).toEqual([]);
  });

  it.each(["false", "storage_error"] as const)(
    "fails closed before signed Comments runtime purge when deletion renewal returns %s",
    async (failureMode) => {
      const connectionsStore = createMemoryConnectionsStore();
      await connectionsStore.create({
        apiKeyId: "fp_comments_fence",
        provider: "instagram_comments",
        handle: "comments",
        credentials: {
          userId: "comments-fence-user",
          instagramUserId: "ig-comments-fence",
        },
      });
      const runtimeStore = createMemoryRuntimeStore();
      const runtimePurge = vi.spyOn(runtimeStore, "deleteByAccountIds");
      const engagementStore = createMemoryEngagementStore();
      const engagementPurge = vi.spyOn(
        engagementStore,
        "deleteByConnectionIds",
      );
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
      const app = createApp({
        apiKeys: ["test-key"],
        adapter: createTestAdapter(),
        connectionsStore,
        runtimeStore,
        engagementStore,
        instagramCommentModerationStore: moderationStore,
        instagramCommentsOAuth: { appSecret: "comments-secret" },
      });

      const response = await request(app)
        .post("/v1/meta/instagram-comments/data-deletion")
        .type("form")
        .send({
          signed_request: signRequest(
            { user_id: "comments-fence-user" },
            "comments-secret",
          ),
        })
        .expect(503);
      expect(response.headers["retry-after"]).toBe("5");
      expect(response.body.error.code).toBe("deletion_temporarily_locked");
      expect(renewal).toHaveBeenCalledTimes(1);
      expect(runtimePurge).not.toHaveBeenCalled();
      expect(engagementPurge).not.toHaveBeenCalled();
      expect(finalizer).not.toHaveBeenCalled();
      expect(await connectionsStore.list("fp_comments_fence")).toHaveLength(1);
    },
  );

  it.each(["false", "storage_error"] as const)(
    "fails closed before signed Comments engagement purge when deletion renewal returns %s",
    async (failureMode) => {
      const connectionsStore = createMemoryConnectionsStore();
      await connectionsStore.create({
        apiKeyId: "fp_comments_fence",
        provider: "instagram_comments",
        handle: "comments",
        credentials: {
          userId: "comments-fence-user",
          instagramUserId: "ig-comments-fence",
        },
      });
      const runtimeStore = createMemoryRuntimeStore();
      const runtimePurge = vi.spyOn(runtimeStore, "deleteByAccountIds");
      const engagementStore = createMemoryEngagementStore();
      const engagementPurge = vi.spyOn(
        engagementStore,
        "deleteByConnectionIds",
      );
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
      const app = createApp({
        apiKeys: ["test-key"],
        adapter: createTestAdapter(),
        connectionsStore,
        runtimeStore,
        engagementStore,
        instagramCommentModerationStore: moderationStore,
        instagramCommentsOAuth: { appSecret: "comments-secret" },
      });

      const response = await request(app)
        .post("/v1/meta/instagram-comments/data-deletion")
        .type("form")
        .send({
          signed_request: signRequest(
            { user_id: "comments-fence-user" },
            "comments-secret",
          ),
        })
        .expect(503);
      expect(response.headers["retry-after"]).toBe("5");
      expect(response.body.error.code).toBe("deletion_temporarily_locked");
      expect(renewal).toHaveBeenCalledTimes(2);
      expect(runtimePurge).toHaveBeenCalledTimes(1);
      expect(engagementPurge).not.toHaveBeenCalled();
      expect(finalizer).not.toHaveBeenCalled();
      expect(await connectionsStore.list("fp_comments_fence")).toHaveLength(1);
    },
  );

  it("logs partial signed deletion progress when a later sibling is temporarily locked", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const runtimeStore = createMemoryRuntimeStore();
    const moderationStore = createMemoryInstagramCommentModerationStore();
    await connectionsStore.create({
      apiKeyId: "fp_comments_partial",
      provider: "instagram_comments",
      handle: "comments-free",
      credentials: {
        userId: "comments-partial-user",
        instagramUserId: "ig-free",
      },
    });
    const blockedConnection = await connectionsStore.create({
      apiKeyId: "fp_comments_partial",
      provider: "instagram_comments",
      handle: "comments-blocked",
      credentials: {
        userId: "comments-partial-user",
        instagramUserId: "ig-blocked",
      },
    });
    const targetFingerprint = fingerprintInstagramCommentModerationTarget(
      "partial-locked-comment",
    );
    const action = await moderationStore.claim({
      apiKeyFingerprint: "fp_comments_partial",
      connectionId: blockedConnection.id,
      engagementEventId: "partial-locked-event",
      operation: "reply_create",
      targetFingerprint,
      idempotencyKey: "partial-locked-action",
      requestFingerprint: fingerprintInstagramCommentModerationRequest([
        "reply_create",
        "partial-locked-event",
        targetFingerprint,
        "reply",
      ]),
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      instagramCommentModerationStore: moderationStore,
      instagramCommentsOAuth: { appSecret: "comments-secret" },
    });
    const signedRequest = signRequest(
      { user_id: "comments-partial-user" },
      "comments-secret",
    );
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const blocked = await request(app)
        .post("/v1/meta/instagram-comments/data-deletion")
        .type("form")
        .send({ signed_request: signedRequest })
        .expect(503);
      expect(blocked.headers["retry-after"]).toBe("5");
      expect(blocked.body).not.toHaveProperty("confirmation_code");
      const partial = errorLog.mock.calls
        .map(([value]) => {
          try {
            return JSON.parse(String(value)) as Record<string, unknown>;
          } catch {
            return {};
          }
        })
        .find(
          (entry) => entry.event === "meta_data_deletion_partial_failure",
        );
      expect(partial).toMatchObject({
        deletedConnections: 1,
        failureClass: "MetaDataDeletionTemporarilyLockedError",
      });
    } finally {
      errorLog.mockRestore();
    }
    expect(await connectionsStore.list("fp_comments_partial")).toHaveLength(1);

    await moderationStore.finish({
      actionId: action.action.id,
      apiKeyFingerprint: "fp_comments_partial",
      status: "rejected",
    });
    await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({ signed_request: signedRequest })
      .expect(200);
    expect(await connectionsStore.list("fp_comments_partial")).toEqual([]);
  });

  it("allows signed privacy deletion to erase a settled outcome-unknown receipt", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const moderationStore = createMemoryInstagramCommentModerationStore();
    const connection = await connectionsStore.create({
      apiKeyId: "fp_comments_unknown",
      provider: "instagram_comments",
      handle: "comments unknown",
      credentials: {
        userId: "comments-unknown-user",
        instagramUserId: "ig-comments-account",
      },
    });
    const targetFingerprint = fingerprintInstagramCommentModerationTarget(
      "unknown-privacy-comment",
    );
    const action = await moderationStore.claim({
      apiKeyFingerprint: "fp_comments_unknown",
      connectionId: connection.id,
      engagementEventId: "unknown-privacy-event",
      operation: "reply_create",
      targetFingerprint,
      idempotencyKey: "unknown-privacy-key",
      requestFingerprint: fingerprintInstagramCommentModerationRequest([
        "reply_create",
        "unknown-privacy-event",
        targetFingerprint,
        "maybe sent",
      ]),
    });
    await moderationStore.finish({
      actionId: action.action.id,
      apiKeyFingerprint: "fp_comments_unknown",
      status: "outcome_unknown",
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore: createMemoryRuntimeStore(),
      instagramCommentModerationStore: moderationStore,
      instagramCommentsOAuth: { appSecret: "comments-secret" },
    });

    await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "comments-unknown-user" },
          "comments-secret",
        ),
      })
      .expect(200);
    expect(await connectionsStore.list("fp_comments_unknown")).toEqual([]);
  });

  it("deletes revoked Comments rows under the exact signed provider user", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const first = await connectionsStore.create({
      apiKeyId: "fp_revoked_old",
      provider: "instagram_comments",
      handle: "same-comments-handle",
      credentials: {
        userId: "revoked-comments-user",
        instagramUserId: "ig-revoked-comments",
      },
    });
    await connectionsStore.create({
      apiKeyId: "fp_revoked_current",
      provider: "instagram_comments",
      handle: "same-comments-handle",
      credentials: {
        userId: "revoked-comments-user",
        instagramUserId: "ig-revoked-comments",
      },
    });
    // Rehoming the first row onto the current key revokes its active collision,
    // leaving one active and one revoked row for the same signed subject.
    await connectionsStore.claim(first.id, "fp_revoked_current", [
      "fp_revoked_old",
    ]);
    expect(
      await connectionsStore.listByProviderUser!([
        "instagram_comments",
      ], "revoked-comments-user"),
    ).toHaveLength(2);
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore: createMemoryRuntimeStore(),
      instagramCommentModerationStore:
        createMemoryInstagramCommentModerationStore(),
      instagramCommentsOAuth: { appSecret: "comments-secret" },
    });

    await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "revoked-comments-user" },
          "comments-secret",
        ),
      })
      .expect(200);
    expect(
      await connectionsStore.listByProviderUser!([
        "instagram_comments",
      ], "revoked-comments-user"),
    ).toEqual([]);
  });

  it("retries one failed Comments connection without wedging sibling rows", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    for (const handle of ["comments-a", "comments-b"]) {
      await connectionsStore.create({
        apiKeyId: "fp_comments_batch",
        provider: "instagram_comments",
        handle,
        credentials: {
          userId: "comments-batch-user",
          instagramUserId: `ig-${handle}`,
        },
      });
    }
    const hardDelete = connectionsStore.hardDeleteByIds!.bind(connectionsStore);
    let failFirstFinalize = true;
    connectionsStore.hardDeleteByIds = async (ids) => {
      if (failFirstFinalize) {
        failFirstFinalize = false;
        return 0;
      }
      return hardDelete(ids);
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore: createMemoryRuntimeStore(),
      instagramCommentModerationStore:
        createMemoryInstagramCommentModerationStore(),
      instagramCommentsOAuth: { appSecret: "comments-secret" },
    });
    const signedRequest = signRequest(
      { user_id: "comments-batch-user" },
      "comments-secret",
    );

    const first = await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({ signed_request: signedRequest })
      .expect(500);
    expect(first.body).not.toHaveProperty("confirmation_code");
    expect(await connectionsStore.list("fp_comments_batch")).toHaveLength(2);

    await request(app)
      .post("/v1/meta/instagram-comments/data-deletion")
      .type("form")
      .send({ signed_request: signedRequest })
      .expect(200);
    expect(await connectionsStore.list("fp_comments_batch")).toEqual([]);
  });

  it("purges migrated legacy Comments history through a valid old-app signed deletion", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const runtimeStore = createMemoryRuntimeStore();
    const engagementStore = createMemoryEngagementStore();
    const legacyAppScopedUserId = "legacy-app-user";
    const legacyConnection = await connectionsStore.create({
      apiKeyId: "fp_legacy_comments",
      provider: "instagram",
      handle: "@musenexus.studio · reconnect required",
      // This is the non-secret credential shape left by the ordered namespace
      // migration. Tokens/scopes are gone, but userId remains so the signing
      // app's later deletion request can still find the preserved row.
      credentials: {
        useCase: "comments",
        userId: legacyAppScopedUserId,
        appScopedUserId: legacyAppScopedUserId,
        instagramUserId: "17841400000000001",
        username: "musenexus.studio",
        legacyCommentsReconnectRequired: true,
        legacyCommentsRedactedAt: "2026-07-15T00:00:00.000Z",
      },
    });
    await engagementStore.ingest({
      apiKeyFingerprint: "fp_legacy_comments",
      connectionId: legacyConnection.id,
      provider: "instagram",
      platform: "instagram",
      eventType: "comment",
      externalId: "legacy-comment-event",
      pageId: "17841400000000001",
      text: "history that must remain deletable",
      raw: {},
    });

    const migratedCredentials = await connectionsStore.getCredentials(
      legacyConnection.id,
    );
    expect(migratedCredentials).toMatchObject({
      userId: legacyAppScopedUserId,
      appScopedUserId: legacyAppScopedUserId,
      legacyCommentsReconnectRequired: true,
    });
    expect(migratedCredentials).not.toHaveProperty("accessToken");
    expect(migratedCredentials).not.toHaveProperty("commentsAccessToken");
    expect(migratedCredentials).not.toHaveProperty("scopes");

    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      engagementStore,
      instagramOAuth: { appSecret: "old-instagram-app-secret" },
    });

    await request(app)
      .post("/v1/meta/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: legacyAppScopedUserId },
          "old-instagram-app-secret",
        ),
      })
      .expect(200);

    expect(await connectionsStore.list("fp_legacy_comments")).toEqual([]);
    expect(await engagementStore.list("fp_legacy_comments")).toEqual([]);
  });

  it("keeps Publishing when the scoped Instagram Comments deauthorization path purges its row", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    for (const provider of ["instagram", "instagram_comments"] as const) {
      await connectionsStore.create({
        apiKeyId: "fp_instagram_deauth_split",
        provider,
        handle: provider,
        credentials: {
          userId: "same-looking-app-user",
          appScopedUserId: "same-looking-app-user",
          instagramUserId: "shared-professional-account",
          accessToken: `${provider}-token`,
        },
      });
    }
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore: createMemoryRuntimeStore(),
      instagramOAuth: { appSecret: "publishing-secret" },
      instagramCommentsOAuth: { appSecret: "comments-secret" },
    });

    await request(app)
      .post("/v1/meta/instagram-comments/deauthorize")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "same-looking-app-user" },
          "comments-secret",
        ),
      })
      .expect(200);

    expect(
      (await connectionsStore.list("fp_instagram_deauth_split")).map(
        (row) => row.provider,
      ),
    ).toEqual(["instagram"]);
  });

  it("coalesces one app secret across Facebook and Instagram namespaces", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "fp_shared",
      provider: "meta",
      handle: "Meta account",
      credentials: { userId: "same_string", accessToken: "meta-token" },
    });
    await connectionsStore.create({
      apiKeyId: "fp_shared",
      provider: "instagram",
      handle: "Instagram account",
      credentials: { userId: "same_string", accessToken: "ig-token" },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      metaOAuth: { appSecret: "reused-secret" },
      metaDataDeletionSecrets: { instagram: "reused-secret" },
    });

    const response = await request(app)
      .post("/v1/meta/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "same_string" },
          "reused-secret",
        ),
      })
      .expect(200);

    expect(response.body).toMatchObject({
      confirmation_code: expect.any(String),
      url: expect.stringContaining("/v1/meta/data-deletion/status?code="),
    });
    expect(await connectionsStore.list("fp_shared")).toHaveLength(0);
  });

  it("binds the Instagram secret to Instagram rows and purges professional-account jobs", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const runtimeStore = createMemoryRuntimeStore();
    const engagementStore = createMemoryEngagementStore();
    const sharedAppScopedUserId = "app_scoped_user_7";
    const instagramProfessionalUserId = "17841400000000001";
    const instagramConnection = await connectionsStore.create({
      apiKeyId: "fp_shared",
      provider: "instagram",
      handle: "samplebeadshop",
      credentials: {
        userId: sharedAppScopedUserId,
        appScopedUserId: sharedAppScopedUserId,
        instagramUserId: instagramProfessionalUserId,
        username: "samplebeadshop",
        accessToken: "ig-token",
      },
    });
    const metaConnection = await connectionsStore.create({
      apiKeyId: "fp_shared",
      provider: "meta",
      handle: "Meta account",
      credentials: {
        userId: sharedAppScopedUserId,
        accessToken: "meta-token",
      },
    });
    const threadsConnection = await connectionsStore.create({
      apiKeyId: "fp_shared",
      provider: "threads",
      handle: "Threads account",
      credentials: {
        userId: sharedAppScopedUserId,
        accessToken: "threads-token",
      },
    });

    for (const [connection, platform] of [
      [instagramConnection, "instagram"],
      [metaConnection, "facebook"],
      [threadsConnection, "threads"],
    ] as const) {
      await runtimeStore.createPendingPublish({
        accountId: connection.id,
        connectionId: connection.id,
        platform,
        text: `${platform} connection job`,
        mediaUrls: [],
      });
    }
    // A pre-connection-id standalone Instagram job is associated by the
    // professional account id, not the app-scoped deletion identity.
    await runtimeStore.createPendingPublish({
      accountId: instagramProfessionalUserId,
      platform: "instagram",
      text: "legacy standalone Instagram job",
      mediaUrls: [],
    });
    await engagementStore.ingest({
      connectionId: instagramConnection.id,
      apiKeyFingerprint: "fp_shared",
      provider: "instagram",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_linked_event",
      raw: {},
    });
    await engagementStore.ingest({
      apiKeyFingerprint: "fp_shared",
      provider: "instagram",
      platform: "instagram",
      eventType: "comment",
      externalId: "ig_unmatched_event",
      pageId: instagramProfessionalUserId,
      raw: {},
    });
    await engagementStore.ingest({
      apiKeyFingerprint: "fp_shared",
      provider: "meta",
      platform: "instagram",
      eventType: "comment",
      externalId: "meta_same_id_event",
      pageId: instagramProfessionalUserId,
      raw: {},
    });

    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      engagementStore,
      metaOAuth: { appSecret: "meta-secret" },
      metaDataDeletionSecrets: {
        instagram: "instagram-secret",
        threads: "threads-secret",
      },
    });

    const response = await request(app)
      .post("/v1/meta/deauthorize")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: sharedAppScopedUserId },
          "instagram-secret",
        ),
      })
      .expect(200);

    expect(response.body.confirmation_code).toMatch(/^[a-f0-9]{16}$/);
    expect(
      (await connectionsStore.list("fp_shared"))
        .map((row) => row.provider)
        .sort(),
    ).toEqual(["meta", "threads"]);
    expect(
      (await runtimeStore.listJobs()).map((job) => job.text).sort(),
    ).toEqual(["facebook connection job", "threads connection job"]);
    expect(
      (await engagementStore.list("fp_shared")).map(
        (event) => event.externalId,
      ),
    ).toEqual(["meta_same_id_event"]);
  });

  it("binds the Threads app secret to Threads rows", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "fp_shared",
      provider: "meta",
      handle: "Meta account",
      credentials: { userId: "same_string", accessToken: "meta-token" },
    });
    await connectionsStore.create({
      apiKeyId: "fp_shared",
      provider: "threads",
      handle: "Threads account",
      credentials: { userId: "same_string", accessToken: "threads-token" },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      metaOAuth: { appSecret: "meta-secret" },
      metaDataDeletionSecrets: { threads: "threads-secret" },
    });

    await request(app)
      .post("/v1/meta/deauthorize")
      .type("form")
      .send({
        signed_request: signRequest(
          { user_id: "same_string" },
          "threads-secret",
        ),
      })
      .expect(200);

    expect(
      (await connectionsStore.list("fp_shared")).map((row) => row.provider),
    ).toEqual(["meta"]);
  });

  it("fails closed and keeps credentials when dependent-data deletion is unavailable", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "fp_1",
      provider: "meta",
      handle: "Review account",
      credentials: { userId: "meta_user_42", accessToken: "tok" },
    });
    const runtimeStore = createMemoryRuntimeStore();
    delete (runtimeStore as { deleteByAccountIds?: unknown })
      .deleteByAccountIds;
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      runtimeStore,
      metaOAuth: { appSecret: "meta-secret" },
    });

    const response = await request(app)
      .post("/v1/meta/data-deletion")
      .type("form")
      .send({
        signed_request: signRequest({ user_id: "meta_user_42" }, "meta-secret"),
      })
      .expect(500);

    expect(response.body.error.code).toBe("deletion_unavailable");
    expect(await connectionsStore.list("fp_1")).toHaveLength(1);
  });

  it("requires the signed_request parameter", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaOAuth: { appSecret: "meta-secret" },
    });

    const response = await request(app)
      .post("/v1/meta/data-deletion")
      .type("form")
      .send({})
      .expect(400);

    expect(response.body.error.code).toBe("missing_signed_request");
  });

  it("accepts deauthorize callbacks on the alias route", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaOAuth: { appSecret: "meta-secret" },
    });

    const response = await request(app)
      .post("/v1/meta/deauthorize")
      .type("form")
      .send({
        signed_request: signRequest({ user_id: "meta_user_7" }, "meta-secret"),
      })
      .expect(200);

    expect(response.body.confirmation_code).toBeDefined();
  });

  it("rejects a signed_request with no user_id instead of falsely confirming deletion (#9)", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore: createMemoryConnectionsStore(),
      metaOAuth: { appSecret: "meta-secret" },
    });

    const response = await request(app)
      .post("/v1/meta/data-deletion")
      .type("form")
      .send({
        // Valid signature, but no user_id to act on — must NOT issue a
        // "deletion complete" confirmation contract.
        signed_request: signRequest(
          { algorithm: "HMAC-SHA256" },
          "meta-secret",
        ),
      })
      .expect(400);

    expect(response.body.error.code).toBe("missing_user_id");
  });

  it("serves a human-readable status page", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      metaOAuth: { appSecret: "meta-secret" },
    });

    const response = await request(app)
      .get("/v1/meta/data-deletion/status?code=abcdef0123456789")
      .expect(200);

    expect(response.text).toContain("Data deletion complete");
    expect(response.text).toContain("abcdef0123456789");
  });
});
