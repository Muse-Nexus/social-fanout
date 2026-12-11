import {
  credentialFieldsMatch,
  type ConnectionsStore,
} from "../lib/connections-store.js";
import type {
  InstagramMessagesFenceReservation,
  InstagramMessagesOperationStore,
} from "../lib/instagram-messages-operation-store.js";
import { DEFAULT_INSTAGRAM_API_VERSION } from "./instagram.js";
import {
  INSTAGRAM_MESSAGES_OAUTH_SCOPES,
  INSTAGRAM_MESSAGES_PROVIDER_ID,
  INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS,
  parseInstagramMessagesConnectionCredentials,
  type InstagramMessagesConnectionCredentials,
} from "./instagram-messages.js";

export const INSTAGRAM_MESSAGES_TOKEN_REFRESH_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

export class InstagramMessagesRenewalError extends Error {
  constructor(readonly reason: "reconnect_required" | "grant_changed" | "unavailable") {
    super(reason === "reconnect_required"
      ? "Reconnect the dedicated Instagram Messages grant before replying."
      : reason === "grant_changed"
        ? "The Instagram Messages grant or owner changed before renewal completed."
        : "Instagram Messages token renewal is unavailable; retry after it recovers.");
    this.name = "InstagramMessagesRenewalError";
  }
}

export type InstagramMessagesRenewalOptions = {
  connectionId: string;
  expectedApiKeyId: string;
  expectedInstagramUserId: string;
  connectionsStore: ConnectionsStore;
  operationStore: InstagramMessagesOperationStore;
  /** Caller holds the same connection fence throughout renewal and its action. */
  reservation: InstagramMessagesFenceReservation;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Maintenance also verifies that the owner still has this non-revoked key. */
  isOwnerActive?: () => Promise<boolean>;
  shouldStop?: () => boolean;
};

/** Stored OAuth receipt eligibility only; not live permission introspection. */
export function hasInstagramMessagesRenewalSource(raw: Record<string, unknown>): boolean {
  const credentials = parseInstagramMessagesConnectionCredentials(raw);
  return Boolean(credentials && credentials.useCase === "messages" &&
    credentials.messagesGrantState === "active" && credentials.messagesGrantedViaOAuth === true &&
    exactMessagesScopes(credentials.messagesScopes) &&
    (raw.userId === undefined || raw.userId === credentials.appScopedUserId) &&
    !credentials.messagesPendingAccessToken && !credentials.messagesPreviousAccessToken);
}

/** Renew only the current dedicated Messages grant, before a send claim binds it. */
export async function resolveInstagramMessagesCredentials(
  options: InstagramMessagesRenewalOptions,
): Promise<InstagramMessagesConnectionCredentials> {
  const now = options.now ?? Date.now;
  const scope = { apiKeyId: options.expectedApiKeyId, provider: INSTAGRAM_MESSAGES_PROVIDER_ID };
  const requireFence = async () => {
    if (!options.expectedApiKeyId ||
      options.shouldStop?.() ||
      options.reservation.connectionId !== options.connectionId ||
      (options.isOwnerActive && !(await options.isOwnerActive())) ||
      !(await options.operationStore.renew({
        reservation: options.reservation,
        expectedApiKeyFingerprint: options.expectedApiKeyId,
      }))) {
      throw new InstagramMessagesRenewalError("grant_changed");
    }
  };
  await requireFence();
  const connection = (await options.connectionsStore.list(options.expectedApiKeyId))
    .find((row) => row.id === options.connectionId && row.status === "active" &&
      row.provider === INSTAGRAM_MESSAGES_PROVIDER_ID);
  if (!connection) throw new InstagramMessagesRenewalError("grant_changed");
  const raw = await options.connectionsStore.getCredentials(options.connectionId);
  const credentials = parseInstagramMessagesConnectionCredentials(raw);
  if (!raw || !credentials || credentials.instagramUserId !== options.expectedInstagramUserId ||
    !hasInstagramMessagesRenewalSource(raw)) {
    throw new InstagramMessagesRenewalError("reconnect_required");
  }

  // Capture the entire source payload, including pending OAuth state. A grant
  // replacement or a same-token change to identity/scopes must defeat this CAS.
  const expected = { ...raw };
  for (const key of [
    "userId", "appScopedUserId", "instagramUserId", "useCase",
    "messagesAccessToken", "messagesExpiresAt", "messagesExpiresIn", "messagesTokenType",
    "messagesScopes", "messagesGrantedViaOAuth", "messagesGrantState",
    "messagesPendingAccessToken", "messagesPendingExpiresAt", "messagesPreviousAccessToken",
  ]) expected[key] = raw[key];
  const markReconnectRequired = async () => {
    await requireFence();
    await options.connectionsStore.compareAndUpdateCredentials?.(
      options.connectionId, expected, { messagesGrantState: "reconnect_required" }, scope,
    );
  };
  const expiresAt = credentials.messagesExpiresAt;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= now()) {
    await markReconnectRequired();
    // Instagram can renew only a still-valid long-lived token. Never attempt
    // an expired token, silently revive it, or borrow a sibling credential.
    throw new InstagramMessagesRenewalError("reconnect_required");
  }
  if (expiresAt > now() + INSTAGRAM_MESSAGES_TOKEN_REFRESH_SKEW_MS) return credentials;
  if (!options.connectionsStore.compareAndUpdateCredentials) {
    throw new InstagramMessagesRenewalError("unavailable");
  }

  const timeoutMs = Math.max(1, Math.min(
    Number.isFinite(options.timeoutMs) ? options.timeoutMs! : INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS,
    INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS,
  ));
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new InstagramMessagesRenewalError("unavailable"));
    }, timeoutMs);
    timeout.unref?.();
  });
  const fetchImpl = options.fetchImpl ?? fetch;
  const boundedFetch: typeof fetch = (input, init) => fetchImpl(input, {
    ...init, signal: controller.signal, redirect: "error",
  });
  let renewed: { token: string; expiresIn: number; tokenType?: string };
  try {
    // The timeout covers response bodies and account verification too. A
    // stalled injected transport cannot keep the operation fence indefinitely.
    renewed = await Promise.race([(async () => {
      const url = new URL("https://graph.instagram.com/refresh_access_token");
      url.searchParams.set("grant_type", "ig_refresh_token");
      url.searchParams.set("access_token", credentials.messagesAccessToken);
      if (options.shouldStop?.()) throw new InstagramMessagesRenewalError("unavailable");
      const response = await boundedFetch(url);
      const payload = await response.json() as Record<string, unknown>;
      if (!response.ok) {
        const error = payload.error as { code?: unknown } | undefined;
        throw new InstagramMessagesRenewalError(
          (response.status === 400 || response.status === 401) && error?.code === 190
            ? "reconnect_required" : "unavailable",
        );
      }
      if (typeof payload.access_token !== "string" || !payload.access_token.trim() ||
        typeof payload.expires_in !== "number" || !Number.isFinite(payload.expires_in) ||
        payload.expires_in <= 0 || !Number.isFinite(now() + payload.expires_in * 1000) ||
        (payload.permissions !== undefined && !exactMessagesScopes(payload.permissions))) {
        throw new InstagramMessagesRenewalError("reconnect_required");
      }
      if (controller.signal.aborted || options.shouldStop?.()) throw new InstagramMessagesRenewalError("unavailable");
      const configuredVersion = options.apiVersion?.trim() || DEFAULT_INSTAGRAM_API_VERSION;
      const version = configuredVersion.startsWith("v") ? configuredVersion : `v${configuredVersion}`;
      const userUrl = new URL(`https://graph.instagram.com/${version}/me`);
      userUrl.searchParams.set("fields", "id,user_id");
      const userResponse = await boundedFetch(userUrl, {
        headers: { Authorization: `Bearer ${payload.access_token}` },
      });
      const userPayload = await userResponse.json() as Record<string, unknown>;
      if (!userResponse.ok) {
        const error = userPayload.error as { code?: unknown } | undefined;
        throw new InstagramMessagesRenewalError(
          (userResponse.status === 400 || userResponse.status === 401) && error?.code === 190
            ? "reconnect_required" : "unavailable",
        );
      }
      const user = (Array.isArray(userPayload.data) ? userPayload.data[0] : userPayload) as Record<string, unknown> | undefined;
      // Require both returned identities explicitly; do not infer an absent
      // app-scoped id from the Professional account id.
      if (!user || String(user.user_id ?? "") !== credentials.instagramUserId ||
        String(user.id ?? "") !== credentials.appScopedUserId) {
        throw new InstagramMessagesRenewalError("reconnect_required");
      }
      return {
        token: payload.access_token,
        expiresIn: payload.expires_in,
        ...(typeof payload.token_type === "string" ? { tokenType: payload.token_type } : {}),
      };
    })(), timedOut]);
  } catch (error) {
    if (error instanceof InstagramMessagesRenewalError && error.reason === "reconnect_required") {
      await markReconnectRequired();
    }
    // No raw provider response/URL/token enters diagnostics. Even while the old
    // expiry is valid, an unverified replacement is never used for a reply.
    throw error instanceof InstagramMessagesRenewalError
      ? error : new InstagramMessagesRenewalError("unavailable");
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  await requireFence();
  const refreshedAt = now();
  // A request that outlived the source token must reconnect; it cannot use a
  // stale renewal response to extend a grant after its known lifetime ended.
  if (expiresAt <= refreshedAt) {
    await markReconnectRequired();
    throw new InstagramMessagesRenewalError("reconnect_required");
  }
  const patch = {
    messagesAccessToken: renewed.token,
    messagesExpiresIn: renewed.expiresIn,
    messagesExpiresAt: refreshedAt + renewed.expiresIn * 1000,
    messagesRefreshedAt: refreshedAt,
    ...(renewed.tokenType ? { messagesTokenType: renewed.tokenType } : {}),
  };
  const persisted = await options.connectionsStore.compareAndUpdateCredentials(
    options.connectionId, expected, patch, scope,
  );
  if (!persisted) throw new InstagramMessagesRenewalError("grant_changed");
  await requireFence();
  const stored = await options.connectionsStore.getCredentials(options.connectionId);
  if (!stored || !credentialFieldsMatch(stored, { ...expected, ...patch })) {
    throw new InstagramMessagesRenewalError("grant_changed");
  }
  return parseInstagramMessagesConnectionCredentials(stored)!;
}

function exactMessagesScopes(value: unknown): boolean {
  const scopes = typeof value === "string" ? value.split(",").map((scope) => scope.trim()) : value;
  return Array.isArray(scopes) && scopes.length === INSTAGRAM_MESSAGES_OAUTH_SCOPES.length &&
    INSTAGRAM_MESSAGES_OAUTH_SCOPES.every((scope) => scopes.includes(scope));
}
