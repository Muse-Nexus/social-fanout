import { PublishOutcomeUnknown } from "../lib/publish-outcome-unknown.js";
import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { pinterestVideoExtension, uploadPinterestVideo } from "./pinterest-video.js";
import { isVideoMediaUrl } from "../lib/media-url.js";
import { randomBytes } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type {
  OAuthProvider,
  OAuthCallbackContext,
  OAuthCallbackResult,
  OAuthStartContext,
  OAuthStartResult,
  PinterestPinVerificationReceipt,
  PinterestPinVerificationRequest,
  ProviderDescriptor,
  ProviderPublishingTarget,
} from "./types.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import {
  persistRefreshedCredentials,
  type LoginRefresher,
  withRefreshTimeout,
} from "./credential-refresh.js";

export type PinterestProviderOptions = {
  appId?: string;
  appSecret?: string;
  redirectUri?: string;
  apiBaseUrl?: string;
  /** Provider-confirmed Sandbox Board IDs that Pinterest may leak into production listings. */
  sandboxBoardIds?: Iterable<string>;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  waitForVideo?: (ms: number) => Promise<unknown>;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
};

type PinterestTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
  message?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "pinterest",
  name: "Pinterest",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.pinterest,
    strictPublish: { version: "strict-v1", minMedia: 1, maxMedia: 1, receipt: "provider_reported" },
    platforms: ["pinterest"],
    supportsPublishText: true,
    supportsMedia: true,
    supportsSchedule: false,
  },
};

const DEFAULT_PINTEREST_API_BASE_URL = "https://api.pinterest.com";
const PINTEREST_REFRESH_INTERVAL_MS = 25 * 24 * 60 * 60_000;

export function createPinterestProvider(
  options: PinterestProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBaseUrl = normalizeApiBaseUrl(
    options.apiBaseUrl ?? process.env.PINTEREST_API_BASE_URL,
  );
  const configured = Boolean(
    options.appId && options.appSecret && options.redirectUri,
  );
  const sandboxBoardIds =
    apiBaseUrl === DEFAULT_PINTEREST_API_BASE_URL
      ? normalizePinterestBoardIds(options.sandboxBoardIds)
      : new Set<string>();

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async listPublishingTargets(
      connectionId: string,
    ): Promise<ProviderPublishingTarget[]> {
      if (!options.resolveCredentials) {
        throw new Error(
          "Pinterest provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(connectionId);
      if (!credentials) {
        throw new Error(
          `Pinterest credentials not found for connection ${connectionId}`,
        );
      }
      const accessToken = await resolveAccessToken({
        connectionId,
        credentials,
        options,
        apiBaseUrl,
        fetchImpl,
      });
      if (!accessToken) {
        throw new Error(
          "Pinterest credentials missing accessToken; re-run the OAuth flow",
        );
      }
      return fetchPinterestBoards(
        accessToken,
        apiBaseUrl,
        fetchImpl,
        sandboxBoardIds,
      );
    },

    async verifyPinterestPin(
      request: PinterestPinVerificationRequest,
    ): Promise<PinterestPinVerificationReceipt> {
      if (apiBaseUrl !== DEFAULT_PINTEREST_API_BASE_URL) {
        throw new Error(
          "Pinterest production verification refuses a non-production API host.",
        );
      }
      if (!/^\d+$/.test(request.pinId)) {
        throw new Error("Invalid Pinterest Pin id.");
      }
      if (!/^\d+$/.test(request.expectedBoardId)) {
        throw new Error("Invalid Pinterest Board id.");
      }
      for (const [label, value] of [
        ["owner username", request.expectedOwnerUsername],
        ["title", request.expectedTitle],
        ["description", request.expectedDescription],
      ] as const) {
        if (!value.trim()) {
          throw new Error(`Expected Pinterest ${label} is required.`);
        }
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Pinterest provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(request.connectionId);
      const accessToken = stringValue(credentials?.accessToken);
      if (!accessToken) {
        throw new Error(
          "Pinterest connection credentials are missing; complete a fresh production OAuth reconnect.",
        );
      }

      // Deliberately one GET and no retry: this verifies an already returned
      // Pin id and cannot create or duplicate provider content.
      const response = await fetchImpl(
        pinterestApiUrl(apiBaseUrl, `/v5/pins/${request.pinId}`),
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        id?: unknown;
        board_id?: unknown;
        board_owner?: { username?: unknown };
        is_owner?: unknown;
        title?: unknown;
        description?: unknown;
        link?: unknown;
        media?: { media_type?: unknown };
      };
      if (!response.ok) {
        throw new Error(`Pinterest Pin read-back failed: ${response.status}`);
      }

      const id = nullableString(payload.id);
      const boardId = nullableString(payload.board_id);
      const ownerUsername = nullableString(payload.board_owner?.username);
      const isOwner =
        typeof payload.is_owner === "boolean" ? payload.is_owner : null;
      const title = nullableString(payload.title);
      const description = nullableString(payload.description);
      const link = nullableString(payload.link);
      const mediaType = nullableString(payload.media?.media_type);
      const matches = {
        id: id === request.pinId,
        boardId: boardId === request.expectedBoardId,
        ownerUsername:
          ownerUsername?.toLowerCase() ===
          request.expectedOwnerUsername.toLowerCase(),
        isOwner: isOwner === true,
        title: title === request.expectedTitle,
        description: description === request.expectedDescription,
        imageMedia: mediaType?.toLowerCase() === "image",
      };

      return {
        ok: Object.values(matches).every(Boolean),
        provider: "pinterest",
        requestCount: 1,
        proofScope: "metadata_only",
        requiresNativeImageVerification: true,
        pin: {
          id,
          boardId,
          boardOwnerUsername: ownerUsername,
          isOwner,
          title,
          description,
          link,
          mediaType,
          nativeUrl: `https://www.pinterest.com/pin/${request.pinId}/`,
        },
        matches,
      };
    },

    async publishStrictPost(request, credentials) {
      if (request.mediaUrls?.some(isVideoMediaUrl)) throw new Error("Reviewed Pinterest publishing requires an image");
      if (apiBaseUrl !== DEFAULT_PINTEREST_API_BASE_URL) throw new Error("Reviewed Pinterest publishing requires production API");
      return createPinterestProvider({ ...options, connectionsStore: undefined,
        appId: undefined, appSecret: undefined,
        resolveCredentials: async (id) => id === request.connectionId ? structuredClone(credentials) : undefined,
      }).publishPost(request);
    },

    async listStrictPublishTargets(credentials, connectionId) {
      if (apiBaseUrl !== DEFAULT_PINTEREST_API_BASE_URL) throw new Error("Reviewed Pinterest targets require production API");
      const frozen = createPinterestProvider({ ...options, connectionsStore: undefined, appId: undefined, appSecret: undefined,
        resolveCredentials: async (id) => id === connectionId ? structuredClone(credentials) : undefined });
      const targets = await frozen.listPublishingTargets!(connectionId);
      return targets.map((t) => ({ platform: "pinterest" as const, kind: "board" as const, id: t.id, pageId: t.id, label: t.name }));
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "pinterest") {
        throw new Error(
          `Pinterest provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (request.mediaUrls && request.mediaUrls.length > 1) {
        throw new Error(
          `Pinterest publish supports at most 1 media URL`,
        );
      }
      if (!request.connectionId) {
        throw new Error("Pinterest publish requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Pinterest provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `Pinterest credentials not found for connection ${request.connectionId}`,
        );
      }
      const accessToken = await resolveAccessToken({
        connectionId: request.connectionId,
        credentials,
        options,
        apiBaseUrl,
        fetchImpl,
      });
      if (!accessToken) {
        throw new Error(
          "Pinterest credentials missing accessToken; re-run the OAuth flow",
        );
      }
      const imageUrl = request.mediaUrls?.[0];
      if (!imageUrl) {
        throw new Error(
          "Pinterest publish requires at least one image or video URL in mediaUrls[]",
        );
      }
      const boardId = resolveBoardId(request);
      if (!boardId) {
        throw new Error(
          "Pinterest publish requires an explicit numeric Board id in pageId. List /v1/connections/:id/targets and let the user choose a Board first.",
        );
      }
      if (sandboxBoardIds.has(boardId)) {
        throw new Error(
          "Pinterest publish blocked: the selected Board is a Sandbox Board exposed by Pinterest's production listing. Refresh targets and choose a production Board.",
        );
      }

      const videoExtension = pinterestVideoExtension(imageUrl);
      if (!videoExtension && isVideoMediaUrl(imageUrl.split(/[?#]/u, 1)[0] ?? "")) {
        throw new Error("Pinterest video Pins require an MP4, M4V, or MOV URL");
      }
      const videoId = videoExtension ? await uploadPinterestVideo({
        mediaUrl: imageUrl,
        extension: videoExtension,
        mediaEndpoint: new URL(pinterestApiUrl(apiBaseUrl, "/v5/media")),
        accessToken,
        fetchImpl,
        downloadFetch: options.fetchImpl,
        wait: options.waitForVideo,
      }) : undefined;
      const link = stringValue(request.link);
      const body = {
        board_id: boardId,
        title:
          stringValue(request.subject)?.slice(0, 100) ??
          stringValue(request.text)?.slice(0, 100),
        description: stringValue(request.text),
        ...(link ? { link } : {}),
        media_source: videoId
          ? { source_type: "video_id", media_id: videoId, cover_image_key_frame_time: 0 }
          : { source_type: "image_url", url: imageUrl },
      };

      const response = await fetchImpl(
        pinterestApiUrl(apiBaseUrl, "/v5/pins"),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          ...(videoId ? { redirect: "error" as const, signal: AbortSignal.timeout(20_000) } : {}),
        },
      ).catch((error: unknown) => {
        if (videoId) throw new PublishOutcomeUnknown("Pinterest video Pin publication could not be confirmed. Check the selected Board before trying again.");
        throw error;
      });
      const payload = ((await response.json().catch(() => ({}))) ?? {}) as {
        id?: unknown;
        message?: unknown;
        code?: unknown;
      };
      const providerPostId = stringValue(payload.id);
      if (videoId && (!providerPostId && response.ok || !response.ok && (providerPostId || response.status === 408 || response.status >= 500))) {
        throw new PublishOutcomeUnknown("Pinterest video Pin publication could not be confirmed. Check the selected Board before trying again.");
      }
      if (!response.ok || !providerPostId) {
        throw new Error(
          `Pinterest pin creation failed: ${response.status}${pinterestFailureReceipt(response, payload)}`,
        );
      }

      return {
        ok: true,
        provider: "pinterest",
        providerPostId,
        status: "published",
      };
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.appId || !options.redirectUri) {
        throw new Error(
          "PINTEREST_APP_ID and PINTEREST_REDIRECT_URI are required to start Pinterest OAuth",
        );
      }

      const state = Buffer.from(
        JSON.stringify({
          apiKeyFingerprint: context.apiKeyFingerprint,
          nonce: randomBytes(16).toString("hex"),
          returnTo: context.returnTo,
        }),
        "utf8",
      ).toString("base64url");
      const url = new URL("https://www.pinterest.com/oauth/");
      url.searchParams.set("client_id", options.appId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("response_type", "code");
      // Pinterest's current Create Pin contract requires boards:write even
      // when the product selects an existing Board and never calls a Board
      // mutation endpoint.
      url.searchParams.set(
        "scope",
        "boards:read,boards:write,pins:read,pins:write",
      );
      url.searchParams.set("state", state);
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.appId || !options.appSecret || !options.redirectUri) {
        throw new Error("Pinterest OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("Pinterest OAuth requires a connections store");
      }

      if (context.replaceConnectionId) {
        if (!options.connectionsStore.replaceCredentialsForOAuth) {
          throw new Error("Pinterest reconnect is not configured.");
        }
        const existing = (
          await options.connectionsStore.list(context.apiKeyFingerprint)
        ).find(
          (candidate) =>
            candidate.id === context.replaceConnectionId &&
            candidate.provider === "pinterest",
        );
        if (!existing) {
          throw new Error("Pinterest reconnect target was not found.");
        }
      }

      const token = await exchangeToken({
        code: context.code,
        appId: options.appId,
        appSecret: options.appSecret,
        redirectUri: options.redirectUri,
        apiBaseUrl,
        fetchImpl,
      });
      const credentials = {
        accessToken: token.access_token,
        ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
        // Pinterest documents a 30-day access-token lifetime. Keep only our
        // local issue/refresh timestamp and refresh conservatively at day 25;
        // do not persist the provider's token-response metadata.
        refreshedAt: Date.now(),
      };
      const connection = context.replaceConnectionId
        ? await options.connectionsStore.replaceCredentialsForOAuth!(
            context.replaceConnectionId,
            context.apiKeyFingerprint,
            "pinterest",
            credentials,
          )
        : await options.connectionsStore.create({
            apiKeyId: context.apiKeyFingerprint,
            provider: "pinterest",
            // Keep Pinterest profile data out of persistent storage while
            // allowing multiple accounts. This suffix is our OAuth nonce,
            // not Pinterest account data.
            handle: pinterestConnectionHandle(context.state),
            credentials,
          });
      if (!connection) {
        // The atomic replacement rechecks ownership after token exchange.
        // A deleted, revoked, or rehomed target must not become a new row.
        throw new Error("Pinterest reconnect target changed; start again.");
      }

      return {
        ok: true,
        provider: "pinterest",
        connection,
      };
    },
  };
}

async function exchangeToken(options: {
  code: string;
  appId: string;
  appSecret: string;
  redirectUri: string;
  apiBaseUrl: string;
  fetchImpl: typeof fetch;
}): Promise<
  Required<Pick<PinterestTokenResponse, "access_token">> &
    PinterestTokenResponse
> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    redirect_uri: options.redirectUri,
    continuous_refresh: "true",
  });
  const response = await options.fetchImpl(
    pinterestApiUrl(options.apiBaseUrl, "/v5/oauth/token"),
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${options.appId}:${options.appSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as PinterestTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(`Pinterest token exchange failed: ${response.status}`);
  }
  return payload as Required<Pick<PinterestTokenResponse, "access_token">> &
    PinterestTokenResponse;
}

async function resolveAccessToken(input: {
  connectionId?: string;
  credentials: Record<string, unknown>;
  options: PinterestProviderOptions;
  apiBaseUrl: string;
  fetchImpl: typeof fetch;
}): Promise<string | undefined> {
  if (pinterestAccessTokenIsFresh(input.credentials)) {
    return stringValue(input.credentials.accessToken);
  }
  const refreshToken = stringValue(input.credentials.refreshToken);
  if (refreshToken && input.options.appId && input.options.appSecret) {
    const refreshed = await refreshPinterestToken({
      appId: input.options.appId,
      appSecret: input.options.appSecret,
      refreshToken,
      apiBaseUrl: input.apiBaseUrl,
      fetchImpl: input.fetchImpl,
    });
    if (refreshed.access_token) {
      await persistRefreshedCredentials(
        input.options.connectionsStore,
        input.connectionId,
        pinterestRefreshPatch(refreshed, Date.now()),
      );
      return refreshed.access_token;
    }
  }
  return stringValue(input.credentials.accessToken);
}

/** Pinterest judges freshness by `refreshedAt`, so that is what it stores. */
function pinterestRefreshPatch(
  refreshed: PinterestTokenResponse,
  now: number,
): Record<string, unknown> {
  return {
    accessToken: refreshed.access_token,
    ...(refreshed.refresh_token ? { refreshToken: refreshed.refresh_token } : {}),
    refreshedAt: now,
  };
}

/** Background keepalive for Pinterest logins; see {@link LoginRefresher}. */
export function createPinterestLoginRefresher(
  options: Pick<
    PinterestProviderOptions,
    "appId" | "appSecret" | "apiBaseUrl" | "fetchImpl"
  >,
): LoginRefresher | undefined {
  const { appId, appSecret } = options;
  if (!appId || !appSecret) return undefined;
  const apiBaseUrl = normalizeApiBaseUrl(
    options.apiBaseUrl ?? process.env.PINTEREST_API_BASE_URL,
  );
  return async (refreshToken, now) =>
    pinterestRefreshPatch(
      await refreshPinterestToken({
        appId,
        appSecret,
        refreshToken,
        apiBaseUrl,
        fetchImpl: withRefreshTimeout(options.fetchImpl ?? fetch),
      }),
      now,
    );
}

function pinterestAccessTokenIsFresh(
  credentials: Record<string, unknown>,
  now: number = Date.now(),
): boolean {
  if (!stringValue(credentials.accessToken)) return false;
  const refreshedAt = credentials.refreshedAt;
  return (
    typeof refreshedAt === "number" &&
    Number.isFinite(refreshedAt) &&
    now - refreshedAt < PINTEREST_REFRESH_INTERVAL_MS
  );
}

async function refreshPinterestToken(options: {
  appId: string;
  appSecret: string;
  refreshToken: string;
  apiBaseUrl: string;
  fetchImpl: typeof fetch;
}): Promise<PinterestTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
  });
  const response = await options.fetchImpl(
    pinterestApiUrl(options.apiBaseUrl, "/v5/oauth/token"),
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${options.appId}:${options.appSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as PinterestTokenResponse;
  if (!response.ok || !payload.access_token) {
    const detail = payload.message ?? payload.error_description ?? payload.error;
    throw new Error(
      `Pinterest token refresh failed: ${response.status}${detail ? ` (${detail})` : ""}`,
    );
  }
  return payload;
}

async function fetchPinterestBoards(
  accessToken: string,
  apiBaseUrl: string,
  fetchImpl: typeof fetch,
  excludedBoardIds: ReadonlySet<string> = new Set(),
  maxPages = 10,
): Promise<ProviderPublishingTarget[]> {
  const boards: ProviderPublishingTarget[] = [];
  const seenBookmarks = new Set<string>();
  let bookmark: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const path = new URL("/v5/boards", `${apiBaseUrl}/`);
    path.searchParams.set("page_size", "25");
    if (bookmark) path.searchParams.set("bookmark", bookmark);
    const response = await fetchImpl(path.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const payload = (await response.json().catch(() => ({}))) as {
      items?: Array<{
        id?: unknown;
        name?: unknown;
        privacy?: unknown;
        owner?: { username?: unknown };
      }>;
      bookmark?: unknown;
      message?: string;
    };
    if (!response.ok) {
      throw new Error(`Pinterest board lookup failed: ${response.status}`);
    }
    for (const board of payload.items ?? []) {
      const id = stringValue(board.id);
      const privacy = stringValue(board.privacy)?.toUpperCase();
      // The current grant intentionally omits boards:read_secret and
      // pins:write_secret. Keep the publish selector aligned with those scopes
      // and never offer a destination whose public visibility is ambiguous.
      if (!id || privacy !== "PUBLIC" || excludedBoardIds.has(id)) continue;
      const ownerUsername = stringValue(board.owner?.username);
      boards.push({
        id,
        name: stringValue(board.name) ?? `Board ${id}`,
        ...(ownerUsername ? { ownerUsername } : {}),
      });
    }
    const nextBookmark = stringValue(payload.bookmark);
    if (!nextBookmark || seenBookmarks.has(nextBookmark)) break;
    seenBookmarks.add(nextBookmark);
    bookmark = nextBookmark;
  }
  return boards;
}

function normalizePinterestBoardIds(
  values: Iterable<string> | undefined,
): Set<string> {
  const ids = new Set<string>();
  for (const value of values ?? []) {
    const id = value.trim();
    if (!/^\d+$/.test(id)) {
      throw new Error("Pinterest Sandbox Board IDs must be numeric");
    }
    ids.add(id);
  }
  return ids;
}

function pinterestConnectionHandle(state: string): string {
  let suffix: string | undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(state.split(".")[0] ?? "", "base64url").toString("utf8"),
    ) as { nonce?: unknown };
    const nonce = stringValue(payload.nonce);
    if (nonce && /^[a-z0-9_-]+$/i.test(nonce)) suffix = nonce.slice(0, 12);
  } catch {
    // Direct provider tests and legacy callbacks may not carry outer state.
  }
  return `Pinterest account ${suffix ?? randomBytes(6).toString("hex")}`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nullableString(value: unknown): string | null {
  return stringValue(value) ?? null;
}

function normalizeApiBaseUrl(value: string | undefined): string {
  const trimmed = value?.trim();
  return (
    trimmed && trimmed.length > 0 ? trimmed : DEFAULT_PINTEREST_API_BASE_URL
  ).replace(/\/+$/, "");
}

function pinterestApiUrl(apiBaseUrl: string, path: string): string {
  return `${apiBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

function pinterestFailureReceipt(
  response: Response,
  payload: { code?: unknown; message?: unknown },
): string {
  const code = safePinterestErrorCode(payload.code);
  const category = pinterestFailureCategory(payload.message);
  const requestId = safePinterestRequestId(
    response.headers.get("x-pinterest-rid") ??
      response.headers.get("x-request-id"),
  );
  const fields = [
    code === undefined ? undefined : `code=${code}`,
    `category=${category}`,
    requestId ? `request=${requestId}` : undefined,
  ].filter((value): value is string => Boolean(value));
  return ` [${fields.join(" ")}]`;
}

function safePinterestErrorCode(value: unknown): number | undefined {
  return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= 999_999
    ? value
    : undefined;
}

function safePinterestRequestId(value: string | null): string | undefined {
  return value && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
    ? value
    : undefined;
}

function pinterestFailureCategory(value: unknown): string {
  if (typeof value !== "string") return "invalid_pin_parameters";
  if (/\b(board|section)\b/i.test(value)) return "invalid_board_target";
  if (/\b(image|media|file|uri|url)\b/i.test(value)) {
    return "invalid_media_source";
  }
  if (/\btitle\b/i.test(value)) return "invalid_title";
  if (/\b(description|note)\b/i.test(value)) {
    return "invalid_description";
  }
  if (/\b(permissions?|scopes?|authori[sz](?:ation|ed|e)?|unauthori[sz]ed|access)\b/i.test(value)) {
    return "permission_rejected";
  }
  if (/\b(rate|limit|throttl)\b/i.test(value)) return "rate_limited";
  if (/\b(spam|policy|prohibit|blocked)\b/i.test(value)) {
    return "policy_rejected";
  }
  return "invalid_pin_parameters";
}

function resolveBoardId(request: PublishRequest): string | undefined {
  // Pinterest board ids are numeric (^\d+$). The dashboard sometimes passes the
  // connection UUID as accountId, which is NOT a board id. Require pageId so
  // every Pin has an explicit, live user selection and no stored/default Board
  // identifier can become an accidental target.
  const candidate = stringValue(request.pageId);
  if (candidate && candidate !== "default" && /^\d+$/.test(candidate)) {
    return candidate;
  }
  return undefined;
}
