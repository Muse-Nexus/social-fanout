import { describe, expect, it } from "vitest";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createMemoryInstagramMessagesOperationStore,
  fingerprintInstagramMessagesValue,
  INSTAGRAM_MESSAGES_FENCE_LEASE_MS,
  INSTAGRAM_MESSAGES_STALE_SUBSCRIPTION_MS,
} from "../src/lib/instagram-messages-operation-store.js";

describe("memory Instagram Messages operation store", () => {
  it("binds finalization to exact state and candidate-token fingerprints", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "owner-fingerprint",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "prior-token",
        messagesGrantState: "active",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const claimed = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: "owner-fingerprint",
    });
    expect(claimed.kind).toBe("claimed");
    if (claimed.kind !== "claimed") throw new Error("activation was not claimed");

    const stateFingerprint = fingerprintInstagramMessagesValue("oauth-state");
    const tokenFingerprint = fingerprintInstagramMessagesValue("candidate-token");
    const preparedCredentials = {
      userId: "messages-user",
      instagramUserId: "ig-professional",
      messagesAccessToken: "prior-token",
      messagesPendingAccessToken: "candidate-token",
      messagesGrantState: "active",
    };
    await expect(
      operationStore.beginSubscriptionAttempt({
        reservation: claimed.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
        stateFingerprint,
        tokenFingerprint,
        preparedCredentials: {
          ...preparedCredentials,
          messagesPendingAccessToken: "different-candidate",
        },
      }),
    ).resolves.toBe(false);
    expect(
      await connectionsStore.getCredentials(connection.id),
    ).not.toHaveProperty("messagesPendingAccessToken");

    await expect(
      operationStore.beginSubscriptionAttempt({
        reservation: claimed.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
        stateFingerprint,
        tokenFingerprint,
        preparedCredentials,
      }),
    ).resolves.toBe(true);

    const confirmedCredentials = {
      userId: "messages-user",
      instagramUserId: "ig-professional",
      messagesAccessToken: "candidate-token",
      messagesPendingAccessToken: null,
      messagesGrantedViaOAuth: true,
      messagesGrantState: "active",
    };
    await expect(
      operationStore.finalizeActivation({
        reservation: claimed.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
        stateFingerprint: fingerprintInstagramMessagesValue("other-state"),
        tokenFingerprint,
        status: "confirmed",
        credentials: confirmedCredentials,
      }),
    ).resolves.toBe(false);
    for (const status of ["confirmed", "outcome_unknown"] as const) {
      await expect(
        operationStore.finalizeActivation({
          reservation: claimed.reservation,
          expectedApiKeyFingerprint: "owner-fingerprint",
          stateFingerprint,
          tokenFingerprint:
            fingerprintInstagramMessagesValue("different-candidate"),
          status,
          credentials: {
            ...confirmedCredentials,
            messagesAccessToken: "different-candidate",
          },
        }),
      ).resolves.toBe(false);
    }
    await expect(
      operationStore.finalizeActivation({
        reservation: claimed.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
        stateFingerprint,
        tokenFingerprint,
        status: "confirmed",
        credentials: {
          ...confirmedCredentials,
          messagesAccessToken: "different-candidate",
        },
      }),
    ).resolves.toBe(false);
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      messagesAccessToken: "prior-token",
      messagesPendingAccessToken: "candidate-token",
    });

    await expect(
      operationStore.finalizeActivation({
        reservation: claimed.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
        stateFingerprint,
        tokenFingerprint,
        status: "confirmed",
        credentials: confirmedCredentials,
      }),
    ).resolves.toBe(true);
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      messagesAccessToken: "candidate-token",
      messagesGrantedViaOAuth: true,
      messagesGrantState: "active",
    });
  });

  it("allows a definitive rejection to restore the prior confirmed token", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "owner-fingerprint",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "prior-token",
        messagesGrantState: "active",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const activation = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: "owner-fingerprint",
    });
    expect(activation.kind).toBe("claimed");
    if (activation.kind !== "claimed") {
      throw new Error("activation was not claimed");
    }
    const stateFingerprint = fingerprintInstagramMessagesValue("oauth-state");
    const tokenFingerprint =
      fingerprintInstagramMessagesValue("candidate-token");
    await operationStore.beginSubscriptionAttempt({
      reservation: activation.reservation,
      expectedApiKeyFingerprint: "owner-fingerprint",
      stateFingerprint,
      tokenFingerprint,
      preparedCredentials: {
        userId: "messages-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "prior-token",
        messagesPendingAccessToken: "candidate-token",
        messagesGrantState: "active",
      },
    });

    await expect(
      operationStore.finalizeActivation({
        reservation: activation.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
        stateFingerprint,
        tokenFingerprint,
        status: "rejected",
        credentials: {
          userId: "messages-user",
          instagramUserId: "ig-professional",
          messagesAccessToken: "prior-token",
          messagesPendingAccessToken: null,
          messagesGrantState: "active",
        },
      }),
    ).resolves.toBe(true);
    expect(await connectionsStore.getCredentials(connection.id)).toMatchObject({
      messagesAccessToken: "prior-token",
      messagesPendingAccessToken: null,
      messagesGrantState: "active",
    });
  });

  it("recovers a stale claimed subscription only as outcome-unknown deletion work", async () => {
    let now = 1_000;
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "owner-fingerprint",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "candidate-token",
        messagesGrantState: "pending",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
      now: () => now,
    });
    const activation = await operationStore.claim({
      connectionId: connection.id,
      operation: "activation",
      expectedApiKeyFingerprint: "owner-fingerprint",
    });
    expect(activation.kind).toBe("claimed");
    if (activation.kind !== "claimed") throw new Error("activation was not claimed");
    const tokenFingerprint = fingerprintInstagramMessagesValue("candidate-token");
    await operationStore.beginSubscriptionAttempt({
      reservation: activation.reservation,
      expectedApiKeyFingerprint: "owner-fingerprint",
      stateFingerprint: fingerprintInstagramMessagesValue("oauth-state"),
      tokenFingerprint,
      preparedCredentials: {
        userId: "messages-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "candidate-token",
        messagesGrantState: "pending",
      },
    });

    now += INSTAGRAM_MESSAGES_STALE_SUBSCRIPTION_MS + 1;
    for (const operation of ["activation", "send"] as const) {
      await expect(
        operationStore.claim({
          connectionId: connection.id,
          operation,
          expectedApiKeyFingerprint: "owner-fingerprint",
        }),
      ).resolves.toMatchObject({
        kind: "blocked",
        blockingReason: "subscription_outcome_unknown",
      });
    }
    const deletion = await operationStore.claim({
      connectionId: connection.id,
      operation: "deletion",
      allowSubscriptionOutcomeUnknown: true,
      expectedApiKeyFingerprint: "owner-fingerprint",
    });
    expect(deletion.kind).toBe("claimed");
    if (deletion.kind !== "claimed") throw new Error("deletion was not claimed");
    await expect(
      operationStore.finalizeDeletion({
        reservation: deletion.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
        fallbackFinalize: async () => ({
          deletedConnections: (await connectionsStore.delete(
            connection.id,
            "owner-fingerprint",
          ))
            ? 1
            : 0,
          deletedEngagementEvents: 0,
        }),
      }),
    ).resolves.toEqual({
      deletedConnections: 1,
      deletedEngagementEvents: 0,
    });
  });

  it("retains provider-unsubscribe confirmation across retryable deletion takeover", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "owner-fingerprint",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "messages-token",
        messagesGrantState: "active",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const first = await operationStore.claim({
      connectionId: connection.id,
      operation: "deletion",
      allowSubscriptionOutcomeUnknown: true,
      expectedApiKeyFingerprint: "owner-fingerprint",
    });
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") throw new Error("deletion was not claimed");
    expect(first.reservation.providerUnsubscribed).toBe(false);
    await expect(
      operationStore.markProviderUnsubscribed({
        reservation: first.reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
      }),
    ).resolves.toBe(true);
    await expect(operationStore.defer(first.reservation)).resolves.toBe(true);

    const resumed = await operationStore.claim({
      connectionId: connection.id,
      operation: "deletion",
      allowSubscriptionOutcomeUnknown: true,
      expectedApiKeyFingerprint: "owner-fingerprint",
    });
    expect(resumed).toMatchObject({
      kind: "claimed",
      reservation: { providerUnsubscribed: true },
    });
  });

  it("never lets send or activation displace an expired deletion request", async () => {
    let now = 1_000;
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "owner-fingerprint",
      provider: "instagram_messages",
      handle: "messages",
      credentials: {
        userId: "messages-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "messages-token",
        messagesGrantState: "active",
      },
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
      now: () => now,
    });
    const deletion = await operationStore.claim({
      connectionId: connection.id,
      operation: "deletion",
      expectedApiKeyFingerprint: "owner-fingerprint",
    });
    expect(deletion.kind).toBe("claimed");

    now += INSTAGRAM_MESSAGES_FENCE_LEASE_MS + 1;
    for (const operation of ["send", "activation"] as const) {
      await expect(
        operationStore.claim({
          connectionId: connection.id,
          operation,
          expectedApiKeyFingerprint: "owner-fingerprint",
        }),
      ).resolves.toMatchObject({
        kind: "blocked",
        blockingOperation: "deletion",
      });
    }
    await expect(
      operationStore.claim({
        connectionId: connection.id,
        operation: "deletion",
        expectedApiKeyFingerprint: "owner-fingerprint",
      }),
    ).resolves.toMatchObject({ kind: "claimed" });
  });
});
