import { createHash, randomUUID } from "node:crypto";
import type { ConnectionsStore } from "./connections-store.js";

export const INSTAGRAM_MESSAGES_FENCE_LEASE_MS = 5 * 60 * 1000;
/** Provider writes time out after 15s; 15m is a conservative crash margin. */
export const INSTAGRAM_MESSAGES_STALE_SUBSCRIPTION_MS = 15 * 60 * 1000;

export type InstagramMessagesFenceOperation =
  | "activation"
  | "deletion"
  | "send";
export type InstagramMessagesSubscriptionStatus =
  | "claimed"
  | "confirmed"
  | "rejected"
  | "outcome_unknown";

export type InstagramMessagesFenceScope =
  | { expectedApiKeyFingerprint: string; expectedProviderUserId?: never }
  | { expectedApiKeyFingerprint?: never; expectedProviderUserId: string };

export type InstagramMessagesFenceReservation = {
  connectionId: string;
  operation: InstagramMessagesFenceOperation;
  ownerId: string;
  reservationId: string;
  /**
   * Durable recovery marker; retryable deletion skips a terminal provider
   * edge (confirmed unsubscribe or every stored credential rejected invalid).
   */
  providerUnsubscribed: boolean;
};

export type ClaimInstagramMessagesFenceResult =
  | { kind: "claimed"; reservation: InstagramMessagesFenceReservation }
  | {
      kind: "blocked";
      blockingOperation: InstagramMessagesFenceOperation;
      blockingReason:
        | "operation_in_progress"
        | "subscription_in_progress"
        | "subscription_outcome_unknown"
        | "message_send_in_progress";
    }
  | { kind: "scope_mismatch" };

export type InstagramMessagesDeletionResult = {
  deletedConnections: number;
  deletedEngagementEvents: number;
};

export type InstagramMessagesOperationStore = {
  checkReadiness(): Promise<void>;
  /**
   * Memory-runtime hook used by the send ledger so operation claims can apply
   * the same stale-send reconciliation as PostgreSQL. Production performs the
   * check inside claim_instagram_messages_connection_fence.
   */
  registerSendClaimGuard?(
    guard: (connectionId: string, nowMs: number) => boolean,
  ): void;
  /**
   * Lock one connection row and install the single cross-worker operation
   * fence. Signed privacy deletion may deliberately take over a settled
   * ambiguous subscription so credentials can be erased; activation may not.
   */
  claim(input: {
    connectionId: string;
    operation: InstagramMessagesFenceOperation;
    ownerId?: string;
    allowSubscriptionOutcomeUnknown?: boolean;
  } & InstagramMessagesFenceScope): Promise<ClaimInstagramMessagesFenceResult>;
  renew(input: {
    reservation: InstagramMessagesFenceReservation;
  } & InstagramMessagesFenceScope): Promise<boolean>;
  markProviderUnsubscribed(input: {
    reservation: InstagramMessagesFenceReservation;
  } & InstagramMessagesFenceScope): Promise<boolean>;
  /** Persist the exact candidate credential before the provider-side POST. */
  beginSubscriptionAttempt(input: {
    reservation: InstagramMessagesFenceReservation;
    expectedApiKeyFingerprint: string;
    stateFingerprint: string;
    tokenFingerprint: string;
    preparedCredentials: Record<string, unknown>;
  }): Promise<boolean>;
  /**
   * Atomically persist the provider outcome, promote/restore credentials, and
   * release the activation fence. A missing completion leaves a claimed
   * attempt that recovery conservatively converts to outcome_unknown.
   */
  finalizeActivation(input: {
    reservation: InstagramMessagesFenceReservation;
    expectedApiKeyFingerprint: string;
    credentials: Record<string, unknown>;
    stateFingerprint: string;
    tokenFingerprint: string;
    status: Exclude<InstagramMessagesSubscriptionStatus, "claimed">;
  }): Promise<boolean>;
  finalizeDeletion(input: {
    reservation: InstagramMessagesFenceReservation;
    fallbackFinalize?: () => Promise<InstagramMessagesDeletionResult>;
  } & InstagramMessagesFenceScope): Promise<InstagramMessagesDeletionResult>;
  release(reservation: InstagramMessagesFenceReservation): Promise<boolean>;
  /** Retain a failed destructive fence for bounded, explicit recovery. */
  defer(reservation: InstagramMessagesFenceReservation): Promise<boolean>;
};

type MemoryFence = InstagramMessagesFenceReservation & {
  state: "active" | "retryable";
  leaseExpiresAt: number;
};

type MemorySubscriptionAttempt = {
  stateFingerprint: string;
  tokenFingerprint: string;
  status: InstagramMessagesSubscriptionStatus;
  updatedAt: number;
};

export function createMemoryInstagramMessagesOperationStore(options: {
  connectionsStore: ConnectionsStore;
  now?: () => number;
}): InstagramMessagesOperationStore {
  const fences = new Map<string, MemoryFence>();
  const attempts = new Map<string, MemorySubscriptionAttempt>();
  const operationLocks = new Map<string, Promise<void>>();
  const now = options.now ?? Date.now;
  let sendClaimGuard:
    | ((connectionId: string, nowMs: number) => boolean)
    | undefined;

  async function scopeState(
    connectionId: string,
    scope: InstagramMessagesFenceScope,
    allowInactiveProviderUserDeletion = false,
  ): Promise<"active" | "inactive" | undefined> {
    validateScope(scope);
    if (!options.connectionsStore.listByProvider) return undefined;
    const row = (
      await options.connectionsStore.listByProvider("instagram_messages")
    ).find((candidate) => candidate.id === connectionId);
    if (row) {
      const matches =
        scope.expectedApiKeyFingerprint !== undefined
          ? row.apiKeyId === scope.expectedApiKeyFingerprint
          : String(row.credentials.userId ?? "") === scope.expectedProviderUserId;
      if (matches) return "active";
    }
    if (
      !allowInactiveProviderUserDeletion ||
      scope.expectedProviderUserId === undefined ||
      !options.connectionsStore.listByProviderUser
    ) {
      return undefined;
    }
    const inactiveMatch = (
      await options.connectionsStore.listByProviderUser(
        ["instagram_messages"],
        scope.expectedProviderUserId,
      )
    ).some((candidate) => candidate.id === connectionId);
    return inactiveMatch ? "inactive" : undefined;
  }

  function owns(
    reservation: InstagramMessagesFenceReservation,
  ): MemoryFence | undefined {
    const fence = fences.get(reservation.connectionId);
    if (
      !fence ||
      fence.ownerId !== reservation.ownerId ||
      fence.reservationId !== reservation.reservationId ||
      fence.operation !== reservation.operation ||
      fence.state !== "active"
    ) {
      return undefined;
    }
    return fence;
  }

  function reconcileStaleAttempt(connectionId: string, at: number): void {
    const attempt = attempts.get(connectionId);
    if (
      attempt?.status === "claimed" &&
      attempt.updatedAt <= at - INSTAGRAM_MESSAGES_STALE_SUBSCRIPTION_MS
    ) {
      attempt.status = "outcome_unknown";
      attempt.updatedAt = at;
      attempts.set(connectionId, attempt);
    }
  }

  const store: InstagramMessagesOperationStore = {
    async checkReadiness() {},

    registerSendClaimGuard(guard) {
      sendClaimGuard = guard;
    },

    async claim(input) {
      const state = await scopeState(
        input.connectionId,
        input,
        input.operation === "deletion" &&
          input.expectedProviderUserId !== undefined,
      );
      if (!state) {
        return { kind: "scope_mismatch" };
      }
      const claimedAt = now();
      reconcileStaleAttempt(input.connectionId, claimedAt);
      const attempt = attempts.get(input.connectionId);
      if (attempt?.status === "claimed") {
        return {
          kind: "blocked",
          blockingOperation: "activation",
          blockingReason: "subscription_in_progress",
        };
      }
      if (
        attempt?.status === "outcome_unknown" &&
        !input.allowSubscriptionOutcomeUnknown
      ) {
        return {
          kind: "blocked",
          blockingOperation: "activation",
          blockingReason: "subscription_outcome_unknown",
        };
      }
      if (sendClaimGuard?.(input.connectionId, claimedAt)) {
        return {
          kind: "blocked",
          blockingOperation: "send",
          blockingReason: "message_send_in_progress",
        };
      }
      const existing = fences.get(input.connectionId);
      if (
        existing?.operation === "deletion" &&
        input.operation !== "deletion"
      ) {
        return {
          kind: "blocked",
          blockingOperation: "deletion",
          blockingReason: "operation_in_progress",
        };
      }
      if (
        existing &&
        existing.state === "active" &&
        existing.leaseExpiresAt > claimedAt
      ) {
        return {
          kind: "blocked",
          blockingOperation: existing.operation,
          blockingReason: "operation_in_progress",
        };
      }
      const reservation: InstagramMessagesFenceReservation = {
        connectionId: input.connectionId,
        operation: input.operation,
        ownerId: input.ownerId ?? randomUUID(),
        reservationId: randomUUID(),
        providerUnsubscribed:
          state === "inactive" ||
          (input.operation === "deletion" &&
            existing?.operation === "deletion" &&
            existing.providerUnsubscribed),
      };
      fences.set(input.connectionId, {
        ...reservation,
        state: "active",
        leaseExpiresAt: claimedAt + INSTAGRAM_MESSAGES_FENCE_LEASE_MS,
      });
      return { kind: "claimed", reservation };
    },

    async renew(input) {
      if (
        !(await scopeState(
          input.reservation.connectionId,
          input,
          input.reservation.operation === "deletion" &&
            input.expectedProviderUserId !== undefined,
        ))
      ) {
        return false;
      }
      const fence = owns(input.reservation);
      if (!fence || fence.leaseExpiresAt <= now()) return false;
      fence.leaseExpiresAt = now() + INSTAGRAM_MESSAGES_FENCE_LEASE_MS;
      fences.set(fence.connectionId, fence);
      return true;
    },

    async markProviderUnsubscribed(input) {
      if (input.reservation.operation !== "deletion") return false;
      if (
        !(await scopeState(
          input.reservation.connectionId,
          input,
          input.expectedProviderUserId !== undefined,
        ))
      ) {
        return false;
      }
      const fence = owns(input.reservation);
      if (!fence || fence.leaseExpiresAt <= now()) return false;
      fence.providerUnsubscribed = true;
      fence.leaseExpiresAt = now() + INSTAGRAM_MESSAGES_FENCE_LEASE_MS;
      fences.set(fence.connectionId, fence);
      return true;
    },

    async beginSubscriptionAttempt(input) {
      if (input.reservation.operation !== "activation") return false;
      if (
        !(await scopeState(input.reservation.connectionId, {
          expectedApiKeyFingerprint: input.expectedApiKeyFingerprint,
        }))
      ) {
        return false;
      }
      const fence = owns(input.reservation);
      if (!fence || fence.leaseExpiresAt <= now()) return false;
      const existing = attempts.get(input.reservation.connectionId);
      if (
        existing?.status === "claimed" ||
        existing?.status === "outcome_unknown"
      ) {
        return false;
      }
      const candidateToken = preparedCandidateToken(input.preparedCredentials);
      if (
        !candidateToken ||
        fingerprintInstagramMessagesValue(candidateToken) !==
          input.tokenFingerprint
      ) {
        return false;
      }
      if (!options.connectionsStore.updateCredentials) return false;
      await options.connectionsStore.updateCredentials(
        input.reservation.connectionId,
        input.preparedCredentials,
      );
      if (!owns(input.reservation)) return false;
      attempts.set(input.reservation.connectionId, {
        stateFingerprint: input.stateFingerprint,
        tokenFingerprint: input.tokenFingerprint,
        status: "claimed",
        updatedAt: now(),
      });
      return true;
    },

    async finalizeActivation(input) {
      if (input.reservation.operation !== "activation") return false;
      if (
        !(await scopeState(input.reservation.connectionId, {
          expectedApiKeyFingerprint: input.expectedApiKeyFingerprint,
        }))
      ) {
        return false;
      }
      const fence = owns(input.reservation);
      if (!fence || fence.leaseExpiresAt <= now()) return false;
      const attempt = attempts.get(input.reservation.connectionId);
      if (
        attempt?.status !== "claimed" ||
        attempt.stateFingerprint !== input.stateFingerprint ||
        attempt.tokenFingerprint !== input.tokenFingerprint
      ) {
        return false;
      }
      const prepared = await options.connectionsStore.getCredentials(
        input.reservation.connectionId,
      );
      const candidateToken = preparedCandidateToken(prepared);
      if (
        !candidateToken ||
        fingerprintInstagramMessagesValue(candidateToken) !==
          input.tokenFingerprint
      ) {
        return false;
      }
      if (input.status !== "rejected") {
        const promotedToken = input.credentials.messagesAccessToken;
        if (
          typeof promotedToken !== "string" ||
          fingerprintInstagramMessagesValue(promotedToken) !==
            input.tokenFingerprint
        ) {
          return false;
        }
      }
      if (!options.connectionsStore.updateCredentials) return false;
      await options.connectionsStore.updateCredentials(
        input.reservation.connectionId,
        input.credentials,
      );
      if (!owns(input.reservation)) return false;
      attempt.status = input.status;
      attempt.updatedAt = now();
      attempts.set(input.reservation.connectionId, attempt);
      fences.delete(input.reservation.connectionId);
      return true;
    },

    async finalizeDeletion(input) {
      if (input.reservation.operation !== "deletion") {
        return { deletedConnections: 0, deletedEngagementEvents: 0 };
      }
      if (
        !(await scopeState(
          input.reservation.connectionId,
          input,
          input.reservation.operation === "deletion" &&
            input.expectedProviderUserId !== undefined,
        ))
      ) {
        return { deletedConnections: 0, deletedEngagementEvents: 0 };
      }
      const fence = owns(input.reservation);
      if (!fence || fence.leaseExpiresAt <= now()) {
        return { deletedConnections: 0, deletedEngagementEvents: 0 };
      }
      if (!input.fallbackFinalize) {
        throw new Error(
          "Memory Instagram Messages deletion requires a finalizer callback",
        );
      }
      const finalized = await input.fallbackFinalize();
      if (finalized.deletedConnections !== 1) {
        throw new Error("Instagram Messages connection finalization was incomplete");
      }
      fences.delete(input.reservation.connectionId);
      attempts.delete(input.reservation.connectionId);
      return finalized;
    },

    async release(reservation) {
      if (!owns(reservation)) return false;
      fences.delete(reservation.connectionId);
      return true;
    },

    async defer(reservation) {
      const fence = owns(reservation);
      if (!fence) return false;
      fence.state = "retryable";
      fences.set(fence.connectionId, fence);
      return true;
    },
  };
  return serializeMemoryStore(store, operationLocks);
}

/** Stable opaque UUID-shaped owner id; no token or provider id is persisted. */
export function deriveInstagramMessagesFenceOwnerId(
  parts: readonly string[],
): string {
  const value = createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 32);
  return [
    value.slice(0, 8),
    value.slice(8, 12),
    value.slice(12, 16),
    value.slice(16, 20),
    value.slice(20, 32),
  ].join("-");
}

export function fingerprintInstagramMessagesValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validateScope(scope: Partial<InstagramMessagesFenceScope>): void {
  const apiKey = scope.expectedApiKeyFingerprint;
  const providerUserId = scope.expectedProviderUserId;
  if (
    (apiKey === undefined) === (providerUserId === undefined) ||
    (apiKey ?? providerUserId ?? "").trim() === ""
  ) {
    throw new Error("Instagram Messages fence scope is incomplete");
  }
}

function preparedCandidateToken(
  credentials: Record<string, unknown> | undefined,
): string | undefined {
  if (!credentials) return undefined;
  for (const key of ["messagesPendingAccessToken", "messagesAccessToken"]) {
    const value = credentials[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function serializeMemoryStore(
  store: InstagramMessagesOperationStore,
  locks: Map<string, Promise<void>>,
): InstagramMessagesOperationStore {
  const serialize = <T>(connectionId: string, effect: () => Promise<T>) =>
    withConnectionLock(locks, connectionId, effect);
  return {
    checkReadiness: () => store.checkReadiness(),
    registerSendClaimGuard: (guard) => store.registerSendClaimGuard?.(guard),
    claim: (input) => serialize(input.connectionId, () => store.claim(input)),
    renew: (input) =>
      serialize(input.reservation.connectionId, () => store.renew(input)),
    markProviderUnsubscribed: (input) =>
      serialize(input.reservation.connectionId, () =>
        store.markProviderUnsubscribed(input),
      ),
    beginSubscriptionAttempt: (input) =>
      serialize(input.reservation.connectionId, () =>
        store.beginSubscriptionAttempt(input),
      ),
    finalizeActivation: (input) =>
      serialize(input.reservation.connectionId, () =>
        store.finalizeActivation(input),
      ),
    finalizeDeletion: (input) =>
      serialize(input.reservation.connectionId, () =>
        store.finalizeDeletion(input),
      ),
    release: (reservation) =>
      serialize(reservation.connectionId, () => store.release(reservation)),
    defer: (reservation) =>
      serialize(reservation.connectionId, () => store.defer(reservation)),
  };
}

async function withConnectionLock<T>(
  locks: Map<string, Promise<void>>,
  connectionId: string,
  effect: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(connectionId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  locks.set(connectionId, tail);
  await previous;
  try {
    return await effect();
  } finally {
    release();
    if (locks.get(connectionId) === tail) locks.delete(connectionId);
  }
}
