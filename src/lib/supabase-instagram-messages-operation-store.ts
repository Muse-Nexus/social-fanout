import { randomUUID } from "node:crypto";
import type {
  ClaimInstagramMessagesFenceResult,
  InstagramMessagesDeletionResult,
  InstagramMessagesFenceReservation,
  InstagramMessagesOperationStore,
} from "./instagram-messages-operation-store.js";

export type SupabaseInstagramMessagesOperationStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
  /**
   * Hard freshness deadline for every fence RPC. The five-minute database
   * lease is useful only when a worker receives the RPC result promptly; a
   * delayed success must fail closed before the caller can launch a provider
   * edge under a stale reservation.
   */
  requestTimeoutMs?: number;
  /** Test-only clock injection for the post-response freshness check. */
  now?: () => number;
};

export const INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS = 15_000;

type ClaimRow = {
  claim_result: "claimed" | "blocked" | "scope_mismatch";
  blocking_operation: "activation" | "deletion" | "send" | null;
  blocking_reason:
    | "operation_in_progress"
    | "subscription_in_progress"
    | "subscription_outcome_unknown"
    | "message_send_in_progress"
    | null;
  provider_unsubscribed: boolean;
};

type DeleteRow = {
  deleted_connection_count: number | string;
  deleted_engagement_event_count: number | string;
};

export function createSupabaseInstagramMessagesOperationStore(
  options: SupabaseInstagramMessagesOperationStoreOptions,
): InstagramMessagesOperationStore {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const requestTimeoutMs = boundedRequestTimeout(options.requestTimeoutMs);

  async function request<T>(
    path: string,
    requestOptions: {
      method: "GET" | "POST";
      query?: string;
      body?: unknown;
    },
  ): Promise<T> {
    const query = requestOptions.query ? `?${requestOptions.query}` : "";
    const startedAt = now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    timeout.unref?.();
    try {
      const response = await fetchImpl(
        `${baseUrl}/rest/v1/${path}${query}`,
        {
          method: requestOptions.method,
          headers: {
            apikey: options.serviceRoleKey,
            Authorization: `Bearer ${options.serviceRoleKey}`,
            "Content-Type": "application/json",
          },
          body:
            requestOptions.body === undefined
              ? undefined
              : JSON.stringify(requestOptions.body),
          signal: controller.signal,
        },
      );
      assertFreshResponse(startedAt, now(), requestTimeoutMs);
      if (!response.ok) {
        throw new Error(
          `Supabase ${requestOptions.method} ${path} failed (${response.status})`,
        );
      }
      if (response.status === 204) return [] as T;
      const result = (await response.json()) as T;
      assertFreshResponse(startedAt, now(), requestTimeoutMs);
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async checkReadiness() {
      await request<Array<{ connection_id: string }>>(
        "instagram_messages_connection_fences",
        {
          method: "GET",
          query:
            "select=connection_id,operation,owner_id,reservation_id,state,lease_expires_at,provider_unsubscribed&limit=0",
        },
      );
      await request<Array<{ connection_id: string }>>(
        "instagram_messages_subscription_attempts",
        {
          method: "GET",
          query:
            "select=connection_id,state_fingerprint,token_fingerprint,status,updated_at&limit=0",
        },
      );
    },

    async claim(input) {
      const ownerId = input.ownerId ?? randomUUID();
      const reservationId = randomUUID();
      const rows = await request<ClaimRow[]>(
        "rpc/claim_instagram_messages_connection_fence",
        {
          method: "POST",
          body: {
            p_connection_id: input.connectionId,
            p_operation: input.operation,
            p_owner_id: ownerId,
            p_reservation_id: reservationId,
            p_expected_api_key_fingerprint:
              input.expectedApiKeyFingerprint ?? null,
            p_expected_provider_user_id:
              input.expectedProviderUserId ?? null,
            p_allow_subscription_outcome_unknown:
              input.allowSubscriptionOutcomeUnknown === true,
          },
        },
      );
      const row = rows[0];
      if (!row) throw new Error("Instagram Messages fence returned no row");
      if (row.claim_result === "scope_mismatch") {
        return { kind: "scope_mismatch" };
      }
      if (row.claim_result === "blocked") {
        return {
          kind: "blocked",
          blockingOperation: row.blocking_operation ?? "deletion",
          blockingReason: row.blocking_reason ?? "operation_in_progress",
        } satisfies ClaimInstagramMessagesFenceResult;
      }
      return {
        kind: "claimed",
        reservation: {
          connectionId: input.connectionId,
          operation: input.operation,
          ownerId,
          reservationId,
          providerUnsubscribed: row.provider_unsubscribed === true,
        },
      } satisfies ClaimInstagramMessagesFenceResult;
    },

    async renew(input) {
      return request<boolean>("rpc/renew_instagram_messages_connection_fence", {
        method: "POST",
        body: {
          ...reservationBody(input.reservation),
          p_expected_api_key_fingerprint:
            input.expectedApiKeyFingerprint ?? null,
          p_expected_provider_user_id: input.expectedProviderUserId ?? null,
        },
      });
    },

    async markProviderUnsubscribed(input) {
      return request<boolean>(
        "rpc/mark_instagram_messages_provider_unsubscribed",
        {
          method: "POST",
          body: {
            ...reservationBody(input.reservation),
            p_expected_api_key_fingerprint:
              input.expectedApiKeyFingerprint ?? null,
            p_expected_provider_user_id:
              input.expectedProviderUserId ?? null,
          },
        },
      );
    },

    async beginSubscriptionAttempt(input) {
      return request<boolean>(
        "rpc/begin_instagram_messages_subscription_attempt",
        {
          method: "POST",
          body: {
            ...reservationBody(input.reservation),
            p_expected_api_key_fingerprint:
              input.expectedApiKeyFingerprint,
            p_state_fingerprint: input.stateFingerprint,
            p_token_fingerprint: input.tokenFingerprint,
            p_prepared_credentials: input.preparedCredentials,
          },
        },
      );
    },

    async finalizeActivation(input) {
      return request<boolean>("rpc/finalize_instagram_messages_activation", {
        method: "POST",
        body: {
          ...reservationBody(input.reservation),
          p_expected_api_key_fingerprint: input.expectedApiKeyFingerprint,
          p_credentials: input.credentials,
          p_state_fingerprint: input.stateFingerprint,
          p_token_fingerprint: input.tokenFingerprint,
          p_status: input.status,
        },
      });
    },

    async finalizeDeletion(input) {
      const rows = await request<DeleteRow[]>(
        "rpc/finalize_instagram_messages_deletion",
        {
          method: "POST",
          body: {
            ...reservationBody(input.reservation),
            p_expected_api_key_fingerprint:
              input.expectedApiKeyFingerprint ?? null,
            p_expected_provider_user_id:
              input.expectedProviderUserId ?? null,
          },
        },
      );
      const row = rows[0];
      if (!row) {
        throw new Error("Instagram Messages deletion returned no row");
      }
      return {
        deletedConnections: count(row.deleted_connection_count),
        deletedEngagementEvents: count(row.deleted_engagement_event_count),
      } satisfies InstagramMessagesDeletionResult;
    },

    async release(reservation) {
      return request<boolean>(
        "rpc/release_instagram_messages_connection_fence",
        { method: "POST", body: reservationBody(reservation) },
      );
    },

    async defer(reservation) {
      return request<boolean>("rpc/defer_instagram_messages_connection_fence", {
        method: "POST",
        body: reservationBody(reservation),
      });
    },
  };
}

function reservationBody(
  reservation: InstagramMessagesFenceReservation,
): Record<string, unknown> {
  return {
    p_connection_id: reservation.connectionId,
    p_operation: reservation.operation,
    p_owner_id: reservation.ownerId,
    p_reservation_id: reservation.reservationId,
  };
}

function count(value: number | string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Instagram Messages fence returned an invalid count");
  }
  return parsed;
}

function boundedRequestTimeout(value: number | undefined): number {
  if (value === undefined) {
    return INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      "Instagram Messages operation request timeout must be a positive finite number",
    );
  }
  return Math.min(
    Math.floor(value),
    INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS,
  );
}

function assertFreshResponse(
  startedAt: number,
  completedAt: number,
  timeoutMs: number,
): void {
  if (completedAt - startedAt <= timeoutMs) return;
  throw new Error(
    "Instagram Messages operation response exceeded its freshness deadline",
  );
}
