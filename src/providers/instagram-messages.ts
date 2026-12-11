import { randomBytes } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type {
  ConnectionsStore,
  PublicConnection,
} from "../lib/connections-store.js";
import {
  deriveInstagramMessagesFenceOwnerId,
  fingerprintInstagramMessagesValue,
  type InstagramMessagesFenceReservation,
  type InstagramMessagesOperationStore,
  type InstagramMessagesSubscriptionStatus,
} from "../lib/instagram-messages-operation-store.js";
import { expiresAtFromSeconds } from "./credential-refresh.js";
import {
  buildInstagramAuthorizationUrl,
  DEFAULT_INSTAGRAM_API_VERSION,
  exchangeForLongLivedInstagramToken,
  exchangeInstagramCodeForToken,
  fetchInstagramUserInfo,
  InstagramAccessTokenInvalidError,
  unsubscribeInstagramAccountFromWebhooks,
} from "./instagram.js";
import type {
  OAuthCallbackContext,
  OAuthCallbackResult,
  OAuthProvider,
  OAuthStartContext,
  OAuthStartResult,
} from "./types.js";

export const INSTAGRAM_MESSAGES_PROVIDER_ID = "instagram_messages";
export const INSTAGRAM_MESSAGES_USE_CASE = "messages";
export const INSTAGRAM_MESSAGES_OAUTH_SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_messages",
] as const;
export const INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS = 15_000;
export const MAX_INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS = 30_000;
/** Keep signed webhook ingestion comfortably inside Meta's delivery window. */
export const INSTAGRAM_MESSAGES_PROFILE_LOOKUP_TIMEOUT_MS = 3_000;
export const MAX_INSTAGRAM_MESSAGES_PROFILE_LOOKUP_TIMEOUT_MS = 5_000;
/** Product-level cap for the reviewable standard-window text-only slice. */
export const INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS = 1_000;

export type InstagramMessagesConnectionCredentials = {
  /** App-scoped identity used only for this Messages app's signed callbacks. */
  userId: string;
  appScopedUserId: string;
  /** Professional account that receives the signed messages webhook. */
  instagramUserId: string;
  username?: string;
  /** Dedicated Messages token. There is deliberately no generic token fallback. */
  messagesAccessToken: string;
  messagesExpiresIn?: number;
  messagesExpiresAt?: number;
  messagesTokenType?: string;
  messagesScopes?: string[];
  messagesGrantedViaOAuth?: boolean;
  messagesGrantState?: "pending" | "active" | "reconnect_required";
  /** Candidate retained under an activation fence before subscribed_apps POST. */
  messagesPendingAccessToken?: string;
  messagesPendingExpiresAt?: number;
  /** Prior confirmed token retained only when a replacement outcome is unknown. */
  messagesPreviousAccessToken?: string;
  useCase?: "messages";
};

export type InstagramMessagesProviderOptions = {
  appId?: string;
  appSecret?: string;
  redirectUri?: string;
  apiVersion?: string;
  connectionsStore?: ConnectionsStore;
  operationStore?: InstagramMessagesOperationStore;
  fetchImpl?: typeof fetch;
  subscriptionTimeoutMs?: number;
};

export type InstagramMessagesSubscriptionResult =
  | { status: "confirmed"; httpStatus: number }
  | { status: "rejected"; httpStatus: number }
  | { status: "outcome_unknown"; httpStatus?: number };

export type InstagramMessagesUnsubscribeOutcome =
  | "unsubscribed"
  | "credential_invalid";

export type InstagramMessagesSendResult =
  | {
      status: "confirmed";
      httpStatus: number;
      /** Ephemeral only; callers must persist a fingerprint, never the raw id. */
      messageId: string;
    }
  | { status: "rejected"; httpStatus: number }
  | { status: "outcome_unknown"; httpStatus?: number };

export type InstagramMessageSenderProfileLookupResult =
  | { status: "resolved"; authorName: string }
  | {
      status: "unavailable";
      reason:
        | "invalid_input"
        | "provider_unavailable"
        | "provider_rejected"
        | "profile_has_no_display_name";
    };

export function parseInstagramMessagesConnectionCredentials(
  value: Record<string, unknown> | undefined,
): InstagramMessagesConnectionCredentials | undefined {
  if (!value) return undefined;
  const userId =
    stringValue(value.appScopedUserId) ?? stringValue(value.userId);
  const instagramUserId = stringValue(value.instagramUserId);
  const messagesAccessToken = stringValue(value.messagesAccessToken);
  if (!userId || !instagramUserId || !messagesAccessToken) return undefined;
  return {
    userId,
    appScopedUserId: userId,
    instagramUserId,
    messagesAccessToken,
    username: stringValue(value.username),
    messagesExpiresIn: numberValue(value.messagesExpiresIn),
    messagesExpiresAt: numberValue(value.messagesExpiresAt),
    messagesTokenType: stringValue(value.messagesTokenType),
    messagesScopes: parsePermissions(value.messagesScopes),
    messagesGrantedViaOAuth: value.messagesGrantedViaOAuth === true,
    messagesGrantState:
      value.messagesGrantState === "pending" ||
      value.messagesGrantState === "active" ||
      value.messagesGrantState === "reconnect_required"
        ? value.messagesGrantState
        : undefined,
    messagesPendingAccessToken: stringValue(value.messagesPendingAccessToken),
    messagesPendingExpiresAt: numberValue(value.messagesPendingExpiresAt),
    messagesPreviousAccessToken: stringValue(
      value.messagesPreviousAccessToken,
    ),
    useCase: value.useCase === "messages" ? "messages" : undefined,
  };
}

/** Dedicated Messages-app credentials eligible for a best-effort unsubscribe. */
export function instagramMessagesAccessTokensForDisconnect(
  credentials: Record<string, unknown>,
): string[] {
  return [
    stringValue(credentials.messagesPendingAccessToken),
    stringValue(credentials.messagesAccessToken),
    stringValue(credentials.messagesPreviousAccessToken),
  ].filter(
    (value, index, values): value is string =>
      Boolean(value) && values.indexOf(value) === index,
  );
}

/**
 * Remove the dedicated Messages webhook subscription without ever borrowing a
 * sibling provider credential. Local deletion may proceed after every stored
 * candidate receives Graph OAuth code 190; any transport, 5xx, or mixed
 * ambiguous outcome still fails closed.
 */
export async function unsubscribeInstagramMessagesFromWebhooks(input: {
  credentials: Record<string, unknown>;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
}): Promise<InstagramMessagesUnsubscribeOutcome> {
  const parsed = parseInstagramMessagesConnectionCredentials(input.credentials);
  if (!parsed || !reservesInstagramMessagesOwnership(parsed)) {
    throw new Error(
      "Instagram Messages connection has no dedicated unsubscribe credential",
    );
  }
  const accessTokens = instagramMessagesAccessTokensForDisconnect(
    input.credentials,
  );
  if (accessTokens.length === 0) {
    throw new Error(
      "Instagram Messages connection has no dedicated unsubscribe credential",
    );
  }

  let ambiguousError: unknown;
  let invalidCredentialCount = 0;
  for (const accessToken of accessTokens) {
    try {
      await unsubscribeInstagramAccountFromWebhooks({
        accessToken,
        instagramUserId: parsed.instagramUserId,
        apiVersion: input.apiVersion,
        fetchImpl: input.fetchImpl,
      });
      return "unsubscribed";
    } catch (error) {
      if (error instanceof InstagramAccessTokenInvalidError) {
        invalidCredentialCount += 1;
      } else {
        ambiguousError ??= error;
      }
    }
  }

  if (ambiguousError) throw ambiguousError;
  if (invalidCredentialCount === accessTokens.length) {
    return "credential_invalid";
  }
  throw new Error("Instagram Messages unsubscribe failed");
}

export function hasInstagramMessagesOAuthReceipt(
  credentials: InstagramMessagesConnectionCredentials | undefined,
): boolean {
  if (!credentials?.messagesAccessToken) return false;
  const scopes = new Set(credentials.messagesScopes ?? []);
  return Boolean(
    credentials.messagesGrantedViaOAuth === true &&
      INSTAGRAM_MESSAGES_OAUTH_SCOPES.every((scope) => scopes.has(scope)),
  );
}

export function hasActiveInstagramMessagesGrant(
  credentials: InstagramMessagesConnectionCredentials | undefined,
  now = Date.now(),
): boolean {
  return Boolean(
    credentials?.useCase === "messages" &&
      credentials.messagesGrantState === "active" &&
      hasInstagramMessagesOAuthReceipt(credentials) &&
      typeof credentials.messagesExpiresAt === "number" &&
      Number.isFinite(credentials.messagesExpiresAt) &&
      credentials.messagesExpiresAt > now,
  );
}

export function hasPendingInstagramMessagesGrant(
  credentials: InstagramMessagesConnectionCredentials | undefined,
): boolean {
  if (!credentials?.messagesAccessToken) return false;
  const scopes = new Set(credentials.messagesScopes ?? []);
  return Boolean(
    credentials.messagesGrantState === "pending" &&
      credentials.messagesGrantedViaOAuth !== true &&
      INSTAGRAM_MESSAGES_OAUTH_SCOPES.every((scope) => scopes.has(scope)),
  );
}

export function reservesInstagramMessagesOwnership(
  credentials: InstagramMessagesConnectionCredentials | undefined,
): boolean {
  return Boolean(
    credentials &&
      (credentials.messagesGrantState === "pending" ||
        credentials.messagesGrantState === "active" ||
        credentials.messagesGrantState === "reconnect_required"),
  );
}

export function createInstagramMessagesProvider(
  options: InstagramMessagesProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const subscriptionTimeoutMs = boundedProviderTimeout(
    options.subscriptionTimeoutMs,
  );
  const configured = Boolean(
    options.appId && options.appSecret && options.redirectUri,
  );
  const callbackLocks = new Map<string, Promise<void>>();

  return {
    descriptor: {
      id: INSTAGRAM_MESSAGES_PROVIDER_ID,
      name: "Instagram Messages",
      kind: "native",
      capabilities: {
        platforms: [],
        supportsPublishText: false,
        supportsMedia: false,
        supportsSchedule: false,
      },
      configured,
    },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishPost(_request: PublishRequest): Promise<PublishResult> {
      throw new Error(
        "Instagram Messages is an engagement-only provider and cannot publish posts",
      );
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      assertUseCase(context.useCase);
      if (!options.appId || !options.appSecret || !options.redirectUri) {
        throw new Error(
          "INSTAGRAM_MESSAGES_APP_ID, INSTAGRAM_MESSAGES_APP_SECRET, and INSTAGRAM_MESSAGES_REDIRECT_URI are required to start Instagram Messages OAuth",
        );
      }
      const state = Buffer.from(
        JSON.stringify({
          apiKeyFingerprint: context.apiKeyFingerprint,
          nonce: randomBytes(16).toString("hex"),
          returnTo: context.returnTo,
          useCase: INSTAGRAM_MESSAGES_USE_CASE,
        }),
        "utf8",
      ).toString("base64url");
      return {
        state,
        authorizationUrl: buildInstagramAuthorizationUrl({
          appId: options.appId,
          redirectUri: options.redirectUri,
          state,
          scopes: INSTAGRAM_MESSAGES_OAUTH_SCOPES,
        }),
      };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      assertUseCase(context.useCase);
      if (!options.appId || !options.appSecret || !options.redirectUri) {
        throw new Error("Instagram Messages OAuth is not configured");
      }
      if (!options.connectionsStore?.listByProvider) {
        throw new Error(
          "Instagram Messages cannot be enabled because this connection store cannot enforce unique account ownership",
        );
      }
      if (!options.connectionsStore.updateCredentials) {
        throw new Error(
          "Instagram Messages requires a connection store that supports capability activation",
        );
      }
      if (!options.operationStore) {
        throw new Error(
          "Instagram Messages requires a durable activation/deletion operation store",
        );
      }

      const shortLived = await exchangeInstagramCodeForToken(context.code, {
        appId: options.appId,
        appSecret: options.appSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
      });
      const permissions = normalizePermissions(shortLived.permissions);
      if (permissions.length === 0) {
        throw new Error(
          "Instagram messages authorization returned no granted-permissions receipt",
        );
      }
      const missing = INSTAGRAM_MESSAGES_OAUTH_SCOPES.filter(
        (scope) => !permissions.includes(scope),
      );
      if (missing.length > 0) {
        throw new Error(
          `Instagram authorization did not grant required permissions: ${missing.join(", ")}`,
        );
      }
      const allowedPermissions = new Set<string>(
        INSTAGRAM_MESSAGES_OAUTH_SCOPES,
      );
      const unexpected = permissions.filter(
        (scope) => !allowedPermissions.has(scope),
      );
      if (unexpected.length > 0) {
        throw new Error(
          `Instagram messages authorization returned permissions outside this least-privilege lane: ${unexpected.join(", ")}`,
        );
      }

      const longLived = await exchangeForLongLivedInstagramToken(
        shortLived.accessToken,
        { appSecret: options.appSecret, fetchImpl },
      );
      if (
        !Number.isFinite(longLived.expiresIn) ||
        (longLived.expiresIn ?? 0) <= 0
      ) {
        throw new Error(
          "Instagram messages authorization returned no long-lived token expiry",
        );
      }
      const user = await fetchInstagramUserInfo(longLived.accessToken, {
        apiVersion: options.apiVersion,
        fetchImpl,
      });
      const appScopedUserId = shortLived.userId;
      if (!appScopedUserId) {
        throw new Error(
          "Instagram short-lived token response returned no app-scoped user id",
        );
      }

      const release = await acquireKeyedLock(callbackLocks, user.userId);
      try {
        const rows = await options.connectionsStore.listByProvider(
          INSTAGRAM_MESSAGES_PROVIDER_ID,
        );
        const sameOwner = rows.find((row) => {
          const credentials = parseInstagramMessagesConnectionCredentials(
            row.credentials,
          );
          return (
            row.apiKeyId === context.apiKeyFingerprint &&
            credentials?.instagramUserId === user.userId
          );
        });
        // Every API key is independent: other keys may hold their own
        // Messages grant for this same account.

        const expiresAt = expiresAtFromSeconds(longLived.expiresIn);
        const candidateCredentials = {
          userId: appScopedUserId,
          appScopedUserId,
          instagramUserId: user.userId,
          ...(user.username ? { username: user.username } : {}),
          messagesAccessToken: longLived.accessToken,
          messagesExpiresIn: longLived.expiresIn,
          messagesExpiresAt: expiresAt,
          ...(longLived.tokenType
            ? { messagesTokenType: longLived.tokenType }
            : {}),
          messagesScopes: permissions,
          messagesGrantedViaOAuth: false,
          messagesGrantState: "pending" as const,
          messagesPendingAccessToken: null,
          messagesPendingExpiresAt: null,
          messagesPreviousAccessToken: null,
          useCase: INSTAGRAM_MESSAGES_USE_CASE,
        };

        let connection: PublicConnection | undefined;
        const previousRaw = sameOwner
          ? await options.connectionsStore.getCredentials(sameOwner.id)
          : undefined;
        const previousCredentials =
          parseInstagramMessagesConnectionCredentials(previousRaw);
        if (
          previousCredentials &&
          previousCredentials.appScopedUserId !== appScopedUserId
        ) {
          throw new Error(
            "Instagram Messages app-scoped identity changed; disconnect the existing Messages grant before reconnecting",
          );
        }
        if (sameOwner) {
          connection = (
            await options.connectionsStore.list(context.apiKeyFingerprint)
          ).find((row) => row.id === sameOwner.id);
        } else {
          try {
            connection = await options.connectionsStore.create({
              apiKeyId: context.apiKeyFingerprint,
              provider: INSTAGRAM_MESSAGES_PROVIDER_ID,
              handle: `${user.username ? `@${user.username}` : `Instagram account ${user.userId}`} · Messages`,
              credentials: candidateCredentials,
            });
          } catch (error) {
            if (isOwnershipConstraintError(error)) {
              throw ownershipConflictError();
            }
            throw error;
          }
        }

        if (!connection) {
          throw new Error("Instagram messages connection was not persisted");
        }

        const previousWasActive = hasActiveInstagramMessagesGrant(
          previousCredentials,
        );
        const preparedCredentials: Record<string, unknown> = previousWasActive
          ? {
              ...(previousRaw ?? {}),
              messagesPendingAccessToken: longLived.accessToken,
              messagesPendingExpiresAt: expiresAt,
              useCase: INSTAGRAM_MESSAGES_USE_CASE,
            }
          : candidateCredentials;
        const confirmedCredentials: Record<string, unknown> = {
          ...candidateCredentials,
          messagesGrantedViaOAuth: true,
          messagesGrantState: "active",
        };
        const reconnectRequiredCredentials: Record<string, unknown> = {
          ...candidateCredentials,
          messagesGrantedViaOAuth: false,
          messagesGrantState: "reconnect_required",
          ...(previousWasActive && previousCredentials?.messagesAccessToken
            ? {
                messagesPreviousAccessToken:
                  previousCredentials.messagesAccessToken,
              }
            : {}),
        };
        const rejectedCredentials: Record<string, unknown> = previousWasActive
          ? {
              ...(previousRaw ?? {}),
              messagesPendingAccessToken: null,
              messagesPendingExpiresAt: null,
            }
          : reconnectRequiredCredentials;
        const stateFingerprint = fingerprintInstagramMessagesValue(
          context.state,
        );
        const tokenFingerprint = fingerprintInstagramMessagesValue(
          longLived.accessToken,
        );
        const gate = await options.operationStore.claim({
          connectionId: connection.id,
          operation: "activation",
          ownerId: deriveInstagramMessagesFenceOwnerId([
            "oauth_activation",
            INSTAGRAM_MESSAGES_PROVIDER_ID,
            connection.id,
            stateFingerprint,
          ]),
          expectedApiKeyFingerprint: context.apiKeyFingerprint,
        });
        if (gate.kind === "scope_mismatch") {
          throw new Error(
            "Instagram Messages connection ownership changed before activation; retry from the current owner",
          );
        }
        if (gate.kind === "blocked") {
          throw new Error(
            gate.blockingReason === "subscription_outcome_unknown"
              ? "Instagram Messages has an unresolved subscription outcome; disconnect/revoke the Messages grant before reconnecting"
              : "Instagram Messages activation or deletion is already in progress; retry shortly",
          );
        }

        let attemptBegan = false;
        let finalized = false;
        try {
          attemptBegan = await options.operationStore.beginSubscriptionAttempt({
            reservation: gate.reservation,
            expectedApiKeyFingerprint: context.apiKeyFingerprint,
            stateFingerprint,
            tokenFingerprint,
            preparedCredentials,
          });
          if (!attemptBegan) {
            throw new Error(
              "Instagram Messages could not durably reserve its subscription attempt",
            );
          }
          await requireActivationFence(
            options.operationStore,
            gate.reservation,
            context.apiKeyFingerprint,
          );
          const subscription = await subscribeInstagramAccountToMessages({
            accessToken: longLived.accessToken,
            instagramUserId: user.userId,
            apiVersion: options.apiVersion,
            fetchImpl,
            timeoutMs: subscriptionTimeoutMs,
          });
          await requireActivationFence(
            options.operationStore,
            gate.reservation,
            context.apiKeyFingerprint,
          );
          const completionCredentials =
            subscription.status === "confirmed"
              ? confirmedCredentials
              : subscription.status === "rejected"
                ? rejectedCredentials
                : reconnectRequiredCredentials;
          finalized = await options.operationStore.finalizeActivation({
            reservation: gate.reservation,
            expectedApiKeyFingerprint: context.apiKeyFingerprint,
            stateFingerprint,
            tokenFingerprint,
            status: subscription.status,
            credentials: completionCredentials,
          });
          if (!finalized) {
            throw new Error(
              "Instagram Messages subscription outcome could not be durably finalized",
            );
          }
          if (subscription.status === "rejected") {
            throw new Error(
              `Instagram messages webhook subscription failed (${subscription.httpStatus})`,
            );
          }
          if (subscription.status === "outcome_unknown") {
            throw new Error(
              "Instagram messages webhook subscription outcome is unknown; revoke or disconnect the Messages grant before retrying",
            );
          }
        } finally {
          if (!finalized) {
            try {
              if (attemptBegan) {
                await options.operationStore.defer(gate.reservation);
              } else {
                await options.operationStore.release(gate.reservation);
              }
            } catch {
              // Retaining an active durable gate is safer than permitting a
              // second provider write after a completion-storage failure.
            }
          }
        }

        const active = parseInstagramMessagesConnectionCredentials(
          await options.connectionsStore.getCredentials(connection.id),
        );
        if (!hasActiveInstagramMessagesGrant(active)) {
          throw new Error(
            "Instagram messages subscription succeeded, but active capability state could not be confirmed",
          );
        }
        connection = (
          await options.connectionsStore.list(context.apiKeyFingerprint)
        ).find((row) => row.id === connection!.id);
        if (!connection) {
          throw new Error(
            "Instagram messages authorization was saved but the connection could not be reloaded",
          );
        }

        return {
          ok: true,
          provider: INSTAGRAM_MESSAGES_PROVIDER_ID,
          user: {
            id: appScopedUserId,
            userId: appScopedUserId,
            instagramUserId: user.userId,
            ...(user.username ? { username: user.username } : {}),
          },
          connection,
          token: {
            userId: appScopedUserId,
            instagramUserId: user.userId,
            expiresIn: longLived.expiresIn,
            tokenType: longLived.tokenType,
          },
        };
      } finally {
        release();
      }
    },
  };
}

export async function subscribeInstagramAccountToMessages(input: {
  accessToken: string;
  instagramUserId: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<InstagramMessagesSubscriptionResult> {
  const version = normalizeApiVersion(input.apiVersion);
  const url = new URL(
    `https://graph.instagram.com/${version}/${encodeURIComponent(input.instagramUserId)}/subscribed_apps`,
  );
  url.searchParams.set("subscribed_fields", "messages");
  const controller = new AbortController();
  const timeoutMs = boundedProviderTimeout(input.timeoutMs);
  const timeout = setTimeout(
    () => controller.abort(),
    timeoutMs,
  );
  timeout.unref?.();
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(url.toString(), {
      method: "POST",
      headers: { Authorization: `Bearer ${input.accessToken}` },
      signal: controller.signal,
    });
  } catch {
    return { status: "outcome_unknown" };
  } finally {
    clearTimeout(timeout);
  }
  let payload: { success?: boolean; error?: unknown };
  try {
    payload = await readJson(response);
  } catch {
    return { status: "outcome_unknown", httpStatus: response.status };
  }
  if (response.ok && payload.success === true) {
    return { status: "confirmed", httpStatus: response.status };
  }
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    response.status !== 429
  ) {
    return { status: "rejected", httpStatus: response.status };
  }
  return { status: "outcome_unknown", httpStatus: response.status };
}

/**
 * Send one user-initiated standard-window text reply through the isolated
 * Instagram Messages app. The caller derives recipientId from a verified
 * inbound webhook event and owns the 24-hour/idempotency policy boundary.
 */
export async function sendInstagramTextMessage(input: {
  accessToken: string;
  instagramUserId: string;
  recipientId: string;
  text: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<InstagramMessagesSendResult> {
  const accessToken = input.accessToken.trim();
  const instagramUserId = input.instagramUserId.trim();
  const recipientId = input.recipientId.trim();
  const text = input.text.trim();
  if (!accessToken || !instagramUserId || !recipientId || !text) {
    throw new Error("Instagram Messages send input is incomplete");
  }
  if (text.length > INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS) {
    throw new Error(
      `Instagram Messages text exceeds ${INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS} characters`,
    );
  }
  const version = normalizeApiVersion(input.apiVersion);
  const url = new URL(
    `https://graph.instagram.com/${version}/${encodeURIComponent(instagramUserId)}/messages`,
  );
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    boundedProviderTimeout(input.timeoutMs),
  );
  timeout.unref?.();
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(url.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text },
      }),
      signal: controller.signal,
    });
  } catch {
    return { status: "outcome_unknown" };
  } finally {
    clearTimeout(timeout);
  }
  let payload: Record<string, unknown> | undefined;
  try {
    payload = await readRecord(response);
  } catch {
    return { status: "outcome_unknown", httpStatus: response.status };
  }
  const messageId = stringValue(payload?.message_id);
  const receiptRecipientId = stringValue(payload?.recipient_id);
  if (
    response.ok &&
    messageId &&
    receiptRecipientId === recipientId
  ) {
    return {
      status: "confirmed",
      httpStatus: response.status,
      messageId,
    };
  }
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    response.status !== 429
  ) {
    return { status: "rejected", httpStatus: response.status };
  }
  return { status: "outcome_unknown", httpStatus: response.status };
}

/**
 * Resolve the user-scoped sender id from an inbound DM to a reviewer-readable
 * handle. The caller must provide the token from the independently authorized
 * Instagram Messages connection; this helper has no sibling-provider fallback.
 */
export async function fetchInstagramMessageSenderProfile(input: {
  accessToken: string;
  senderId: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<InstagramMessageSenderProfileLookupResult> {
  const accessToken = input.accessToken.trim();
  const senderId = input.senderId.trim();
  if (!accessToken || !senderId) {
    return { status: "unavailable", reason: "invalid_input" };
  }

  const version = normalizeApiVersion(input.apiVersion);
  const url = new URL(
    `https://graph.instagram.com/${version}/${encodeURIComponent(senderId)}`,
  );
  url.searchParams.set("fields", "name,username");
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    boundedProfileLookupTimeout(input.timeoutMs),
  );
  timeout.unref?.();

  let payload: Record<string, unknown> | undefined;
  try {
    const response = await (input.fetchImpl ?? fetch)(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { status: "unavailable", reason: "provider_rejected" };
    }
    payload = await readRecord(response);
  } catch {
    return { status: "unavailable", reason: "provider_unavailable" };
  } finally {
    clearTimeout(timeout);
  }
  const username = profileString(payload?.username)?.replace(/^@+/, "");
  if (username) {
    return { status: "resolved", authorName: `@${username}` };
  }
  const name = profileString(payload?.name)?.replace(/\s+/g, " ");
  if (name) return { status: "resolved", authorName: name };
  return { status: "unavailable", reason: "profile_has_no_display_name" };
}

async function requireActivationFence(
  store: InstagramMessagesOperationStore,
  reservation: InstagramMessagesFenceReservation,
  expectedApiKeyFingerprint: string,
): Promise<void> {
  try {
    if (
      await store.renew({ reservation, expectedApiKeyFingerprint })
    ) {
      return;
    }
  } catch {
    // A storage failure is indistinguishable from losing the durable fence.
  }
  throw new Error(
    "Instagram Messages activation lost its durable safety fence before a provider edge",
  );
}

function assertUseCase(value: string | undefined): void {
  if (value === INSTAGRAM_MESSAGES_USE_CASE) return;
  if (value === undefined) {
    throw new Error(
      "Instagram Messages requires the explicit messages OAuth use case",
    );
  }
  throw new Error(`Unsupported Instagram Messages OAuth use case: ${value}`);
}

function normalizePermissions(value: readonly string[] | undefined): string[] {
  return [
    ...new Set(
      (value ?? []).map((permission) => permission.trim()).filter(Boolean),
    ),
  ];
}

function parsePermissions(value: unknown): string[] | undefined {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  const permissions = normalizePermissions(
    values.filter((item): item is string => typeof item === "string"),
  );
  return permissions.length > 0 ? permissions : undefined;
}

function normalizeApiVersion(value: string | undefined): string {
  const version = value?.trim() || DEFAULT_INSTAGRAM_API_VERSION;
  return version.startsWith("v") ? version : `v${version}`;
}

async function readJson(
  response: Response,
): Promise<{ success?: boolean; error?: unknown }> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as { success?: boolean; error?: unknown };
  } catch {
    return {};
  }
}

async function readRecord(
  response: Response,
): Promise<Record<string, unknown> | undefined> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function ownershipConflictError(): Error {
  return new Error(
    "Instagram Messages for this account is already being connected on this key. Try again in a moment.",
  );
}

/** A concurrent same-key connect hit the per-key Messages grant index. */
function isOwnershipConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /connections_instagram_messages_key_owner_idx/i.test(message);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function profileString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function boundedProviderTimeout(value: number | undefined): number {
  if (value === undefined) return INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      "Instagram Messages provider timeout must be a positive finite number",
    );
  }
  return Math.min(Math.floor(value), MAX_INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS);
}

function boundedProfileLookupTimeout(value: number | undefined): number {
  if (value === undefined) return INSTAGRAM_MESSAGES_PROFILE_LOOKUP_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      "Instagram Messages profile lookup timeout must be a positive finite number",
    );
  }
  return Math.min(
    Math.floor(value),
    MAX_INSTAGRAM_MESSAGES_PROFILE_LOOKUP_TIMEOUT_MS,
  );
}

async function acquireKeyedLock(
  locks: Map<string, Promise<void>>,
  key: string,
): Promise<() => void> {
  const previous = locks.get(key) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const tail = previous.then(() => gate);
  locks.set(key, tail);
  await previous;
  return () => {
    releaseGate();
    if (locks.get(key) === tail) locks.delete(key);
  };
}
