import { validateTwitterText } from "../lib/twitter-text-validation.js";
import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { createHash, randomBytes } from "node:crypto";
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
  ProviderPostMetrics,
  ProviderDescriptor,
} from "./types.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import {
  accessTokenIsFresh,
  credentialRefreshPatch,
  expiresAtFromSeconds,
  persistRefreshedCredentials,
  type LoginRefresher,
  withRefreshTimeout,
} from "./credential-refresh.js";
import { isVideoMediaUrl } from "../lib/media-url.js";
import { fetchSafePublicUrl } from "../lib/ssrf.js";

export type TwitterProviderOptions = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
  /**
   * Sleep between video/GIF processing polls after FINALIZE. Injectable so
   * tests don't wait. Defaults to a real setTimeout-based delay.
   */
  sleep?: (ms: number) => Promise<void>;
  /** Max media-processing status polls before giving up (default 30). */
  mediaReadyMaxAttempts?: number;
  /** Delay between media-processing status polls, ms (default 2000). */
  mediaReadyIntervalMs?: number;
};

type TwitterTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

type TwitterUser = {
  id?: string;
  name?: string;
  username?: string;
};

type TwitterPublicMetrics = {
  impression_count?: number;
  like_count?: number;
  bookmark_count?: number;
  reply_count?: number;
  retweet_count?: number;
  quote_count?: number;
};

type TwitterMetricsResponse = {
  data?: Array<{
    id?: string;
    public_metrics?: TwitterPublicMetrics;
  }>;
  detail?: string;
  title?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "twitter",
  name: "X (Twitter)",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.twitter,
    strictPublish: { version: "strict-v1", minMedia: 0, maxMedia: 4, receipt: "provider_reported" },
    platforms: ["twitter"],
    supportsPublishText: true,
    supportsMedia: true,
    supportsSchedule: false,
    supportsPostMetrics: true,
  },
};

// X caps attachments at 4 images OR 1 video/GIF per post.
const MAX_TWEET_IMAGES = 4;
// v2 chunked upload requires APPEND segments under 5 MB; stay comfortably under.
const UPLOAD_SEGMENT_BYTES = 4 * 1024 * 1024;
const MEDIA_UPLOAD_URL = "https://api.x.com/2/media/upload";

export function createTwitterProvider(
  options: TwitterProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configured = Boolean(
    options.clientId && options.clientSecret && options.redirectUri,
  );

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishStrictPost(request, credentials) {
      return createTwitterProvider({ ...options, connectionsStore: undefined,
        clientId: undefined, clientSecret: undefined,
        resolveCredentials: async (id) => id === request.connectionId ? structuredClone(credentials) : undefined,
      }).publishPost(request);
    },

    resolveStrictPublishTarget(credentials) {
      const user = credentials.user as Record<string, unknown> | undefined;
      const id = stringValue(user?.id);
      return id && /^\d+$/.test(id) ? { platform: "twitter", kind: "account", id } : undefined;
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "twitter") {
        throw new Error(
          `Twitter provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (!request.connectionId) {
        throw new Error("Twitter publish requires a connectionId");
      }
      // Reject invalid content before credentials, token refresh, media or creation.
      const text = request.text;
      const textValidation = validateTwitterText(text);
      if (!textValidation.valid) {
        throw new Error(textValidation.message!);
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Twitter provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(request.connectionId);
      if (!credentials) {
        throw new Error(
          `Twitter credentials not found for connection ${request.connectionId}`,
        );
      }
      const accessToken = await resolveAccessToken({
        connectionId: request.connectionId,
        credentials,
        options,
        fetchImpl,
      });
      if (!accessToken) {
        throw new Error(
          "Twitter credentials missing accessToken; re-run the OAuth flow",
        );
      }

      const mediaUrls = request.mediaUrls ?? [];
      let mediaIds: string[] | undefined;
      if (mediaUrls.length > 0) {
        const videoCount = mediaUrls.filter(isVideoMediaUrl).length;
        if (videoCount > 0 && mediaUrls.length > 1) {
          throw new Error(
            "X posts attach either one video or up to 4 images — not a mix or multiple videos.",
          );
        }
        if (mediaUrls.length > MAX_TWEET_IMAGES) {
          throw new Error(
            `X posts support at most ${MAX_TWEET_IMAGES} images (got ${mediaUrls.length}).`,
          );
        }
        mediaIds = [];
        for (const url of mediaUrls) {
          mediaIds.push(
            await uploadTwitterMedia({
              accessToken,
              url,
              fetchImpl,
              mediaFetchImpl: options.fetchImpl,
              sleep: options.sleep,
              maxAttempts: options.mediaReadyMaxAttempts ?? 30,
              intervalMs: options.mediaReadyIntervalMs ?? 2000,
            }),
          );
        }
      }

      const tweetId = await postTweet({
        accessToken,
        text,
        mediaIds,
        fetchImpl,
      });

      return {
        ok: true,
        provider: "twitter",
        providerPostId: tweetId,
        status: "published",
      };
    },

    async getPostMetrics(request): Promise<ProviderPostMetrics[]> {
      if (!options.resolveCredentials) {
        throw new Error(
          "Twitter provider has no credential resolver configured",
        );
      }
      const providerPostIds = [...new Set(request.providerPostIds)];
      if (
        providerPostIds.length === 0 ||
        providerPostIds.length > 100 ||
        providerPostIds.some((id) => !/^\d{1,19}$/.test(id))
      ) {
        throw new Error(
          "Twitter metrics require between 1 and 100 numeric post ids",
        );
      }
      const credentials = await options.resolveCredentials(request.connectionId);
      if (!credentials) {
        throw new Error(
          `Twitter credentials not found for connection ${request.connectionId}`,
        );
      }
      const accessToken = await resolveAccessToken({
        connectionId: request.connectionId,
        credentials,
        options,
        fetchImpl,
      });
      if (!accessToken) {
        throw new Error(
          "Twitter credentials missing accessToken; re-run the OAuth flow",
        );
      }

      const url = new URL("https://api.x.com/2/tweets");
      url.searchParams.set("ids", providerPostIds.join(","));
      url.searchParams.set("tweet.fields", "public_metrics");
      const response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const payload = (await response
        .json()
        .catch(() => ({}))) as TwitterMetricsResponse;
      if (!response.ok) {
        const detail = payload.detail ?? payload.title ?? "Unknown error";
        throw new Error(
          `Twitter post metrics failed: ${response.status} ${detail}`,
        );
      }

      return (payload.data ?? []).flatMap((post) => {
        if (!post.id || !post.public_metrics) return [];
        const metrics = post.public_metrics;
        const retweets = metricNumberOrNull(metrics.retweet_count);
        const quotes = metricNumberOrNull(metrics.quote_count);
        return [
          {
            providerPostId: post.id,
            source: "x.public_metrics",
            metrics: {
              impressions: metricNumberOrNull(metrics.impression_count),
              likes: metricNumberOrNull(metrics.like_count),
              saves: metricNumberOrNull(metrics.bookmark_count),
              comments: metricNumberOrNull(metrics.reply_count),
              shares:
                retweets === null && quotes === null
                  ? null
                  : (retweets ?? 0) + (quotes ?? 0),
              // X exposes URL link clicks only through private/organic metric
              // families with narrower access and retention. Public metrics
              // do not support a truthful value here.
              clicks: null,
            },
          },
        ];
      });
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.clientId || !options.redirectUri) {
        throw new Error(
          "TWITTER_CLIENT_ID and TWITTER_REDIRECT_URI are required to start Twitter OAuth",
        );
      }

      const codeVerifier = randomBytes(32).toString("base64url");
      const codeChallenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");

      const state = Buffer.from(
        JSON.stringify({
          apiKeyFingerprint: context.apiKeyFingerprint,
          nonce: randomBytes(16).toString("hex"),
          returnTo: context.returnTo,
          codeVerifier,
        }),
        "utf8",
      ).toString("base64url");

      const url = new URL("https://x.com/i/oauth2/authorize");
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("response_type", "code");
      // media.write is required by POST /2/media/upload. Connections made
      // before it was added need a one-time reconnect to carry it — until
      // then a media publish fails with a clear 403 error (text-only is
      // unaffected).
      url.searchParams.set(
        "scope",
        "tweet.read tweet.write users.read media.write offline.access",
      );
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.clientId || !options.clientSecret || !options.redirectUri) {
        throw new Error("Twitter OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("Twitter OAuth requires a connections store");
      }

      // Prefer the verifier carried through the outer signed state (injected by oauth.ts).
      // Fall back to parsing the raw state blob for backwards compatibility.
      const codeVerifier = context.pkceCodeVerifier ?? extractCodeVerifier(context.state);
      if (!codeVerifier) {
        throw new Error(
          "Twitter OAuth callback state missing PKCE codeVerifier",
        );
      }

      const token = await exchangeToken({
        code: context.code,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        redirectUri: options.redirectUri,
        codeVerifier,
        fetchImpl,
      });
      const user = await fetchUser(token.access_token, fetchImpl);
      const handle =
        stringValue(user.username) ??
        stringValue(user.name) ??
        stringValue(user.id) ??
        "X user";
      const connection = await options.connectionsStore.create({
        apiKeyId: context.apiKeyFingerprint,
        provider: "twitter",
        handle,
        credentials: {
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresIn: token.expires_in,
          // Absolute expiry so the publish path's freshness check and the
          // connection-health probe can tell a stale token from a fresh one.
          expiresAt: expiresAtFromSeconds(token.expires_in),
          scope: token.scope,
          tokenType: token.token_type,
          user,
        },
      });

      return {
        ok: true,
        provider: "twitter",
        user,
        connection,
        token: redactToken(token),
      };
    },
  };
}

function metricNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function extractCodeVerifier(state: string): string | undefined {
  try {
    const decoded = JSON.parse(
      Buffer.from(state, "base64url").toString("utf8"),
    ) as { codeVerifier?: unknown };
    return stringValue(decoded.codeVerifier);
  } catch {
    return undefined;
  }
}

async function exchangeToken(options: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  codeVerifier: string;
  fetchImpl: typeof fetch;
}): Promise<
  Required<Pick<TwitterTokenResponse, "access_token">> & TwitterTokenResponse
> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    code_verifier: options.codeVerifier,
  });
  const basic = Buffer.from(
    `${options.clientId}:${options.clientSecret}`,
    "utf8",
  ).toString("base64");
  const response = await options.fetchImpl(
    "https://api.twitter.com/2/oauth2/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basic}`,
      },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as TwitterTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(
      `Twitter token exchange failed: ${response.status}${formatProviderError(
        payload.error_description ?? payload.error,
      )}`,
    );
  }
  return payload as Required<Pick<TwitterTokenResponse, "access_token">> &
    TwitterTokenResponse;
}

async function resolveAccessToken(input: {
  connectionId?: string;
  credentials: Record<string, unknown>;
  options: TwitterProviderOptions;
  fetchImpl: typeof fetch;
}): Promise<string | undefined> {
  if (accessTokenIsFresh(input.credentials)) {
    return stringValue(input.credentials.accessToken);
  }
  const refreshToken = stringValue(input.credentials.refreshToken);
  if (refreshToken && input.options.clientId && input.options.clientSecret) {
    const refreshed = await refreshTwitterToken({
      clientId: input.options.clientId,
      clientSecret: input.options.clientSecret,
      refreshToken,
      fetchImpl: input.fetchImpl,
    });
    if (refreshed.access_token) {
      // X rotates the refresh token on every refresh — persisting the new one
      // immediately is mandatory or the next publish fails with a stale token.
      await persistRefreshedCredentials(
        input.options.connectionsStore,
        input.connectionId,
        credentialRefreshPatch(refreshed),
      );
      return refreshed.access_token;
    }
  }
  return stringValue(input.credentials.accessToken);
}

/**
 * Background keepalive for X logins; see {@link LoginRefresher}. X rotates the
 * refresh token on every refresh, so callers must persist the returned patch.
 */
export function createTwitterLoginRefresher(
  options: Pick<TwitterProviderOptions, "clientId" | "clientSecret" | "fetchImpl">,
): LoginRefresher | undefined {
  const { clientId, clientSecret } = options;
  if (!clientId || !clientSecret) return undefined;
  return async (refreshToken, now) =>
    credentialRefreshPatch(
      await refreshTwitterToken({
        clientId,
        clientSecret,
        refreshToken,
        fetchImpl: withRefreshTimeout(options.fetchImpl ?? fetch),
      }),
      now,
    );
}

async function refreshTwitterToken(options: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl: typeof fetch;
}): Promise<TwitterTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
    client_id: options.clientId,
  });
  const basic = Buffer.from(
    `${options.clientId}:${options.clientSecret}`,
    "utf8",
  ).toString("base64");
  const response = await options.fetchImpl(
    "https://api.twitter.com/2/oauth2/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basic}`,
      },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as TwitterTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(
      `Twitter token refresh failed: ${response.status}${formatProviderError(
        payload.error_description ?? payload.error,
      )}`,
    );
  }
  return payload;
}

async function fetchUser(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<TwitterUser> {
  const response = await fetchImpl("https://api.twitter.com/2/users/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const payload = (await response.json().catch(() => ({}))) as {
    data?: TwitterUser;
    title?: string;
    detail?: string;
  };
  if (!response.ok || !payload.data?.id) {
    throw new Error(
      `Twitter user lookup failed: ${response.status}${formatProviderError(
        payload.detail ?? payload.title,
      )}`,
    );
  }
  return payload.data;
}

function redactToken(token: TwitterTokenResponse): Record<string, unknown> {
  return {
    expiresIn: token.expires_in,
    scope: token.scope,
    tokenType: token.token_type,
    hasRefreshToken: Boolean(token.refresh_token),
  };
}

async function postTweet(input: {
  accessToken: string;
  text: string;
  mediaIds?: string[];
  fetchImpl: typeof fetch;
}): Promise<string> {
  const response = await input.fetchImpl("https://api.twitter.com/2/tweets", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text: input.text,
      ...(input.mediaIds && input.mediaIds.length > 0
        ? { media: { media_ids: input.mediaIds } }
        : {}),
    }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    data?: { id?: string; text?: string };
    title?: string;
    detail?: string;
    errors?: Array<{ message?: string }>;
  };
  const tweetId = stringValue(payload.data?.id);
  if (!response.ok || !tweetId) {
    const message =
      payload.detail ??
      payload.title ??
      payload.errors?.[0]?.message;
    throw new Error(
      `Twitter tweet post failed: ${response.status}${formatProviderError(message)}`,
    );
  }
  return tweetId;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function formatProviderError(message?: string): string {
  return message ? ` (${message})` : "";
}

type TwitterMediaUploadResponse = {
  data?: {
    id?: string;
    media_key?: string;
    processing_info?: TwitterProcessingInfo;
  };
  // v1.1-shaped fallbacks some deployments still return.
  media_id_string?: string;
  processing_info?: TwitterProcessingInfo;
  title?: string;
  detail?: string;
  errors?: Array<{ message?: string }>;
};

type TwitterProcessingInfo = {
  state?: string;
  check_after_secs?: number;
  error?: { message?: string };
};

/**
 * Upload one hosted media URL to X via the v2 chunked flow
 * (INIT → APPEND ≤5MB segments → FINALIZE, then STATUS polls until video/GIF
 * processing succeeds) and return the media id to attach on the tweet.
 *
 * Requires the token to carry the media.write scope — a 403 here almost
 * always means the connection predates that scope (reconnect X) or the X
 * app's access tier doesn't include media upload.
 */
async function uploadTwitterMedia(input: {
  accessToken: string;
  url: string;
  fetchImpl: typeof fetch;
  mediaFetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts: number;
  intervalMs: number;
}): Promise<string> {
  const sleep =
    input.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  // SSRF guard: media URLs come straight from the customer's publish request.
  const download = await fetchSafePublicUrl(input.url, {
    fetchImpl: input.mediaFetchImpl,
  });
  if (!download.ok) {
    await download.body?.cancel();
    throw new Error(
      `X media fetch failed (${download.status}) for ${input.url}`,
    );
  }
  const contentType = (
    download.headers.get("content-type") ??
    (isVideoMediaUrl(input.url) ? "video/mp4" : "image/jpeg")
  )
    .split(";")[0]
    .trim()
    .toLowerCase();
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new Error(`X media fetch returned an empty body for ${input.url}`);
  }

  const isVideo =
    contentType.startsWith("video/") || isVideoMediaUrl(input.url);
  if (!isVideo && contentType !== "image/gif") {
    return uploadTwitterImage({
      accessToken: input.accessToken,
      bytes,
      contentType,
      fetchImpl: input.fetchImpl,
    });
  }
  const category = isVideo
    ? "tweet_video"
    : contentType === "image/gif"
      ? "tweet_gif"
      : "tweet_image";

  // INIT
  const initForm = new FormData();
  initForm.set("command", "INIT");
  initForm.set("total_bytes", String(bytes.byteLength));
  initForm.set("media_type", contentType);
  initForm.set("media_category", category);
  const initPayload = await mediaUploadRequest(input, initForm, "INIT");
  const mediaId =
    stringValue(initPayload.data?.id) ?? stringValue(initPayload.media_id_string);
  if (!mediaId) {
    throw new Error("X media upload INIT returned no media id");
  }

  // APPEND in segments
  for (
    let segment = 0;
    segment * UPLOAD_SEGMENT_BYTES < bytes.byteLength;
    segment++
  ) {
    const chunk = bytes.slice(
      segment * UPLOAD_SEGMENT_BYTES,
      (segment + 1) * UPLOAD_SEGMENT_BYTES,
    );
    const appendForm = new FormData();
    appendForm.set("command", "APPEND");
    appendForm.set("media_id", mediaId);
    appendForm.set("segment_index", String(segment));
    appendForm.set("media", new Blob([chunk], { type: contentType }));
    await mediaUploadRequest(input, appendForm, "APPEND");
  }

  // FINALIZE
  const finalizeForm = new FormData();
  finalizeForm.set("command", "FINALIZE");
  finalizeForm.set("media_id", mediaId);
  const finalized = await mediaUploadRequest(input, finalizeForm, "FINALIZE");

  // Videos/GIFs process async after FINALIZE; poll STATUS until succeeded.
  let processing =
    finalized.data?.processing_info ?? finalized.processing_info;
  let attempts = 0;
  while (processing && processing.state !== "succeeded") {
    if (processing.state === "failed") {
      throw new Error(
        `X media processing failed${formatProviderError(processing.error?.message)}`,
      );
    }
    if (attempts >= input.maxAttempts) {
      throw new Error(
        `X media not processed after ${input.maxAttempts} status polls (last state: ${processing.state ?? "unknown"})`,
      );
    }
    attempts++;
    const waitMs = processing.check_after_secs
      ? Math.min(processing.check_after_secs * 1000, input.intervalMs * 5)
      : input.intervalMs;
    await sleep(waitMs);
    const statusUrl = new URL(MEDIA_UPLOAD_URL);
    statusUrl.searchParams.set("command", "STATUS");
    statusUrl.searchParams.set("media_id", mediaId);
    const statusResponse = await input.fetchImpl(statusUrl.toString(), {
      headers: { Authorization: `Bearer ${input.accessToken}` },
    });
    const statusPayload = (await statusResponse
      .json()
      .catch(() => ({}))) as TwitterMediaUploadResponse;
    if (!statusResponse.ok) {
      throw mediaUploadError(statusResponse.status, statusPayload, "STATUS");
    }
    processing =
      statusPayload.data?.processing_info ?? statusPayload.processing_info;
  }

  return mediaId;
}

/**
 * X's v2 static-image endpoint accepts the complete image in one JSON request.
 * Chunked INIT is intended for video/GIF and rejects ordinary images on some
 * live accounts with a generic invalid-parameters response.
 */
async function uploadTwitterImage(input: {
  accessToken: string;
  bytes: Uint8Array;
  contentType: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const response = await input.fetchImpl(MEDIA_UPLOAD_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      media: Buffer.from(input.bytes).toString("base64"),
      media_category: "tweet_image",
      media_type: input.contentType,
    }),
  });
  const payload = (await response
    .json()
    .catch(() => ({}))) as TwitterMediaUploadResponse;
  if (!response.ok) {
    throw mediaUploadError(response.status, payload, "IMAGE");
  }
  const mediaId =
    stringValue(payload.data?.id) ?? stringValue(payload.media_id_string);
  if (!mediaId) {
    throw new Error("X media upload IMAGE returned no media id");
  }
  return mediaId;
}

async function mediaUploadRequest(
  input: { accessToken: string; fetchImpl: typeof fetch },
  form: FormData,
  step: string,
): Promise<TwitterMediaUploadResponse> {
  const response = await input.fetchImpl(MEDIA_UPLOAD_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${input.accessToken}` },
    body: form,
  });
  const payload = (await response
    .json()
    .catch(() => ({}))) as TwitterMediaUploadResponse;
  if (!response.ok) {
    throw mediaUploadError(response.status, payload, step);
  }
  return payload;
}

function mediaUploadError(
  status: number,
  payload: TwitterMediaUploadResponse,
  step: string,
): Error {
  const detail =
    payload.detail ?? payload.title ?? payload.errors?.[0]?.message;
  if (status === 403) {
    return new Error(
      `X media upload ${step} was forbidden (403)${formatProviderError(detail)}. ` +
        "The connection's token may be missing the media.write scope — reconnect this X account to grant it — " +
        "or the X app's API access tier may not include media upload.",
    );
  }
  return new Error(
    `X media upload ${step} failed: ${status}${formatProviderError(detail)}`,
  );
}
