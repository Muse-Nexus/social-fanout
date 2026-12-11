import { createHash, randomUUID } from "node:crypto";
import type { EngagementStore } from "./engagement-store.js";
import type { ConnectionsStore } from "./connections-store.js";
import type {
  InstagramMessagesFenceReservation,
  InstagramMessagesOperationStore,
} from "./instagram-messages-operation-store.js";
import {
  hasActiveInstagramMessagesGrant,
  parseInstagramMessagesConnectionCredentials,
} from "../providers/instagram-messages.js";

export const INSTAGRAM_MESSAGES_SEND_STATUSES = [
  "claimed",
  "confirmed",
  "rejected",
  "outcome_unknown",
] as const;
export type InstagramMessagesSendStatus =
  (typeof INSTAGRAM_MESSAGES_SEND_STATUSES)[number];

/** A stale provider write can never be assumed rejected and retried. */
export const INSTAGRAM_MESSAGES_STALE_SEND_MS = 15 * 60 * 1_000;

export type InstagramMessagesSendAction = {
  id: string;
  apiKeyFingerprint: string;
  connectionId: string;
  engagementEventId: string;
  /** SHA-256 of the signed-webhook sender IGSID. */
  recipientFingerprint: string;
  /** SHA-256 of the dedicated Messages-app token used for this action. */
  tokenFingerprint: string;
  /** SHA-256 of the caller's idempotency key; the raw header is not stored. */
  idempotencyKeyFingerprint: string;
  /** SHA-256 of the canonical event/recipient/text request. */
  requestFingerprint: string;
  /** Conservative least(provider-authored time, local receipt time). */
  replyWindowAnchor: string;
  replyWindowExpiresAt: string;
  status: InstagramMessagesSendStatus;
  /** SHA-256 only; the provider message id is never persisted. */
  providerReceiptFingerprint?: string;
  providerHttpStatus?: number;
  errorCode?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type ClaimInstagramMessagesSendInput = {
  reservation: InstagramMessagesFenceReservation;
  apiKeyFingerprint: string;
  engagementEventId: string;
  recipientFingerprint: string;
  idempotencyKey: string;
  requestFingerprint: string;
};

export type ClaimInstagramMessagesSendResult =
  | {
      kind: "claimed" | "replay" | "mismatch" | "target_conflict";
      action: InstagramMessagesSendAction;
    }
  | {
      kind:
        | "event_not_actionable"
        | "scope_mismatch"
        | "fence_lost"
        | "window_unavailable"
        | "window_expired"
        | "grant_unavailable";
    };

export type FinishInstagramMessagesSendInput = {
  reservation: InstagramMessagesFenceReservation;
  actionId: string;
  apiKeyFingerprint: string;
  status: Exclude<InstagramMessagesSendStatus, "claimed">;
  providerReceiptFingerprint?: string;
  providerHttpStatus?: number;
  errorCode?: string;
  /** Stored on the owned event only after a confirmed provider receipt. */
  replyText?: string;
};

export type RenewInstagramMessagesSendInput = {
  reservation: InstagramMessagesFenceReservation;
  actionId: string;
  apiKeyFingerprint: string;
  engagementEventId: string;
};

export type InstagramMessagesSendStore = {
  checkReadiness(): Promise<void>;
  /** Purge every send receipt and idempotency index owned by these connections. */
  deleteByConnectionIds(connectionIds: readonly string[]): Promise<number>;
  /**
   * Claim the fingerprint-only ledger under an already-owned send fence and
   * atomically reserve the engagement event. Non-claimed results release the
   * fence before returning.
   */
  claim(
    input: ClaimInstagramMessagesSendInput,
  ): Promise<ClaimInstagramMessagesSendResult>;
  /** Renew the exact send action and its connection fence together. */
  renew(input: RenewInstagramMessagesSendInput): Promise<boolean>;
  /** Persist the provider outcome, update the event, and release the fence. */
  finish(
    input: FinishInstagramMessagesSendInput,
  ): Promise<InstagramMessagesSendAction | undefined>;
};

export function createMemoryInstagramMessagesSendStore(options: {
  engagementStore: EngagementStore;
  connectionsStore: ConnectionsStore;
  operationStore: InstagramMessagesOperationStore;
  now?: () => number;
}): InstagramMessagesSendStore {
  const byId = new Map<string, InstagramMessagesSendAction>();
  const byIdempotencyKey = new Map<string, string>();
  const now = options.now ?? Date.now;

  options.operationStore.registerSendClaimGuard?.((connectionId, at) => {
    for (const action of byId.values()) {
      if (
        action.connectionId === connectionId &&
        action.status === "claimed" &&
        Date.parse(action.updatedAt) <=
          at - INSTAGRAM_MESSAGES_STALE_SEND_MS
      ) {
        action.status = "outcome_unknown";
        action.errorCode = "instagram_messages_send_claim_stale_timeout";
        action.updatedAt = new Date(at).toISOString();
        action.completedAt = action.updatedAt;
      }
    }
    return [...byId.values()].some(
      (action) =>
        action.connectionId === connectionId && action.status === "claimed",
    );
  });

  async function releaseNonClaim(
    reservation: InstagramMessagesFenceReservation,
    result: Exclude<ClaimInstagramMessagesSendResult, { kind: "claimed" }>,
  ): Promise<ClaimInstagramMessagesSendResult> {
    return (await options.operationStore.release(reservation))
      ? result
      : { kind: "fence_lost" };
  }

  return {
    async checkReadiness() {},

    async deleteByConnectionIds(connectionIds) {
      const ids = new Set(connectionIds);
      const deletedActionIds = new Set<string>();
      for (const [actionId, action] of byId) {
        if (!ids.has(action.connectionId)) continue;
        byId.delete(actionId);
        deletedActionIds.add(actionId);
      }
      for (const [idempotencyIndex, actionId] of byIdempotencyKey) {
        if (deletedActionIds.has(actionId)) {
          byIdempotencyKey.delete(idempotencyIndex);
        }
      }
      return deletedActionIds.size;
    },

    async claim(input) {
      validateClaim(input);
      if (
        input.reservation.operation !== "send" ||
        input.reservation.connectionId.trim() === ""
      ) {
        return { kind: "fence_lost" };
      }
      const renewed = await options.operationStore.renew({
        reservation: input.reservation,
        expectedApiKeyFingerprint: input.apiKeyFingerprint,
      });
      if (!renewed) return { kind: "fence_lost" };

      const at = now();
      for (const action of byId.values()) {
        if (
          action.connectionId === input.reservation.connectionId &&
          action.status === "claimed" &&
          Date.parse(action.updatedAt) <=
            at - INSTAGRAM_MESSAGES_STALE_SEND_MS
        ) {
          action.status = "outcome_unknown";
          action.errorCode = "instagram_messages_send_claim_stale_timeout";
          action.updatedAt = new Date(at).toISOString();
          action.completedAt = action.updatedAt;
        }
      }

      const idempotencyIndex = compoundKey(
        input.apiKeyFingerprint,
        fingerprintInstagramMessagesSendValue(input.idempotencyKey),
      );
      const existingId = byIdempotencyKey.get(idempotencyIndex);
      const existing = existingId ? byId.get(existingId) : undefined;
      if (existing) {
        return releaseNonClaim(input.reservation, {
          kind: sameClaim(existing, input) ? "replay" : "mismatch",
          action: cloneAction(existing),
        });
      }

      const targetConflict = [...byId.values()].find(
        (action) =>
          action.apiKeyFingerprint === input.apiKeyFingerprint &&
          action.connectionId === input.reservation.connectionId &&
          action.engagementEventId === input.engagementEventId &&
          action.status !== "rejected",
      );
      if (targetConflict) {
        return releaseNonClaim(input.reservation, {
          kind: "target_conflict",
          action: cloneAction(targetConflict),
        });
      }

      const event = await options.engagementStore.get(
        input.engagementEventId,
        input.apiKeyFingerprint,
      );
      if (
        !event ||
        event.connectionId !== input.reservation.connectionId ||
        event.provider !== "instagram_messages" ||
        event.platform !== "instagram" ||
        event.eventType !== "message" ||
        event.status !== "new" ||
        !event.authorId ||
        fingerprintInstagramMessagesSendValue(event.authorId) !==
          input.recipientFingerprint
      ) {
        return releaseNonClaim(input.reservation, {
          kind: event ? "event_not_actionable" : "scope_mismatch",
        });
      }
      const replyWindow = instagramMessagesReplyWindow(event, at);
      if (!replyWindow) {
        return releaseNonClaim(input.reservation, {
          kind: "window_unavailable",
        });
      }
      if (at >= replyWindow.expiresAtMs) {
        return releaseNonClaim(input.reservation, {
          kind: "window_expired",
        });
      }
      const credentials = parseInstagramMessagesConnectionCredentials(
        await options.connectionsStore.getCredentials(
          input.reservation.connectionId,
        ),
      );
      if (
        !hasActiveInstagramMessagesGrant(credentials, at) ||
        credentials?.instagramUserId !== event.pageId ||
        !credentials?.messagesAccessToken
      ) {
        return releaseNonClaim(input.reservation, {
          kind: "grant_unavailable",
        });
      }
      const claimedEvent = await options.engagementStore.claimReply(
        event.id,
        input.apiKeyFingerprint,
      );
      if (!claimedEvent) {
        return releaseNonClaim(input.reservation, {
          kind: "event_not_actionable",
        });
      }

      const timestamp = new Date(at).toISOString();
      const action: InstagramMessagesSendAction = {
        id: randomUUID(),
        apiKeyFingerprint: input.apiKeyFingerprint,
        connectionId: input.reservation.connectionId,
        engagementEventId: input.engagementEventId,
        recipientFingerprint: input.recipientFingerprint,
        tokenFingerprint: fingerprintInstagramMessagesSendValue(
          credentials.messagesAccessToken,
        ),
        idempotencyKeyFingerprint: fingerprintInstagramMessagesSendValue(
          input.idempotencyKey,
        ),
        requestFingerprint: input.requestFingerprint,
        replyWindowAnchor: new Date(replyWindow.anchorMs).toISOString(),
        replyWindowExpiresAt: new Date(
          replyWindow.expiresAtMs,
        ).toISOString(),
        status: "claimed",
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      byId.set(action.id, action);
      byIdempotencyKey.set(idempotencyIndex, action.id);
      return { kind: "claimed", action: cloneAction(action) };
    },

    async renew(input) {
      const action = byId.get(input.actionId);
      if (
        input.reservation.operation !== "send" ||
        !action ||
        action.status !== "claimed" ||
        action.apiKeyFingerprint !== input.apiKeyFingerprint ||
        action.connectionId !== input.reservation.connectionId ||
        action.engagementEventId !== input.engagementEventId
      ) {
        return false;
      }
      const renewed = await options.operationStore.renew({
        reservation: input.reservation,
        expectedApiKeyFingerprint: input.apiKeyFingerprint,
      });
      if (!renewed) return false;
      const event = await options.engagementStore.get(
        input.engagementEventId,
        input.apiKeyFingerprint,
      );
      const renewedAt = now();
      const replyWindow = event
        ? instagramMessagesReplyWindow(event, renewedAt)
        : undefined;
      if (
        !event ||
        event.connectionId !== input.reservation.connectionId ||
        event.provider !== "instagram_messages" ||
        event.platform !== "instagram" ||
        event.eventType !== "message" ||
        event.status !== "replying" ||
        !event.authorId ||
        fingerprintInstagramMessagesSendValue(event.authorId) !==
          action.recipientFingerprint ||
        !replyWindow ||
        new Date(replyWindow.anchorMs).toISOString() !==
          action.replyWindowAnchor ||
        new Date(replyWindow.expiresAtMs).toISOString() !==
          action.replyWindowExpiresAt ||
        renewedAt >= replyWindow.expiresAtMs
      ) {
        return false;
      }
      const credentials = parseInstagramMessagesConnectionCredentials(
        await options.connectionsStore.getCredentials(
          input.reservation.connectionId,
        ),
      );
      const messagesAccessToken = credentials?.messagesAccessToken;
      if (
        !hasActiveInstagramMessagesGrant(credentials, renewedAt) ||
        credentials?.instagramUserId !== event.pageId ||
        !messagesAccessToken ||
        fingerprintInstagramMessagesSendValue(messagesAccessToken) !==
          action.tokenFingerprint
      ) {
        return false;
      }
      action.updatedAt = new Date(renewedAt).toISOString();
      return true;
    },

    async finish(input) {
      const action = byId.get(input.actionId);
      if (
        input.reservation.operation !== "send" ||
        !action ||
        action.status !== "claimed" ||
        action.apiKeyFingerprint !== input.apiKeyFingerprint ||
        action.connectionId !== input.reservation.connectionId ||
        !validFinish(input)
      ) {
        return undefined;
      }
      const renewed = await options.operationStore.renew({
        reservation: input.reservation,
        expectedApiKeyFingerprint: input.apiKeyFingerprint,
      });
      if (!renewed) return undefined;

      if (input.status === "confirmed") {
        const updated = await options.engagementStore.completeMessageReply(
          action.engagementEventId,
          input.apiKeyFingerprint,
          input.providerReceiptFingerprint!,
          input.replyText!,
        );
        if (!updated) return undefined;
      } else if (input.status === "rejected") {
        const released = await options.engagementStore.releaseReplyClaim(
          action.engagementEventId,
          input.apiKeyFingerprint,
        );
        if (!released) return undefined;
      }

      const timestamp = new Date(now()).toISOString();
      action.status = input.status;
      action.updatedAt = timestamp;
      action.completedAt = timestamp;
      if (input.providerReceiptFingerprint) {
        action.providerReceiptFingerprint =
          input.providerReceiptFingerprint;
      }
      if (input.providerHttpStatus !== undefined) {
        action.providerHttpStatus = input.providerHttpStatus;
      }
      if (input.errorCode) action.errorCode = input.errorCode;
      if (!(await options.operationStore.release(input.reservation))) {
        return undefined;
      }
      return cloneAction(action);
    },
  };
}

export function fingerprintInstagramMessagesSendRequest(
  parts: readonly unknown[],
): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function fingerprintInstagramMessagesSendValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export const INSTAGRAM_MESSAGES_STANDARD_REPLY_WINDOW_MS =
  24 * 60 * 60 * 1_000;

export function instagramMessagesReplyWindow(
  event: {
    providerOccurredAt?: string;
    receivedAt: string;
  },
  nowMs: number = Date.now(),
): { anchorMs: number; expiresAtMs: number } | undefined {
  if (!event.providerOccurredAt) return undefined;
  const providerOccurredAtMs = Date.parse(event.providerOccurredAt);
  const receivedAtMs = Date.parse(event.receivedAt);
  if (
    !Number.isFinite(providerOccurredAtMs) ||
    !Number.isFinite(receivedAtMs) ||
    !Number.isFinite(nowMs)
  ) {
    return undefined;
  }
  const anchorMs = Math.min(providerOccurredAtMs, receivedAtMs);
  if (anchorMs > nowMs) return undefined;
  return {
    anchorMs,
    expiresAtMs: anchorMs + INSTAGRAM_MESSAGES_STANDARD_REPLY_WINDOW_MS,
  };
}

function validateClaim(input: ClaimInstagramMessagesSendInput): void {
  if (
    input.apiKeyFingerprint.trim() === "" ||
    input.engagementEventId.trim() === "" ||
    input.idempotencyKey.trim() === "" ||
    input.idempotencyKey.length > 200 ||
    !fingerprintPattern(input.recipientFingerprint) ||
    !fingerprintPattern(input.requestFingerprint)
  ) {
    throw new Error("Invalid Instagram Messages send claim");
  }
}

function validFinish(input: FinishInstagramMessagesSendInput): boolean {
  if (
    input.providerHttpStatus !== undefined &&
    (!Number.isInteger(input.providerHttpStatus) ||
      input.providerHttpStatus < 100 ||
      input.providerHttpStatus > 599)
  ) {
    return false;
  }
  if (input.status === "confirmed") {
    return Boolean(
      input.providerReceiptFingerprint &&
      fingerprintPattern(input.providerReceiptFingerprint) &&
      input.replyText?.trim() &&
      input.providerHttpStatus !== undefined &&
      input.providerHttpStatus >= 200 &&
      input.providerHttpStatus <= 299 &&
      input.errorCode === undefined,
    );
  }
  if (
    input.providerReceiptFingerprint !== undefined ||
    input.replyText !== undefined ||
    !input.errorCode?.trim() ||
    input.errorCode.length > 100
  ) {
    return false;
  }
  const providerHttpStatus = input.providerHttpStatus;
  if (input.status === "rejected") {
    return (
      providerHttpStatus === undefined ||
      (providerHttpStatus >= 400 &&
        providerHttpStatus < 500 &&
        providerHttpStatus !== 408 &&
        providerHttpStatus !== 429)
    );
  }
  return (
    providerHttpStatus === undefined ||
    providerHttpStatus < 400 ||
    providerHttpStatus === 408 ||
    providerHttpStatus === 429 ||
    providerHttpStatus >= 500
  );
}

function sameClaim(
  action: InstagramMessagesSendAction,
  input: ClaimInstagramMessagesSendInput,
): boolean {
  return (
    action.apiKeyFingerprint === input.apiKeyFingerprint &&
    action.connectionId === input.reservation.connectionId &&
    action.engagementEventId === input.engagementEventId &&
    action.recipientFingerprint === input.recipientFingerprint &&
    action.requestFingerprint === input.requestFingerprint
  );
}

function cloneAction(
  action: InstagramMessagesSendAction,
): InstagramMessagesSendAction {
  return { ...action };
}

function fingerprintPattern(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function compoundKey(...parts: string[]): string {
  return JSON.stringify(parts);
}
