import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import { TIKTOK_COMMENTS_OAUTH_SCOPES } from "../src/providers/tiktok-comments.js";
import { createTestAdapter } from "./helpers.js";

const KEY = "tiktok-comments-test-key";
const FINGERPRINT = fingerprintApiKey(KEY);
const NOW = 1_800_000_000_000;
const REFRESH_PATH = "/open_api/v1.3/tt_user/oauth2/refresh_token/";
const HIDE_PATH = "/open_api/v1.3/business/comment/hide/";
const ROTATED = {
  access_token: "rotated-comments-access",
  refresh_token: "rotated-comments-refresh",
  expires_in: 86_400,
  refresh_token_expires_in: 31_536_000,
  open_id: "business-1",
  scope: TIKTOK_COMMENTS_OAUTH_SCOPES.join(","),
  token_type: "Bearer",
};

function ok(data: Record<string, unknown>): Response {
  return Response.json({ code: 0, message: "OK", data });
}

async function fixture(
  fetchImpl: typeof fetch,
  overrides: Record<string, unknown> = {},
) {
  const connectionsStore = createMemoryConnectionsStore();
  const credentials = {
    accessToken: "original-comments-access",
    refreshToken: "original-comments-refresh",
    expiresAt: NOW - 1_000,
    refreshTokenExpiresAt: NOW + 31_536_000_000,
    openId: "business-1",
    businessId: "business-1",
    scope: [...TIKTOK_COMMENTS_OAUTH_SCOPES],
    tokenType: "Bearer",
    useCase: "comments",
    grantState: "active",
    ...overrides,
  };
  const connection = await connectionsStore.create({
    apiKeyId: FINGERPRINT,
    provider: "tiktok_comments",
    handle: "Comments fixture",
    credentials,
  });
  const publishingCredentials = { accessToken: "separate-publishing-access" };
  const publishing = await connectionsStore.create({
    apiKeyId: FINGERPRINT,
    provider: "tiktok",
    handle: "Publishing fixture",
    credentials: publishingCredentials,
  });
  const otherKeyConnection = await connectionsStore.create({
    apiKeyId: fingerprintApiKey("other-test-key"),
    provider: "tiktok_comments",
    handle: "Other key fixture",
    credentials: {
      ...credentials,
      openId: "other-business",
      businessId: "other-business",
    },
  });
  const engagementStore = createMemoryEngagementStore();
  const event = await engagementStore.ingest({
    apiKeyFingerprint: FINGERPRINT,
    connectionId: connection.id,
    provider: "tiktok_comments",
    platform: "tiktok",
    eventType: "comment",
    externalId: "comment-1",
    parentExternalId: "video-1",
    pageId: "business-1",
    providerHidden: true,
    raw: {},
  });
  if (!event) throw new Error("Comment fixture was not created");
  const app = createApp({
    apiKeys: [KEY],
    adapter: createTestAdapter(),
    connectionsStore,
    engagementStore,
    tiktokCommentsOAuth: {
      clientId: "comments-test-app",
      clientSecret: "comments-test-secret",
      apiVersion: "v1.3",
      fetchImpl,
    },
  });
  return {
    app,
    connection,
    connectionsStore,
    credentials,
    engagementStore,
    event,
    publishing,
    publishingCredentials,
    otherKeyConnection,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function act(context: Fixture, action: "reply" | "unhide") {
  return request(context.app)
    .post(
      `/v1/inbox/${context.event.id}/${action === "reply" ? "reply" : "visibility"}`,
    )
    .set("x-api-key", KEY)
    .set("idempotency-key", `test-${action}`)
    .send(
      action === "reply"
        ? { text: "An explicit public reply" }
        : { hidden: false },
    );
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("TikTok Comments refresh and absolute visibility", () => {
  it("sends absolute UNHIDE on repeat requests and updates the owned receipt", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe(HIDE_PATH);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        business_id: "business-1",
        video_id: "video-1",
        comment_id: "comment-1",
        action: "UNHIDE",
      });
      return ok({});
    });
    const context = await fixture(fetchImpl, { expiresAt: NOW + 86_400_000 });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await act(context, "unhide").expect(200);
      expect(response.body.event.providerHidden).toBe(false);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(
      await context.engagementStore.get(context.event.id, FINGERPRINT),
    ).toMatchObject({ providerHidden: false, status: "new" });
  });

  it("persists rotated credentials before sync and reuses them for reply and unhide", async () => {
    const order: string[] = [];
    let context: Fixture;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      order.push(path);
      if (path === REFRESH_PATH) {
        expect(JSON.parse(String(init?.body))).toEqual({
          client_id: "comments-test-app",
          client_secret: "comments-test-secret",
          grant_type: "refresh_token",
          refresh_token: "original-comments-refresh",
        });
        return ok(ROTATED);
      }
      expect(
        await context.connectionsStore.getCredentials(context.connection.id),
      ).toMatchObject({
        accessToken: ROTATED.access_token,
        refreshToken: ROTATED.refresh_token,
        expiresAt: NOW + 86_400_000,
        refreshTokenExpiresAt: NOW + 31_536_000_000,
      });
      expect(new Headers(init?.headers).get("Access-Token")).toBe(
        ROTATED.access_token,
      );
      if (path.endsWith("/business/video/list/")) {
        return ok({ videos: [{ item_id: "video-1" }] });
      }
      if (path.endsWith("/business/comment/list/")) {
        return ok({ comments: [{ comment_id: "comment-1", status: "HIDDEN" }] });
      }
      if (path.endsWith("/business/comment/reply/create/")) {
        return ok({ comment_id: "reply-1" });
      }
      if (path === HIDE_PATH) return ok({});
      throw new Error("Unexpected mocked TikTok request");
    });
    context = await fixture(fetchImpl);
    const save = context.connectionsStore.updateCredentials!.bind(
      context.connectionsStore,
    );
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let markSaveStarted!: () => void;
    const saveStarted = new Promise<void>((resolve) => {
      markSaveStarted = resolve;
    });
    const update = vi
      .spyOn(context.connectionsStore, "updateCredentials")
      .mockImplementation(async (id, credentials) => {
        order.push("save-started");
        markSaveStarted();
        await saveGate;
        await save(id, credentials);
        order.push("save-finished");
      });

    const syncing = request(context.app)
      .post("/v1/inbox/sync")
      .set("x-api-key", KEY)
      .send({ provider: "tiktok_comments" })
      .then((response) => response);
    await saveStarted;
    try {
      expect(order).toEqual([REFRESH_PATH, "save-started"]);
    } finally {
      releaseSave();
    }
    expect((await syncing).status).toBe(200);
    await act(context, "reply").expect(200);
    await act(context, "unhide").expect(200);

    expect(order).toEqual([
      REFRESH_PATH,
      "save-started",
      "save-finished",
      "/open_api/v1.3/business/video/list/",
      "/open_api/v1.3/business/comment/list/",
      "/open_api/v1.3/business/comment/reply/create/",
      HIDE_PATH,
    ]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0]).toBe(context.connection.id);
    expect(
      await context.connectionsStore.getCredentials(context.publishing.id),
    ).toEqual(context.publishingCredentials);
    expect(
      await context.connectionsStore.getCredentials(context.otherKeyConnection.id),
    ).toEqual({
      ...context.credentials,
      openId: "other-business",
      businessId: "other-business",
    });
  });

  for (const action of ["reply", "unhide"] as const) {
    it.each(["provider rejection", "network failure", "persistence failure"])(
      `fails closed before ${action} when refresh has a %s`,
      async (failure) => {
        const fetchImpl = vi.fn<typeof fetch>(async (input) => {
          expect(new URL(String(input)).pathname).toBe(REFRESH_PATH);
          if (failure === "network failure") {
            throw new Error("Mock refresh network failure");
          }
          if (failure === "provider rejection") {
            return Response.json(
              { code: 401, message: "Mock refresh rejected" },
              { status: 401 },
            );
          }
          return ok(ROTATED);
        });
        const context = await fixture(fetchImpl);
        if (failure === "persistence failure") {
          vi.spyOn(context.connectionsStore, "updateCredentials")
            .mockRejectedValue(new Error("Mock credential persistence failure"));
        }

        const response = await act(context, action);
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(response.body.ok).toBe(false);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(
          await context.connectionsStore.getCredentials(context.connection.id),
        ).toEqual(context.credentials);
        expect(
          await context.engagementStore.get(context.event.id, FINGERPRINT),
        ).toMatchObject({ status: "new", providerHidden: true });
      },
    );
  }

  it.each([
    {
      name: "fresh stored account-identity mismatch",
      overrides: { openId: "different-business", expiresAt: NOW + 86_400_000 },
    },
    {
      name: "expired stored account-identity mismatch",
      overrides: { openId: "different-business", expiresAt: NOW - 1_000 },
    },
    {
      name: "inactive stored grant",
      overrides: { grantState: "reconnect_required" },
    },
  ])("rejects $name without refreshing or writing", async ({ overrides }) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("Invalid stored grants must not call TikTok");
    });
    const context = await fixture(fetchImpl, overrides);
    const update = vi.spyOn(context.connectionsStore, "updateCredentials");

    const response = await act(context, "unhide");
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(
      await context.connectionsStore.getCredentials(context.connection.id),
    ).toEqual(context.credentials);
    expect(
      await context.engagementStore.get(context.event.id, FINGERPRINT),
    ).toEqual(context.event);
  });

  it.each([
    {
      name: "a fresh grant with missing comment permission",
      fresh: true,
      changedAccount: false,
    },
    {
      name: "a refreshed grant with missing comment permission",
      fresh: false,
      changedAccount: false,
    },
    {
      name: "a refreshed grant for a different account",
      fresh: false,
      changedAccount: true,
    },
  ])("rejects $name before a native write", async ({ fresh, changedAccount }) => {
    const limitedScope = ["user.info.basic", "video.list", "comment.list"];
    const calls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === REFRESH_PATH) {
        return ok({
          ...ROTATED,
          scope: changedAccount ? ROTATED.scope : limitedScope.join(","),
          open_id: changedAccount ? "different-business" : ROTATED.open_id,
        });
      }
      if (path === HIDE_PATH) return ok({});
      throw new Error("Unexpected mocked TikTok request");
    });
    const context = await fixture(
      fetchImpl,
      fresh ? { expiresAt: NOW + 86_400_000, scope: limitedScope } : {},
    );

    const response = await act(context, "unhide");
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(calls).not.toContain(HIDE_PATH);
    expect(
      await context.connectionsStore.getCredentials(context.connection.id),
    ).toEqual(context.credentials);
    expect(
      await context.engagementStore.get(context.event.id, FINGERPRINT),
    ).toMatchObject({ status: "new", providerHidden: true });
  });
});

describe("TikTok public reply outcome safety", () => {
  it.each([
    ["malformed JSON success", () => new Response("not JSON", { status: 200 })],
    ["empty success", () => new Response(null, { status: 204 })],
    ["null envelope", () => Response.json(null)],
    ["array envelope", () => Response.json([])],
    ["missing envelope data", () => Response.json({ code: 0 })],
    ["invalid data shape", () => Response.json({ code: 0, data: [] })],
    ["missing reply identifier", () => ok({})],
    ["unclassified API error", () => Response.json({ code: 40001, data: {} })],
    ["HTTP 408", () => Response.json({ code: 40001, data: {} }, { status: 408 })],
    ["HTTP 500", () => Response.json({ code: 50001, data: {} }, { status: 500 })],
    ["HTTP 502", () => new Response("upstream unavailable", { status: 502 })],
    ["malformed HTTP 400", () => new Response("bad request", { status: 400 })],
    ["untyped HTTP 400", () => Response.json({ code: "40001", data: {} }, { status: 400 })],
    ["contradictory HTTP 400", () => Response.json({ code: 0, data: { comment_id: "reply-1" } }, { status: 400 })],
    ["transport error with misleading legacy text", () => {
      throw new Error("TikTok API for Business request failed: HTTP 400 (secret-access-token)");
    }],
  ] as const)("keeps %s claimed and blocks any second provider send", async (_label, reply) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => reply());
    const context = await fixture(fetchImpl, { expiresAt: NOW + 86_400_000 });
    const release = vi.spyOn(context.engagementStore, "releaseReplyClaim");
    const response = await act(context, "reply").expect(502);
    expect(response.body.error.code).toBe("reply_outcome_unknown");
    expect(JSON.stringify(response.body)).not.toContain("secret-access-token");
    expect(release).not.toHaveBeenCalled();
    expect(await context.engagementStore.get(context.event.id, FINGERPRINT))
      .toMatchObject({ status: "replying" });
    await act(context, "reply").expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 403, 429])("releases an explicit parsed HTTP %s rejection", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: 40001, message: "Rejected", data: {} }, { status }))
      .mockResolvedValueOnce(ok({ comment_id: "reply-confirmed" }));
    const context = await fixture(fetchImpl, { expiresAt: NOW + 86_400_000 });
    const rejected = await act(context, "reply").expect(502);
    expect(rejected.body.error.code).toBe("provider_error");
    expect(await context.engagementStore.get(context.event.id, FINGERPRINT))
      .toMatchObject({ status: "new" });
    const confirmed = await act(context, "reply").expect(200);
    expect(confirmed.body.event).toMatchObject({ status: "replied", repliedPostId: "reply-confirmed" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps a definitive rejection locked if the release fails", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ code: 40001 }, { status: 403 }));
    const context = await fixture(fetchImpl, { expiresAt: NOW + 86_400_000 });
    vi.spyOn(context.engagementStore, "releaseReplyClaim").mockRejectedValue(new Error("storage unavailable"));
    const response = await act(context, "reply").expect(502);
    expect(response.body.error.code).toBe("reply_claim_release_failed");
    await act(context, "reply").expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps an accepted public reply locked when its local receipt cannot be saved", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => ok({ comment_id: "accepted-reply" }));
    const context = await fixture(fetchImpl, { expiresAt: NOW + 86_400_000 });
    vi.spyOn(context.engagementStore, "completeReply").mockRejectedValue(new Error("storage unavailable"));
    const response = await act(context, "reply").expect(502);
    expect(response.body.error.code).toBe("reply_receipt_save_failed");
    await act(context, "reply").expect(409);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});


describe("TikTok reply dispatch boundary", () => {
  it.each(["parentExternalId", "pageId"] as const)("does not send after the claimed %s changes", async (field) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => ok({ comment_id: "must-not-send" }));
    const context = await fixture(fetchImpl, { expiresAt: NOW + 86_400_000 });
    const get = context.engagementStore.get.bind(context.engagementStore);
    vi.spyOn(context.engagementStore, "get").mockImplementation(async (id, owner) => {
      const event = await get(id, owner);
      return event?.status === "replying" ? { ...event, [field]: "changed-target" } : event;
    });
    await act(context, "reply").expect(502);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await get(context.event.id, FINGERPRINT)).toMatchObject({ status: "new" });
  });

  it("keeps a timed-out reply locked after a late accepted response", async () => {
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    let finish!: (response: Response) => void;
    let signal: AbortSignal | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      signal = init?.signal ?? undefined;
      started();
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    const context = await fixture(fetchImpl, { expiresAt: NOW + 86_400_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sending = act(context, "reply").then((response) => response);
      await requestStarted;
      await vi.advanceTimersByTimeAsync(15_000);
      const response = await sending;
      expect(response.status).toBe(502);
      expect(response.body.error.code).toBe("reply_outcome_unknown");
      expect(signal?.aborted).toBe(true);
      finish(ok({ comment_id: "late-accepted" }));
      await Promise.resolve();
      await act(context, "reply").expect(409);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await context.engagementStore.get(context.event.id, FINGERPRINT)).toMatchObject({ status: "replying" });
    } finally {
      vi.useRealTimers();
    }
  });
});
