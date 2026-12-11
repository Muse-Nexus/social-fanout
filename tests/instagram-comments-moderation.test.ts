import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import {
  createMemoryInstagramCommentModerationStore,
  InstagramCommentConnectionUnavailableError,
} from "../src/lib/instagram-comment-moderation-store.js";
import {
  INSTAGRAM_COMMENTS_OAUTH_SCOPES,
} from "../src/providers/instagram.js";
import { signMetaWebhookPayloadForTest } from "../src/providers/meta.js";
import {
  createInstagramCommentsProvider,
  createProviderRegistry,
} from "../src/providers/index.js";
import { createTestAdapter } from "./helpers.js";

const KEY = "instagram-comments-moderation-key";
const OWNER = fingerprintApiKey(KEY);
const COMMENTS_TOKEN = "dedicated-comments-token";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

function sequenceFetch(
  steps: Array<Response | Error | (() => Response | Promise<Response>)>,
): typeof fetch {
  let index = 0;
  return vi.fn(async () => {
    const step = steps[index++];
    if (!step) throw new Error("unexpected provider call");
    if (step instanceof Error) throw step;
    return typeof step === "function" ? await step() : step;
  }) as unknown as typeof fetch;
}

async function createFixture(input: {
  fetchImpl: typeof fetch;
  externalId?: string;
  engagementStore?: ReturnType<typeof createMemoryEngagementStore>;
  moderationStore?: ReturnType<
    typeof createMemoryInstagramCommentModerationStore
  >;
}) {
  const connectionsStore = createMemoryConnectionsStore();
  const connection = await connectionsStore.create({
    apiKeyId: OWNER,
    provider: "instagram_comments",
    handle: "@musenexus.studio · Comments",
    credentials: {
      // Deliberate decoys prove moderation never consults generic/publishing
      // or Messages token lanes.
      accessToken: "generic-publishing-decoy",
      messagesAccessToken: "messages-decoy",
      commentsAccessToken: COMMENTS_TOKEN,
      commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      userId: "comments-app-user",
      appScopedUserId: "comments-app-user",
      instagramUserId: "ig-comments-account",
      scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
      useCase: "comments",
    },
  });
  const engagementStore =
    input.engagementStore ?? createMemoryEngagementStore();
  const event = await engagementStore.ingest({
    provider: "instagram_comments",
    platform: "instagram",
    eventType: "comment",
    externalId: input.externalId ?? "comment-native-1",
    parentExternalId: "media-native-1",
    pageId: "ig-comments-account",
    connectionId: connection.id,
    apiKeyFingerprint: OWNER,
    text: "Original comment",
    raw: {},
  });
  const moderationStore =
    input.moderationStore ?? createMemoryInstagramCommentModerationStore();
  const providerRegistry = createProviderRegistry({
    providers: [createInstagramCommentsProvider()],
  });
  const app = createApp({
    apiKeys: [KEY, "different-key"],
    adapter: createTestAdapter(),
    providerRegistry,
    connectionsStore,
    engagementStore,
    instagramCommentModerationStore: moderationStore,
    instagramCommentsOAuth: {
      apiVersion: "v25.0",
      fetchImpl: input.fetchImpl,
    },
  });
  return {
    app,
    connection,
    connectionsStore,
    engagementStore,
    moderationStore,
    event: event!,
  };
}

function createReply(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  idempotencyKey = "reply-create-1",
) {
  return request(fixture.app)
    .post(`/v1/inbox/${fixture.event.id}/reply`)
    .set("x-api-key", KEY)
    .set("idempotency-key", idempotencyKey)
    .send({ text: "Public app reply" });
}

describe("native Instagram Comments reply action ledger", () => {
  it("requires a key and sends the exact dedicated-token request", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "provider-reply-1" }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "No key" })
      .expect(400);
    expect(fetchImpl).not.toHaveBeenCalled();

    const response = await createReply(fixture).expect(200);
    expect(response.body).toMatchObject({
      ok: true,
      event: {
        status: "replied",
        repliedPostId: "provider-reply-1",
        repliedText: "Public app reply",
        replyProviderIdFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
      moderation: { operation: "reply_create", status: "confirmed" },
    });
    const [url, init] = (
      fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }
    ).mock.calls[0];
    expect(url).toBe(
      "https://graph.instagram.com/v25.0/comment-native-1/replies",
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${COMMENTS_TOKEN}`,
      "content-type": "application/json",
    });
    expect(String(init.body)).not.toContain("generic-publishing-decoy");
    expect(String(init.body)).not.toContain("messages-decoy");
    expect(JSON.parse(String(init.body))).toEqual({
      message: "Public app reply",
    });
  });

  it("replays one exact key, rejects mismatches, and blocks different keys on the target", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "provider-reply-1" }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    await createReply(fixture).expect(200);
    const replay = await createReply(fixture).expect(200);
    expect(replay.body.replayed).toBe(true);
    const mismatch = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "reply-create-1")
      .send({ text: "Changed text" })
      .expect(409);
    expect(mismatch.body.error.code).toBe("idempotency_key_reused");
    const targetConflict = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "different-key")
      .send({ text: "Public app reply" })
      .expect(409);
    expect(targetConflict.body.error.code).toBe(
      "moderation_action_already_confirmed",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("blocks disconnect while a provider create is in flight, then deletes after it settles", async () => {
    let release: ((response: Response) => void) | undefined;
    const provider = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetchImpl = sequenceFetch([
      async () => {
        started();
        return provider;
      },
      jsonResponse({ success: true }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    const first = createReply(fixture, "concurrent-a").then((value) => value);
    await providerStarted;
    const second = await createReply(fixture, "concurrent-b").expect(409);
    expect([
      "moderation_action_locked",
      "reply_in_progress",
    ]).toContain(second.body.error.code);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const blockedDisconnect = await request(fixture.app)
      .delete(`/v1/connections/${fixture.connection.id}`)
      .set("x-api-key", KEY)
      .expect(409);
    expect(blockedDisconnect.body.error.code).toBe(
      "connection_moderation_locked",
    );
    expect(blockedDisconnect.body.error.message).toMatch(/wait.*retry/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    release?.(jsonResponse({ id: "provider-reply-once" }));
    expect((await first).status).toBe(200);
    await request(fixture.app)
      .delete(`/v1/connections/${fixture.connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects a stale paused claim after disconnect without a provider write", async () => {
    const moderationStore = createMemoryInstagramCommentModerationStore();
    const originalClaim = moderationStore.claim.bind(moderationStore);
    let releaseClaim!: () => void;
    const claimReleased = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    let claimStarted!: () => void;
    const claimEntered = new Promise<void>((resolve) => {
      claimStarted = resolve;
    });
    moderationStore.claim = async (input) => {
      claimStarted();
      await claimReleased;
      return originalClaim(input);
    };
    const fetchImpl = vi.fn(async () => jsonResponse({ success: true })) as
      unknown as typeof fetch;
    const fixture = await createFixture({ fetchImpl, moderationStore });

    const staleReply = createReply(fixture, "stale-after-delete").then(
      (value) => value,
    );
    await claimEntered;
    await request(fixture.app)
      .delete(`/v1/connections/${fixture.connection.id}`)
      .set("x-api-key", KEY)
      .expect(200);
    releaseClaim();
    const staleResponse = await staleReply;
    expect(staleResponse.status).toBe(409);
    expect(staleResponse.body.error.code).toBe("connection_deleting");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetchImpl).mock.calls[0]?.[0])).toContain(
      "/subscribed_apps",
    );
  });

  it("rejects a stale connection scope without a provider write", async () => {
    const moderationStore = createMemoryInstagramCommentModerationStore();
    moderationStore.claim = async () => {
      throw new InstagramCommentConnectionUnavailableError();
    };
    const fetchImpl = vi.fn(async () => jsonResponse({ id: "must-not-run" })) as
      unknown as typeof fetch;
    const fixture = await createFixture({ fetchImpl, moderationStore });

    const response = await createReply(fixture, "stale-scope");
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("connection_unavailable");
    expect(response.body.error.message).toMatch(/no provider action/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["network timeout", new Error("socket timeout")],
    ["HTTP 408", jsonResponse({ error: { message: "timeout" } }, 408)],
    ["HTTP 503", jsonResponse({ error: { message: "down" } }, 503)],
    ["invalid JSON", textResponse("not-json")],
    ["missing id", jsonResponse({ success: true })],
  ])("locks %s as outcome_unknown without retry", async (_label, step) => {
    const fetchImpl = sequenceFetch([step]);
    const fixture = await createFixture({ fetchImpl });
    const response = await createReply(fixture).expect(502);
    expect(response.body.error.code).toBe("provider_reply_outcome_unknown");
    expect(
      (await fixture.engagementStore.get(fixture.event.id, OWNER))?.status,
    ).toBe("replying");
    await createReply(fixture, "retry-key").expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("releases both claims after a known non-408 4xx", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ error: { message: "bad request" } }, 400),
      jsonResponse({ id: "provider-reply-after-fix" }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    expect((await createReply(fixture, "bad-key")).body.error.code).toBe(
      "provider_error",
    );
    expect(
      (await fixture.engagementStore.get(fixture.event.id, OWNER))?.status,
    ).toBe("new");
    await createReply(fixture, "fixed-key").expect(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("locks provider success when local reply completion fails", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "provider-reply-local-failure" }),
    ]);
    const engagementStore = createMemoryEngagementStore();
    const original = engagementStore.completeReply.bind(engagementStore);
    engagementStore.completeReply = async () => {
      throw new Error("database unavailable");
    };
    const fixture = await createFixture({ fetchImpl, engagementStore });
    const response = await createReply(fixture).expect(502);
    expect(response.body.error.code).toBe("moderation_receipt_save_failed");
    expect(
      (await engagementStore.get(fixture.event.id, OWNER))?.status,
    ).toBe("replying");
    await createReply(fixture, "retry-after-local-failure").expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    engagementStore.completeReply = original;
  });
});

describe("POST /v1/inbox/:id/visibility", () => {
  it("uses exact hide/unhide URLs and confirms only matching readback", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ success: true }),
      jsonResponse({ hidden: true }),
      jsonResponse({ success: true }),
      jsonResponse({ hidden: false }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    const hide = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-1")
      .send({ hidden: true })
      .expect(200);
    expect(hide.body.event).toMatchObject({
      status: "new",
      providerHidden: true,
      visibilityUpdatedAt: expect.any(String),
    });
    const hideReplay = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-1")
      .send({ hidden: true })
      .expect(200);
    expect(hideReplay.body.replayed).toBe(true);
    const mismatch = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-1")
      .send({ hidden: false })
      .expect(409);
    expect(mismatch.body.error.code).toBe("idempotency_key_reused");
    const unhide = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "unhide-1")
      .send({ hidden: false })
      .expect(200);
    expect(unhide.body.event).toMatchObject({
      status: "new",
      providerHidden: false,
    });
    const supersededHideReplay = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-1")
      .send({ hidden: true })
      .expect(409);
    expect(supersededHideReplay.body).toMatchObject({
      ok: false,
      error: { code: "moderation_action_superseded" },
      event: { providerHidden: false },
      moderation: { desiredHidden: true, status: "confirmed" },
      replayed: true,
      superseded: true,
    });

    const calls = (
      fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }
    ).mock.calls;
    expect(calls).toHaveLength(4);
    expect(calls[0]?.[0]).toBe(
      "https://graph.instagram.com/comment-native-1?hide=true",
    );
    expect(calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: { Authorization: `Bearer ${COMMENTS_TOKEN}` },
    });
    expect(calls[0]?.[1].body).toBeUndefined();
    expect(calls[1]?.[0]).toBe(
      "https://graph.instagram.com/v25.0/comment-native-1?fields=hidden",
    );
    expect(calls[1]?.[1].method).toBe("GET");
    expect(calls[2]?.[0]).toBe(
      "https://graph.instagram.com/comment-native-1?hide=false",
    );
  });

  it.each([
    ["timeout", new Error("timeout")],
    ["HTTP 408", jsonResponse({}, 408)],
    ["HTTP 503", jsonResponse({}, 503)],
    ["invalid JSON", textResponse("invalid")],
  ])("reconciles ambiguous %s by absolute readback", async (_label, step) => {
    const fetchImpl = sequenceFetch([step, jsonResponse({ hidden: true })]);
    const fixture = await createFixture({ fetchImpl });
    const response = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-reconciled")
      .send({ hidden: true })
      .expect(200);
    expect(response.body.moderation.status).toBe("confirmed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("locks a mismatched readback and never retries under another key", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({}, 503),
      jsonResponse({ hidden: false }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    const first = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-unknown")
      .send({ hidden: true })
      .expect(502);
    expect(first.body.error.code).toBe("moderation_outcome_unknown");
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-other-key")
      .send({ hidden: true })
      .expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("safely rejects a known 4xx and permits a corrected new claim", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ error: { message: "permission" } }, 403),
      jsonResponse({ success: true }),
      jsonResponse({ hidden: true }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-rejected")
      .send({ hidden: true })
      .expect(502);
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-corrected")
      .send({ hidden: true })
      .expect(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("fails closed when a definitive rejection cannot release its claim", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ error: { message: "permission" } }, 403),
    ]);
    const moderationStore = createMemoryInstagramCommentModerationStore();
    moderationStore.finish = async () => {
      throw new Error("ledger unavailable");
    };
    const fixture = await createFixture({ fetchImpl, moderationStore });
    const first = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-release-failure")
      .send({ hidden: true })
      .expect(502);
    expect(first.body.error.code).toBe("moderation_action_locked");
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-release-failure-retry")
      .send({ hidden: true })
      .expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("locks a confirmed provider state when local visibility completion fails", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ success: true }),
      jsonResponse({ hidden: true }),
    ]);
    const engagementStore = createMemoryEngagementStore();
    engagementStore.setProviderVisibility = async () => {
      throw new Error("database unavailable");
    };
    const fixture = await createFixture({ fetchImpl, engagementStore });
    const first = await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-local-failure")
      .send({ hidden: true })
      .expect(502);
    expect(first.body.error.code).toBe("moderation_receipt_save_failed");
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "hide-local-failure-retry")
      .send({ hidden: true })
      .expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not expose another tenant's target or accept non-boolean state", async () => {
    const fetchImpl = sequenceFetch([]);
    const fixture = await createFixture({ fetchImpl });
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", "different-key")
      .set("idempotency-key", "cross-tenant")
      .send({ hidden: true })
      .expect(404);
    await request(fixture.app)
      .post(`/v1/inbox/${fixture.event.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "bad-hidden")
      .send({ hidden: "true" })
      .expect(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("DELETE /v1/inbox/:id/reply", () => {
  it("deletes only the stored app-created reply and keeps a redacted tombstone", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "stored-app-reply" }),
      jsonResponse({ success: true }),
    ]);
    const fixture = await createFixture({ fetchImpl });
    await createReply(fixture).expect(200);
    const deleted = await request(fixture.app)
      .delete(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "delete-reply-1")
      .send({ replyId: "attacker-supplied-id" })
      .expect(200);
    expect(deleted.body.event).toMatchObject({
      status: "replied",
      replyDeletedAt: expect.any(String),
      replyProviderIdFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(deleted.body.event.repliedPostId).toBeUndefined();
    expect(deleted.body.event.repliedText).toBeUndefined();
    const calls = (
      fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }
    ).mock.calls;
    expect(calls[1]?.[0]).toBe(
      "https://graph.instagram.com/stored-app-reply",
    );
    expect(calls[1]?.[0]).not.toContain("attacker-supplied-id");
    expect(calls[1]?.[1]).toMatchObject({
      method: "DELETE",
      headers: { Authorization: `Bearer ${COMMENTS_TOKEN}` },
    });
    expect(calls[1]?.[1].body).toBeUndefined();

    const replay = await request(fixture.app)
      .delete(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "delete-reply-1")
      .expect(200);
    expect(replay.body.replayed).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["network timeout", new Error("timeout")],
    ["HTTP 408", jsonResponse({}, 408)],
    ["HTTP 503", jsonResponse({}, 503)],
    ["invalid JSON", textResponse("invalid")],
    ["missing success", jsonResponse({})],
    ["success false", jsonResponse({ success: false })],
  ])("locks ambiguous %s and never turns a later 404 into success", async (_label, deleteStep) => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "stored-app-reply" }),
      deleteStep,
      jsonResponse({ error: { message: "not found" } }, 404),
    ]);
    const fixture = await createFixture({ fetchImpl });
    await createReply(fixture).expect(200);
    const first = await request(fixture.app)
      .delete(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "delete-unknown")
      .expect(502);
    expect(first.body.error.code).toBe("moderation_outcome_unknown");
    const retry = await request(fixture.app)
      .delete(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "delete-later-404")
      .expect(409);
    expect(retry.body.error.code).toBe("moderation_action_locked");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(
      (await fixture.engagementStore.get(fixture.event.id, OWNER))
        ?.repliedPostId,
    ).toBe("stored-app-reply");
  });

  it("treats a fresh 404 as rejection, never confirmation", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "stored-app-reply" }),
      jsonResponse({ error: { message: "not found" } }, 404),
    ]);
    const fixture = await createFixture({ fetchImpl });
    await createReply(fixture).expect(200);
    const response = await request(fixture.app)
      .delete(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "delete-404")
      .expect(502);
    expect(response.body.error.code).toBe("provider_error");
    expect(response.body.moderation.status).toBe("rejected");
    expect(
      (await fixture.engagementStore.get(fixture.event.id, OWNER))
        ?.repliedPostId,
    ).toBe("stored-app-reply");
  });

  it("locks a provider-confirmed delete when local redaction fails", async () => {
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "stored-app-reply" }),
      jsonResponse({ success: true }),
    ]);
    const engagementStore = createMemoryEngagementStore();
    const fixture = await createFixture({ fetchImpl, engagementStore });
    await createReply(fixture).expect(200);
    engagementStore.completeReplyDeletion = async () => {
      throw new Error("database unavailable");
    };
    const first = await request(fixture.app)
      .delete(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "delete-local-failure")
      .expect(502);
    expect(first.body.error.code).toBe("moderation_receipt_save_failed");
    await request(fixture.app)
      .delete(`/v1/inbox/${fixture.event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "delete-local-failure-retry")
      .expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("pre-provider moderation fence", () => {
  it.each(["reply_create", "visibility_set", "reply_delete"] as const)(
    "skips the %s Graph write when renewal loses to deletion",
    async (operation) => {
      const moderationStore = createMemoryInstagramCommentModerationStore();
      const renew = vi
        .spyOn(moderationStore, "renew")
        .mockResolvedValue(false);
      const fetchImpl = vi.fn(async () => jsonResponse({ success: true })) as
        unknown as typeof fetch;
      const fixture = await createFixture({ fetchImpl, moderationStore });
      let response;
      if (operation === "reply_create") {
        response = await createReply(fixture, "fenced-reply");
      } else if (operation === "visibility_set") {
        response = await request(fixture.app)
          .post(`/v1/inbox/${fixture.event.id}/visibility`)
          .set("x-api-key", KEY)
          .set("idempotency-key", "fenced-visibility")
          .send({ hidden: true });
      } else {
        await fixture.engagementStore.setStatus(
          fixture.event.id,
          OWNER,
          "replied",
          "stored-reply-for-fence",
        );
        response = await request(fixture.app)
          .delete(`/v1/inbox/${fixture.event.id}/reply`)
          .set("x-api-key", KEY)
          .set("idempotency-key", "fenced-delete");
      }

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe("moderation_action_fenced");
      expect(response.body.error.message).toMatch(/no provider action/i);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("fails closed when renewal storage is unavailable", async () => {
    const moderationStore = createMemoryInstagramCommentModerationStore();
    vi.spyOn(moderationStore, "renew").mockRejectedValue(
      new Error("database unavailable"),
    );
    const fetchImpl = vi.fn(async () => jsonResponse({ id: "must-not-run" })) as
      unknown as typeof fetch;
    const fixture = await createFixture({ fetchImpl, moderationStore });

    const response = await createReply(fixture, "renewal-unavailable");
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("moderation_fence_unavailable");
    expect(response.body.error.message).toMatch(/no provider action/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("reviewer flow", () => {
  it("runs webhook → reply → hide → unhide → delete-reply without coupling states", async () => {
    const appSecret = "comments-review-app-secret";
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: OWNER,
      provider: "instagram_comments",
      handle: "@musenexus.studio · Comments",
      credentials: {
        accessToken: "generic-decoy",
        commentsAccessToken: COMMENTS_TOKEN,
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        userId: "comments-app-user",
        appScopedUserId: "comments-app-user",
        instagramUserId: "ig-comments-account",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        useCase: "comments",
      },
    });
    const engagementStore = createMemoryEngagementStore();
    const fetchImpl = sequenceFetch([
      jsonResponse({ id: "review-reply-id" }),
      jsonResponse({ success: true }),
      jsonResponse({ hidden: true }),
      jsonResponse({ success: true }),
      jsonResponse({ hidden: false }),
      jsonResponse({ success: true }),
    ]);
    const app = createApp({
      apiKeys: [KEY],
      adapter: createTestAdapter(),
      connectionsStore,
      engagementStore,
      instagramCommentsOAuth: { appSecret, fetchImpl },
      instagramCommentsWebhookVerifyToken: "comments-review-verify",
    });
    const payload = JSON.stringify({
      object: "instagram",
      entry: [
        {
          id: "ig-comments-account",
          time: 1751900000,
          changes: [
            {
              field: "comments",
              value: {
                id: "review-comment-id",
                text: "Reviewer comment",
                from: { id: "reviewer", username: "meta_reviewer" },
                media: { id: "review-media" },
              },
            },
          ],
        },
      ],
    });
    await request(app)
      .post("/v1/webhooks/instagram-comments")
      .set("content-type", "application/json")
      .set(
        "x-hub-signature-256",
        signMetaWebhookPayloadForTest(payload, appSecret),
      )
      .send(payload)
      .expect(200);
    const [event] = await engagementStore.list(OWNER);
    expect(event?.externalId).toBe("review-comment-id");

    await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "review-reply")
      .send({ text: "Reviewer reply" })
      .expect(200);
    await request(app)
      .post(`/v1/inbox/${event!.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "review-hide")
      .send({ hidden: true })
      .expect(200);
    await request(app)
      .post(`/v1/inbox/${event!.id}/visibility`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "review-unhide")
      .send({ hidden: false })
      .expect(200);
    const deleted = await request(app)
      .delete(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "review-delete")
      .expect(200);
    expect(deleted.body.event).toMatchObject({
      status: "replied",
      providerHidden: false,
      replyDeletedAt: expect.any(String),
    });
    expect(deleted.body.event.repliedPostId).toBeUndefined();
    const supersededReplyReplay = await request(app)
      .post(`/v1/inbox/${event!.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "review-reply")
      .send({ text: "Reviewer reply" })
      .expect(409);
    expect(supersededReplyReplay.body).toMatchObject({
      ok: false,
      error: { code: "moderation_action_superseded" },
      event: { replyDeletedAt: expect.any(String) },
      moderation: { operation: "reply_create", status: "confirmed" },
      replayed: true,
      superseded: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });
});
