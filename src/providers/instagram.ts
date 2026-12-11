import { INSTAGRAM_CAROUSEL_MAX_ITEMS, PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type {
  ConnectionsStore,
  PublicConnection,
} from "../lib/connections-store.js";
import { isVideoMediaUrl } from "../lib/media-url.js";
import { PublishOutcomeUnknown } from "../lib/publish-outcome-unknown.js";
import { normalizeInstagramHandle } from "../lib/instagram-handle.js";
import { INSTAGRAM_PERMALINK, readNativePermalink } from "./native-permalink.js";
import {
  accessTokenIsFresh,
  credentialRefreshPatch,
  expiresAtFromSeconds,
  persistRefreshedCredentials,
} from "./credential-refresh.js";
import type {
  OAuthCallbackContext,
  OAuthCallbackResult,
  OAuthProvider,
  OAuthStartContext,
  OAuthStartResult,
  ProviderAccountMedia,
  ProviderAccountMediaAsset,
  ProviderAccountMediaType,
  ProviderDescriptor,
} from "./types.js";

export const INSTAGRAM_OAUTH_SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish",
] as const;

export const INSTAGRAM_COMMENTS_OAUTH_SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_comments",
] as const;

export const INSTAGRAM_COMMENTS_USE_CASE = "comments";
export const INSTAGRAM_COMMENTS_PROVIDER_ID = "instagram_comments";

export const DEFAULT_INSTAGRAM_API_VERSION = "v25.0";
export { INSTAGRAM_CAROUSEL_MAX_ITEMS } from "./publishing-capabilities.js";

const INSTAGRAM_AUTHORIZATION_URL = "https://www.instagram.com/oauth/authorize";
const INSTAGRAM_SHORT_LIVED_TOKEN_URL =
  "https://api.instagram.com/oauth/access_token";
const INSTAGRAM_LONG_LIVED_TOKEN_URL =
  "https://graph.instagram.com/access_token";
const INSTAGRAM_REFRESH_TOKEN_URL =
  "https://graph.instagram.com/refresh_access_token";
const INSTAGRAM_TOKEN_REFRESH_SKEW_MS = 7 * 24 * 60 * 60 * 1000;
const instagramAccessTokenRefreshes = new Map<
  string,
  Promise<string | undefined>
>();

export type InstagramProviderOptions = {
  appId?: string;
  appSecret?: string;
  redirectUri?: string;
  scopes?: readonly string[];
  apiVersion?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
  /** Injectable polling delay for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  imageReadyMaxAttempts?: number;
  imageReadyIntervalMs?: number;
  videoReadyMaxAttempts?: number;
  videoReadyIntervalMs?: number;
  commentsSubscriptionTimeoutMs?: number;
};

export type InstagramConnectionCredentials = {
  accessToken: string;
  /** Instagram app-scoped user id used by signed deauthorization callbacks. */
  userId: string;
  appScopedUserId: string;
  /** Instagram professional account id used by publishing endpoints. */
  instagramUserId: string;
  username?: string;
  expiresIn?: number;
  expiresAt?: number;
  tokenType?: string;
  scopes?: string[];
  useCase?: "publishing" | "comments";
  /** Server-stamped on new Publishing callbacks; absent on legacy verified rows. */
  publishingGrantedViaOAuth?: boolean;
  /** Publishing activation/refresh state. */
  publishingGrantState?: "active" | "reconnect_required";
  /** Dedicated token for the comments lane; never replaces a publish token. */
  commentsAccessToken?: string;
  commentsExpiresIn?: number;
  commentsExpiresAt?: number;
  commentsTokenType?: string;
  commentsScopes?: string[];
  /** Server-stamped only after a successful Instagram comments OAuth callback. */
  commentsGrantedViaOAuth?: boolean;
  /** Two-phase comments activation; only unexpired active grants receive comments. */
  commentsGrantState?: "pending" | "active" | "reconnect_required";
};

export function hasActiveInstagramCommentsGrant(
  credentials: InstagramConnectionCredentials | undefined,
  now = Date.now(),
): boolean {
  if (!credentials) return false;
  const scopes = new Set(
    credentials.commentsScopes ??
      (credentials.useCase === "comments" ? credentials.scopes : []),
  );
  return Boolean(
    credentials.commentsGrantState === "active" &&
    credentials.commentsGrantedViaOAuth === true &&
    credentials.commentsAccessToken &&
    typeof credentials.commentsExpiresAt === "number" &&
    Number.isFinite(credentials.commentsExpiresAt) &&
    credentials.commentsExpiresAt > now &&
    INSTAGRAM_COMMENTS_OAUTH_SCOPES.every((scope) => scopes.has(scope)),
  );
}

export function hasPendingInstagramCommentsGrant(
  credentials: InstagramConnectionCredentials | undefined,
): boolean {
  if (!credentials) return false;
  const scopes = new Set(
    credentials.commentsScopes ??
      (credentials.useCase === "comments" ? credentials.scopes : []),
  );
  return Boolean(
    credentials.commentsGrantState === "pending" &&
    credentials.commentsGrantedViaOAuth !== true &&
    credentials.commentsAccessToken &&
    INSTAGRAM_COMMENTS_OAUTH_SCOPES.every((scope) => scopes.has(scope)),
  );
}

/**
 * Whether this row holds its key's Comments grant for the account. Pending,
 * expired/reconnect-required, and healthy active grants all count until a
 * same-key reauthorization or a disconnect. Each API key is independent, so
 * other keys may hold their own grant for the same account.
 */
export function reservesInstagramCommentsOwnership(
  credentials: InstagramConnectionCredentials | undefined,
): boolean {
  return Boolean(
    credentials &&
    (credentials.commentsGrantState === "pending" ||
      credentials.commentsGrantState === "active" ||
      credentials.commentsGrantState === "reconnect_required"),
  );
}

/** Trusted OAuth provenance without considering current token lifetime. */
export function hasInstagramCommentsOAuthReceipt(
  credentials: InstagramConnectionCredentials | undefined,
): boolean {
  if (!credentials) return false;
  const scopes = new Set(
    credentials.commentsScopes ??
      (credentials.useCase === "comments" ? credentials.scopes : []),
  );
  return Boolean(
    credentials.commentsGrantedViaOAuth === true &&
    credentials.commentsAccessToken &&
    INSTAGRAM_COMMENTS_OAUTH_SCOPES.every((scope) => scopes.has(scope)),
  );
}

export function hasInstagramPublishingGrant(
  credentials: InstagramConnectionCredentials | undefined,
  now = Date.now(),
): boolean {
  if (!credentials || !hasInstagramPublishingOAuthReceipt(credentials)) {
    return false;
  }
  return Boolean(
    (credentials.publishingGrantState === "active" ||
      credentials.publishingGrantState === undefined) &&
    typeof credentials.expiresAt === "number" &&
    Number.isFinite(credentials.expiresAt) &&
    credentials.expiresAt > now,
  );
}

/** Trusted publishing OAuth provenance without considering token lifetime. */
export function hasInstagramPublishingOAuthReceipt(
  credentials: InstagramConnectionCredentials | undefined,
): boolean {
  if (!credentials?.accessToken) return false;
  const scopes = new Set(credentials.scopes ?? []);
  return Boolean(
    (credentials.publishingGrantedViaOAuth === true ||
      (credentials.publishingGrantedViaOAuth === undefined &&
        credentials.useCase === "publishing")) &&
    INSTAGRAM_OAUTH_SCOPES.every((scope) => scopes.has(scope)),
  );
}

type InstagramTokenResponse = {
  data?: InstagramTokenResponse[];
  access_token?: string;
  user_id?: string | number;
  expires_in?: number;
  token_type?: string;
  permissions?: string[] | string;
  error_type?: string;
  code?: number;
  error_message?: string;
  error?: {
    message?: string;
    type?: string;
    code?: number;
  };
};

/**
 * A Graph response that definitively rejects the supplied credential as an
 * invalid OAuth access token. This is intentionally narrower than a generic
 * provider failure so callers never treat a timeout or ambiguous 5xx as proof
 * that provider access is gone.
 */
export class InstagramAccessTokenInvalidError extends Error {
  readonly code = "instagram_access_token_invalid";

  constructor(readonly status: number) {
    super("Instagram rejected the stored access token as invalid");
    this.name = "InstagramAccessTokenInvalidError";
  }
}

export type InstagramUserInfo = {
  id: string;
  userId: string;
  username?: string;
  name?: string;
  accountType?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "instagram",
  name: "Instagram",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.instagram,
    strictPublish: { version: "strict-v1", maxMedia: 1, minMedia: 1, receipt: "provider_reported" },
    platforms: ["instagram"],
    supportsPublishText: false,
    supportsMedia: true,
    supportsSchedule: false,
  },
};

export function createInstagramProvider(
  options: InstagramProviderOptions = {},
): OAuthProvider {
  return createInstagramOAuthProvider(options, "publishing");
}

/**
 * Instagram Comments is a distinct Meta app and credential namespace. It has
 * no publishing platform capability, so the provider registry can never select
 * it for a post even though it shares Instagram's token-exchange primitives.
 */
export function createInstagramCommentsProvider(
  options: InstagramProviderOptions = {},
): OAuthProvider {
  return createInstagramOAuthProvider(options, "comments");
}

function createInstagramOAuthProvider(
  options: InstagramProviderOptions,
  capability: "publishing" | "comments",
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configured = Boolean(
    options.appId && options.appSecret && options.redirectUri,
  );
  const instagramOAuthLocks = new Map<string, Promise<void>>();
  const providerId =
    capability === "comments" ? INSTAGRAM_COMMENTS_PROVIDER_ID : "instagram";
  const descriptor =
    capability === "comments"
      ? {
          id: INSTAGRAM_COMMENTS_PROVIDER_ID,
          name: "Instagram Comments",
          kind: "native" as const,
          capabilities: {
            platforms: [],
            supportsPublishText: false,
            supportsMedia: false,
            supportsSchedule: false,
          },
          configured,
        }
      : { ...descriptorBase, configured };

  return {
    descriptor,

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    // Instagram media ids do not encode the public URL, so read it on request.
    ...(capability === "publishing"
      ? {
          getPostPermalink: (input: { postId: string; credentials: Record<string, unknown> }) =>
            readNativePermalink({
              fetchImpl,
              url: instagramGraphUrl(options.apiVersion, `/${input.postId}`),
              postId: input.postId,
              accessToken: input.credentials.accessToken,
              allowed: INSTAGRAM_PERMALINK,
            }),
        }
      : {}),

    async getAccountMedia(request): Promise<ProviderAccountMedia[]> {
      if (capability === "comments") {
        throw new Error(
          "Instagram Comments is an engagement-only provider and cannot read the publishing account media feed",
        );
      }
      if (!request.connectionId) {
        throw new Error("Instagram media lookup requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Instagram provider has no credential resolver configured",
        );
      }

      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `Instagram credentials not found for connection ${request.connectionId}`,
        );
      }
      const publishingCredentials = parseInstagramConnectionCredentials(
        credentials,
      );
      // Validate OAuth provenance here; the resolver owns token expiry/refresh.
      if (
        !hasInstagramPublishingOAuthReceipt(publishingCredentials) ||
        publishingCredentials?.publishingGrantState === "reconnect_required"
      ) {
        throw new Error(
          "Instagram media lookup requires a current verified publishing authorization; reconnect Instagram publishing",
        );
      }
      const accessToken = await resolveInstagramAccessToken(
        credentials,
        request.connectionId,
        options,
      );
      const userId = resolveInstagramUserId(credentials);
      if (!accessToken || !userId) {
        throw new Error(
          "Instagram media lookup requires a current publishing authorization; reconnect Instagram publishing",
        );
      }

      return fetchInstagramAccountMedia({
        accessToken,
        userId,
        apiVersion: options.apiVersion,
        fetchImpl,
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.mediaId ? { mediaId: request.mediaId } : {}),
      });
    },

    resolveStrictPublishTarget(credentials) {
      if (!hasInstagramPublishingGrant(parseInstagramConnectionCredentials(credentials))) return undefined;
      const id = resolveInstagramUserId(credentials);
      return id && /^\d+$/.test(id) ? { platform: "instagram", kind: "account", id } : undefined;
    },

    async publishStrictPost(
      request: PublishRequest,
      credentials: Record<string, unknown>,
    ): Promise<PublishResult> {
      if (request.mediaUrls?.length !== 1) {
        throw new Error("Reviewed Instagram publishing requires exactly one media URL");
      }
      return createInstagramProvider({
        ...options,
        connectionsStore: undefined,
        resolveCredentials: async (id) =>
          id === request.connectionId
            ? structuredClone(credentials)
            : undefined,
      }).publishPost(request);
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (capability === "comments") {
        throw new Error(
          "Instagram Comments is an engagement-only provider and cannot publish posts",
        );
      }
      if (request.platform !== "instagram") {
        throw new Error(
          `Instagram provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (
        request.mediaUrls &&
        request.mediaUrls.length > INSTAGRAM_CAROUSEL_MAX_ITEMS
      ) {
        throw new Error(
          `Instagram publish supports at most ${INSTAGRAM_CAROUSEL_MAX_ITEMS} media URLs`,
        );
      }
      if (!request.connectionId) {
        throw new Error("Instagram publish requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Instagram provider has no credential resolver configured",
        );
      }

      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `Instagram credentials not found for connection ${request.connectionId}`,
        );
      }

      const grantedScopes = new Set(
        parseInstagramPermissions(credentials.scopes) ?? [],
      );
      if (
        grantedScopes.has("instagram_business_manage_comments") &&
        !grantedScopes.has("instagram_business_content_publish")
      ) {
        throw new Error(
          "This Instagram connection is comments-only. Connect Instagram for publishing before selecting it as a publish destination.",
        );
      }

      const accessToken = await resolveInstagramAccessToken(
        credentials,
        request.connectionId,
        options,
      );
      if (!accessToken) {
        throw new Error(
          "Instagram credentials missing accessToken; re-run the OAuth flow",
        );
      }
      const userId = resolveInstagramUserId(credentials);
      if (!userId) {
        throw new Error(
          "Instagram credentials missing the Professional account id; re-run the OAuth flow",
        );
      }
      const mediaUrls = request.mediaUrls ?? [];
      if (mediaUrls.length === 0) {
        throw new Error(
          "Instagram publish requires at least one image or video URL in mediaUrls[]",
        );
      }

      const postId = await publishInstagramMedia({
        accessToken,
        userId,
        mediaUrls,
        caption: stringValue(request.text),
        apiVersion: options.apiVersion,
        fetchImpl,
        sleep: options.sleep,
        imageReadyMaxAttempts: options.imageReadyMaxAttempts,
        imageReadyIntervalMs: options.imageReadyIntervalMs,
        videoReadyMaxAttempts: options.videoReadyMaxAttempts,
        videoReadyIntervalMs: options.videoReadyIntervalMs,
      });

      return {
        ok: true,
        provider: "instagram",
        providerPostId: postId,
        status: "published",
      };
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.appId || !options.appSecret || !options.redirectUri) {
        const prefix =
          capability === "comments" ? "INSTAGRAM_COMMENTS" : "INSTAGRAM";
        throw new Error(
          `${prefix}_APP_ID, ${prefix}_APP_SECRET, and ${prefix}_REDIRECT_URI are required to start Instagram OAuth`,
        );
      }

      const useCase = instagramOAuthUseCase(context.useCase, capability);
      const state = Buffer.from(
        JSON.stringify({
          apiKeyFingerprint: context.apiKeyFingerprint,
          nonce: randomBytes(16).toString("hex"),
          returnTo: context.returnTo,
          useCase,
        }),
        "utf8",
      ).toString("base64url");
      const authorizationUrl = buildInstagramAuthorizationUrl({
        appId: options.appId,
        redirectUri: options.redirectUri,
        scopes: instagramScopesForUseCase(useCase, options.scopes),
        state,
        // A browser signed in to one Instagram account (often a personal
        // one) otherwise reuses it silently, so the owner can never connect
        // a different business account for posting.
        forceReauth: useCase === "publishing",
      });
      return { authorizationUrl, state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.appId || !options.appSecret || !options.redirectUri) {
        throw new Error("Instagram OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("Instagram OAuth requires a connections store");
      }

      const shortLived = await exchangeInstagramCodeForToken(context.code, {
        appId: options.appId,
        appSecret: options.appSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
      });
      const longLived = await exchangeForLongLivedInstagramToken(
        shortLived.accessToken,
        {
          appSecret: options.appSecret,
          fetchImpl,
        },
      );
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
      const instagramUserId = user.userId;
      const username = stringValue(user.username);
      const useCase = instagramOAuthUseCase(context.useCase, capability);
      if (context.expectedAccountHandle) {
        const expectedAccountHandle = normalizeInstagramHandle(
          context.expectedAccountHandle,
        );
        const authorizedAccountHandle = normalizeInstagramHandle(username);
        if (
          !expectedAccountHandle ||
          !authorizedAccountHandle ||
          authorizedAccountHandle !== expectedAccountHandle
        ) {
          throw new Error(
            `Authorized Instagram account${authorizedAccountHandle ? ` @${authorizedAccountHandle}` : ""} does not match the invited account @${expectedAccountHandle ?? "unknown"}. No connection was saved. Ask the sender for a fresh link and authorize the invited account.`,
          );
        }
      }
      if (
        !Number.isFinite(longLived.expiresIn) ||
        (longLived.expiresIn ?? 0) <= 0
      ) {
        throw new Error(
          `Instagram ${useCase} authorization returned no long-lived token expiry`,
        );
      }
      const requestedScopes = instagramScopesForUseCase(
        useCase,
        options.scopes,
      );
      const scopes = [
        ...new Set(
          (shortLived.permissions ?? [])
            .map((scope) => scope.trim())
            .filter(Boolean),
        ),
      ];
      if (scopes.length === 0) {
        throw new Error(
          `Instagram ${useCase} authorization returned no granted-permissions receipt`,
        );
      }
      const missingScopes = requestedScopes.filter(
        (scope) => !scopes.includes(scope),
      );
      if (missingScopes.length > 0) {
        throw new Error(
          `Instagram authorization did not grant required permissions: ${missingScopes.join(", ")}`,
        );
      }
      const unexpectedScopes = scopes.filter(
        (scope) => !requestedScopes.includes(scope),
      );
      if (unexpectedScopes.length > 0) {
        throw new Error(
          `Instagram ${useCase} authorization returned permissions outside this least-privilege lane: ${unexpectedScopes.join(", ")}`,
        );
      }
      // Serialize callbacks within this provider/app namespace for one
      // Professional account. Publishing and Comments intentionally use
      // separate provider instances and separate rows.
      const releaseOAuthLock = await acquireKeyedLock(
        instagramOAuthLocks,
        instagramUserId,
      );
      try {
        const existing = await findInstagramAccountConnection(
          options.connectionsStore,
          providerId,
          context.apiKeyFingerprint,
          instagramUserId,
        );
        const existingCredentials = existing
          ? parseInstagramConnectionCredentials(
              await options.connectionsStore.getCredentials(existing.id),
            )
          : undefined;
        const hadActiveCommentsGrant =
          hasActiveInstagramCommentsGrant(existingCredentials);
        const expiresAt = expiresAtFromSeconds(longLived.expiresIn);
        const commonCredentials = {
          userId: appScopedUserId,
          appScopedUserId,
          instagramUserId,
          ...(username ? { username } : {}),
        };
        const publishingCredentials = {
          accessToken: longLived.accessToken,
          expiresIn: longLived.expiresIn,
          expiresAt,
          ...(longLived.tokenType ? { tokenType: longLived.tokenType } : {}),
          scopes,
          useCase: "publishing" as const,
          publishingGrantedViaOAuth: true,
          publishingGrantState: "active" as const,
        };
        const commentsCredentials = {
          accessToken: longLived.accessToken,
          expiresIn: longLived.expiresIn,
          expiresAt,
          ...(longLived.tokenType ? { tokenType: longLived.tokenType } : {}),
          scopes,
          useCase: "comments" as const,
          commentsAccessToken: longLived.accessToken,
          commentsExpiresIn: longLived.expiresIn,
          commentsExpiresAt: expiresAt,
          ...(longLived.tokenType
            ? { commentsTokenType: longLived.tokenType }
            : {}),
          commentsScopes: scopes,
        };
        let connection: PublicConnection | undefined;
        if (useCase === INSTAGRAM_COMMENTS_USE_CASE) {
          if (!options.connectionsStore.updateCredentials) {
            throw new Error(
              "Instagram Comments requires a connection store that supports capability activation",
            );
          }
          if (hadActiveCommentsGrant && existing) {
            // Reauthorization never deactivates a working comments grant. Keep
            // the prior active token/marker until the idempotent subscription
            // succeeds, then rotate the dedicated token in one patch.
            await subscribeInstagramAccountToComments({
              accessToken: longLived.accessToken,
              instagramUserId,
              apiVersion: options.apiVersion,
              fetchImpl,
              timeoutMs: options.commentsSubscriptionTimeoutMs,
            });
            await options.connectionsStore.updateCredentials(existing.id, {
              ...commonCredentials,
              ...commentsCredentials,
              commentsGrantedViaOAuth: true,
              commentsGrantState: "active",
            });
            connection = (
              await options.connectionsStore.list(context.apiKeyFingerprint)
            ).find((row) => row.id === existing.id);
          } else {
            // First-time grants use a durable two-phase state. The pending row
            // reserves ownership before the provider subscription; webhook
            // delivery sees pending as retryable instead of discarding content.
            if (existing) {
              await options.connectionsStore.updateCredentials(existing.id, {
                ...commonCredentials,
                ...commentsCredentials,
                commentsGrantedViaOAuth: false,
                commentsGrantState: "pending",
              });
              connection = (
                await options.connectionsStore.list(context.apiKeyFingerprint)
              ).find((row) => row.id === existing.id);
              if (!connection) {
                throw new Error(
                  "Instagram pending comments connection could not be reloaded",
                );
              }
            } else {
              connection = await options.connectionsStore.create({
                apiKeyId: context.apiKeyFingerprint,
                provider: INSTAGRAM_COMMENTS_PROVIDER_ID,
                handle: `${username ? `@${username}` : `Instagram account ${instagramUserId}`} · Comments`,
                credentials: {
                  ...commonCredentials,
                  ...commentsCredentials,
                  commentsGrantedViaOAuth: false,
                  commentsGrantState: "pending",
                },
              });
            }
            const pendingConnectionId = connection.id;
            const pending = parseInstagramConnectionCredentials(
              await options.connectionsStore.getCredentials(
                pendingConnectionId,
              ),
            );
            if (!hasPendingInstagramCommentsGrant(pending)) {
              throw new Error(
                "Instagram comments authorization could not persist its pending ownership state",
              );
            }
            await subscribeInstagramAccountToComments({
              accessToken: longLived.accessToken,
              instagramUserId,
              apiVersion: options.apiVersion,
              fetchImpl,
              timeoutMs: options.commentsSubscriptionTimeoutMs,
            });
            await options.connectionsStore.updateCredentials(
              pendingConnectionId,
              {
                commentsGrantedViaOAuth: true,
                commentsGrantState: "active",
              },
            );
          }
          if (!connection) {
            throw new Error("Instagram comments connection was not persisted");
          }
          const activeConnectionId = connection.id;
          const active = parseInstagramConnectionCredentials(
            await options.connectionsStore.getCredentials(activeConnectionId),
          );
          if (!hasActiveInstagramCommentsGrant(active)) {
            throw new Error(
              "Instagram comments subscription succeeded, but active capability state could not be confirmed",
            );
          }
          connection = (
            await options.connectionsStore.list(context.apiKeyFingerprint)
          ).find((row) => row.id === activeConnectionId);
          if (!connection) {
            throw new Error(
              "Instagram authorization was saved but the connection could not be reloaded",
            );
          }
        } else {
          if (existing) {
            if (!options.connectionsStore.updateCredentials) {
              throw new Error(
                "Instagram account is already connected, but this store cannot safely add publishing",
              );
            }
            await options.connectionsStore.updateCredentials(existing.id, {
              ...commonCredentials,
              ...publishingCredentials,
            });
            connection = (
              await options.connectionsStore.list(context.apiKeyFingerprint)
            ).find((row) => row.id === existing.id);
          } else {
            connection = await options.connectionsStore.create({
              apiKeyId: context.apiKeyFingerprint,
              provider: "instagram",
              handle: username ?? `Instagram account ${instagramUserId}`,
              credentials: {
                ...commonCredentials,
                ...publishingCredentials,
              },
            });
          }
          if (!connection) {
            throw new Error(
              "Instagram publishing authorization was saved but the connection could not be reloaded",
            );
          }
          const activePublishing = parseInstagramConnectionCredentials(
            await options.connectionsStore.getCredentials(connection.id),
          );
          if (!hasInstagramPublishingGrant(activePublishing)) {
            throw new Error(
              "Instagram publishing authorization could not persist an active verified grant",
            );
          }
        }

        return {
          ok: true,
          provider: providerId,
          user: {
            id: appScopedUserId,
            userId: appScopedUserId,
            instagramUserId,
            ...(username ? { username } : {}),
            ...(user.name ? { name: user.name } : {}),
            ...(user.accountType ? { accountType: user.accountType } : {}),
          },
          connection,
          token: {
            userId: appScopedUserId,
            instagramUserId,
            expiresIn: longLived.expiresIn,
            tokenType: longLived.tokenType,
          },
        };
      } catch (error) {
        if (
          useCase === INSTAGRAM_COMMENTS_USE_CASE &&
          error instanceof Error &&
          /connections_instagram_comments_key_owner_idx/i.test(error.message)
        ) {
          throw new Error(
            "Instagram Comments for this account is already being connected on this key. Try again in a moment.",
          );
        }
        throw error;
      } finally {
        releaseOAuthLock();
      }
    },
  };
}

export async function subscribeInstagramAccountToComments(input: {
  accessToken: string;
  instagramUserId: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<void> {
  const url = instagramGraphUrl(
    input.apiVersion,
    `/${encodeURIComponent(input.instagramUserId)}/subscribed_apps`,
  );
  url.searchParams.set("subscribed_fields", "comments");
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? 15_000,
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
    throw new Error(
      "Instagram comments webhook subscription outcome is unknown; retry Comments authorization to reconcile it",
    );
  } finally {
    clearTimeout(timeout);
  }
  const payload = await parseInstagramResponse<{
    success?: boolean;
    error?: InstagramTokenResponse["error"];
  }>(response);
  if (!response.ok || payload.success !== true) {
    throw providerResponseError(
      "Instagram comments webhook subscription",
      response.status,
      payload,
    );
  }
}

/** Remove this app's full webhook subscription for one Instagram account. */
export async function unsubscribeInstagramAccountFromWebhooks(input: {
  accessToken: string;
  instagramUserId: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<void> {
  const url = instagramGraphUrl(
    input.apiVersion,
    `/${encodeURIComponent(input.instagramUserId)}/subscribed_apps`,
  );
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? 15_000,
  );
  timeout.unref?.();
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(url.toString(), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${input.accessToken}` },
      signal: controller.signal,
    });
  } catch {
    throw new Error(
      "Instagram webhook unsubscribe outcome is unknown; revoke Social Fanout in Instagram settings",
    );
  } finally {
    clearTimeout(timeout);
  }
  const payload = await parseInstagramResponse<{
    success?: boolean;
    error?: InstagramTokenResponse["error"];
  }>(response);
  if (!response.ok || payload.success !== true) {
    if (
      (response.status === 400 || response.status === 401) &&
      instagramGraphErrorCode(payload) === 190
    ) {
      throw new InstagramAccessTokenInvalidError(response.status);
    }
    throw new Error(
      `Instagram webhook unsubscribe was not confirmed (${response.status})`,
    );
  }
}

export function buildInstagramAuthorizationUrl(input: {
  appId: string;
  redirectUri: string;
  state: string;
  scopes?: readonly string[];
  /** Make Instagram ask which account to sign in with, even with a session. */
  forceReauth?: boolean;
}): string {
  const url = new URL(INSTAGRAM_AUTHORIZATION_URL);
  url.searchParams.set("client_id", input.appId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", normalizeScopes(input.scopes).join(","));
  url.searchParams.set("state", input.state);
  // Keep this on standalone Instagram Login without forcing customers to
  // re-enter credentials when Instagram already has an authenticated session.
  url.searchParams.set("enable_fb_login", "false");
  if (input.forceReauth) url.searchParams.set("force_reauth", "true");
  return url.toString();
}

export async function exchangeInstagramCodeForToken(
  code: string,
  options: {
    appId: string;
    appSecret: string;
    redirectUri: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{
  accessToken: string;
  userId?: string;
  permissions?: string[];
}> {
  const response = await (options.fetchImpl ?? fetch)(
    INSTAGRAM_SHORT_LIVED_TOKEN_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: options.appId,
        client_secret: options.appSecret,
        grant_type: "authorization_code",
        redirect_uri: options.redirectUri,
        code,
      }),
    },
  );
  const rawPayload =
    await parseInstagramResponse<InstagramTokenResponse>(response);
  const payload = firstInstagramData(rawPayload);
  if (!response.ok || !payload.access_token) {
    throw providerResponseError(
      "Instagram short-lived token exchange",
      response.status,
      rawPayload,
    );
  }
  return {
    accessToken: payload.access_token,
    userId: stringValue(payload.user_id),
    permissions: parseInstagramPermissions(payload.permissions),
  };
}

export async function exchangeForLongLivedInstagramToken(
  shortLivedToken: string,
  options: { appSecret: string; fetchImpl?: typeof fetch },
): Promise<{
  accessToken: string;
  expiresIn?: number;
  tokenType?: string;
}> {
  const url = new URL(INSTAGRAM_LONG_LIVED_TOKEN_URL);
  url.searchParams.set("grant_type", "ig_exchange_token");
  url.searchParams.set("client_secret", options.appSecret);
  url.searchParams.set("access_token", shortLivedToken);
  const response = await (options.fetchImpl ?? fetch)(url.toString());
  const payload =
    await parseInstagramResponse<InstagramTokenResponse>(response);
  if (!response.ok || !payload.access_token) {
    throw providerResponseError(
      "Instagram long-lived token exchange",
      response.status,
      payload,
    );
  }
  return {
    accessToken: payload.access_token,
    expiresIn: numberValue(payload.expires_in),
    tokenType: stringValue(payload.token_type),
  };
}

export async function refreshInstagramAccessToken(
  currentAccessToken: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{
  accessToken: string;
  expiresIn?: number;
  tokenType?: string;
}> {
  const url = new URL(INSTAGRAM_REFRESH_TOKEN_URL);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", currentAccessToken);
  const response = await (options.fetchImpl ?? fetch)(url.toString());
  const payload =
    await parseInstagramResponse<InstagramTokenResponse>(response);
  if (!response.ok || !payload.access_token) {
    throw providerResponseError(
      "Instagram long-lived token refresh",
      response.status,
      payload,
    );
  }
  return {
    accessToken: payload.access_token,
    expiresIn: numberValue(payload.expires_in),
    tokenType: stringValue(payload.token_type),
  };
}

export async function resolveInstagramAccessToken(
  credentials: Record<string, unknown>,
  connectionId: string,
  options: InstagramProviderOptions,
): Promise<string | undefined> {
  const current = stringValue(credentials.accessToken);
  if (!current) return undefined;
  // A refreshed token must be persisted or the connection will still die at
  // the original expiry after a restart. Store-less test/dev callers retain
  // the current behavior and let the API surface an expired-token error.
  if (!options.connectionsStore) return current;
  if (
    accessTokenIsFresh(credentials, INSTAGRAM_TOKEN_REFRESH_SKEW_MS)
  ) {
    return current;
  }

  const inFlight = instagramAccessTokenRefreshes.get(connectionId);
  if (inFlight) return inFlight;

  const refresh = refreshAndPersistInstagramAccessToken(
    credentials,
    connectionId,
    { ...options, connectionsStore: options.connectionsStore },
    current,
  );
  instagramAccessTokenRefreshes.set(connectionId, refresh);
  try {
    return await refresh;
  } finally {
    if (instagramAccessTokenRefreshes.get(connectionId) === refresh) {
      instagramAccessTokenRefreshes.delete(connectionId);
    }
  }
}

async function refreshAndPersistInstagramAccessToken(
  credentials: Record<string, unknown>,
  connectionId: string,
  options: InstagramProviderOptions & { connectionsStore: ConnectionsStore },
  current: string,
): Promise<string> {
  try {
    const refreshed = await refreshInstagramAccessToken(current, {
      fetchImpl: options.fetchImpl,
    });
    const refreshedAt = Date.now();
    const patch = {
      ...credentialRefreshPatch(
        {
          access_token: refreshed.accessToken,
          expires_in: refreshed.expiresIn,
          token_type: refreshed.tokenType,
        },
        refreshedAt,
      ),
      publishingGrantedViaOAuth: true,
      publishingGrantState: "active",
    };
    await persistRefreshedCredentials(
      options.connectionsStore,
      connectionId,
      patch,
    );
    const persisted =
      await options.connectionsStore.getCredentials(connectionId);
    const persistedExpiry = numberValue(persisted?.expiresAt);
    if (
      stringValue(persisted?.accessToken) !== refreshed.accessToken ||
      persisted?.publishingGrantedViaOAuth !== true ||
      persisted?.publishingGrantState !== "active" ||
      persistedExpiry === undefined ||
      !Number.isFinite(persistedExpiry) ||
      persistedExpiry <= refreshedAt
    ) {
      throw new Error(
        "Instagram publishing token refresh was not durably persisted",
      );
    }
    return refreshed.accessToken;
  } catch (error) {
    const expiresAt = numberValue(credentials.expiresAt);
    if (expiresAt !== undefined && Date.now() < expiresAt) {
      // Fail-safe: a token inside its valid window can still publish even if
      // the proactive renewal endpoint has a transient failure.
      console.error(
        "[instagram] token refresh failed; using still-valid token",
        error instanceof Error ? error.message : error,
      );
      return current;
    }
    await options.connectionsStore.updateCredentials?.(connectionId, {
      publishingGrantState: "reconnect_required",
    });
    throw new Error(
      "Instagram publishing token expired and could not be refreshed; reconnect Instagram publishing",
      { cause: error },
    );
  }
}

/**
 * Resolve and proactively refresh the dedicated comments token without ever
 * touching the publishing lane's accessToken/expiry fields.
 */
export async function resolveInstagramCommentsAccessToken(
  credentials: Record<string, unknown>,
  connectionId: string,
  options: Pick<InstagramProviderOptions, "connectionsStore" | "fetchImpl"> & {
    now?: () => number;
  },
): Promise<string | undefined> {
  const now = options.now ?? Date.now;
  // Moderation must never fall back to the generic publishing-era token, even
  // on a comments-only row. The dedicated Comments token is the sole source.
  const current = stringValue(credentials.commentsAccessToken);
  if (!current) return undefined;
  if (!options.connectionsStore) return current;

  const expiresAt = numberValue(credentials.commentsExpiresAt);
  if (
    expiresAt !== undefined &&
    now() + INSTAGRAM_TOKEN_REFRESH_SKEW_MS < expiresAt
  ) {
    return current;
  }

  try {
    const refreshed = await refreshInstagramAccessToken(current, {
      fetchImpl: options.fetchImpl,
    });
    const refreshedAt = now();
    const patch: Record<string, unknown> = {
      commentsAccessToken: refreshed.accessToken,
      commentsRefreshedAt: refreshedAt,
    };
    if (refreshed.expiresIn !== undefined) {
      patch.commentsExpiresIn = refreshed.expiresIn;
      patch.commentsExpiresAt = expiresAtFromSeconds(
        refreshed.expiresIn,
        refreshedAt,
      );
    }
    if (refreshed.tokenType) {
      patch.commentsTokenType = refreshed.tokenType;
    }
    if (!options.connectionsStore.updateCredentials) {
      throw new Error(
        "Instagram comments token refreshed but the connection store cannot persist it",
      );
    }
    await options.connectionsStore.updateCredentials(connectionId, patch);
    const persisted = await options.connectionsStore.getCredentials(connectionId);
    if (
      stringValue(persisted?.commentsAccessToken) !== refreshed.accessToken
    ) {
      throw new Error(
        "Instagram comments token refreshed but the dedicated token was not durably persisted",
      );
    }
    return refreshed.accessToken;
  } catch (error) {
    // A proactive refresh can fail transiently. Use the current token only
    // while its provider-issued lifetime is still valid; never send an
    // already-expired token and call the feature healthy.
    if (expiresAt !== undefined && now() < expiresAt) {
      console.error(
        "[instagram] comments token refresh failed; using still-valid token",
        error instanceof Error ? error.message : error,
      );
      return current;
    }
    throw new Error(
      "Instagram comments token expired and could not be refreshed; reconnect Instagram Comments",
      { cause: error },
    );
  }
}

export async function fetchInstagramUserInfo(
  accessToken: string,
  options: { apiVersion?: string; fetchImpl?: typeof fetch } = {},
): Promise<InstagramUserInfo> {
  const url = instagramGraphUrl(options.apiVersion, "/me");
  // These are the least-privilege profile fields documented for Instagram
  // Login. The Graph response may also include `id`; support both shapes.
  url.searchParams.set("fields", "id,user_id,username");
  const response = await (options.fetchImpl ?? fetch)(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  type UserPayload = {
    data?: UserPayload[];
    id?: string | number;
    user_id?: string | number;
    username?: string;
    name?: string;
    account_type?: string;
    error?: InstagramTokenResponse["error"];
  };
  const rawPayload = await parseInstagramResponse<UserPayload>(response);
  const payload = firstInstagramData(rawPayload);
  if (!response.ok) {
    throw providerResponseError(
      "Instagram user lookup",
      response.status,
      rawPayload,
    );
  }
  const userId = stringValue(payload.user_id);
  if (!userId) {
    throw new Error(
      "Instagram user lookup returned no professional account id",
    );
  }
  const id = stringValue(payload.id) ?? userId;
  return {
    id,
    userId,
    username: stringValue(payload.username),
    name: stringValue(payload.name),
    accountType: stringValue(payload.account_type),
  };
}

const INSTAGRAM_ACCOUNT_MEDIA_REQUIRED_FIELDS = [
  "id",
  "media_type",
  "media_url",
  "permalink",
  "thumbnail_url",
  "timestamp",
  "username",
  "children{id,media_type,media_url,thumbnail_url}",
] as const;
const INSTAGRAM_ACCOUNT_MEDIA_OPTIONAL_FIELDS = [
  "caption",
  "alt_text",
] as const;

type InstagramAccountMediaOptionalField =
  (typeof INSTAGRAM_ACCOUNT_MEDIA_OPTIONAL_FIELDS)[number];

type InstagramAccountMediaPayload = {
  data?: InstagramAccountMediaPayload[];
  id?: string | number;
  caption?: string;
  media_type?: string;
  media_url?: string;
  permalink?: string;
  thumbnail_url?: string;
  timestamp?: string;
  username?: string;
  alt_text?: string;
  children?: { data?: InstagramAccountMediaPayload[] };
  error?: InstagramTokenResponse["error"];
};

/**
 * Read a fresh snapshot from an Instagram professional account. CDN asset
 * URLs are returned to the authenticated caller but are never persisted.
 */
export async function fetchInstagramAccountMedia(input: {
  accessToken: string;
  userId: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  limit?: number;
  mediaId?: string;
}): Promise<ProviderAccountMedia[]> {
  const path = input.mediaId
    ? `/${encodeURIComponent(input.mediaId)}`
    : `/${encodeURIComponent(input.userId)}/media`;
  const fetchImpl = input.fetchImpl ?? fetch;
  let optionalFields = [...INSTAGRAM_ACCOUNT_MEDIA_OPTIONAL_FIELDS];
  let result = await requestInstagramAccountMedia(
    path,
    instagramAccountMediaFields(optionalFields),
    input,
    fetchImpl,
  );
  // `caption` and `alt_text` availability differs across Graph account/API
  // lanes. Remove only the explicitly rejected optional field and preserve the
  // rest of the live media snapshot. A second rejection may remove the other
  // optional field, but unrelated provider failures are never retried.
  while (result.response.status === 400) {
    const rejectedField = optionalFields.find((field) =>
      instagramResponseRejectsField(result.payload, field),
    );
    if (!rejectedField) break;
    optionalFields = optionalFields.filter(
      (field) => field !== rejectedField,
    );
    result = await requestInstagramAccountMedia(
      path,
      instagramAccountMediaFields(optionalFields),
      input,
      fetchImpl,
    );
  }
  const { response, payload } = result;
  if (!response.ok) {
    throw providerResponseError(
      input.mediaId ? "Instagram media lookup" : "Instagram account media lookup",
      response.status,
      payload,
    );
  }
  const rows = input.mediaId ? [payload] : (payload.data ?? []);
  return rows.flatMap((row) => {
    const media = normalizeInstagramAccountMedia(row);
    return media ? [media] : [];
  });
}

function instagramAccountMediaFields(
  optionalFields: readonly InstagramAccountMediaOptionalField[],
): string {
  return [...INSTAGRAM_ACCOUNT_MEDIA_REQUIRED_FIELDS, ...optionalFields].join(
    ",",
  );
}

function instagramResponseRejectsField(
  payload: InstagramAccountMediaPayload,
  field: InstagramAccountMediaOptionalField,
): boolean {
  const record = payload as Record<string, unknown>;
  const nested =
    record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : undefined;
  const message =
    stringValue(nested?.message) ??
    stringValue(record.error_message) ??
    stringValue(record.message) ??
    "";
  const normalized = message.toLowerCase();
  const rejection =
    "(?:nonexisting|non-existing|does not exist|unknown|unsupported|invalid)";
  const rejectedField = new RegExp(
    `${rejection}[^\\n]*\\bfield\\b[^\\n]*\\b${field}\\b|` +
      `\\bfield\\b[^\\n]*\\b${field}\\b[^\\n]*${rejection}|` +
      `cannot query[^\\n]*\\b${field}\\b`,
    "i",
  );
  return rejectedField.test(normalized);
}

async function requestInstagramAccountMedia(
  path: string,
  fields: string,
  input: {
    accessToken: string;
    apiVersion?: string;
    limit?: number;
    mediaId?: string;
  },
  fetchImpl: typeof fetch,
): Promise<{
  response: Response;
  payload: InstagramAccountMediaPayload;
}> {
  const url = instagramGraphUrl(input.apiVersion, path);
  url.searchParams.set("fields", fields);
  if (!input.mediaId) {
    url.searchParams.set("limit", String(input.limit ?? 12));
  }
  const response = await fetchImpl(url.toString(), {
    headers: { Authorization: `Bearer ${input.accessToken}` },
  });
  const payload =
    await parseInstagramResponse<InstagramAccountMediaPayload>(response);
  return { response, payload };
}

function normalizeInstagramAccountMedia(
  value: InstagramAccountMediaPayload,
): ProviderAccountMedia | undefined {
  const id = stringValue(value.id);
  const mediaType = instagramAccountMediaType(value.media_type);
  if (!id || !mediaType) return undefined;
  const children = (value.children?.data ?? []).flatMap((child) => {
    const normalized = normalizeInstagramAccountMediaAsset(child);
    return normalized ? [normalized] : [];
  });
  return {
    id,
    mediaType,
    ...(stringValue(value.media_url)
      ? { mediaUrl: stringValue(value.media_url) }
      : {}),
    ...(stringValue(value.thumbnail_url)
      ? { thumbnailUrl: stringValue(value.thumbnail_url) }
      : {}),
    ...(stringValue(value.caption) ? { caption: stringValue(value.caption) } : {}),
    ...(stringValue(value.permalink)
      ? { permalink: stringValue(value.permalink) }
      : {}),
    ...(stringValue(value.timestamp)
      ? { timestamp: stringValue(value.timestamp) }
      : {}),
    ...(stringValue(value.username)
      ? { username: stringValue(value.username) }
      : {}),
    ...(stringValue(value.alt_text)
      ? { altText: stringValue(value.alt_text) }
      : {}),
    ...(children.length > 0 ? { children } : {}),
  };
}

function normalizeInstagramAccountMediaAsset(
  value: InstagramAccountMediaPayload,
): ProviderAccountMediaAsset | undefined {
  const id = stringValue(value.id);
  const mediaType = instagramAccountMediaType(value.media_type);
  if (!id || !mediaType) return undefined;
  return {
    id,
    mediaType,
    ...(stringValue(value.media_url)
      ? { mediaUrl: stringValue(value.media_url) }
      : {}),
    ...(stringValue(value.thumbnail_url)
      ? { thumbnailUrl: stringValue(value.thumbnail_url) }
      : {}),
  };
}

function instagramAccountMediaType(
  value: unknown,
): ProviderAccountMediaType | undefined {
  return value === "IMAGE" || value === "VIDEO" || value === "CAROUSEL_ALBUM"
    ? value
    : undefined;
}

const INSTAGRAM_CAROUSEL_CONCURRENCY = 4;
const INSTAGRAM_CAROUSEL_DEADLINE_MS = 120_000;
const INSTAGRAM_CAROUSEL_REQUEST_TIMEOUT_MS = 10_000;
const INSTAGRAM_CAROUSEL_OUTCOME_UNCONFIRMED =
  "Instagram carousel publication could not be confirmed. Check Posts and the native account before attempting another post.";

type InstagramMediaInput = {
  accessToken: string;
  userId: string;
  apiVersion?: string;
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  imageReadyMaxAttempts?: number;
  imageReadyIntervalMs?: number;
  videoReadyMaxAttempts?: number;
  videoReadyIntervalMs?: number;
};

/**
 * One URL publishes a single image or Reel. Multiple URLs publish one
 * carousel: a child container per item (is_carousel_item), then a CAROUSEL
 * parent carrying the caption, then media_publish on the parent.
 */
async function publishInstagramMedia(
  input: InstagramMediaInput & { mediaUrls: string[]; caption?: string },
): Promise<string> {
  const { mediaUrls, caption, ...base } = input;
  if (mediaUrls.length === 1) {
    const mediaUrl = mediaUrls[0]!;
    const video = isVideoMediaUrl(mediaUrl);
    const body = new URLSearchParams();
    if (video) {
      body.set("media_type", "REELS");
      body.set("video_url", mediaUrl);
      body.set("share_to_feed", "true");
    } else {
      body.set("image_url", mediaUrl);
    }
    if (caption) body.set("caption", caption);
    const containerId = await createInstagramContainer(base, body);
    await waitForInstagramContainer({ ...base, containerId, video });
    return publishInstagramContainer(base, containerId);
  }

  const controller = new AbortController();
  const deadline = AbortSignal.timeout(INSTAGRAM_CAROUSEL_DEADLINE_MS);
  const signal = AbortSignal.any([controller.signal, deadline]);
  const carouselBase: InstagramMediaInput = {
    ...base,
    fetchImpl: (url, init) => {
      signal.throwIfAborted();
      return base.fetchImpl(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(INSTAGRAM_CAROUSEL_REQUEST_TIMEOUT_MS)]),
      });
    },
    sleep: (ms) => {
      signal.throwIfAborted();
      return base.sleep ? base.sleep(ms) : delay(ms, undefined, { signal });
    },
  };

  let publicationStarted = false;
  try {
    // Start each upload before polling. A slow first child must not serialize
    // processing of later children, and completion order must not reorder the post.
    const children = await mapInstagramCarouselItems(mediaUrls, async (mediaUrl) => {
      const video = isVideoMediaUrl(mediaUrl);
      const body = new URLSearchParams();
      body.set("is_carousel_item", "true");
      if (video) {
        body.set("media_type", "VIDEO");
        body.set("video_url", mediaUrl);
      } else {
        body.set("image_url", mediaUrl);
      }
      const containerId = await createInstagramContainer(carouselBase, body, "carousel item");
      return { containerId, video };
    });

    await mapInstagramCarouselItems(children, (child) =>
      waitForInstagramContainer({ ...carouselBase, ...child, carousel: true }),
    );
    const parentBody = new URLSearchParams();
    parentBody.set("media_type", "CAROUSEL");
    parentBody.set("children", children.map(({ containerId }) => containerId).join(","));
    if (caption) parentBody.set("caption", caption);
    const parentId = await createInstagramContainer(carouselBase, parentBody, "carousel");
    await waitForInstagramContainer({
      ...carouselBase,
      containerId: parentId,
      video: children.some(({ video }) => video),
      carousel: true,
    });
    signal.throwIfAborted();
    publicationStarted = true;
    return await publishInstagramContainer(carouselBase, parentId, true);
  } catch (error) {
    if (!publicationStarted && deadline.aborted) {
      throw new Error("Instagram carousel preparation exceeded its processing limit before publication.");
    }
    throw error;
  } finally {
    controller.abort();
  }
}

async function mapInstagramCarouselItems<Item, Result>(
  items: Item[],
  run: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(INSTAGRAM_CAROUSEL_CONCURRENCY, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await run(items[index]!);
    }
  }));
  return results;
}

async function createInstagramContainer(
  input: InstagramMediaInput,
  body: URLSearchParams,
  label?: string,
): Promise<string> {
  const containerUrl = instagramGraphUrl(
    input.apiVersion,
    `/${encodeURIComponent(input.userId)}/media`,
  );
  const response = await input.fetchImpl(containerUrl.toString(), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const container = await parseInstagramResponse<{
    id?: string;
    error?: InstagramTokenResponse["error"];
  }>(response);
  if (!response.ok || !container.id) {
    throw providerResponseError(
      label
        ? `Instagram ${label} container creation`
        : "Instagram media container creation",
      response.status,
      container,
    );
  }
  return container.id;
}

async function publishInstagramContainer(
  input: InstagramMediaInput,
  containerId: string,
  carousel = false,
): Promise<string> {
  const publishUrl = instagramGraphUrl(
    input.apiVersion,
    `/${encodeURIComponent(input.userId)}/media_publish`,
  );
  let publishResponse: Response;
  let published: {
    id?: string;
    error?: InstagramTokenResponse["error"];
  };
  try {
    publishResponse = await input.fetchImpl(publishUrl.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ creation_id: containerId }),
    });
    published = await parseInstagramResponse<typeof published>(publishResponse);
  } catch (error) {
    if (carousel) throw new PublishOutcomeUnknown(INSTAGRAM_CAROUSEL_OUTCOME_UNCONFIRMED);
    throw error;
  }
  if (carousel) {
    if (publishResponse.ok && typeof published?.id === "string" && published.id.trim() && !published.error) {
      return published.id;
    }
    if (publishResponse.ok || published?.id || publishResponse.status === 408 || publishResponse.status >= 500) {
      // Keep the shared retry wrapper from replaying an uncertain mutation.
      throw new PublishOutcomeUnknown(INSTAGRAM_CAROUSEL_OUTCOME_UNCONFIRMED);
    }
    if (publishResponse.status === 429) {
      throw new Error("Instagram rate-limited carousel publication. Check the original job before another attempt.");
    }
  }
  if (!publishResponse.ok || !published?.id) {
    throw providerResponseError(
      "Instagram media publish",
      publishResponse.status,
      published,
    );
  }
  return published.id;
}

const INSTAGRAM_REEL_PATH_PATTERN = /\.(mp4|mov)$/i;
const INSTAGRAM_IMAGE_PATH_PATTERN = /\.jpe?g$/i;

function isInstagramReelMediaUrl(url: string): boolean {
  try {
    return INSTAGRAM_REEL_PATH_PATTERN.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function assertSupportedInstagramMediaUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(
      "Standalone Instagram media requires a valid public HTTPS URL",
    );
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Standalone Instagram media requires a public HTTPS URL");
  }
  if (
    !INSTAGRAM_IMAGE_PATH_PATTERN.test(parsed.pathname) &&
    !INSTAGRAM_REEL_PATH_PATTERN.test(parsed.pathname)
  ) {
    throw new Error(
      "Standalone Instagram accepts public HTTPS .jpg/.jpeg images or .mp4/.mov Reels only",
    );
  }
}

async function waitForInstagramContainer(input: {
  accessToken: string;
  containerId: string;
  video: boolean;
  apiVersion?: string;
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  imageReadyMaxAttempts?: number;
  imageReadyIntervalMs?: number;
  videoReadyMaxAttempts?: number;
  videoReadyIntervalMs?: number;
  carousel?: boolean;
}): Promise<void> {
  const maxAttempts = input.video
    ? (input.videoReadyMaxAttempts ?? (input.carousel ? 10 : 40))
    : (input.imageReadyMaxAttempts ?? (input.carousel ? 8 : 12));
  let intervalMs = input.video
    ? (input.videoReadyIntervalMs ?? 3000)
    : (input.imageReadyIntervalMs ?? 2000);
  const sleep =
    input.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastStatus = "";

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const statusUrl = instagramGraphUrl(
      input.apiVersion,
      `/${encodeURIComponent(input.containerId)}`,
    );
    statusUrl.searchParams.set("fields", "status_code,status");
    const response = await input.fetchImpl(statusUrl.toString(), {
      headers: { Authorization: `Bearer ${input.accessToken}` },
    });
    const payload = await parseInstagramResponse<{
      status_code?: string;
      status?: string;
      error?: InstagramTokenResponse["error"];
    }>(response);
    if (!response.ok) {
      throw providerResponseError(
        "Instagram media container status",
        response.status,
        payload,
      );
    }
    lastStatus = stringValue(payload?.status_code) ?? "";
    if (lastStatus === "FINISHED") return;
    if (lastStatus === "ERROR" || lastStatus === "EXPIRED") {
      throw new Error(
        `Instagram media container ${lastStatus.toLowerCase()} before publish${payload.status ? `: ${payload.status}` : ""}`,
      );
    }
    if (input.carousel && lastStatus !== "IN_PROGRESS") {
      throw new Error("Instagram carousel media container readiness could not be confirmed");
    }
    if (attempt < maxAttempts - 1) {
      await sleep(intervalMs);
      if (input.carousel) intervalMs = Math.min(intervalMs * 2, 15_000);
    }
  }

  throw new Error(
    `Instagram media container not ready after ${maxAttempts} attempts (last status: ${lastStatus || "unknown"})`,
  );
}

function instagramGraphUrl(
  apiVersion: string | undefined,
  pathname: string,
): URL {
  const version = normalizeApiVersion(apiVersion);
  return new URL(`https://graph.instagram.com/${version}${pathname}`);
}

function normalizeApiVersion(value: string | undefined): string {
  const version = value?.trim() || DEFAULT_INSTAGRAM_API_VERSION;
  return version.startsWith("v") ? version : `v${version}`;
}

function normalizeScopes(scopes: readonly string[] | undefined): string[] {
  const values = scopes ?? INSTAGRAM_OAUTH_SCOPES;
  return [...new Set(values.map((scope) => scope.trim()).filter(Boolean))];
}

function instagramOAuthUseCase(
  value: string | undefined,
  capability: "publishing" | "comments",
): "publishing" | "comments" {
  if (capability === "publishing") {
    if (value === undefined || value === "publishing") return "publishing";
    throw new Error(
      "Instagram publishing accepts only the publishing OAuth use case",
    );
  }
  if (value === INSTAGRAM_COMMENTS_USE_CASE) return "comments";
  if (value === undefined) {
    throw new Error(
      "Instagram Comments requires the explicit comments OAuth use case",
    );
  }
  throw new Error(`Unsupported Instagram OAuth use case: ${value}`);
}

function instagramScopesForUseCase(
  useCase: "publishing" | "comments",
  _publishingScopes: readonly string[] | undefined,
): string[] {
  return useCase === "comments"
    ? [...INSTAGRAM_COMMENTS_OAUTH_SCOPES]
    : [...INSTAGRAM_OAUTH_SCOPES];
}

export function parseInstagramConnectionCredentials(
  value: Record<string, unknown> | undefined,
): InstagramConnectionCredentials | undefined {
  if (!value) return undefined;
  const accessToken = stringValue(value.accessToken);
  const appScopedUserId =
    stringValue(value.appScopedUserId) ?? stringValue(value.userId);
  const instagramUserId = resolveInstagramUserId(value);
  if (!accessToken || !appScopedUserId || !instagramUserId) return undefined;
  const useCase =
    value.useCase === "comments" || value.useCase === "publishing"
      ? value.useCase
      : undefined;
  return {
    accessToken,
    userId: appScopedUserId,
    appScopedUserId,
    instagramUserId,
    username: stringValue(value.username),
    expiresIn: numberValue(value.expiresIn),
    expiresAt: numberValue(value.expiresAt),
    tokenType: stringValue(value.tokenType),
    scopes: parseInstagramPermissions(value.scopes),
    useCase,
    publishingGrantedViaOAuth:
      value.publishingGrantedViaOAuth === true
        ? true
        : value.publishingGrantedViaOAuth === false
          ? false
          : undefined,
    publishingGrantState:
      value.publishingGrantState === "active" ||
      value.publishingGrantState === "reconnect_required"
        ? value.publishingGrantState
        : undefined,
    commentsAccessToken: stringValue(value.commentsAccessToken),
    commentsExpiresIn: numberValue(value.commentsExpiresIn),
    commentsExpiresAt: numberValue(value.commentsExpiresAt),
    commentsTokenType: stringValue(value.commentsTokenType),
    commentsScopes: parseInstagramPermissions(value.commentsScopes),
    commentsGrantedViaOAuth: value.commentsGrantedViaOAuth === true,
    commentsGrantState:
      value.commentsGrantState === "pending" ||
      value.commentsGrantState === "active" ||
      value.commentsGrantState === "reconnect_required"
        ? value.commentsGrantState
        : undefined,
  };
}

async function findInstagramAccountConnection(
  connectionsStore: ConnectionsStore,
  provider: "instagram" | typeof INSTAGRAM_COMMENTS_PROVIDER_ID,
  apiKeyFingerprint: string,
  instagramUserId: string,
): Promise<{ id: string } | undefined> {
  if (!connectionsStore.listByProvider) return undefined;
  const rows = await connectionsStore.listByProvider(provider);
  return rows.find((row) => {
    if (row.apiKeyId !== apiKeyFingerprint) return false;
    return (
      parseInstagramConnectionCredentials(row.credentials)?.instagramUserId ===
      instagramUserId
    );
  });
}

function resolveInstagramUserId(
  credentials: Record<string, unknown>,
): string | undefined {
  return (
    stringValue(credentials.instagramUserId) ??
    stringValue(credentials.instagram_user_id) ??
    stringValue(credentials.igAccountId) ??
    stringValue(credentials.ig_account_id) ??
    stringValue(credentials.accountId) ??
    stringValue(credentials.account_id) ??
    // Compatibility for standalone connections created before the split
    // stored the professional account id in userId.
    stringValue(credentials.userId)
  );
}

function firstInstagramData<T extends { data?: T[] }>(payload: T): T {
  const first = payload.data?.[0];
  return first ?? payload;
}

function parseInstagramPermissions(value: unknown): string[] | undefined {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  const permissions = [
    ...new Set(
      raw
        .filter(
          (permission): permission is string => typeof permission === "string",
        )
        .map((permission) => permission.trim())
        .filter(Boolean),
    ),
  ];
  return permissions.length > 0 ? permissions : undefined;
}

async function parseInstagramResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return { error_message: text } as T;
  }
}

function providerResponseError(
  context: string,
  status: number,
  payload: unknown,
): Error {
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const nested =
    record.error &&
    typeof record.error === "object" &&
    !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : {};
  const message =
    stringValue(nested.message) ??
    stringValue(record.error_message) ??
    stringValue(record.message);
  const error = new Error(
    `${context} failed (${status})${message ? `: ${message}` : ""}`,
  ) as Error & { status?: number; body?: unknown };
  error.status = status;
  error.body = payload;
  return error;
}

function instagramGraphErrorCode(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const error = (payload as Record<string, unknown>).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) {
    return undefined;
  }
  const code = (error as Record<string, unknown>).code;
  if (typeof code === "number" && Number.isFinite(code)) return code;
  if (typeof code === "string" && /^\d+$/.test(code.trim())) {
    return Number(code.trim());
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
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
