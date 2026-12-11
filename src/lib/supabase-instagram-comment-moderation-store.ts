import { randomUUID } from "node:crypto";
import type {
  ClaimInstagramCommentConnectionDeletionResult,
  ClaimInstagramCommentModerationActionInput,
  ClaimInstagramCommentModerationActionResult,
  FinishInstagramCommentModerationActionInput,
  InstagramCommentConnectionDeletionBlockingStatus,
  InstagramCommentConnectionDeletionReservation,
  InstagramCommentModerationAction,
  InstagramCommentModerationStore,
  RenewInstagramCommentModerationActionInput,
} from "./instagram-comment-moderation-store.js";
import {
  INSTAGRAM_COMMENT_CONNECTION_DELETING_CODE,
  INSTAGRAM_COMMENT_CONNECTION_UNAVAILABLE_CODE,
  InstagramCommentConnectionDeletingError,
  InstagramCommentConnectionUnavailableError,
} from "./instagram-comment-moderation-store.js";

export type SupabaseInstagramCommentModerationStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type ModerationActionRow = {
  id: string;
  api_key_fingerprint: string;
  connection_id: string;
  engagement_event_id: string;
  operation: InstagramCommentModerationAction["operation"];
  target_fingerprint: string;
  idempotency_key: string;
  request_fingerprint: string;
  desired_hidden: boolean | null;
  status: InstagramCommentModerationAction["status"];
  provider_receipt_fingerprint: string | null;
  provider_http_status: number | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type ClaimRow = ModerationActionRow & {
  claim_result: ClaimInstagramCommentModerationActionResult["kind"];
};

type ConnectionDeletionClaimRow = {
  claim_result: "claimed" | "moderation_blocked" | "deletion_in_progress";
  blocking_status: "claimed" | "outcome_unknown" | null;
  outcome_unknown_count: number | string;
};

type ConnectionDeletionFinalizeRow = {
  deleted_connection_count: number | string;
  deleted_engagement_event_count: number | string;
  deleted_moderation_action_count: number | string;
};

class SupabaseModerationRequestError extends Error {
  constructor(
    readonly providerCode: string | undefined,
    readonly providerMessage: string | undefined,
    method: string,
    path: string,
    status: number,
  ) {
    super(`Supabase ${method} ${path} failed (${status})`);
    this.name = "SupabaseModerationRequestError";
  }
}

export function createSupabaseInstagramCommentModerationStore(
  options: SupabaseInstagramCommentModerationStoreOptions,
): InstagramCommentModerationStore {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(
    path: string,
    requestOptions: {
      method: "GET" | "POST" | "PATCH" | "DELETE";
      query?: string;
      body?: unknown;
      prefer?: string;
    },
  ): Promise<T> {
    const query = requestOptions.query ? `?${requestOptions.query}` : "";
    const response = await fetchImpl(`${baseUrl}/rest/v1/${path}${query}`, {
      method: requestOptions.method,
      headers: {
        apikey: options.serviceRoleKey,
        Authorization: `Bearer ${options.serviceRoleKey}`,
        "Content-Type": "application/json",
        ...(requestOptions.prefer ? { Prefer: requestOptions.prefer } : {}),
      },
      body:
        requestOptions.body === undefined
          ? undefined
          : JSON.stringify(requestOptions.body),
    });
    if (!response.ok) {
      let providerCode: string | undefined;
      let providerMessage: string | undefined;
      try {
        const body = (await response.json()) as Record<string, unknown>;
        providerCode =
          typeof body.code === "string" ? body.code : undefined;
        providerMessage =
          typeof body.message === "string" ? body.message : undefined;
      } catch {
        // Provider bodies are diagnostic-only and are never reflected publicly.
      }
      throw new SupabaseModerationRequestError(
        providerCode,
        providerMessage,
        requestOptions.method,
        path,
        response.status,
      );
    }
    if (response.status === 204) return [] as T;
    return (await response.json()) as T;
  }

  return {
    async checkReadiness() {
      await request<ModerationActionRow[]>(
        "instagram_comment_moderation_actions",
        { method: "GET", query: "select=id,status&limit=0" },
      );
      await request<Array<{ connection_id: string }>>(
        "instagram_comment_connection_deletion_gates",
        {
          method: "GET",
          query:
            "select=connection_id,owner_id,reservation_id,state,lease_expires_at,outcome_unknown_action_count&limit=0",
        },
      );
    },

    async claim(input: ClaimInstagramCommentModerationActionInput) {
      let rows: ClaimRow[];
      try {
        rows = await request<ClaimRow[]>(
          "rpc/claim_instagram_comment_moderation_action",
          {
            method: "POST",
            body: {
              p_api_key_fingerprint: input.apiKeyFingerprint,
              p_connection_id: input.connectionId,
              p_engagement_event_id: input.engagementEventId,
              p_operation: input.operation,
              p_target_fingerprint: input.targetFingerprint,
              p_idempotency_key: input.idempotencyKey,
              p_request_fingerprint: input.requestFingerprint,
              p_desired_hidden: input.desiredHidden ?? null,
            },
          },
        );
      } catch (error) {
        if (
          error instanceof SupabaseModerationRequestError &&
          error.providerCode === "P0001" &&
          error.providerMessage ===
            INSTAGRAM_COMMENT_CONNECTION_UNAVAILABLE_CODE
        ) {
          throw new InstagramCommentConnectionUnavailableError();
        }
        if (
          error instanceof SupabaseModerationRequestError &&
          ((error.providerCode === "P0001" &&
            error.providerMessage ===
              INSTAGRAM_COMMENT_CONNECTION_DELETING_CODE) ||
            (error.providerCode === "23503" &&
              error.providerMessage ===
                "Instagram Comments connection not found"))
        ) {
          throw new InstagramCommentConnectionDeletingError();
        }
        throw error;
      }
      const row = rows[0];
      if (!row) {
        throw new Error("Instagram comment moderation claim returned no row");
      }
      return { kind: row.claim_result, action: toAction(row) };
    },

    async finish(input: FinishInstagramCommentModerationActionInput) {
      const rows = await request<ModerationActionRow[]>(
        "instagram_comment_moderation_actions",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(input.actionId)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(input.apiKeyFingerprint)}` +
            "&status=eq.claimed&select=*",
          prefer: "return=representation",
          body: {
            status: input.status,
            provider_receipt_fingerprint:
              input.providerReceiptFingerprint ?? null,
            provider_http_status: input.providerHttpStatus ?? null,
            error_code: input.errorCode ?? null,
            completed_at: new Date().toISOString(),
          },
        },
      );
      return rows[0] ? toAction(rows[0]) : undefined;
    },

    async renew(input: RenewInstagramCommentModerationActionInput) {
      return request<boolean>(
        "rpc/renew_instagram_comment_moderation_action",
        {
          method: "POST",
          body: {
            p_action_id: input.actionId,
            p_api_key_fingerprint: input.apiKeyFingerprint,
            p_connection_id: input.connectionId,
            p_engagement_event_id: input.engagementEventId,
          },
        },
      );
    },

    async claimConnectionDeletion(input) {
      const connectionIds = normalizeConnectionIds(input.connectionIds);
      const ownerId = input.ownerId ?? randomUUID();
      const reservationId = randomUUID();
      const rows = await request<ConnectionDeletionClaimRow[]>(
        "rpc/claim_instagram_comment_connection_deletion",
        {
          method: "POST",
          body: {
            p_connection_ids: connectionIds,
            p_owner_id: ownerId,
            p_reservation_id: reservationId,
            p_block_outcome_unknown: input.blockOutcomeUnknown,
            p_expected_api_key_fingerprint:
              input.expectedApiKeyFingerprint ?? null,
            p_expected_provider_user_id:
              input.expectedProviderUserId ?? null,
          },
        },
      );
      const row = rows[0];
      if (!row) {
        throw new Error("Instagram Comments deletion gate returned no row");
      }
      const outcomeUnknownActionCount = numberValue(
        row.outcome_unknown_count,
      );
      if (row.claim_result === "claimed") {
        return {
          kind: "claimed",
          reservation: {
            id: reservationId,
            ownerId,
            connectionIds,
            outcomeUnknownActionCount,
          },
        } satisfies ClaimInstagramCommentConnectionDeletionResult;
      }
      const blockingStatus: InstagramCommentConnectionDeletionBlockingStatus =
        row.claim_result === "deletion_in_progress"
          ? "deletion_in_progress"
          : row.blocking_status === "outcome_unknown"
            ? "outcome_unknown"
            : "claimed";
      return {
        kind: "blocked",
        blockingStatus,
        outcomeUnknownActionCount,
      } satisfies ClaimInstagramCommentConnectionDeletionResult;
    },

    async renewConnectionDeletion(input) {
      return request<boolean>(
        "rpc/renew_instagram_comment_connection_deletion",
        {
          method: "POST",
          body: {
            ...reservationRpcBody(input.reservation),
            p_expected_api_key_fingerprint:
              input.expectedApiKeyFingerprint ?? null,
            p_expected_provider_user_id:
              input.expectedProviderUserId ?? null,
          },
        },
      );
    },

    async finalizeConnectionDeletion(input) {
      const rows = await request<ConnectionDeletionFinalizeRow[]>(
        "rpc/finalize_instagram_comment_connection_deletion",
        {
          method: "POST",
          body: {
            ...reservationRpcBody(input.reservation),
            p_expected_api_key_fingerprint:
              input.expectedApiKeyFingerprint ?? null,
            p_expected_provider_user_id:
              input.expectedProviderUserId ?? null,
          },
        },
      );
      const row = rows[0];
      if (!row) {
        throw new Error(
          "Instagram Comments connection finalization returned no row",
        );
      }
      return {
        deletedConnections: numberValue(row.deleted_connection_count),
        deletedEngagementEvents: numberValue(
          row.deleted_engagement_event_count,
        ),
        deletedModerationActions: numberValue(
          row.deleted_moderation_action_count,
        ),
      };
    },

    async releaseConnectionDeletion(reservation) {
      return request<number>(
        "rpc/release_instagram_comment_connection_deletion",
        {
          method: "POST",
          body: reservationRpcBody(reservation),
        },
      );
    },

    async deferConnectionDeletion(reservation) {
      return request<number>(
        "rpc/defer_instagram_comment_connection_deletion",
        {
          method: "POST",
          body: reservationRpcBody(reservation),
        },
      );
    },

  };
}

function toAction(row: ModerationActionRow): InstagramCommentModerationAction {
  return {
    id: row.id,
    apiKeyFingerprint: row.api_key_fingerprint,
    connectionId: row.connection_id,
    engagementEventId: row.engagement_event_id,
    operation: row.operation,
    targetFingerprint: row.target_fingerprint,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint,
    ...(row.desired_hidden === null
      ? {}
      : { desiredHidden: row.desired_hidden }),
    status: row.status,
    ...(row.provider_receipt_fingerprint
      ? { providerReceiptFingerprint: row.provider_receipt_fingerprint }
      : {}),
    ...(row.provider_http_status === null
      ? {}
      : { providerHttpStatus: row.provider_http_status }),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

function normalizeConnectionIds(connectionIds: readonly string[]): string[] {
  const normalized = [...new Set(connectionIds.map((id) => id.trim()))]
    .filter(Boolean)
    .sort();
  if (normalized.length === 0) {
    throw new Error("At least one connection is required for deletion");
  }
  return normalized;
}

function reservationRpcBody(
  reservation: InstagramCommentConnectionDeletionReservation,
): Record<string, unknown> {
  return {
    p_connection_ids: normalizeConnectionIds(reservation.connectionIds),
    p_owner_id: reservation.ownerId,
    p_reservation_id: reservation.id,
  };
}

function numberValue(value: number | string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Instagram Comments deletion gate returned an invalid count");
  }
  return parsed;
}
