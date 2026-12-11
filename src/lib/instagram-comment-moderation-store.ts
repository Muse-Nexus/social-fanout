import { createHash, randomUUID } from "node:crypto";

export const INSTAGRAM_COMMENT_MODERATION_OPERATIONS = [
  "reply_create",
  "visibility_set",
  "reply_delete",
] as const;
export type InstagramCommentModerationOperation =
  (typeof INSTAGRAM_COMMENT_MODERATION_OPERATIONS)[number];

export const INSTAGRAM_COMMENT_MODERATION_STATUSES = [
  "claimed",
  "confirmed",
  "rejected",
  "outcome_unknown",
] as const;
export type InstagramCommentModerationStatus =
  (typeof INSTAGRAM_COMMENT_MODERATION_STATUSES)[number];

export type InstagramCommentModerationAction = {
  id: string;
  apiKeyFingerprint: string;
  connectionId: string;
  engagementEventId: string;
  operation: InstagramCommentModerationOperation;
  /** SHA-256 of the provider target id; raw provider ids stay on the event. */
  targetFingerprint: string;
  idempotencyKey: string;
  /** SHA-256 of the canonical operation request. */
  requestFingerprint: string;
  desiredHidden?: boolean;
  status: InstagramCommentModerationStatus;
  providerReceiptFingerprint?: string;
  providerHttpStatus?: number;
  errorCode?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type ClaimInstagramCommentModerationActionInput = Pick<
  InstagramCommentModerationAction,
  | "apiKeyFingerprint"
  | "connectionId"
  | "engagementEventId"
  | "operation"
  | "targetFingerprint"
  | "idempotencyKey"
  | "requestFingerprint"
  | "desiredHidden"
>;

export type ClaimInstagramCommentModerationActionResult =
  | { kind: "claimed"; action: InstagramCommentModerationAction }
  | { kind: "replay"; action: InstagramCommentModerationAction }
  | { kind: "mismatch"; action: InstagramCommentModerationAction }
  | { kind: "target_conflict"; action: InstagramCommentModerationAction };

export type FinishInstagramCommentModerationActionInput = {
  actionId: string;
  apiKeyFingerprint: string;
  status: Exclude<InstagramCommentModerationStatus, "claimed">;
  providerReceiptFingerprint?: string;
  providerHttpStatus?: number;
  errorCode?: string;
};

export type RenewInstagramCommentModerationActionInput = {
  actionId: string;
  apiKeyFingerprint: string;
  connectionId: string;
  engagementEventId: string;
};

export const INSTAGRAM_COMMENT_CONNECTION_DELETING_CODE =
  "instagram_comment_connection_deleting";
export const INSTAGRAM_COMMENT_CONNECTION_UNAVAILABLE_CODE =
  "instagram_comment_connection_unavailable";
export const INSTAGRAM_COMMENT_STALE_CLAIM_ERROR_CODE =
  "instagram_comment_moderation_claim_stale_timeout";
/** Provider writes time out after 15s; 15m leaves a conservative crash margin. */
export const INSTAGRAM_COMMENT_STALE_CLAIM_MS = 15 * 60 * 1_000;
/** Destructive deletion effects renew this lease immediately before each edge. */
export const INSTAGRAM_COMMENT_DELETION_LEASE_MS = 5 * 60 * 1_000;

/** Raised when a durable deletion gate won the connection-row race. */
export class InstagramCommentConnectionDeletingError extends Error {
  readonly code = INSTAGRAM_COMMENT_CONNECTION_DELETING_CODE;

  constructor() {
    super("This Instagram Comments connection is being deleted.");
    this.name = "InstagramCommentConnectionDeletingError";
  }
}

/** Raised when a claim's durable provider, status, or API-key scope is stale. */
export class InstagramCommentConnectionUnavailableError extends Error {
  readonly code = INSTAGRAM_COMMENT_CONNECTION_UNAVAILABLE_CODE;

  constructor() {
    super("This Instagram Comments connection is no longer available.");
    this.name = "InstagramCommentConnectionUnavailableError";
  }
}

export type InstagramCommentConnectionDeletionBlockingStatus =
  | "claimed"
  | "outcome_unknown"
  | "deletion_in_progress";

export type InstagramCommentConnectionDeletionReservation = {
  /** Per-attempt fencing token. A resumed deletion receives a new id. */
  id: string;
  /** Stable, opaque owner id used only to resume this deletion safely. */
  ownerId: string;
  connectionIds: string[];
  /** Settled unknown receipts an explicit privacy purge is choosing to erase. */
  outcomeUnknownActionCount: number;
};

export type ClaimInstagramCommentConnectionDeletionResult =
  | {
      kind: "claimed";
      reservation: InstagramCommentConnectionDeletionReservation;
    }
  | {
      kind: "blocked";
      blockingStatus: InstagramCommentConnectionDeletionBlockingStatus;
      outcomeUnknownActionCount: number;
    };

export type InstagramCommentConnectionDeletionScope =
  | {
      expectedApiKeyFingerprint: string;
      expectedProviderUserId?: never;
    }
  | {
      expectedApiKeyFingerprint?: never;
      expectedProviderUserId: string;
    };

export type ClaimInstagramCommentConnectionDeletionInput = {
  connectionIds: readonly string[];
  blockOutcomeUnknown: boolean;
  /** Stable opaque id lets a failed or crashed destructive purge resume. */
  ownerId?: string;
} & InstagramCommentConnectionDeletionScope;

export type FinalizeInstagramCommentConnectionDeletionResult = {
  deletedConnections: number;
  deletedEngagementEvents: number;
  deletedModerationActions: number;
};

export type InstagramCommentModerationStore = {
  checkReadiness(): Promise<void>;
  claim(
    input: ClaimInstagramCommentModerationActionInput,
  ): Promise<ClaimInstagramCommentModerationActionResult>;
  finish(
    input: FinishInstagramCommentModerationActionInput,
  ): Promise<InstagramCommentModerationAction | undefined>;
  /**
   * Refresh the claimed-action heartbeat immediately before a provider write.
   * Production locks connection then action, rechecking scope and deletion gate.
   */
  renew(input: RenewInstagramCommentModerationActionInput): Promise<boolean>;
  /**
   * Atomically install a persistent connection deletion gate. The Supabase
   * implementation shares a connection-row lock with claim(); memory performs
   * both decisions synchronously before either method yields.
   */
  claimConnectionDeletion(
    input: ClaimInstagramCommentConnectionDeletionInput,
  ): Promise<ClaimInstagramCommentConnectionDeletionResult>;
  /** Reassert exact gate ownership/scope and refresh its bounded effect lease. */
  renewConnectionDeletion(input: {
    reservation: InstagramCommentConnectionDeletionReservation;
  } & InstagramCommentConnectionDeletionScope): Promise<boolean>;
  /**
   * Atomically fence the final credential-row deletion. Supabase performs the
   * row delete and FK cascades in one RPC. Memory keeps the gate closed while
   * the route-provided in-process callback deletes its associated records.
   */
  finalizeConnectionDeletion(input: {
    reservation: InstagramCommentConnectionDeletionReservation;
    fallbackFinalize?: () => Promise<{
      deletedConnections: number;
      deletedEngagementEvents: number;
    }>;
  } & InstagramCommentConnectionDeletionScope): Promise<FinalizeInstagramCommentConnectionDeletionResult>;
  /** Release gates after failure, or after the connection delete cascades. */
  releaseConnectionDeletion(
    reservation: InstagramCommentConnectionDeletionReservation,
  ): Promise<number>;
  /** Keep writes blocked while a newly authorized attempt prepares takeover. */
  deferConnectionDeletion(
    reservation: InstagramCommentConnectionDeletionReservation,
  ): Promise<number>;
};

export function createMemoryInstagramCommentModerationStore(): InstagramCommentModerationStore {
  type MemoryDeletionReservation =
    InstagramCommentConnectionDeletionReservation & {
      state: "active" | "retryable";
      leaseExpiresAtMs: number;
      expectedApiKeyFingerprint?: string;
      expectedProviderUserId?: string;
    };
  const byId = new Map<string, InstagramCommentModerationAction>();
  const byIdempotencyKey = new Map<string, string>();
  const deletionReservationsById = new Map<
    string,
    MemoryDeletionReservation
  >();
  const deletionReservationByConnection = new Map<string, string>();
  const completedDeletionConnections = new Set<string>();

  return {
    async checkReadiness() {
      // Memory storage has no external schema to probe.
    },

    async claim(input) {
      validateClaimInput(input);
      if (
        deletionReservationByConnection.has(input.connectionId) ||
        completedDeletionConnections.has(input.connectionId)
      ) {
        throw new InstagramCommentConnectionDeletingError();
      }
      const idempotencyIndex = compoundKey(
        input.apiKeyFingerprint,
        input.idempotencyKey,
      );
      const existingId = byIdempotencyKey.get(idempotencyIndex);
      const existing = existingId ? byId.get(existingId) : undefined;
      if (existing) {
        return {
          kind: sameClaim(existing, input) ? "replay" : "mismatch",
          action: { ...existing },
        };
      }

      const targetConflict = [...byId.values()].find(
        (action) =>
          action.apiKeyFingerprint === input.apiKeyFingerprint &&
          action.connectionId === input.connectionId &&
          action.operation === input.operation &&
          action.targetFingerprint === input.targetFingerprint &&
          blocksTarget(action),
      );
      if (targetConflict) {
        return { kind: "target_conflict", action: { ...targetConflict } };
      }

      const now = new Date().toISOString();
      const action: InstagramCommentModerationAction = {
        id: randomUUID(),
        apiKeyFingerprint: input.apiKeyFingerprint,
        connectionId: input.connectionId,
        engagementEventId: input.engagementEventId,
        operation: input.operation,
        targetFingerprint: input.targetFingerprint,
        idempotencyKey: input.idempotencyKey,
        requestFingerprint: input.requestFingerprint,
        ...(input.desiredHidden === undefined
          ? {}
          : { desiredHidden: input.desiredHidden }),
        status: "claimed",
        createdAt: now,
        updatedAt: now,
      };
      byId.set(action.id, action);
      byIdempotencyKey.set(idempotencyIndex, action.id);
      return { kind: "claimed", action: { ...action } };
    },

    async finish(input) {
      const action = byId.get(input.actionId);
      if (
        !action ||
        action.apiKeyFingerprint !== input.apiKeyFingerprint ||
        action.status !== "claimed"
      ) {
        return undefined;
      }
      action.status = input.status;
      action.updatedAt = new Date().toISOString();
      action.completedAt = action.updatedAt;
      if (input.providerReceiptFingerprint !== undefined) {
        action.providerReceiptFingerprint = input.providerReceiptFingerprint;
      }
      if (input.providerHttpStatus !== undefined) {
        action.providerHttpStatus = input.providerHttpStatus;
      }
      if (input.errorCode !== undefined) action.errorCode = input.errorCode;
      return { ...action };
    },

    async renew(input) {
      if (
        deletionReservationByConnection.has(input.connectionId) ||
        completedDeletionConnections.has(input.connectionId)
      ) {
        return false;
      }
      const action = byId.get(input.actionId);
      if (
        !action ||
        action.status !== "claimed" ||
        action.apiKeyFingerprint !== input.apiKeyFingerprint ||
        action.connectionId !== input.connectionId ||
        action.engagementEventId !== input.engagementEventId
      ) {
        return false;
      }
      action.updatedAt = new Date().toISOString();
      return true;
    },

    async claimConnectionDeletion(input) {
      validateDeletionScope(input);
      const connectionIds = normalizeConnectionIds(input.connectionIds);
      const ownerId = input.ownerId ?? randomUUID();
      const reservationId = randomUUID();
      const reconciliationNow = new Date();
      const reconciliationNowMs = reconciliationNow.getTime();
      for (const action of byId.values()) {
        if (
          !connectionIds.includes(action.connectionId) ||
          action.status !== "claimed" ||
          Date.parse(action.updatedAt) >
            reconciliationNowMs - INSTAGRAM_COMMENT_STALE_CLAIM_MS
        ) {
          continue;
        }
        action.status = "outcome_unknown";
        action.errorCode = INSTAGRAM_COMMENT_STALE_CLAIM_ERROR_CODE;
        action.updatedAt = reconciliationNow.toISOString();
        action.completedAt = action.updatedAt;
      }
      const outcomeUnknownActionCount = [...byId.values()].filter(
        (action) =>
          connectionIds.includes(action.connectionId) &&
          action.status === "outcome_unknown",
      ).length;
      if (
        connectionIds.some((connectionId) =>
          completedDeletionConnections.has(connectionId),
        )
      ) {
        return {
          kind: "blocked",
          blockingStatus: "deletion_in_progress",
          outcomeUnknownActionCount,
        };
      }
      const existingReservationIds = new Set(
        connectionIds
          .map((connectionId) =>
            deletionReservationByConnection.get(connectionId),
          )
          .filter((value): value is string => Boolean(value)),
      );
      if (existingReservationIds.size > 0) {
        const existingReservationId = [...existingReservationIds][0];
        const existingReservation = existingReservationId
          ? deletionReservationsById.get(existingReservationId)
          : undefined;
        if (
          existingReservationIds.size === 1 &&
          existingReservation !== undefined &&
          (existingReservation.state === "retryable" ||
            existingReservation.leaseExpiresAtMs <= reconciliationNowMs) &&
          sameStringArray(existingReservation.connectionIds, connectionIds)
        ) {
          const preservedOutcomeUnknownActionCount = Math.max(
            existingReservation.outcomeUnknownActionCount,
            outcomeUnknownActionCount,
          );
          if (
            input.blockOutcomeUnknown &&
            preservedOutcomeUnknownActionCount > 0
          ) {
            return {
              kind: "blocked",
              blockingStatus: "outcome_unknown",
              outcomeUnknownActionCount: preservedOutcomeUnknownActionCount,
            };
          }
          deletionReservationsById.delete(existingReservation.id);
          const resumed: MemoryDeletionReservation = {
            ...existingReservation,
            id: reservationId,
            ownerId,
            state: "active",
            leaseExpiresAtMs:
              reconciliationNowMs + INSTAGRAM_COMMENT_DELETION_LEASE_MS,
            outcomeUnknownActionCount: preservedOutcomeUnknownActionCount,
            expectedApiKeyFingerprint: input.expectedApiKeyFingerprint,
            expectedProviderUserId: input.expectedProviderUserId,
          };
          deletionReservationsById.set(resumed.id, resumed);
          for (const connectionId of connectionIds) {
            deletionReservationByConnection.set(connectionId, resumed.id);
          }
          return {
            kind: "claimed",
            reservation: toPublicDeletionReservation(resumed),
          };
        }
        return {
          kind: "blocked",
          blockingStatus: "deletion_in_progress",
          outcomeUnknownActionCount,
        };
      }
      if (
        [...byId.values()].some(
          (action) =>
            connectionIds.includes(action.connectionId) &&
            action.status === "claimed",
        )
      ) {
        return {
          kind: "blocked",
          blockingStatus: "claimed",
          outcomeUnknownActionCount,
        };
      }
      if (input.blockOutcomeUnknown && outcomeUnknownActionCount > 0) {
        return {
          kind: "blocked",
          blockingStatus: "outcome_unknown",
          outcomeUnknownActionCount,
        };
      }

      const reservation: MemoryDeletionReservation = {
        id: reservationId,
        ownerId,
        connectionIds,
        outcomeUnknownActionCount,
        state: "active",
        leaseExpiresAtMs:
          reconciliationNowMs + INSTAGRAM_COMMENT_DELETION_LEASE_MS,
        expectedApiKeyFingerprint: input.expectedApiKeyFingerprint,
        expectedProviderUserId: input.expectedProviderUserId,
      };
      deletionReservationsById.set(reservation.id, reservation);
      for (const connectionId of connectionIds) {
        deletionReservationByConnection.set(connectionId, reservation.id);
      }
      return {
        kind: "claimed",
        reservation: toPublicDeletionReservation(reservation),
      };
    },

    async renewConnectionDeletion(input) {
      validateDeletionScope(input);
      const stored = deletionReservationsById.get(input.reservation.id);
      if (
        !stored ||
        stored.ownerId !== input.reservation.ownerId ||
        stored.state !== "active" ||
        !sameDeletionScope(stored, input) ||
        !sameStringArray(
          stored.connectionIds,
          input.reservation.connectionIds,
        ) ||
        stored.connectionIds.some(
          (connectionId) =>
            deletionReservationByConnection.get(connectionId) !== stored.id,
        )
      ) {
        return false;
      }
      stored.leaseExpiresAtMs =
        Date.now() + INSTAGRAM_COMMENT_DELETION_LEASE_MS;
      return true;
    },

    async finalizeConnectionDeletion(input) {
      validateDeletionScope(input);
      const stored = requireOwnedDeletionReservation(
        input.reservation,
        deletionReservationsById,
        deletionReservationByConnection,
      );
      if (
        !sameDeletionScope(stored, input) ||
        stored.leaseExpiresAtMs <= Date.now()
      ) {
        throw new Error("Instagram Comments deletion gate lease expired");
      }
      if (!input.fallbackFinalize) {
        throw new Error(
          "Memory Instagram Comments deletion requires a finalizer callback",
        );
      }
      const fallback = await input.fallbackFinalize();
      if (fallback.deletedConnections !== stored.connectionIds.length) {
        throw new Error(
          "Instagram Comments connection finalization was incomplete",
        );
      }

      const ids = new Set(stored.connectionIds);
      let deletedModerationActions = 0;
      for (const [id, action] of byId) {
        if (!ids.has(action.connectionId)) continue;
        byId.delete(id);
        byIdempotencyKey.delete(
          compoundKey(action.apiKeyFingerprint, action.idempotencyKey),
        );
        deletedModerationActions += 1;
      }

      deletionReservationsById.delete(stored.id);
      for (const connectionId of stored.connectionIds) {
        if (deletionReservationByConnection.get(connectionId) === stored.id) {
          deletionReservationByConnection.delete(connectionId);
          completedDeletionConnections.add(connectionId);
        }
      }
      return {
        ...fallback,
        deletedModerationActions,
      };
    },

    async releaseConnectionDeletion(reservation) {
      const stored = deletionReservationsById.get(reservation.id);
      if (
        !stored ||
        stored.ownerId !== reservation.ownerId ||
        stored.state !== "active" ||
        !sameStringArray(stored.connectionIds, reservation.connectionIds)
      ) {
        return 0;
      }
      deletionReservationsById.delete(stored.id);
      let released = 0;
      for (const connectionId of stored.connectionIds) {
        if (deletionReservationByConnection.get(connectionId) !== stored.id) {
          continue;
        }
        deletionReservationByConnection.delete(connectionId);
        released += 1;
      }
      return released;
    },

    async deferConnectionDeletion(reservation) {
      const stored = requireOwnedDeletionReservation(
        reservation,
        deletionReservationsById,
        deletionReservationByConnection,
      );
      stored.state = "retryable";
      return stored.connectionIds.length;
    },

  };
}

export function fingerprintInstagramCommentModerationTarget(
  providerTargetId: string,
): string {
  return sha256(providerTargetId);
}

export function fingerprintInstagramCommentModerationRequest(
  canonicalParts: readonly (string | boolean)[],
): string {
  return sha256(JSON.stringify(canonicalParts));
}

/**
 * Produce a stable opaque UUID-shaped owner id without persisting API keys,
 * provider ids, access tokens, or signed-request subjects in the gate table.
 */
export function deriveInstagramCommentConnectionDeletionOwnerId(
  canonicalParts: readonly string[],
): string {
  const value = sha256(JSON.stringify(canonicalParts)).slice(0, 32);
  return [
    value.slice(0, 8),
    value.slice(8, 12),
    value.slice(12, 16),
    value.slice(16, 20),
    value.slice(20, 32),
  ].join("-");
}

function validateClaimInput(
  input: ClaimInstagramCommentModerationActionInput,
): void {
  if (
    !input.apiKeyFingerprint ||
    !input.connectionId ||
    !input.engagementEventId ||
    !input.idempotencyKey ||
    !/^[a-f0-9]{64}$/.test(input.targetFingerprint) ||
    !/^[a-f0-9]{64}$/.test(input.requestFingerprint)
  ) {
    throw new Error("Instagram comment moderation claim is incomplete");
  }
  if (
    input.operation === "visibility_set" &&
    input.desiredHidden === undefined
  ) {
    throw new Error("Visibility moderation claims require desiredHidden");
  }
  if (
    input.operation !== "visibility_set" &&
    input.desiredHidden !== undefined
  ) {
    throw new Error("Only visibility claims may set desiredHidden");
  }
}

function sameClaim(
  action: InstagramCommentModerationAction,
  input: ClaimInstagramCommentModerationActionInput,
): boolean {
  return (
    action.connectionId === input.connectionId &&
    action.engagementEventId === input.engagementEventId &&
    action.operation === input.operation &&
    action.targetFingerprint === input.targetFingerprint &&
    action.requestFingerprint === input.requestFingerprint &&
    action.desiredHidden === input.desiredHidden
  );
}

function blocksTarget(action: InstagramCommentModerationAction): boolean {
  if (action.status === "rejected") return false;
  if (action.operation === "visibility_set") {
    return action.status === "claimed" || action.status === "outcome_unknown";
  }
  return true;
}

function compoundKey(left: string, right: string): string {
  return `${left}\u0000${right}`;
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

function validateDeletionScope(
  scope: Partial<InstagramCommentConnectionDeletionScope>,
): void {
  const apiKey = scope.expectedApiKeyFingerprint;
  const providerUserId = scope.expectedProviderUserId;
  if (
    (apiKey === undefined) === (providerUserId === undefined) ||
    (apiKey ?? providerUserId ?? "").trim() === ""
  ) {
    throw new Error("Instagram Comments deletion scope is incomplete");
  }
}

function sameDeletionScope(
  left: {
    expectedApiKeyFingerprint?: string;
    expectedProviderUserId?: string;
  },
  right: Partial<InstagramCommentConnectionDeletionScope>,
): boolean {
  return (
    left.expectedApiKeyFingerprint === right.expectedApiKeyFingerprint &&
    left.expectedProviderUserId === right.expectedProviderUserId
  );
}

function requireOwnedDeletionReservation(
  reservation: InstagramCommentConnectionDeletionReservation,
  byId: Map<
    string,
    InstagramCommentConnectionDeletionReservation & {
      state: "active" | "retryable";
      leaseExpiresAtMs: number;
      expectedApiKeyFingerprint?: string;
      expectedProviderUserId?: string;
    }
  >,
  byConnection: Map<string, string>,
): InstagramCommentConnectionDeletionReservation & {
  state: "active" | "retryable";
  leaseExpiresAtMs: number;
  expectedApiKeyFingerprint?: string;
  expectedProviderUserId?: string;
} {
  const stored = byId.get(reservation.id);
  if (
    !stored ||
    stored.ownerId !== reservation.ownerId ||
    !sameStringArray(stored.connectionIds, reservation.connectionIds) ||
    stored.connectionIds.some(
      (connectionId) => byConnection.get(connectionId) !== stored.id,
    ) ||
    stored.state !== "active"
  ) {
    throw new Error("Instagram Comments deletion gate is not owned");
  }
  return stored;
}

function toPublicDeletionReservation(
  reservation: InstagramCommentConnectionDeletionReservation,
): InstagramCommentConnectionDeletionReservation {
  return {
    id: reservation.id,
    ownerId: reservation.ownerId,
    connectionIds: [...reservation.connectionIds],
    outcomeUnknownActionCount: reservation.outcomeUnknownActionCount,
  };
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
