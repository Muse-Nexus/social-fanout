import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
  createMemoryInstagramCommentModerationStore,
  fingerprintInstagramCommentModerationRequest,
  fingerprintInstagramCommentModerationTarget,
  InstagramCommentConnectionDeletingError,
  InstagramCommentConnectionUnavailableError,
  INSTAGRAM_COMMENT_DELETION_LEASE_MS,
  INSTAGRAM_COMMENT_STALE_CLAIM_ERROR_CODE,
  INSTAGRAM_COMMENT_STALE_CLAIM_MS,
} from "../src/lib/instagram-comment-moderation-store.js";
import { createSupabaseInstagramCommentModerationStore } from "../src/lib/supabase-instagram-comment-moderation-store.js";

const TARGET = fingerprintInstagramCommentModerationTarget("comment-1");
const REQUEST = fingerprintInstagramCommentModerationRequest([
  "reply_create",
  "event-1",
  TARGET,
  "hello",
]);

function claimInput(overrides: Record<string, unknown> = {}) {
  return {
    apiKeyFingerprint: "tenant-a",
    connectionId: "00000000-0000-4000-8000-000000000001",
    engagementEventId: "00000000-0000-4000-8000-000000000002",
    operation: "reply_create" as const,
    targetFingerprint: TARGET,
    idempotencyKey: "reply-key-1",
    requestFingerprint: REQUEST,
    ...overrides,
  };
}

describe("memory Instagram comment moderation action store", () => {
  it("atomically claims, replays exact requests, and rejects key mismatches", async () => {
    const store = createMemoryInstagramCommentModerationStore();
    const [first, concurrent] = await Promise.all([
      store.claim(claimInput()),
      store.claim(claimInput()),
    ]);
    expect([first.kind, concurrent.kind].sort()).toEqual([
      "claimed",
      "replay",
    ]);

    const mismatch = await store.claim(
      claimInput({
        requestFingerprint: fingerprintInstagramCommentModerationRequest([
          "reply_create",
          "event-1",
          TARGET,
          "different",
        ]),
      }),
    );
    expect(mismatch.kind).toBe("mismatch");
  });

  it("blocks different keys on one non-idempotent target until a rejection releases it", async () => {
    const store = createMemoryInstagramCommentModerationStore();
    const first = await store.claim(claimInput());
    expect(first.kind).toBe("claimed");
    const conflict = await store.claim(
      claimInput({ idempotencyKey: "reply-key-2" }),
    );
    expect(conflict.kind).toBe("target_conflict");
    await store.finish({
      actionId: first.action.id,
      apiKeyFingerprint: "tenant-a",
      status: "rejected",
      providerHttpStatus: 400,
      errorCode: "provider_rejected",
    });
    const retry = await store.claim(
      claimInput({ idempotencyKey: "reply-key-2" }),
    );
    expect(retry.kind).toBe("claimed");
  });

  it("allows sequential absolute visibility states but locks an ambiguous setter", async () => {
    const store = createMemoryInstagramCommentModerationStore();
    const hide = await store.claim(
      claimInput({
        operation: "visibility_set",
        idempotencyKey: "hide-1",
        requestFingerprint: fingerprintInstagramCommentModerationRequest([
          "visibility_set",
          "event-1",
          TARGET,
          true,
        ]),
        desiredHidden: true,
      }),
    );
    expect(hide.kind).toBe("claimed");
    await store.finish({
      actionId: hide.action.id,
      apiKeyFingerprint: "tenant-a",
      status: "confirmed",
    });
    const unhide = await store.claim(
      claimInput({
        operation: "visibility_set",
        idempotencyKey: "unhide-1",
        requestFingerprint: fingerprintInstagramCommentModerationRequest([
          "visibility_set",
          "event-1",
          TARGET,
          false,
        ]),
        desiredHidden: false,
      }),
    );
    expect(unhide.kind).toBe("claimed");
    await store.finish({
      actionId: unhide.action.id,
      apiKeyFingerprint: "tenant-a",
      status: "outcome_unknown",
    });
    const blocked = await store.claim(
      claimInput({
        operation: "visibility_set",
        idempotencyKey: "hide-2",
        requestFingerprint: fingerprintInstagramCommentModerationRequest([
          "visibility_set",
          "event-1",
          TARGET,
          true,
        ]),
        desiredHidden: true,
      }),
    );
    expect(blocked.kind).toBe("target_conflict");
  });

  it("blocks deletion on claimed or unknown actions but lets explicit privacy deletion erase settled unknowns", async () => {
    const store = createMemoryInstagramCommentModerationStore();
    const action = await store.claim(claimInput());
    expect(action.kind).toBe("claimed");

    await expect(
      store.claimConnectionDeletion({
        connectionIds: [claimInput().connectionId],
        blockOutcomeUnknown: true,
        expectedApiKeyFingerprint: "tenant-a",
      }),
    ).resolves.toMatchObject({
      kind: "blocked",
      blockingStatus: "claimed",
    });

    await store.finish({
      actionId: action.action.id,
      apiKeyFingerprint: "tenant-a",
      status: "outcome_unknown",
      errorCode: "provider_reply_outcome_unknown",
    });
    await expect(
      store.claimConnectionDeletion({
        connectionIds: [claimInput().connectionId],
        blockOutcomeUnknown: true,
        expectedApiKeyFingerprint: "tenant-a",
      }),
    ).resolves.toMatchObject({
      kind: "blocked",
      blockingStatus: "outcome_unknown",
      outcomeUnknownActionCount: 1,
    });

    const privacyGate = await store.claimConnectionDeletion({
      connectionIds: [claimInput().connectionId],
      blockOutcomeUnknown: false,
      expectedProviderUserId: "privacy-user",
    });
    expect(privacyGate).toMatchObject({
      kind: "claimed",
      reservation: { outcomeUnknownActionCount: 1 },
    });
    if (privacyGate.kind !== "claimed") throw new Error("gate not claimed");
    await expect(
      store.finalizeConnectionDeletion({
        reservation: privacyGate.reservation,
        expectedProviderUserId: "privacy-user",
        fallbackFinalize: async () => ({
          deletedConnections: 1,
          deletedEngagementEvents: 0,
        }),
      }),
    ).resolves.toEqual({
      deletedConnections: 1,
      deletedEngagementEvents: 0,
      deletedModerationActions: 1,
    });
    await expect(store.claim(claimInput())).rejects.toBeInstanceOf(
      InstagramCommentConnectionDeletingError,
    );
  });

  it("allows deletion after definitive completion or rejection", async () => {
    for (const status of ["confirmed", "rejected"] as const) {
      const store = createMemoryInstagramCommentModerationStore();
      const action = await store.claim(claimInput());
      await store.finish({
        actionId: action.action.id,
        apiKeyFingerprint: "tenant-a",
        status,
      });
      const gate = await store.claimConnectionDeletion({
        connectionIds: [claimInput().connectionId],
        blockOutcomeUnknown: true,
        expectedApiKeyFingerprint: "tenant-a",
      });
      expect(gate.kind).toBe("claimed");
    }
  });

  it("reconciles a conservatively stale claim to unknown before deletion", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-15T00:00:00.000Z"));
      const store = createMemoryInstagramCommentModerationStore();
      const action = await store.claim(claimInput());
      vi.setSystemTime(
        new Date(Date.now() + INSTAGRAM_COMMENT_STALE_CLAIM_MS + 1),
      );

      await expect(
        store.claimConnectionDeletion({
          connectionIds: [claimInput().connectionId],
          blockOutcomeUnknown: true,
          ownerId: "00000000-0000-4000-8000-000000000701",
          expectedApiKeyFingerprint: "tenant-a",
        }),
      ).resolves.toMatchObject({
        kind: "blocked",
        blockingStatus: "outcome_unknown",
        outcomeUnknownActionCount: 1,
      });
      await expect(
        store.finish({
          actionId: action.action.id,
          apiKeyFingerprint: "tenant-a",
          status: "confirmed",
        }),
      ).resolves.toBeUndefined();

      const privacyGate = await store.claimConnectionDeletion({
        connectionIds: [claimInput().connectionId],
        blockOutcomeUnknown: false,
        ownerId: "00000000-0000-4000-8000-000000000702",
        expectedProviderUserId: "privacy-user",
      });
      expect(privacyGate).toMatchObject({
        kind: "claimed",
        reservation: { outcomeUnknownActionCount: 1 },
      });
      if (privacyGate.kind !== "claimed") throw new Error("gate not claimed");
      await store.deferConnectionDeletion(privacyGate.reservation);

      // A different manual owner may take over a retryable gate only if its
      // stricter unknown-receipt policy still permits the deletion.
      await expect(
        store.claimConnectionDeletion({
          connectionIds: [claimInput().connectionId],
          blockOutcomeUnknown: true,
          ownerId: "00000000-0000-4000-8000-000000000703",
          expectedApiKeyFingerprint: "tenant-b",
        }),
      ).resolves.toMatchObject({
        kind: "blocked",
        blockingStatus: "outcome_unknown",
        outcomeUnknownActionCount: 1,
      });

      const resumedPrivacy = await store.claimConnectionDeletion({
        connectionIds: [claimInput().connectionId],
        blockOutcomeUnknown: false,
        ownerId: "00000000-0000-4000-8000-000000000704",
        expectedProviderUserId: "privacy-user",
      });
      expect(resumedPrivacy).toMatchObject({
        kind: "claimed",
        reservation: { outcomeUnknownActionCount: 1 },
      });
      expect(resumedPrivacy.kind === "claimed" && resumedPrivacy.reservation.id)
        .not.toBe(privacyGate.reservation.id);
      expect(
        resumedPrivacy.kind === "claimed" && resumedPrivacy.reservation.ownerId,
      ).toBe("00000000-0000-4000-8000-000000000704");
      await expect(
        store.renew({
          actionId: action.action.id,
          apiKeyFingerprint: "tenant-a",
          connectionId: action.action.connectionId,
          engagementEventId: action.action.engagementEventId,
        }),
      ).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews a live claim heartbeat before provider write", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-15T00:00:00.000Z"));
      const store = createMemoryInstagramCommentModerationStore();
      const action = await store.claim(claimInput());
      vi.setSystemTime(new Date(Date.now() + 14 * 60 * 1_000));
      await expect(
        store.renew({
          actionId: action.action.id,
          apiKeyFingerprint: action.action.apiKeyFingerprint,
          connectionId: action.action.connectionId,
          engagementEventId: action.action.engagementEventId,
        }),
      ).resolves.toBe(true);
      vi.setSystemTime(new Date(Date.now() + 14 * 60 * 1_000));
      await expect(
        store.claimConnectionDeletion({
          connectionIds: [action.action.connectionId],
          blockOutcomeUnknown: true,
          expectedApiKeyFingerprint: "tenant-a",
        }),
      ).resolves.toMatchObject({
        kind: "blocked",
        blockingStatus: "claimed",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("claims multi-connection deletion all-or-none and releases failed attempts", async () => {
    const store = createMemoryInstagramCommentModerationStore();
    const blockedConnection = claimInput().connectionId;
    const freeConnection = "00000000-0000-4000-8000-000000000099";
    await store.claim(claimInput());
    await expect(
      store.claimConnectionDeletion({
        connectionIds: [freeConnection, blockedConnection],
        blockOutcomeUnknown: true,
        expectedApiKeyFingerprint: "tenant-a",
      }),
    ).resolves.toMatchObject({ kind: "blocked", blockingStatus: "claimed" });

    // The failed batch inserted no partial gate on the free connection.
    await expect(
      store.claim(
        claimInput({
          connectionId: freeConnection,
          engagementEventId: "00000000-0000-4000-8000-000000000098",
          idempotencyKey: "free-connection-action",
        }),
      ),
    ).resolves.toMatchObject({ kind: "claimed" });

    const freshStore = createMemoryInstagramCommentModerationStore();
    const gate = await freshStore.claimConnectionDeletion({
      connectionIds: [freeConnection],
      blockOutcomeUnknown: true,
      expectedApiKeyFingerprint: "tenant-a",
    });
    if (gate.kind !== "claimed") throw new Error("gate not claimed");
    await expect(
      freshStore.claim(
        claimInput({
          connectionId: freeConnection,
          engagementEventId: "00000000-0000-4000-8000-000000000098",
        }),
      ),
    ).rejects.toBeInstanceOf(InstagramCommentConnectionDeletingError);
    await expect(
      freshStore.releaseConnectionDeletion(gate.reservation),
    ).resolves.toBe(1);
    await expect(
      freshStore.claim(
        claimInput({
          connectionId: freeConnection,
          engagementEventId: "00000000-0000-4000-8000-000000000098",
        }),
      ),
    ).resolves.toMatchObject({ kind: "claimed" });
  });

  it("keeps a destructive failure fenced and rotates the attempt token across authorized owners", async () => {
    const store = createMemoryInstagramCommentModerationStore();
    const firstOwnerId = "00000000-0000-4000-8000-000000000777";
    const recoveryOwnerId = "00000000-0000-4000-8000-000000000778";
    const first = await store.claimConnectionDeletion({
      connectionIds: [claimInput().connectionId],
      blockOutcomeUnknown: true,
      ownerId: firstOwnerId,
      expectedApiKeyFingerprint: "tenant-a",
    });
    if (first.kind !== "claimed") throw new Error("gate not claimed");
    await expect(
      store.deferConnectionDeletion(first.reservation),
    ).resolves.toBe(1);
    await expect(store.claim(claimInput())).rejects.toBeInstanceOf(
      InstagramCommentConnectionDeletingError,
    );

    const resumed = await store.claimConnectionDeletion({
      connectionIds: [claimInput().connectionId],
      blockOutcomeUnknown: true,
      ownerId: recoveryOwnerId,
      expectedApiKeyFingerprint: "tenant-a",
    });
    if (resumed.kind !== "claimed") throw new Error("gate not resumed");
    expect(resumed.reservation.id).not.toBe(first.reservation.id);
    expect(resumed.reservation.ownerId).toBe(recoveryOwnerId);
    await expect(
      store.releaseConnectionDeletion(first.reservation),
    ).resolves.toBe(0);
    await expect(
      store.finalizeConnectionDeletion({
        reservation: resumed.reservation,
        expectedApiKeyFingerprint: "tenant-a",
        fallbackFinalize: async () => ({
          deletedConnections: 1,
          deletedEngagementEvents: 0,
        }),
      }),
    ).resolves.toMatchObject({ deletedConnections: 1 });
  });

  it("renews only the exact deletion scope and fences a worker after lease takeover", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-15T00:00:00.000Z"));
      const store = createMemoryInstagramCommentModerationStore();
      const first = await store.claimConnectionDeletion({
        connectionIds: [claimInput().connectionId],
        blockOutcomeUnknown: true,
        ownerId: "00000000-0000-4000-8000-000000000801",
        expectedApiKeyFingerprint: "tenant-a",
      });
      if (first.kind !== "claimed") throw new Error("gate not claimed");

      // The exact owner may recover its expired lease if takeover has not won.
      vi.setSystemTime(
        new Date(Date.now() + INSTAGRAM_COMMENT_DELETION_LEASE_MS + 1),
      );
      await expect(
        store.renewConnectionDeletion({
          reservation: first.reservation,
          expectedApiKeyFingerprint: "tenant-a",
        }),
      ).resolves.toBe(true);
      await expect(
        store.renewConnectionDeletion({
          reservation: first.reservation,
          expectedApiKeyFingerprint: "tenant-b",
        }),
      ).resolves.toBe(false);

      // Once a later attempt rotates the token, the suspended worker loses.
      vi.setSystemTime(
        new Date(Date.now() + INSTAGRAM_COMMENT_DELETION_LEASE_MS + 1),
      );
      const takeover = await store.claimConnectionDeletion({
        connectionIds: [claimInput().connectionId],
        blockOutcomeUnknown: true,
        ownerId: "00000000-0000-4000-8000-000000000802",
        expectedApiKeyFingerprint: "tenant-a",
      });
      if (takeover.kind !== "claimed") throw new Error("gate not recovered");
      expect(takeover.reservation.id).not.toBe(first.reservation.id);
      await expect(
        store.renewConnectionDeletion({
          reservation: first.reservation,
          expectedApiKeyFingerprint: "tenant-a",
        }),
      ).resolves.toBe(false);
      const staleFallback = vi.fn().mockResolvedValue({
        deletedConnections: 1,
        deletedEngagementEvents: 0,
      });
      await expect(
        store.finalizeConnectionDeletion({
          reservation: first.reservation,
          expectedApiKeyFingerprint: "tenant-a",
          fallbackFinalize: staleFallback,
        }),
      ).rejects.toThrow("gate is not owned");
      expect(staleFallback).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains action and idempotency receipts when the memory finalizer fails", async () => {
    const store = createMemoryInstagramCommentModerationStore();
    const action = await store.claim(claimInput());
    await store.finish({
      actionId: action.action.id,
      apiKeyFingerprint: "tenant-a",
      status: "confirmed",
    });
    const first = await store.claimConnectionDeletion({
      connectionIds: [claimInput().connectionId],
      blockOutcomeUnknown: true,
      expectedApiKeyFingerprint: "tenant-a",
    });
    if (first.kind !== "claimed") throw new Error("gate not claimed");
    await expect(
      store.finalizeConnectionDeletion({
        reservation: first.reservation,
        expectedApiKeyFingerprint: "tenant-a",
        fallbackFinalize: async () => {
          throw new Error("connection store unavailable");
        },
      }),
    ).rejects.toThrow("connection store unavailable");

    await expect(
      store.releaseConnectionDeletion(first.reservation),
    ).resolves.toBe(1);
    const replay = await store.claim(claimInput());
    expect(replay).toMatchObject({
      kind: "replay",
      action: { id: action.action.id },
    });
    const resumed = await store.claimConnectionDeletion({
      connectionIds: [claimInput().connectionId],
      blockOutcomeUnknown: true,
      expectedApiKeyFingerprint: "tenant-a",
    });
    if (resumed.kind !== "claimed") throw new Error("gate not resumed");
    await expect(
      store.finalizeConnectionDeletion({
        reservation: resumed.reservation,
        expectedApiKeyFingerprint: "tenant-a",
        fallbackFinalize: async () => ({
          deletedConnections: 1,
          deletedEngagementEvents: 0,
        }),
      }),
    ).resolves.toMatchObject({ deletedModerationActions: 1 });
  });
});

describe("Supabase Instagram comment moderation action store", () => {
  it("uses service-role RPC claim and fail-closed claimed-state completion", async () => {
    const row = {
      id: "00000000-0000-4000-8000-000000000003",
      api_key_fingerprint: "tenant-a",
      connection_id: "00000000-0000-4000-8000-000000000001",
      engagement_event_id: "00000000-0000-4000-8000-000000000002",
      operation: "reply_create",
      target_fingerprint: TARGET,
      idempotency_key: "reply-key-1",
      request_fingerprint: REQUEST,
      desired_hidden: null,
      status: "claimed",
      provider_receipt_fingerprint: null,
      provider_http_status: null,
      error_code: null,
      created_at: "2026-07-15T00:00:00.000Z",
      updated_at: "2026-07-15T00:00:00.000Z",
      completed_at: null,
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json([{ claim_result: "claimed", ...row }]),
      )
      .mockResolvedValueOnce(
        Response.json([
          {
            ...row,
            status: "confirmed",
            completed_at: "2026-07-15T00:01:00.000Z",
          },
        ]),
      );
    const store = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl,
    });
    const claimed = await store.claim(claimInput());
    expect(claimed.kind).toBe("claimed");
    await store.finish({
      actionId: claimed.action.id,
      apiKeyFingerprint: "tenant-a",
      status: "confirmed",
      providerReceiptFingerprint: TARGET,
      providerHttpStatus: 200,
    });

    const [claimUrl, claimInit] = fetchImpl.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(claimUrl).toBe(
      "https://project.supabase.co/rest/v1/rpc/claim_instagram_comment_moderation_action",
    );
    expect(claimInit.headers).toMatchObject({
      apikey: "service-role-test",
      Authorization: "Bearer service-role-test",
    });
    expect(JSON.parse(String(claimInit.body))).toMatchObject({
      p_api_key_fingerprint: "tenant-a",
      p_operation: "reply_create",
      p_target_fingerprint: TARGET,
      p_idempotency_key: "reply-key-1",
      p_request_fingerprint: REQUEST,
    });
    const [finishUrl, finishInit] = fetchImpl.mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect(finishUrl).toContain("status=eq.claimed");
    expect(finishUrl).toContain("api_key_fingerprint=eq.tenant-a");
    expect(finishInit.method).toBe("PATCH");
  });

  it("uses reservation-bound deletion RPCs and maps a durable gate to the domain error", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json([
          {
            claim_result: "claimed",
            blocking_status: null,
            outcome_unknown_count: 2,
          },
        ]),
      )
      .mockResolvedValueOnce(
        Response.json([
          {
            deleted_connection_count: 1,
            deleted_engagement_event_count: 3,
            deleted_moderation_action_count: 2,
          },
        ]),
      )
      .mockResolvedValueOnce(Response.json(1))
      .mockResolvedValueOnce(
        Response.json(
          {
            code: "P0001",
            message: "instagram_comment_connection_deleting",
          },
          { status: 400 },
        ),
      );
    const store = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl,
    });
    const gate = await store.claimConnectionDeletion({
      connectionIds: [claimInput().connectionId],
      blockOutcomeUnknown: false,
      expectedProviderUserId: "app-scoped-user",
    });
    expect(gate).toMatchObject({
      kind: "claimed",
      reservation: { outcomeUnknownActionCount: 2 },
    });
    if (gate.kind !== "claimed") throw new Error("gate not claimed");
    await expect(
      store.finalizeConnectionDeletion({
        reservation: gate.reservation,
        expectedProviderUserId: "app-scoped-user",
      }),
    ).resolves.toEqual({
      deletedConnections: 1,
      deletedEngagementEvents: 3,
      deletedModerationActions: 2,
    });
    await expect(
      store.releaseConnectionDeletion(gate.reservation),
    ).resolves.toBe(1);
    await expect(store.claim(claimInput())).rejects.toBeInstanceOf(
      InstagramCommentConnectionDeletingError,
    );

    const [gateUrl, gateInit] = fetchImpl.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(gateUrl).toBe(
      "https://project.supabase.co/rest/v1/rpc/claim_instagram_comment_connection_deletion",
    );
    expect(JSON.parse(String(gateInit.body))).toMatchObject({
      p_connection_ids: [claimInput().connectionId],
      p_block_outcome_unknown: false,
      p_owner_id: expect.any(String),
      p_reservation_id: expect.any(String),
    });
    expect((fetchImpl.mock.calls[1] as [string])[0]).toContain(
      "rpc/finalize_instagram_comment_connection_deletion",
    );
    expect(
      JSON.parse(
        String((fetchImpl.mock.calls[1] as [string, RequestInit])[1].body),
      ),
    ).toMatchObject({
      p_owner_id: gate.reservation.ownerId,
      p_reservation_id: gate.reservation.id,
      p_expected_provider_user_id: "app-scoped-user",
      p_expected_api_key_fingerprint: null,
    });
    expect((fetchImpl.mock.calls[2] as [string])[0]).toContain(
      "rpc/release_instagram_comment_connection_deletion",
    );
  });

  it("renews the exact action scope through the pre-provider fence RPC", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(true)) as
      unknown as typeof fetch;
    const store = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl,
    });
    await expect(
      store.renew({
        actionId: "00000000-0000-4000-8000-000000000003",
        apiKeyFingerprint: "tenant-a",
        connectionId: claimInput().connectionId,
        engagementEventId: claimInput().engagementEventId,
      }),
    ).resolves.toBe(true);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toContain("rpc/renew_instagram_comment_moderation_action");
    expect(JSON.parse(String(init.body))).toEqual({
      p_action_id: "00000000-0000-4000-8000-000000000003",
      p_api_key_fingerprint: "tenant-a",
      p_connection_id: claimInput().connectionId,
      p_engagement_event_id: claimInput().engagementEventId,
    });
  });

  it("renews the exact deletion reservation and scope through its fence RPC", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(true)) as
      unknown as typeof fetch;
    const store = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl,
    });
    const reservation = {
      id: "00000000-0000-4000-8000-000000000803",
      ownerId: "00000000-0000-4000-8000-000000000804",
      connectionIds: [claimInput().connectionId],
      outcomeUnknownActionCount: 0,
    };
    await expect(
      store.renewConnectionDeletion({
        reservation,
        expectedProviderUserId: "app-scoped-user",
      }),
    ).resolves.toBe(true);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toContain(
      "rpc/renew_instagram_comment_connection_deletion",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      p_connection_ids: [claimInput().connectionId],
      p_owner_id: reservation.ownerId,
      p_reservation_id: reservation.id,
      p_expected_api_key_fingerprint: null,
      p_expected_provider_user_id: "app-scoped-user",
    });
  });

  it("maps only the exact missing-parent claim error to connection deleting", async () => {
    const exactFetch = vi.fn().mockResolvedValue(
      Response.json(
        {
          code: "23503",
          message: "Instagram Comments connection not found",
        },
        { status: 400 },
      ),
    ) as unknown as typeof fetch;
    const exact = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl: exactFetch,
    });
    await expect(exact.claim(claimInput())).rejects.toBeInstanceOf(
      InstagramCommentConnectionDeletingError,
    );

    const unrelatedFetch = vi.fn().mockResolvedValue(
      Response.json(
        { code: "23503", message: "some other foreign key failed" },
        { status: 400 },
      ),
    ) as unknown as typeof fetch;
    const unrelated = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl: unrelatedFetch,
    });
    await expect(unrelated.claim(claimInput())).rejects.not.toBeInstanceOf(
      InstagramCommentConnectionDeletingError,
    );
  });

  it("maps only the exact stale-scope marker to connection unavailable", async () => {
    const exactFetch = vi.fn().mockResolvedValue(
      Response.json(
        {
          code: "P0001",
          message: "instagram_comment_connection_unavailable",
        },
        { status: 400 },
      ),
    ) as unknown as typeof fetch;
    const exact = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl: exactFetch,
    });
    await expect(exact.claim(claimInput())).rejects.toBeInstanceOf(
      InstagramCommentConnectionUnavailableError,
    );

    const unrelatedFetch = vi.fn().mockResolvedValue(
      Response.json(
        { code: "P0001", message: "some other domain failure" },
        { status: 400 },
      ),
    ) as unknown as typeof fetch;
    const unrelated = createSupabaseInstagramCommentModerationStore({
      url: "https://project.supabase.co",
      serviceRoleKey: "service-role-test",
      fetchImpl: unrelatedFetch,
    });
    await expect(unrelated.claim(claimInput())).rejects.not.toBeInstanceOf(
      InstagramCommentConnectionUnavailableError,
    );
  });

  it("ships service-role-only claims, target locks, monotonic timestamps, and redaction columns", async () => {
    const sql = await readFile(
      new URL(
        "../supabase/migrations/20260715210000_instagram_comment_moderation_actions.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(sql).toContain("claim_instagram_comment_moderation_action");
    expect(sql).toContain("instagram_comment_moderation_non_idempotent_target_idx");
    expect(sql).toContain("instagram_comment_moderation_visibility_target_idx");
    expect(sql).toMatch(/revoke all on table[\s\S]*from public, anon, authenticated/i);
    expect(sql).toMatch(/grant execute[\s\S]*to service_role/i);
    expect(sql).toContain("old.updated_at + interval '1 millisecond'");
    expect(sql).toContain("reply_provider_id_fingerprint");
    expect(sql).toContain("reply_deleted_at");

    const deletionSql = await readFile(
      new URL(
        "../supabase/migrations/20260715220000_instagram_comment_connection_deletion_gates.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(deletionSql).toContain(
      "instagram_comment_connection_deletion_gates",
    );
    expect(deletionSql).toContain(
      "claim_instagram_comment_connection_deletion",
    );
    expect(deletionSql).toContain(
      "finalize_instagram_comment_connection_deletion",
    );
    expect(deletionSql).not.toContain(
      "purge_instagram_comment_connection_deletion",
    );
    expect(deletionSql).toContain(
      "defer_instagram_comment_connection_deletion",
    );
    expect(deletionSql).toContain("lease_expires_at");
    expect(deletionSql).toContain("is distinct from");
    expect(deletionSql).toContain("connections.status <> 'active'");
    expect(deletionSql).toContain(
      "instagram_comment_connection_unavailable",
    );
    expect(deletionSql).toContain(
      "renew_instagram_comment_moderation_action",
    );
    expect(deletionSql).toContain(
      "renew_instagram_comment_connection_deletion",
    );
    const deletionRenewalSql = deletionSql.slice(
      deletionSql.indexOf(
        "create or replace function public.renew_instagram_comment_connection_deletion",
      ),
      deletionSql.indexOf(
        "create or replace function public.defer_instagram_comment_connection_deletion",
      ),
    );
    expect(deletionRenewalSql).toMatch(
      /from public\.connections[\s\S]*for update[\s\S]*from public\.instagram_comment_connection_deletion_gates[\s\S]*for update/i,
    );
    expect(deletionRenewalSql).toContain(
      "connections.provider <> 'instagram_comments'",
    );
    expect(deletionRenewalSql).toContain("connections.status <> 'active'");
    expect(deletionRenewalSql).toContain(
      "connections.credentials ->> 'userId'",
    );
    expect(deletionRenewalSql).toContain("gates.owner_id is distinct from");
    expect(deletionRenewalSql).toContain(
      "gates.reservation_id is distinct from",
    );
    expect(deletionRenewalSql).toContain("interval '5 minutes'");
    expect(deletionSql).toMatch(
      /renew_instagram_comment_moderation_action[\s\S]*from public\.connections[\s\S]*for update[\s\S]*from public\.instagram_comment_moderation_actions[\s\S]*for update/i,
    );
    expect(deletionSql).toContain(INSTAGRAM_COMMENT_STALE_CLAIM_ERROR_CODE);
    expect(deletionSql).toContain("interval '15 minutes'");
    expect(deletionSql).toMatch(
      /perform actions\.id[\s\S]*for update[\s\S]*v_now := clock_timestamp\(\)/i,
    );
    expect(deletionSql).not.toMatch(
      /v_now timestamptz\s*:=\s*clock_timestamp\(\)/i,
    );
    expect(deletionSql).toMatch(
      /from public\.connections[\s\S]*for update[\s\S]*status = 'claimed'/i,
    );
    expect(deletionSql).toContain(
      "instagram_comment_connection_deleting",
    );
    expect(deletionSql).toMatch(
      /revoke all on table[\s\S]*from public, anon, authenticated/i,
    );
    expect(deletionSql).toMatch(/grant execute[\s\S]*to service_role/i);
  });
});
