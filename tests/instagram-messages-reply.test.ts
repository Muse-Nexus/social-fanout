import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import {
  createMemoryInstagramMessagesOperationStore,
  type InstagramMessagesOperationStore,
} from "../src/lib/instagram-messages-operation-store.js";
import {
  createMemoryInstagramMessagesSendStore,
  fingerprintInstagramMessagesSendRequest,
  fingerprintInstagramMessagesSendValue,
  instagramMessagesReplyWindow,
  INSTAGRAM_MESSAGES_STALE_SEND_MS,
  INSTAGRAM_MESSAGES_STANDARD_REPLY_WINDOW_MS,
  type InstagramMessagesSendStore,
} from "../src/lib/instagram-messages-send-store.js";
import {
  INSTAGRAM_MESSAGES_OAUTH_SCOPES,
  INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS,
} from "../src/providers/instagram-messages.js";
import { createTestAdapter } from "./helpers.js";

const KEY = "messages-reply-owner";
const OWNER = fingerprintApiKey(KEY);

function activeCredentials(overrides: Record<string, unknown> = {}) {
  return {
    userId: "messages-app-user",
    appScopedUserId: "messages-app-user",
    instagramUserId: "ig-professional-42",
    messagesAccessToken: "dedicated-messages-token",
    messagesExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1_000,
    messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES],
    messagesGrantedViaOAuth: true,
    messagesGrantState: "active",
    useCase: "messages",
    accessToken: "publishing-token-must-not-be-used",
    commentsAccessToken: "comments-token-must-not-be-used",
    ...overrides,
  };
}

async function fixture(options: {
  fetchImpl?: typeof fetch;
  providerOccurredAt?: string | null;
  receivedAt?: string;
  credentials?: Record<string, unknown>;
  operationNow?: () => number;
  sendNow?: () => number;
  wrapSendStore?: (
    store: InstagramMessagesSendStore,
    context: {
      connectionsStore: ReturnType<typeof createMemoryConnectionsStore>;
      engagementStore: ReturnType<typeof createMemoryEngagementStore>;
      connectionId: string;
      eventId: string;
    },
  ) => InstagramMessagesSendStore;
} = {}) {
  const connectionsStore = createMemoryConnectionsStore();
  const connection = await connectionsStore.create({
    apiKeyId: OWNER,
    provider: "instagram_messages",
    handle: "@musenexus.studio · Messages",
    credentials: options.credentials ?? activeCredentials(),
  });
  const engagementStore = createMemoryEngagementStore();
  const now = Date.now();
  const event = await engagementStore.ingest({
    connectionId: connection.id,
    apiKeyFingerprint: OWNER,
    provider: "instagram_messages",
    platform: "instagram",
    eventType: "message",
    externalId: "signed-inbound-mid",
    pageId: "ig-professional-42",
    authorId: "ig-scoped-customer",
    text: "Can you help?",
    raw: {},
    ...(options.providerOccurredAt === null
      ? {}
      : {
          providerOccurredAt:
            options.providerOccurredAt ??
            new Date(now - 60_000).toISOString(),
        }),
    receivedAt: options.receivedAt ?? new Date(now - 30_000).toISOString(),
  });
  const fetchImpl =
    options.fetchImpl ??
    (vi.fn(async () =>
      Response.json({
        recipient_id: "ig-scoped-customer",
        message_id: "provider-outbound-mid",
      })) as unknown as typeof fetch);
  const operationStore = createMemoryInstagramMessagesOperationStore({
    connectionsStore,
    ...(options.operationNow ? { now: options.operationNow } : {}),
  });
  const baseSendStore = createMemoryInstagramMessagesSendStore({
    engagementStore,
    connectionsStore,
    operationStore,
    ...(options.sendNow ? { now: options.sendNow } : {}),
  });
  const sendStore = options.wrapSendStore
    ? options.wrapSendStore(baseSendStore, {
        connectionsStore,
        engagementStore,
        connectionId: connection.id,
        eventId: event!.id,
      })
    : baseSendStore;
  const app = createApp({
    apiKeys: [KEY],
    adapter: createTestAdapter(),
    connectionsStore,
    engagementStore,
    instagramMessagesOperationStore: operationStore,
    instagramMessagesSendStore: sendStore,
    instagramMessagesOAuth: {
      apiVersion: "v25.0",
      fetchImpl,
    },
  });
  return {
    app,
    connectionsStore,
    engagementStore,
    connection,
    event: event!,
    fetchImpl,
    operationStore,
    sendStore,
  };
}

function afterClaim(
  store: InstagramMessagesSendStore,
  effect: () => Promise<void>,
): InstagramMessagesSendStore {
  return {
    ...store,
    async claim(input) {
      const result = await store.claim(input);
      if (result.kind === "claimed") await effect();
      return result;
    },
  };
}

describe("Instagram Messages outbound reply", () => {
  it("renews before the send ledger binds its token, then replays the receipt without renewal", async () => {
    const paths: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input)); paths.push(url.pathname);
      if (url.pathname === "/refresh_access_token") {
        expect(url.searchParams.get("access_token")).toBe("dedicated-messages-token");
        return Response.json({ access_token: "renewed-messages", expires_in: 5_184_000 });
      }
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer renewed-messages");
      if (url.pathname === "/v25.0/me") return Response.json({ id: "messages-app-user", user_id: "ig-professional-42" });
      expect(url.pathname).toBe("/v25.0/ig-professional-42/messages");
      return Response.json({ recipient_id: "ig-scoped-customer", message_id: "renewed-send-receipt" });
    }) as unknown as typeof fetch;
    const context = await fixture({ credentials: activeCredentials({ messagesExpiresAt: Date.now() + 60_000 }), fetchImpl });
    const send = () => request(context.app).post(`/v1/inbox/${context.event.id}/reply`)
      .set("x-api-key", KEY).set("idempotency-key", "renewed-send").send({ text: "Hello" });
    await send().expect(200);
    expect(paths).toEqual(["/refresh_access_token", "/v25.0/me", "/v25.0/ig-professional-42/messages"]);
    await context.connectionsStore.updateCredentials!(context.connection.id, { messagesExpiresAt: Date.now() - 1 });
    const replay = await send().expect(200);
    expect(replay.body.send.status).toBe("confirmed");
    expect(paths).toHaveLength(3);
  });

  it("retains an unclaimed event on transient renewal failure and safely retries the same idempotency key", async () => {
    let unavailable = true;
    let sends = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/refresh_access_token") return unavailable
        ? Response.json({ error: { message: "fixture provider detail" } }, { status: 503 })
        : Response.json({ access_token: "renewed-messages", expires_in: 5_184_000 });
      if (url.pathname === "/v25.0/me") return Response.json({ id: "messages-app-user", user_id: "ig-professional-42" });
      sends++;
      return Response.json({ recipient_id: "ig-scoped-customer", message_id: "later-send-receipt" });
    }) as unknown as typeof fetch;
    const context = await fixture({ credentials: activeCredentials({ messagesExpiresAt: Date.now() + 60_000 }), fetchImpl });
    const send = () => request(context.app).post(`/v1/inbox/${context.event.id}/reply`)
      .set("x-api-key", KEY).set("idempotency-key", "retry-renewal").send({ text: "Hello" });
    const failed = await send().expect(503);
    expect(failed.body.error.code).toBe("messages_renewal_unavailable");
    expect(JSON.stringify(failed.body)).not.toMatch(/dedicated-messages-token|fixture provider detail/);
    expect((await context.engagementStore.get(context.event.id, OWNER))?.status).toBe("new");
    expect(sends).toBe(0);
    unavailable = false;
    await send().expect(200);
    expect(sends).toBe(1);
  });

  it("does not send when renewal returns another account even if the old token is unexpired", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/refresh_access_token") return Response.json({ access_token: "other-token", expires_in: 5_184_000 });
      expect(url.pathname).toBe("/v25.0/me");
      return Response.json({ id: "other-app-user", user_id: "other-professional" });
    }) as unknown as typeof fetch;
    const context = await fixture({ credentials: activeCredentials({ messagesExpiresAt: Date.now() + 60_000 }), fetchImpl });
    const response = await request(context.app).post(`/v1/inbox/${context.event.id}/reply`)
      .set("x-api-key", KEY).set("idempotency-key", "wrong-refresh-account").send({ text: "Hello" }).expect(409);
    expect(response.body.error.code).toBe("messages_grant_unavailable");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((await context.connectionsStore.getCredentials(context.connection.id))?.messagesAccessToken).toBe("dedicated-messages-token");
  });

  it("derives the recipient from the signed event and stores only a receipt fingerprint", async () => {
    const { app, engagementStore, event, fetchImpl } = await fixture();

    const injectedRecipient = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "recipient-injection")
      .send({ text: "Hello", recipient: { id: "attacker-target" } })
      .expect(400);
    expect(injectedRecipient.body.error.message).toMatch(/signed inbound/i);
    expect(fetchImpl).not.toHaveBeenCalled();

    const response = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "message-reply-1")
      .send({ text: "Yes — happy to help." })
      .expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      event: {
        id: event.id,
        status: "replied",
        repliedText: "Yes — happy to help.",
      },
      send: {
        status: "confirmed",
        providerHttpStatus: 200,
        providerReceiptFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        replyWindowAnchor: expect.any(String),
        replyWindowExpiresAt: expect.any(String),
      },
    });
    expect(response.body.event.repliedPostId).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain("provider-outbound-mid");
    expect(JSON.stringify(response.body)).not.toContain(
      "dedicated-messages-token",
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(String(url)).toBe(
      "https://graph.instagram.com/v25.0/ig-professional-42/messages",
    );
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Bearer dedicated-messages-token",
        "Content-Type": "application/json",
      },
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      recipient: { id: "ig-scoped-customer" },
      message: { text: "Yes — happy to help." },
    });
    expect(String(init?.body)).not.toContain("attacker-target");
    expect(init?.headers).not.toMatchObject({
      Authorization: "Bearer publishing-token-must-not-be-used",
    });

    const stored = await engagementStore.get(event.id, OWNER);
    expect(stored).toMatchObject({
      status: "replied",
      repliedText: "Yes — happy to help.",
      replyProviderIdFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(stored?.repliedPostId).toBeUndefined();

    const replay = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "message-reply-1")
      .send({ text: "Yes — happy to help." })
      .expect(200);
    expect(replay.body.replayed).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const secondKey = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "message-reply-2")
      .send({ text: "A duplicate reply" })
      .expect(409);
    expect(secondKey.body.error.code).toBe("already_replied");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("accepts equivalent PostgREST reply-window timezone representations", async () => {
    const { app, event, fetchImpl } = await fixture({
      wrapSendStore: (store) => ({
        ...store,
        async claim(input) {
          const result = await store.claim(input);
          if (result.kind !== "claimed") return result;
          return {
            ...result,
            action: {
              ...result.action,
              replyWindowAnchor: result.action.replyWindowAnchor.replace(
                /Z$/,
                "+00:00",
              ),
              replyWindowExpiresAt:
                result.action.replyWindowExpiresAt.replace(/Z$/, "+00:00"),
            },
          };
        },
      }),
    });

    const response = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "postgrest-offset-window")
      .send({ text: "Equivalent timestamps should send." })
      .expect(200);

    expect(response.body.send.status).toBe("confirmed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "malformed",
      mutate: () => "not-a-timestamp",
    },
    {
      label: "different-instant",
      mutate: (value: string) =>
        new Date(Date.parse(value) + 1).toISOString(),
    },
  ])("rejects a $label claimed reply-window receipt", async ({ mutate }) => {
    const { app, event, fetchImpl } = await fixture({
      wrapSendStore: (store) => ({
        ...store,
        async claim(input) {
          const result = await store.claim(input);
          if (result.kind !== "claimed") return result;
          return {
            ...result,
            action: {
              ...result.action,
              replyWindowAnchor: mutate(result.action.replyWindowAnchor),
            },
          };
        },
      }),
    });

    const response = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", `changed-window-${event.id}`)
      .send({ text: "This must stay local." })
      .expect(409);

    expect(response.body.error.code).toBe(
      "message_reply_window_binding_changed",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requires idempotency and fails closed without a provider reply-window anchor", async () => {
    const { app, event, fetchImpl } = await fixture({
      providerOccurredAt: null,
    });
    await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .send({ text: "No key" })
      .expect(400);
    const noWindow = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "missing-window")
      .send({ text: "Should not send" })
      .expect(409);
    expect(noWindow.body.error.code).toBe(
      "message_reply_window_unavailable",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the earlier provider/receipt time and rejects an expired window", async () => {
    const providerOccurredAt = new Date(
      Date.now() - INSTAGRAM_MESSAGES_STANDARD_REPLY_WINDOW_MS - 5_000,
    ).toISOString();
    const { app, event, fetchImpl } = await fixture({
      providerOccurredAt,
      receivedAt: new Date().toISOString(),
    });
    const expired = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "expired-window")
      .send({ text: "Too late" })
      .expect(409);
    expect(expired.body.error.code).toBe("message_reply_window_expired");
    expect(fetchImpl).not.toHaveBeenCalled();

    expect(
      instagramMessagesReplyWindow({
        providerOccurredAt,
        receivedAt: new Date().toISOString(),
      })?.anchorMs,
    ).toBe(Date.parse(providerOccurredAt));
  });

  it("locks an ambiguous provider outcome across both same-key and new-key retries", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { message: "temporary provider failure" } },
        { status: 503 },
      ),
    ) as unknown as typeof fetch;
    const { app, event, engagementStore } = await fixture({ fetchImpl });

    const first = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "ambiguous-send")
      .send({ text: "One attempt only" })
      .expect(502);
    expect(first.body.error.code).toBe("provider_message_outcome_unknown");
    expect((await engagementStore.get(event.id, OWNER))?.status).toBe(
      "replying",
    );

    const sameKey = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "ambiguous-send")
      .send({ text: "One attempt only" })
      .expect(409);
    expect(sameKey.body.error.code).toBe("message_send_locked");

    const newKey = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "ambiguous-send-new-key")
      .send({ text: "Try to bypass the lock" })
      .expect(409);
    expect(newKey.body.error.code).toBe("message_send_locked");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("releases a definitive rejection but binds the original idempotency key", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: { message: "bad request" } }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          recipient_id: "ig-scoped-customer",
          message_id: "corrected-provider-mid",
        }),
      ) as unknown as typeof fetch;
    const { app, event } = await fixture({ fetchImpl });

    const rejected = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "rejected-send")
      .send({ text: "Rejected text" })
      .expect(502);
    expect(rejected.body.error.code).toBe("provider_error");

    const replay = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "rejected-send")
      .send({ text: "Rejected text" })
      .expect(409);
    expect(replay.body.error.code).toBe("message_send_rejected");

    const corrected = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "corrected-send")
      .send({ text: "Corrected text" })
      .expect(200);
    expect(corrected.body.send.status).toBe("confirmed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("purges the connection-scoped send ledger and its fingerprinted idempotency index", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: { message: "bad request" } }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          recipient_id: "ig-scoped-customer",
          message_id: "after-local-purge",
        }),
      ) as unknown as typeof fetch;
    const { app, event, sendStore, connection } = await fixture({ fetchImpl });
    const idempotencyKey = "raw-idempotency-value-must-not-survive-deletion";

    await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", idempotencyKey)
      .send({ text: "Rejected before deletion" })
      .expect(502);

    await expect(
      sendStore.deleteByConnectionIds([connection.id]),
    ).resolves.toBe(1);
    await expect(
      sendStore.deleteByConnectionIds([connection.id]),
    ).resolves.toBe(0);

    const afterPurge = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", idempotencyKey)
      .send({ text: "Rejected before deletion" })
      .expect(200);
    expect(afterPurge.body.send.status).toBe("confirmed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not call Instagram without an active dedicated Messages grant", async () => {
    const { app, event, fetchImpl } = await fixture({
      credentials: activeCredentials({
        messagesAccessToken: "",
        messagesGrantState: "reconnect_required",
      }),
    });
    const response = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "inactive-grant")
      .send({ text: "Should not send" })
      .expect(409);
    expect(response.body.error.code).toBe("messages_grant_unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows only one provider POST across concurrent sends", async () => {
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await providerGate;
      return Response.json({
        recipient_id: "ig-scoped-customer",
        message_id: "concurrent-provider-mid",
      });
    }) as unknown as typeof fetch;
    const { app, event } = await fixture({ fetchImpl });

    const first = request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "concurrent-send")
      .send({ text: "Only once" })
      .then((response) => response);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const second = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "concurrent-send")
      .send({ text: "Only once" })
      .expect(409);
    expect(second.body.error.code).toBe("message_send_locked");
    releaseProvider();
    expect((await first).status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("allows only one provider POST across different idempotency keys", async () => {
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await providerGate;
      return Response.json({
        recipient_id: "ig-scoped-customer",
        message_id: "different-key-provider-mid",
      });
    }) as unknown as typeof fetch;
    const { app, event } = await fixture({ fetchImpl });

    const first = request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "concurrent-first-key")
      .send({ text: "Only one outbound reply" })
      .then((response) => response);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const second = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "concurrent-second-key")
      .send({ text: "Attempted bypass" })
      .expect(409);
    expect(second.body.error.code).toBe("message_send_locked");
    releaseProvider();
    expect((await first).status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects over-limit text before claiming or calling Instagram", async () => {
    const { app, event, engagementStore, fetchImpl } = await fixture();

    const response = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "over-limit-message")
      .send({
        text: "x".repeat(INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS + 1),
      })
      .expect(400);

    expect(response.body.error.code).toBe("invalid_request");
    expect(response.body.error.message).toContain(
      String(INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await engagementStore.get(event.id, OWNER))?.status).toBe("new");
  });

  it.each([
    {
      label: "HTTP 408",
      reply: async () =>
        Response.json({ error: { message: "timeout" } }, { status: 408 }),
    },
    {
      label: "HTTP 429",
      reply: async () =>
        Response.json({ error: { message: "rate limited" } }, { status: 429 }),
    },
    {
      label: "HTTP 500",
      reply: async () =>
        Response.json({ error: { message: "server error" } }, { status: 500 }),
    },
    {
      label: "transport failure",
      reply: async (): Promise<Response> => {
        throw new Error("connection reset after write");
      },
    },
    {
      label: "malformed successful response",
      reply: async () =>
        Response.json({ recipient_id: "ig-scoped-customer" }, { status: 200 }),
    },
    {
      label: "response read failure",
      reply: async () =>
        ({
          status: 200,
          ok: true,
          text: async () => {
            throw new Error("body stream failed");
          },
        }) as unknown as Response,
    },
  ])("locks an ambiguous $label outcome", async ({ reply }) => {
    const fetchImpl = vi.fn(reply) as unknown as typeof fetch;
    const { app, event, engagementStore } = await fixture({ fetchImpl });

    const first = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "ambiguous-matrix")
      .send({ text: "Do not duplicate" })
      .expect(502);
    expect(first.body.error.code).toBe("provider_message_outcome_unknown");
    expect((await engagementStore.get(event.id, OWNER))?.status).toBe(
      "replying",
    );

    const replay = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "ambiguous-matrix")
      .send({ text: "Do not duplicate" })
      .expect(409);
    expect(replay.body.error.code).toBe("message_send_locked");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("locks an unexpected provider-helper throw after the external edge", async () => {
    const response = {
      status: 200,
      text: async () =>
        JSON.stringify({
          recipient_id: "ig-scoped-customer",
          message_id: "provider-may-have-sent",
        }),
      get ok(): boolean {
        throw new Error("unexpected response implementation failure");
      },
    } as unknown as Response;
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;
    const { app, event } = await fixture({ fetchImpl });

    const first = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "helper-threw")
      .send({ text: "Treat this as ambiguous" })
      .expect(502);
    expect(first.body.error.code).toBe("provider_message_outcome_unknown");

    const replay = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "helper-threw")
      .send({ text: "Treat this as ambiguous" })
      .expect(409);
    expect(replay.body.error.code).toBe("message_send_locked");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["token", { messagesAccessToken: "rotated-token" }],
    ["receiving account", { instagramUserId: "different-page" }],
    ["grant", { messagesGrantState: "reconnect_required" }],
  ] as const)(
    "fails closed when the Messages %s rotates after claim",
    async (_label, patch) => {
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      const { app, event, engagementStore } = await fixture({
        fetchImpl,
        wrapSendStore: (store, context) =>
          afterClaim(store, async () => {
            await context.connectionsStore.updateCredentials?.(
              context.connectionId,
              patch,
            );
          }),
      });

      const response = await request(app)
        .post(`/v1/inbox/${event.id}/reply`)
        .set("x-api-key", KEY)
        .set("idempotency-key", `rotated-${_label}`)
        .send({ text: "Do not send with a changed grant" })
        .expect(409);

      expect(response.body.error.code).toBe("messages_grant_unavailable");
      expect(fetchImpl).not.toHaveBeenCalled();
      expect((await engagementStore.get(event.id, OWNER))?.status).toBe("new");
    },
  );

  it("replays a committed confirmation after the finish response is lost", async () => {
    let loseConfirmedFinishResponse = true;
    const { app, event, fetchImpl } = await fixture({
      wrapSendStore: (store) => ({
        ...store,
        async finish(input) {
          const completed = await store.finish(input);
          if (
            loseConfirmedFinishResponse &&
            input.status === "confirmed" &&
            completed
          ) {
            loseConfirmedFinishResponse = false;
            throw new Error("finish response lost after commit");
          }
          return completed;
        },
      }),
    });

    const first = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "lost-finish-response")
      .send({ text: "Send exactly once" })
      .expect(502);
    expect(first.body.error.code).toBe("message_receipt_save_failed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const replay = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "lost-finish-response")
      .send({ text: "Send exactly once" })
      .expect(200);
    expect(replay.body).toMatchObject({
      ok: true,
      replayed: true,
      send: { status: "confirmed" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails closed at the exact 24-hour boundary", async () => {
    const nowMs = Date.now();
    const anchor = new Date(
      nowMs - INSTAGRAM_MESSAGES_STANDARD_REPLY_WINDOW_MS,
    ).toISOString();
    const { operationStore, sendStore, connection, event } = await fixture({
      providerOccurredAt: anchor,
      receivedAt: anchor,
      operationNow: () => nowMs,
      sendNow: () => nowMs,
    });
    const gate = await operationStore.claim({
      connectionId: connection.id,
      operation: "send",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(gate.kind).toBe("claimed");
    if (gate.kind !== "claimed") throw new Error("send fence was not claimed");

    await expect(
      sendStore.claim({
        reservation: gate.reservation,
        apiKeyFingerprint: OWNER,
        engagementEventId: event.id,
        recipientFingerprint: fingerprintInstagramMessagesSendValue(
          event.authorId!,
        ),
        idempotencyKey: "exact-window-boundary",
        requestFingerprint: fingerprintInstagramMessagesSendRequest([
          event.id,
          "boundary",
        ]),
      }),
    ).resolves.toEqual({ kind: "window_expired" });
  });

  it("rejects wholly future reply anchors but uses an earlier receipt time", async () => {
    const nowMs = Date.now();
    const future = new Date(nowMs + 60_000).toISOString();
    expect(
      instagramMessagesReplyWindow(
        { providerOccurredAt: future, receivedAt: future },
        nowMs,
      ),
    ).toBeUndefined();

    const receivedAt = new Date(nowMs - 30_000).toISOString();
    expect(
      instagramMessagesReplyWindow(
        { providerOccurredAt: future, receivedAt },
        nowMs,
      )?.anchorMs,
    ).toBe(Date.parse(receivedAt));

    const { app, event, fetchImpl } = await fixture({
      providerOccurredAt: future,
      receivedAt: future,
    });
    const response = await request(app)
      .post(`/v1/inbox/${event.id}/reply`)
      .set("x-api-key", KEY)
      .set("idempotency-key", "future-window")
      .send({ text: "Do not send into a future window" })
      .expect(409);
    expect(response.body.error.code).toBe(
      "message_reply_window_unavailable",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("turns a stale send into outcome-unknown before another operation", async () => {
    let nowMs = Date.now();
    const { operationStore, sendStore, connection, event } = await fixture({
      operationNow: () => nowMs,
      sendNow: () => nowMs,
    });
    const sendGate = await operationStore.claim({
      connectionId: connection.id,
      operation: "send",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(sendGate.kind).toBe("claimed");
    if (sendGate.kind !== "claimed") {
      throw new Error("send fence was not claimed");
    }
    const claimInput = {
      reservation: sendGate.reservation,
      apiKeyFingerprint: OWNER,
      engagementEventId: event.id,
      recipientFingerprint: fingerprintInstagramMessagesSendValue(
        event.authorId!,
      ),
      idempotencyKey: "stale-send",
      requestFingerprint: fingerprintInstagramMessagesSendRequest([
        event.id,
        "stale",
      ]),
    };
    const claimed = await sendStore.claim(claimInput);
    expect(claimed.kind).toBe("claimed");

    await expect(
      operationStore.claim({
        connectionId: connection.id,
        operation: "activation",
        expectedApiKeyFingerprint: OWNER,
      }),
    ).resolves.toMatchObject({
      kind: "blocked",
      blockingOperation: "send",
      blockingReason: "message_send_in_progress",
    });
    await expect(
      operationStore.claim({
        connectionId: connection.id,
        operation: "deletion",
        expectedApiKeyFingerprint: OWNER,
      }),
    ).resolves.toMatchObject({
      kind: "blocked",
      blockingOperation: "send",
      blockingReason: "message_send_in_progress",
    });

    nowMs += INSTAGRAM_MESSAGES_STALE_SEND_MS + 1;
    const activation = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(activation.kind).toBe("claimed");
    if (activation.kind !== "claimed") {
      throw new Error("stale send did not release its operation fence");
    }
    await operationStore.release(activation.reservation);

    const replayGate = await operationStore.claim({
      connectionId: connection.id,
      operation: "send",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(replayGate.kind).toBe("claimed");
    if (replayGate.kind !== "claimed") {
      throw new Error("replay fence was not claimed");
    }
    await expect(
      sendStore.claim({
        ...claimInput,
        reservation: replayGate.reservation,
      }),
    ).resolves.toMatchObject({
      kind: "replay",
      action: {
        status: "outcome_unknown",
        errorCode: "instagram_messages_send_claim_stale_timeout",
      },
    });
  });

  it("keeps deferred deletion ahead of activation and send recovery", async () => {
    let nowMs = Date.now();
    const { operationStore, connection } = await fixture({
      operationNow: () => nowMs,
      sendNow: () => nowMs,
    });
    const deletion = await operationStore.claim({
      connectionId: connection.id,
      operation: "deletion",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(deletion.kind).toBe("claimed");
    if (deletion.kind !== "claimed") {
      throw new Error("deletion fence was not claimed");
    }
    await expect(
      operationStore.claim({
        connectionId: connection.id,
        operation: "send",
        expectedApiKeyFingerprint: OWNER,
      }),
    ).resolves.toMatchObject({
      kind: "blocked",
      blockingOperation: "deletion",
    });
    await operationStore.markProviderUnsubscribed({
      reservation: deletion.reservation,
      expectedApiKeyFingerprint: OWNER,
    });
    await operationStore.defer(deletion.reservation);
    nowMs += INSTAGRAM_MESSAGES_STALE_SEND_MS + 1;

    for (const operation of ["activation", "send"] as const) {
      await expect(
        operationStore.claim({
          connectionId: connection.id,
          operation,
          expectedApiKeyFingerprint: OWNER,
        }),
      ).resolves.toMatchObject({
        kind: "blocked",
        blockingOperation: "deletion",
        blockingReason: "operation_in_progress",
      });
    }

    const recovery = await operationStore.claim({
      connectionId: connection.id,
      operation: "deletion",
      expectedApiKeyFingerprint: OWNER,
    });
    expect(recovery).toMatchObject({
      kind: "claimed",
      reservation: { providerUnsubscribed: true },
    });
  });

  it.each(["activation", "deletion"] as const)(
    "does not send while a Messages %s fence is active",
    async (operation) => {
      const { app, event, operationStore, connection, fetchImpl } =
        await fixture();
      const gate = await operationStore.claim({
        connectionId: connection.id,
        operation,
        expectedApiKeyFingerprint: OWNER,
      });
      expect(gate.kind).toBe("claimed");

      const response = await request(app)
        .post(`/v1/inbox/${event.id}/reply`)
        .set("x-api-key", KEY)
        .set("idempotency-key", `blocked-by-${operation}`)
        .send({ text: "Do not cross the operation fence" })
        .expect(409);
      expect(response.body.error.code).toBe("connection_messages_locked");
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );
});
