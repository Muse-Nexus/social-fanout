import type {
  ClaimInstagramMessagesSendInput,
  ClaimInstagramMessagesSendResult,
  FinishInstagramMessagesSendInput,
  InstagramMessagesSendAction,
  InstagramMessagesSendStore,
  RenewInstagramMessagesSendInput,
} from "./instagram-messages-send-store.js";
import { INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS } from "./supabase-instagram-messages-operation-store.js";

export type SupabaseInstagramMessagesSendStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  now?: () => number;
};

type SendActionRow = {
  id: string;
  api_key_fingerprint: string;
  connection_id: string;
  engagement_event_id: string;
  recipient_fingerprint: string;
  token_fingerprint: string;
  idempotency_key_fingerprint: string;
  request_fingerprint: string;
  reply_window_anchor: string;
  reply_window_expires_at: string;
  status: InstagramMessagesSendAction["status"];
  provider_receipt_fingerprint: string | null;
  provider_http_status: number | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type ClaimRow = Partial<SendActionRow> & {
  claim_result: ClaimInstagramMessagesSendResult["kind"];
};

export function createSupabaseInstagramMessagesSendStore(
  options: SupabaseInstagramMessagesSendStoreOptions,
): InstagramMessagesSendStore {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const requestTimeoutMs = boundedRequestTimeout(options.requestTimeoutMs);

  async function request<T>(path: string, body?: unknown): Promise<T> {
    const startedAt = now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    timeout.unref?.();
    try {
      const response = await fetchImpl(`${baseUrl}/rest/v1/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          apikey: options.serviceRoleKey,
          Authorization: `Bearer ${options.serviceRoleKey}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      assertFresh(startedAt, now(), requestTimeoutMs);
      if (!response.ok) {
        throw new Error(
          `Supabase ${body === undefined ? "GET" : "POST"} ${path} failed (${response.status})`,
        );
      }
      if (response.status === 204) return [] as T;
      const result = (await response.json()) as T;
      assertFresh(startedAt, now(), requestTimeoutMs);
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function deleteRows(path: string): Promise<number> {
    const startedAt = now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    timeout.unref?.();
    try {
      const response = await fetchImpl(`${baseUrl}/rest/v1/${path}`, {
        method: "DELETE",
        headers: {
          apikey: options.serviceRoleKey,
          Authorization: `Bearer ${options.serviceRoleKey}`,
          Prefer: "return=representation",
        },
        signal: controller.signal,
      });
      assertFresh(startedAt, now(), requestTimeoutMs);
      if (!response.ok) {
        throw new Error(`Supabase DELETE ${path} failed (${response.status})`);
      }
      const rows = (await response.json()) as Array<{ id?: string }>;
      assertFresh(startedAt, now(), requestTimeoutMs);
      return rows.length;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async checkReadiness() {
      await request<SendActionRow[]>(
        "instagram_messages_send_actions?select=id,status,recipient_fingerprint,provider_receipt_fingerprint&limit=0",
      );
    },

    async deleteByConnectionIds(connectionIds) {
      const ids = [...new Set(connectionIds)];
      if (ids.length === 0) return 0;
      if (ids.some((id) => !UUID_PATTERN.test(id))) {
        throw new Error("Invalid Instagram Messages connection id for purge");
      }
      const filter = encodeURIComponent(`in.(${ids.join(",")})`);
      return deleteRows(
        `instagram_messages_send_actions?connection_id=${filter}&select=id`,
      );
    },

    async claim(input: ClaimInstagramMessagesSendInput) {
      const rows = await request<ClaimRow[]>(
        "rpc/claim_instagram_messages_send_action",
        {
          ...reservationBody(input),
          p_api_key_fingerprint: input.apiKeyFingerprint,
          p_engagement_event_id: input.engagementEventId,
          p_recipient_fingerprint: input.recipientFingerprint,
          p_idempotency_key: input.idempotencyKey,
          p_request_fingerprint: input.requestFingerprint,
        },
      );
      const row = rows[0];
      if (!row) {
        throw new Error("Instagram Messages send claim returned no row");
      }
      if (
        row.claim_result === "event_not_actionable" ||
        row.claim_result === "scope_mismatch" ||
        row.claim_result === "fence_lost" ||
        row.claim_result === "window_unavailable" ||
        row.claim_result === "window_expired" ||
        row.claim_result === "grant_unavailable"
      ) {
        return { kind: row.claim_result };
      }
      return {
        kind: row.claim_result,
        action: toAction(row),
      } satisfies ClaimInstagramMessagesSendResult;
    },

    async renew(input: RenewInstagramMessagesSendInput) {
      return request<boolean>("rpc/renew_instagram_messages_send_action", {
        ...reservationBody(input),
        p_action_id: input.actionId,
        p_api_key_fingerprint: input.apiKeyFingerprint,
        p_engagement_event_id: input.engagementEventId,
      });
    },

    async finish(input: FinishInstagramMessagesSendInput) {
      const rows = await request<SendActionRow[]>(
        "rpc/finish_instagram_messages_send_action",
        {
          ...reservationBody(input),
          p_action_id: input.actionId,
          p_api_key_fingerprint: input.apiKeyFingerprint,
          p_status: input.status,
          p_provider_receipt_fingerprint:
            input.providerReceiptFingerprint ?? null,
          p_provider_http_status: input.providerHttpStatus ?? null,
          p_error_code: input.errorCode ?? null,
          p_reply_text: input.replyText ?? null,
        },
      );
      return rows[0] ? toAction(rows[0]) : undefined;
    },
  };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function reservationBody(input: {
  reservation: {
    connectionId: string;
    operation: string;
    ownerId: string;
    reservationId: string;
  };
}): Record<string, unknown> {
  return {
    p_connection_id: input.reservation.connectionId,
    p_operation: input.reservation.operation,
    p_owner_id: input.reservation.ownerId,
    p_reservation_id: input.reservation.reservationId,
  };
}

function toAction(row: Partial<SendActionRow>): InstagramMessagesSendAction {
  if (
    !row.id ||
    !row.api_key_fingerprint ||
    !row.connection_id ||
    !row.engagement_event_id ||
    !row.recipient_fingerprint ||
    !row.token_fingerprint ||
    !row.idempotency_key_fingerprint ||
    !row.request_fingerprint ||
    !row.reply_window_anchor ||
    !row.reply_window_expires_at ||
    !row.status ||
    !row.created_at ||
    !row.updated_at
  ) {
    throw new Error("Instagram Messages send action row was incomplete");
  }
  return {
    id: row.id,
    apiKeyFingerprint: row.api_key_fingerprint,
    connectionId: row.connection_id,
    engagementEventId: row.engagement_event_id,
    recipientFingerprint: row.recipient_fingerprint,
    tokenFingerprint: row.token_fingerprint,
    idempotencyKeyFingerprint: row.idempotency_key_fingerprint,
    requestFingerprint: row.request_fingerprint,
    replyWindowAnchor: row.reply_window_anchor,
    replyWindowExpiresAt: row.reply_window_expires_at,
    status: row.status,
    ...(row.provider_receipt_fingerprint
      ? { providerReceiptFingerprint: row.provider_receipt_fingerprint }
      : {}),
    ...(row.provider_http_status === null ||
    row.provider_http_status === undefined
      ? {}
      : { providerHttpStatus: row.provider_http_status }),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

function boundedRequestTimeout(value: number | undefined): number {
  if (value === undefined) {
    return INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      "Instagram Messages send-store timeout must be a positive finite number",
    );
  }
  return Math.min(
    Math.floor(value),
    INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS,
  );
}

function assertFresh(
  startedAt: number,
  completedAt: number,
  timeoutMs: number,
): void {
  if (completedAt - startedAt <= timeoutMs) return;
  throw new Error(
    "Instagram Messages send-store response exceeded its freshness deadline",
  );
}
