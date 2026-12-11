import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type { Provider, ProviderDescriptor } from "./types.js";
import {
  createMetaPublishAdapter,
  resolveTargetPage,
  type MetaConnectionCredentials,
  type MetaConnectionPage,
  type MetaPublishAdapter,
} from "./meta-live.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import { persistRefreshedCredentials } from "./credential-refresh.js";
import { expiryMs } from "../lib/connection-lifecycle.js";
import { validateFacebookPagePhotos } from "./facebook-page-photos.js";

export type MetaProviderOptions = {
  appId?: string;
  appSecret?: string;
  redirectUri?: string;
  graphApiVersion?: string;
  fetchImpl?: typeof fetch;
  /** Resolves per-connection credentials at publish time. */
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<MetaConnectionCredentials | undefined>;
  /**
   * Connections store, used to persist the refreshed long-lived user token and
   * re-fetched per-Page tokens on the publish path. When omitted, auto-refresh
   * is skipped entirely (nothing to persist to) — behaviour is then identical to
   * before this shipped, which keeps unit tests that don't wire a store green.
   */
  connectionsStore?: ConnectionsStore;
  /** Injected publish client (real Graph API client or a mock in tests). */
  publishAdapter?: MetaPublishAdapter;
};

export type MetaOAuthState = {
  apiKeyId: string;
  nonce: string;
  returnTo?: string;
};

export type MetaOAuthUseCase = "publishing" | "engagement";

export const META_PUBLISHING_OAUTH_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  // Covers Page publishing generally, including POST /{page-id}/videos (Page
  // video). "publish_video" is a retired user-node permission — the Facebook
  // Login dialog rejects it outright as an invalid scope (breaking the ENTIRE
  // OAuth request, not just video), so it must never be requested here.
  "pages_manage_posts",
] as const;

export const META_ENGAGEMENT_OAUTH_SCOPES = [
  ...META_PUBLISHING_OAUTH_SCOPES,
  // Engagement inbox (slice 1). pages_read_user_content covers visitor-created
  // Page content; pages_manage_metadata is required to call POST
  // /{page-id}/subscribed_apps (Page webhook subscription) — without it comment
  // events never arrive. pages_manage_engagement is required to reply to a
  // Facebook Page comment. Instagram comments are deliberately isolated in
  // the standalone Instagram Login provider and no Instagram permission is
  // ever requested through Facebook Login.
  // These permissions were verified
  // against Meta's current permissions reference (2026-07-07) — see the
  // publish_video incident (hotfix #136) for why that verification matters:
  // one invalid scope here rejects the ENTIRE OAuth authorization, not just
  // the feature it's meant to gate.
  "pages_read_user_content",
  "pages_manage_metadata",
  "pages_manage_engagement",
] as const;

// The normal Meta connection flow is intentionally publishing-only. Broader
// engagement permissions are progressive: request them only from an explicit
// engagement flow that can demonstrate and explain the extra access.
export const META_OAUTH_SCOPES = META_PUBLISHING_OAUTH_SCOPES;

export function metaOAuthScopesForUseCase(
  useCase: MetaOAuthUseCase = "publishing",
): readonly string[] {
  return useCase === "engagement"
    ? META_ENGAGEMENT_OAUTH_SCOPES
    : META_PUBLISHING_OAUTH_SCOPES;
}

// Threads is intentionally NOT here: it has its own dedicated provider
// (createThreadsProvider). If Meta advertised "threads", the registry's
// resolve() — which picks the first configured native provider for a platform,
// and Meta registers before Threads — would route every Threads publish into
// Meta's publishPost, which throws. So Threads stayed broken whenever the
// request didn't explicitly pin provider:"threads". Meta still advertises the
// legacy Instagram surface so already-stored Page-linked connections remain
// publishable; new Instagram connections are created only by the standalone
// Instagram provider.
const META_PLATFORMS = ["facebook", "instagram"] as const;

// Moved to the shared lib so Twitter/LinkedIn route media the same way;
// re-exported here to keep the original import path working.
import { isVideoMediaUrl } from "../lib/media-url.js";
export { isVideoMediaUrl };

const DEFAULT_GRAPH_API_VERSION = "v21.0";
const DEFAULT_LONG_LIVED_TOKEN_TTL_SECONDS = 5184000; // 60 days

export function createMetaProvider(
  options: MetaProviderOptions = {},
): Provider {
  const configured = Boolean(
    options.appId && options.appSecret && options.redirectUri,
  );

  const descriptor: ProviderDescriptor = {
    id: "meta",
    name: "Facebook Pages",
    kind: "native",
    capabilities: {
      publishing: PUBLISHING_CONTRACTS.meta,
      strictPublish: { version: "strict-v1", minMedia: 0, maxMedia: 1, receipt: "provider_reported" },
      platforms: [...META_PLATFORMS],
      supportsPublishText: true,
      supportsMedia: true,
      supportsSchedule: false,
    },
    configured,
  };

  return {
    descriptor,

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async listStrictPublishTargets(credentials) {
      const parsed = parseMetaConnectionCredentials(credentials);
      return (parsed?.pages ?? []).filter((p) => /^\d+$/.test(p.id)).map((p) =>
        ({ platform: "facebook" as const, kind: "page" as const, id: p.id, pageId: p.id, label: p.name }));
    },
    async publishStrictPost(request, credentials) {
      const parsed = parseMetaConnectionCredentials(credentials);
      if (request.platform !== "facebook" || !request.pageId || !parsed?.pages.some((p) => p.id === request.pageId)) throw new Error("Review an explicit Facebook Page");
      if ((request.mediaUrls?.length ?? 0) > 1) throw new Error("Reviewed Facebook Page publishing accepts at most one media URL");
      return createMetaProvider({ ...options, connectionsStore: undefined,
        resolveCredentials: async (id) => id === request.connectionId ? structuredClone(parsed) : undefined,
      }).publishPost(request);
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "facebook" && request.platform !== "instagram") {
        throw new Error(
          `Meta native publish handles only "facebook" and "instagram" (got "${request.platform}"). ` +
            "Threads is served by its own provider — publish with provider \"threads\".",
        );
      }
      const mediaUrls = request.mediaUrls ?? [];
      const multiPhoto = mediaUrls.length > 1;
      if (multiPhoto) {
        if (request.platform === "instagram") {
          throw new Error("Meta publish supports at most 1 media URL");
        }
        validateFacebookPagePhotos(mediaUrls);
      }
      if (!request.connectionId) {
        throw new Error(
          `Meta ${request.platform} publish requires a connectionId`,
        );
      }
      if (!options.resolveCredentials) {
        throw new Error("Meta provider has no credential resolver configured");
      }

      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `Meta credentials not found for connection ${request.connectionId}`,
        );
      }

      // Auto-refresh the long-lived user token + re-fetch the per-Page tokens
      // when within the refresh window of the ~60-day expiry, then publish with
      // the fresh credentials. Fail-safe: any failure returns the existing
      // credentials unchanged, so a refresh problem can never break a publish
      // that still has a working token (i.e. no worse than before this shipped).
      const liveCredentials = await refreshMetaCredentialsIfStale(
        credentials,
        request.connectionId,
        options,
      );

      const publisher =
        options.publishAdapter ??
        createMetaPublishAdapter({
          graphApiVersion: options.graphApiVersion,
          fetchImpl: options.fetchImpl,
        });

      // ── Instagram publish ──────────────────────────────────────────────
      if (request.platform === "instagram") {
        const mediaUrl = request.mediaUrls?.[0];
        if (!mediaUrl) {
          throw new Error(
            "Meta Instagram publish requires at least one image or video URL in mediaUrls[]",
          );
        }

        const page = resolveTargetPage(liveCredentials, {
          pageId: request.pageId,
          accountId: request.pageId ?? request.accountId,
          connectionId: request.connectionId,
        });
        const igAccountId =
          page.instagramBusinessAccount?.id ?? liveCredentials.igAccountId;
        if (!igAccountId) {
          throw new Error(
            "Meta Instagram publish requires igAccountId on the connection. " +
              "Re-run the OAuth flow to link an Instagram Business Account.",
          );
        }

        const result = await publisher.publishInstagramPost({
          igAccountId,
          pageAccessToken: page.accessToken,
          ...(isVideoMediaUrl(mediaUrl)
            ? { videoUrl: mediaUrl }
            : { imageUrl: mediaUrl }),
          caption: request.text || undefined,
        });

        return {
          ok: true,
          provider: "meta",
          providerPostId: result.id,
          status: "published",
        };
      }

      // ── Facebook Page publish ───────────────────────────────────────────
      const page = resolveTargetPage(liveCredentials, {
        pageId: request.pageId,
        accountId: request.pageId ?? request.accountId,
        connectionId: request.connectionId,
      });

      const fbMediaUrl = request.mediaUrls?.[0];
      const isFacebookVideo = Boolean(!multiPhoto && fbMediaUrl && isVideoMediaUrl(fbMediaUrl));
      const result = await publisher.publishFacebookPagePost({
        pageId: page.id,
        pageAccessToken: page.accessToken,
        text: request.text,
        ...(multiPhoto ? { imageUrls: mediaUrls } : fbMediaUrl
          ? isFacebookVideo
            ? { videoUrl: fbMediaUrl }
            : { imageUrl: fbMediaUrl }
          : {}),
      });

      return {
        ok: true,
        provider: "meta",
        providerPostId: result.id,
        // A video id acknowledges asynchronous acceptance, not publication.
        status: isFacebookVideo ? "queued" : "published",
      };
    },
  };
}

export function buildMetaAuthorizationUrl(
  options: MetaProviderOptions & {
    state: string;
    useCase?: MetaOAuthUseCase;
  },
): string {
  if (!options.appId || !options.redirectUri) {
    throw new Error(
      "META_APP_ID and META_REDIRECT_URI are required to build Meta OAuth URL",
    );
  }

  const graphApiVersion = options.graphApiVersion ?? DEFAULT_GRAPH_API_VERSION;
  const url = new URL(
    `https://www.facebook.com/${graphApiVersion}/dialog/oauth`,
  );
  url.searchParams.set("client_id", options.appId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("state", options.state);
  url.searchParams.set(
    "scope",
    metaOAuthScopesForUseCase(options.useCase).join(","),
  );
  url.searchParams.set("response_type", "code");
  return url.toString();
}

export function verifyMetaWebhookSignature(
  payload: string | Buffer,
  signature: string | undefined,
  appSecret: string,
): boolean {
  if (!appSecret.trim() || !signature?.startsWith("sha256=")) {
    return false;
  }

  const received = signature.slice("sha256=".length);
  if (!/^[a-f0-9]{64}$/i.test(received)) {
    return false;
  }

  const receivedBuffer = Buffer.from(received, "hex");
  const expectedBuffer = Buffer.from(
    createHmac("sha256", appSecret).update(payload).digest("hex"),
    "hex",
  );
  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(receivedBuffer, expectedBuffer);
}

export function signMetaWebhookPayloadForTest(
  payload: string,
  appSecret: string,
): string {
  return `sha256=${createHmac("sha256", appSecret).update(payload).digest("hex")}`;
}

export type MetaShortLivedTokenResponse = {
  accessToken: string;
  expiresIn: number;
  tokenType?: string;
};

export type MetaLongLivedTokenResponse = {
  accessToken: string;
  expiresIn: number;
  expiresAt: string;
};

export type MetaUserInfo = {
  id: string;
  name?: string;
  email?: string;
};

export type MetaPage = {
  id: string;
  name: string;
  accessToken: string;
};

export type MetaInstagramBusinessAccount = {
  id: string;
  username?: string;
};

/** Legacy stored Page shape; new Facebook OAuth callbacks return MetaPage. */
export type MetaPageWithInstagram = MetaPage & {
  instagramBusinessAccount?: MetaInstagramBusinessAccount;
};

type MetaDebugTokenResponse = {
  data?: {
    granular_scopes?: Array<{
      scope?: string;
      target_ids?: string[];
    }>;
  };
};

export type MetaTokenExchangeOptions = Pick<
  MetaProviderOptions,
  "appId" | "appSecret" | "redirectUri" | "graphApiVersion" | "fetchImpl"
>;

function graphApiBase(options: { graphApiVersion?: string }): string {
  return `https://graph.facebook.com/${options.graphApiVersion ?? DEFAULT_GRAPH_API_VERSION}`;
}

async function graphFetch<T>(
  url: string,
  fetchImpl: typeof fetch,
  context: string,
): Promise<T> {
  const response = await fetchImpl(url);
  const text = await response.text();
  if (!response.ok) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    const detail = metaGraphErrorDetail(body);
    const error = new Error(
      `${context} failed (${response.status})${detail}`,
    ) as Error & { status?: number; body?: unknown };
    error.status = response.status;
    error.body = body;
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch (parseError) {
    throw new Error(
      `${context} returned invalid JSON: ${(parseError as Error).message}`,
    );
  }
}

function metaGraphErrorDetail(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const graphError = (body as { error?: unknown }).error;
  if (!graphError || typeof graphError !== "object") return "";

  const record = graphError as Record<string, unknown>;
  const message =
    typeof record.message === "string" ? record.message.trim() : "";
  const code =
    typeof record.code === "number" || typeof record.code === "string"
      ? String(record.code)
      : "";
  const subcode =
    typeof record.error_subcode === "number" ||
    typeof record.error_subcode === "string"
      ? String(record.error_subcode)
      : "";

  const labels: string[] = [];
  if (code) labels.push(`code ${code}`);
  if (subcode) labels.push(`subcode ${subcode}`);
  if (message) labels.push(message);
  return labels.length > 0 ? `: ${labels.join("; ")}` : "";
}

/**
 * Exchange an OAuth authorization code for a short-lived Graph API access token.
 */
export async function exchangeMetaCodeForToken(
  code: string,
  options: MetaTokenExchangeOptions,
): Promise<MetaShortLivedTokenResponse> {
  if (!options.appId || !options.appSecret || !options.redirectUri) {
    throw new Error(
      "META_APP_ID, META_APP_SECRET, and META_REDIRECT_URI are required for token exchange",
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL(`${graphApiBase(options)}/oauth/access_token`);
  url.searchParams.set("client_id", options.appId);
  url.searchParams.set("client_secret", options.appSecret);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("code", code);

  const data = await graphFetch<{
    access_token: string;
    expires_in?: number;
    token_type?: string;
  }>(url.toString(), fetchImpl, "Meta short-lived token exchange");
  if (!data.access_token) {
    throw new Error("Meta short-lived token exchange returned no access_token");
  }
  return {
    accessToken: data.access_token,
    expiresIn:
      typeof data.expires_in === "number"
        ? data.expires_in
        : DEFAULT_LONG_LIVED_TOKEN_TTL_SECONDS,
    tokenType: data.token_type,
  };
}

/**
 * Swap a short-lived token for a 60-day long-lived token.
 */
export async function exchangeForLongLivedMetaToken(
  shortLivedToken: string,
  options: Omit<MetaTokenExchangeOptions, "redirectUri">,
): Promise<MetaLongLivedTokenResponse> {
  if (!options.appId || !options.appSecret) {
    throw new Error(
      "META_APP_ID and META_APP_SECRET are required for long-lived token exchange",
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL(`${graphApiBase(options)}/oauth/access_token`);
  url.searchParams.set("grant_type", "fb_exchange_token");
  url.searchParams.set("client_id", options.appId);
  url.searchParams.set("client_secret", options.appSecret);
  url.searchParams.set("fb_exchange_token", shortLivedToken);

  const data = await graphFetch<{ access_token: string; expires_in?: number }>(
    url.toString(),
    fetchImpl,
    "Meta long-lived token exchange",
  );
  if (!data.access_token) {
    throw new Error("Meta long-lived token exchange returned no access_token");
  }
  const expiresIn =
    typeof data.expires_in === "number"
      ? data.expires_in
      : DEFAULT_LONG_LIVED_TOKEN_TTL_SECONDS;
  return {
    accessToken: data.access_token,
    expiresIn,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

/**
 * Refresh a long-lived USER token by re-running fb_exchange_token against the
 * current token, returning a fresh ~60-day token. Wired into the publish path
 * via {@link refreshMetaCredentialsIfStale}, which then re-pulls the per-Page
 * tokens with {@link listMetaPages} (Page tokens are derived from the user token
 * and can't be refreshed in place).
 */
export async function refreshMetaLongLivedToken(
  currentLongLivedToken: string,
  options: Omit<MetaTokenExchangeOptions, "redirectUri">,
): Promise<MetaLongLivedTokenResponse> {
  return exchangeForLongLivedMetaToken(currentLongLivedToken, options);
}

// Refresh the long-lived user token when it has less than this long to live.
// The token lasts ~60 days; a 7-day lead means any publish in the final week
// renews the full 60-day clock, so sporadic publishers don't fall off the cliff
// between posts. Far larger than the 2-min access-token skew other providers use
// because Meta publishes are infrequent and the token is long-lived.
const META_USER_TOKEN_REFRESH_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

function metaUserTokenNeedsRefresh(
  credentials: MetaConnectionCredentials,
  now: number,
): boolean {
  if (!credentials.userAccessToken) return false; // nothing to refresh
  const expiresAt = credentials.userAccessTokenExpiresAt;
  // Unknown expiry (connection saved before we tracked it) → refresh once now to
  // stamp it, then it's gated for the rest of the 60-day window.
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return true;
  return now + META_USER_TOKEN_REFRESH_SKEW_MS >= expiresAt;
}

/**
 * Auto-refresh a Meta connection's long-lived user token and per-Page tokens
 * when near expiry, persisting the result so the connection survives past the
 * ~60-day cliff. STRICTLY fail-safe: it never throws into the publish path. On
 * any failure (re-exchange rejected, no pages returned, persistence error) it
 * returns the existing credentials unchanged — exactly today's behaviour — so a
 * still-valid token keeps publishing and a genuinely-expired one fails
 * downstream with Meta's own auth error (the user's cue to reconnect).
 *
 * No-op (returns input) when there's no connections store to persist to, when
 * the app credentials needed to re-exchange are absent, or when the token is
 * still comfortably fresh.
 */
export async function refreshMetaCredentialsIfStale(
  credentials: MetaConnectionCredentials,
  connectionId: string,
  options: MetaProviderOptions,
  now: number = Date.now(),
): Promise<MetaConnectionCredentials> {
  if (!options.connectionsStore) return credentials;
  if (!options.appId || !options.appSecret) return credentials;
  if (!metaUserTokenNeedsRefresh(credentials, now)) return credentials;

  try {
    const refreshed = await refreshMetaLongLivedToken(
      credentials.userAccessToken,
      {
        appId: options.appId,
        appSecret: options.appSecret,
        graphApiVersion: options.graphApiVersion,
        fetchImpl: options.fetchImpl,
      },
    );
    if (!refreshed.accessToken) return credentials;

    // Page tokens are derived from the user token, so re-pull them with the
    // fresh user token (they can't be refreshed in place).
    const user = await fetchMetaUserInfo(refreshed.accessToken, {
      graphApiVersion: options.graphApiVersion,
      fetchImpl: options.fetchImpl,
    });
    const freshPages = await listMetaPages(user.id, refreshed.accessToken, {
      graphApiVersion: options.graphApiVersion,
      fetchImpl: options.fetchImpl,
    });
    // Never wipe the Page list on an empty response — that would break
    // publishing for a connection that worked a moment ago. Soft-fail instead.
    if (freshPages.length === 0) return credentials;

    // listMetaPages returns only id/name/access_token; preserve the IG business
    // account linkage resolved at OAuth time so Instagram publish keeps working.
    const mergedPages: MetaConnectionPage[] = freshPages.map((page) => {
      const prev = credentials.pages.find((p) => p.id === page.id);
      return prev?.instagramBusinessAccount
        ? { ...page, instagramBusinessAccount: prev.instagramBusinessAccount }
        : page;
    });

    const expiresAtMs =
      Date.parse(refreshed.expiresAt) || now + refreshed.expiresIn * 1000;

    const next: MetaConnectionCredentials = {
      ...credentials,
      userAccessToken: refreshed.accessToken,
      userAccessTokenExpiresAt: expiresAtMs,
      pages: mergedPages,
    };

    // Persist only the keys that changed (delta patch), so a concurrent re-OAuth
    // or another writer on the same row isn't clobbered (see updateCredentials).
    await persistRefreshedCredentials(options.connectionsStore, connectionId, {
      userAccessToken: next.userAccessToken,
      userAccessTokenExpiresAt: next.userAccessTokenExpiresAt,
      pages: next.pages,
      refreshedAt: now,
    });

    return next;
  } catch (error) {
    console.error(
      "[meta] long-lived token refresh failed; using existing credentials",
      error instanceof Error ? error.message : error,
    );
    return credentials;
  }
}

/**
 * Fetch basic user info for the authenticated Meta user.
 */
export async function fetchMetaUserInfo(
  accessToken: string,
  options: { graphApiVersion?: string; fetchImpl?: typeof fetch } = {},
): Promise<MetaUserInfo> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL(`${graphApiBase(options)}/me`);
  url.searchParams.set("fields", "id,name,email");
  url.searchParams.set("access_token", accessToken);
  const data = await graphFetch<{ id: string; name?: string; email?: string }>(
    url.toString(),
    fetchImpl,
    "Meta user info fetch",
  );
  if (!data.id) {
    throw new Error("Meta user info fetch returned no id");
  }
  return { id: data.id, name: data.name, email: data.email };
}

/**
 * List Pages the user manages, with Page-scoped access tokens.
 */
export async function listMetaPages(
  _userId: string,
  accessToken: string,
  options: { graphApiVersion?: string; fetchImpl?: typeof fetch } = {},
): Promise<MetaPage[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  // Meta's documented Page-token exchange is the token-relative /me/accounts
  // edge. An app-scoped user id can resolve successfully at /me yet still
  // return no Pages from /{id}/accounts under Facebook Login for Business.
  const url = new URL(`${graphApiBase(options)}/me/accounts`);
  url.searchParams.set("fields", "id,name,access_token");
  url.searchParams.set("access_token", accessToken);
  const data = await graphFetch<{
    data?: Array<{ id: string; name: string; access_token: string }>;
  }>(url.toString(), fetchImpl, "Meta pages list");
  return (data.data ?? []).map((page) => ({
    id: page.id,
    name: page.name,
    accessToken: page.access_token,
  }));
}

export async function listMetaPagesFromGranularScopes(
  accessToken: string,
  options: {
    appId?: string;
    appSecret?: string;
    graphApiVersion?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<MetaPage[]> {
  if (!options.appId || !options.appSecret) {
    throw new Error(
      "META_APP_ID and META_APP_SECRET are required to inspect Meta granular scopes",
    );
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const debugUrl = new URL(`${graphApiBase(options)}/debug_token`);
  debugUrl.searchParams.set("input_token", accessToken);
  debugUrl.searchParams.set(
    "access_token",
    `${options.appId}|${options.appSecret}`,
  );
  const debug = await graphFetch<MetaDebugTokenResponse>(
    debugUrl.toString(),
    fetchImpl,
    "Meta token debug fetch",
  );

  const pageIds = granularTargetIds(debug.data?.granular_scopes ?? [], [
    "pages_show_list",
    "pages_read_engagement",
    "pages_manage_posts",
  ]);
  if (pageIds.length === 0) return [];

  return Promise.all(
    pageIds.map((pageId) => fetchGrantedMetaPage(pageId, accessToken, options)),
  );
}

function granularTargetIds(
  scopes: Array<{ scope?: string; target_ids?: string[] }>,
  allowedScopes: string[],
): string[] {
  const allowed = new Set(allowedScopes);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const scope of scopes) {
    if (!scope.scope || !allowed.has(scope.scope)) continue;
    for (const targetId of scope.target_ids ?? []) {
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      ids.push(targetId);
    }
  }
  return ids;
}

async function fetchGrantedMetaPage(
  pageId: string,
  accessToken: string,
  options: { graphApiVersion?: string; fetchImpl?: typeof fetch },
): Promise<MetaPage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL(`${graphApiBase(options)}/${encodeURIComponent(pageId)}`);
  url.searchParams.set("fields", "id,name,access_token");
  url.searchParams.set("access_token", accessToken);
  const data = await graphFetch<{
    id?: string;
    name?: string;
    access_token?: string;
  }>(url.toString(), fetchImpl, `Meta granted Page ${pageId} fetch`);

  if (!data.id || !data.name || !data.access_token) {
    throw new Error(
      `Meta granted Page ${pageId} fetch returned incomplete Page data`,
    );
  }

  return {
    id: data.id,
    name: data.name,
    accessToken: data.access_token,
  };
}

/**
 * Subscribe a Page to receive webhook events (POST /{page-id}/subscribed_apps
 * with subscribed_fields=feed) so Facebook actually delivers comment events to
 * our shared webhook receiver. Requires pages_manage_metadata on the Page
 * token. Best-effort by design — the caller (Meta OAuth callback) must never
 * fail the connect over a subscription hiccup; on failure the Page still
 * publishes fine, it just won't appear in the engagement inbox until the
 * subscription is retried (e.g. on next reconnect).
 */
export async function subscribeMetaPageToWebhooks(
  pageId: string,
  pageAccessToken: string,
  options: { graphApiVersion?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; error?: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const url = new URL(
      `${graphApiBase(options)}/${encodeURIComponent(pageId)}/subscribed_apps`,
    );
    url.searchParams.set("subscribed_fields", "feed");
    url.searchParams.set("access_token", pageAccessToken);
    const response = await fetchImpl(url.toString(), { method: "POST" });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { ok: false, error: `${response.status}${body ? `: ${body}` : ""}` };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Fetch the Instagram Business Account linked to a Page (if any).
 *
 * Legacy compatibility utility only. New Facebook Login callbacks deliberately
 * do not call this function or request Instagram permissions; existing stored
 * Page-linked credentials remain readable/publishable.
 */
export async function fetchInstagramBusinessAccount(
  pageId: string,
  pageAccessToken: string,
  options: { graphApiVersion?: string; fetchImpl?: typeof fetch } = {},
): Promise<MetaInstagramBusinessAccount | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL(`${graphApiBase(options)}/${encodeURIComponent(pageId)}`);
  url.searchParams.set("fields", "instagram_business_account{id,username}");
  url.searchParams.set("access_token", pageAccessToken);
  const data = await graphFetch<{
    instagram_business_account?: { id: string; username?: string };
  }>(url.toString(), fetchImpl, "Meta IG business account fetch");
  if (!data.instagram_business_account?.id) return undefined;
  return {
    id: data.instagram_business_account.id,
    username: data.instagram_business_account.username,
  };
}

export const META_TOKEN_DEFAULT_TTL_SECONDS =
  DEFAULT_LONG_LIVED_TOKEN_TTL_SECONDS;

export function parseMetaConnectionCredentials(
  raw: unknown,
): MetaConnectionCredentials | undefined {
  if (!isRecord(raw)) return undefined;

  const pagesRaw = Array.isArray(raw.pages) ? raw.pages : [];
  const pages = pagesRaw
    .map((page): MetaConnectionPage | undefined => {
      if (!isRecord(page)) return undefined;
      const id = stringField(page, "id");
      const name = stringField(page, "name") ?? "";
      const accessToken =
        stringField(page, "accessToken") ?? stringField(page, "access_token");
      if (!id || !accessToken) return undefined;
      const instagramBusinessAccount = parseInstagramBusinessAccount(
        page.instagramBusinessAccount ?? page.instagram_business_account,
      );
      return {
        id,
        name,
        accessToken,
        ...(instagramBusinessAccount ? { instagramBusinessAccount } : {}),
      };
    })
    .filter((page): page is MetaConnectionPage => Boolean(page));

  const userAccessToken =
    stringField(raw, "userAccessToken") ??
    stringField(raw, "user_access_token") ??
    stringField(raw, "accessToken");

  if (!userAccessToken && pages.length === 0) return undefined;

  // A refresh stamps userAccessTokenExpiresAt; OAuth stores expiresAt. The
  // later one is current. Without reading it back, every publish re-exchanged
  // the user token because the refresh gate saw an unknown expiry.
  const expiries = [
    expiryMs(raw.userAccessTokenExpiresAt),
    expiryMs(raw.expiresAt),
  ].filter((value): value is number => value !== undefined);
  const userAccessTokenExpiresAt = expiries.length
    ? Math.max(...expiries)
    : undefined;

  return {
    userAccessToken: userAccessToken ?? "",
    ...(userAccessTokenExpiresAt !== undefined
      ? { userAccessTokenExpiresAt }
      : {}),
    pages,
    defaultPageId:
      stringField(raw, "defaultPageId") ?? stringField(raw, "default_page_id"),
    igAccountId:
      stringField(raw, "igAccountId") ?? stringField(raw, "ig_account_id"),
    igUsername:
      stringField(raw, "igUsername") ?? stringField(raw, "ig_username"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseInstagramBusinessAccount(
  value: unknown,
): MetaInstagramBusinessAccount | undefined {
  if (!isRecord(value)) return undefined;
  const id = stringField(value, "id");
  if (!id) return undefined;
  return {
    id,
    username: stringField(value, "username"),
  };
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
