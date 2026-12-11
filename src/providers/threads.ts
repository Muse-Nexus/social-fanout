import { PublishOutcomeUnknown } from "../lib/publish-outcome-unknown.js";
import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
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
  ProviderDescriptor,
} from "./types.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import { THREADS_PERMALINK, readNativePermalink } from "./native-permalink.js";
import { inspectThreadsRefreshGrant, sameThreadsRefreshGrant, readOwnedRefreshResponse } from './owned-credential-refresh.js';
import {
  accessTokenIsFresh,
  credentialRefreshPatch,
  expiresAtFromSeconds,
  persistRefreshedCredentials,
} from "./credential-refresh.js";

export type ThreadsProviderOptions = {
  appId?: string;
  appSecret?: string;
  redirectUri?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
  /** Test hook for carousel item readiness polling. */
  sleep?: (ms: number) => Promise<void>;
};

/** Threads allows 2 to 20 images/videos in one carousel post. */
export const THREADS_CAROUSEL_MAX_ITEMS = 20;

function isThreadsVideoUrl(url: string): boolean {
  return isVideoMediaUrl(url.split(/[?#]/u, 1)[0] ?? "");
}

type ThreadsTokenResponse = {
  access_token?: string;
  user_id?: number | string;
  expires_in?: number;
  token_type?: string;
  error?: { message?: string; code?: number; type?: string };
};

type ThreadsUserInfo = {
  id?: string;
  username?: string;
  name?: string;
  threads_profile_picture_url?: string;
};

const THREADS_OAUTH_SCOPES = [
  "threads_basic",
  "threads_content_publish",
] as const;

// Threads token auto-refresh is wired on the publish path via
// resolveThreadsAccessToken() below: a long-lived (~60d) token nearing expiry is
// renewed through Threads' dedicated refresh endpoint and persisted, so a
// connection no longer silently dies ~60 days after connect. Threads is NOT an
// OAuth refresh_token grant — the long-lived access token refreshes *itself*:
//   GET https://graph.threads.net/refresh_access_token
//     ?grant_type=th_refresh_token&access_token=<current long-lived token>
// The endpoint requires the token to be ≥24h old and unexpired; we only call it
// inside the pre-expiry refresh window (a freshly-connected token is never that
// close to expiry), so the 24h-minimum is satisfied in practice. Strictly
// fail-safe: any refresh failure falls back to the current token, so it can
// never break a publish that still has a working token.
const THREADS_REFRESH_ENDPOINT =
  "https://graph.threads.net/refresh_access_token";
// Threads' auth-code grant returns a SHORT-lived token (~1h, no expires_in). It
// must be exchanged for a LONG-lived token (~60d, carrying expires_in) via the
// th_exchange_token grant before it's usable beyond an hour — and only a
// long-lived token can later self-renew through THREADS_REFRESH_ENDPOINT.
const THREADS_LONG_LIVED_EXCHANGE_ENDPOINT =
  "https://graph.threads.net/access_token";
// Refresh when the ~60-day token has less than 7 days left, so any publish in
// the final week renews the full clock (sporadic publishers don't fall off the
// cliff between posts).
const THREADS_TOKEN_REFRESH_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "threads",
  name: "Threads",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.threads,
    strictPublish: { version: "strict-v1", minMedia: 0, maxMedia: 1, receipt: "provider_reported" },
    platforms: ["threads"],
    supportsPublishText: true,
    supportsMedia: true,
    supportsSchedule: false,
  },
};

/**
 * Return a usable Threads access token, renewing it first when it's within the
 * pre-expiry refresh window. Threads' long-lived token refreshes *itself* via
 * the th_refresh_token grant (there is no separate refresh token). STRICTLY
 * Non-owned legacy refresh falls back to the current token on failure. Once
 * the owned capture path is entered, capture/CAS/exchange failures instead
 * throw: no stale token can escape into ordinary publishing.
 */
export async function resolveThreadsAccessToken(
  credentials: Record<string, unknown>,
  connectionId: string,
  options: ThreadsProviderOptions,
): Promise<string | undefined> {
  const current = stringValue(credentials.accessToken);
  if (!current) return current;
  // No store → nowhere to persist a refreshed token; skip (matches behaviour
  // before this shipped and keeps store-less callers/tests unchanged).
  if (!options.connectionsStore) return current;
  if (accessTokenIsFresh(credentials, THREADS_TOKEN_REFRESH_SKEW_MS)) {
    return current;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  let legacyFallback = !options.connectionsStore.captureCredentialRefresh;
  try {
    // Capture authority BEFORE any exchange, never after a rotated token was
    // obtained. Non-owned stores retain their existing refresh behaviour.
    const capture = await options.connectionsStore.captureCredentialRefresh?.(connectionId, credentials);
    legacyFallback = capture === undefined;
    const signal = capture ? AbortSignal.timeout(12_000) : undefined;
    const before = capture ? await inspectThreadsRefreshGrant(current, fetchImpl, signal!) : undefined;
    const url = new URL(THREADS_REFRESH_ENDPOINT);
    url.searchParams.set("grant_type", "th_refresh_token");
    url.searchParams.set("access_token", current);
    signal?.throwIfAborted();
    const response = await fetchImpl(url.toString(), signal ? {signal,redirect:'error'} : undefined);
    const body = (capture ? await readOwnedRefreshResponse(response, signal!) : await response.json()) as ThreadsTokenResponse;
    if (!response.ok || typeof body?.access_token !== "string" || !body.access_token) throw Error("credential_refresh_response");
    const patch = credentialRefreshPatch({access_token:body.access_token,expires_in:body.expires_in});
    if (capture) {
      const after = await inspectThreadsRefreshGrant(body.access_token, fetchImpl, signal!);
      signal!.throwIfAborted();
      if (sameThreadsRefreshGrant(capture, before, after)) {
        // A stale/revoked/transferred capture must never fall back to an
        // unguarded write, nor use the newly obtained token for this request.
        if (!await options.connectionsStore.commitCredentialRefresh?.(capture, patch)) throw Error("credential_refresh_stale");
      } else {
        // Unverified rotations use the ordinary writer fence. Exact source
        // credentials prevent overwriting a concurrent re-OAuth grant.
        if (!await options.connectionsStore.compareAndUpdateCredentials?.(connectionId, capture.expectedCredentials, patch,
          {apiKeyId:capture.actor.keyFingerprint,provider:capture.provider})) throw Error("credential_refresh_stale");
      }
      return body.access_token;
    }
    await persistRefreshedCredentials(
      options.connectionsStore,
      connectionId,
      patch,
    );
    return body.access_token;
  } catch (error) {
    // No stale token may escape an owned capture failure or failed CAS.
    if (!legacyFallback) throw Error("credential_refresh_unavailable");
    console.error(
      "[threads] token refresh failed; using existing token",
      error instanceof Error ? error.message : error,
    );
    return current;
  }
}

export function createThreadsProvider(
  options: ThreadsProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configured = Boolean(
    options.appId && options.appSecret && options.redirectUri,
  );

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    // Threads media ids do not encode the public URL, so read it on request.
    getPostPermalink: (input: { postId: string; credentials: Record<string, unknown> }) =>
      readNativePermalink({
        fetchImpl,
        url: new URL(`https://graph.threads.net/v1.0/${input.postId}`),
        postId: input.postId,
        accessToken: input.credentials.accessToken,
        allowed: THREADS_PERMALINK,
      }),

    resolveStrictPublishTarget(credentials) {
      const id = resolveUserId(credentials);
      return id && /^\d+$/.test(id) ? { platform: "threads", kind: "account", id } : undefined;
    },
    async publishStrictPost(request, credentials) {
      const userId = resolveUserId(credentials);
      const accessToken = stringValue(credentials.accessToken);
      if (request.platform !== "threads" || !userId || !accessToken || (request.mediaUrls?.length ?? 0) > 1) throw new Error("Invalid reviewed Threads request");
      const container = await createContainer({ accessToken, userId, text: request.text,
        imageUrl: request.mediaUrls?.[0], fetchImpl, singleAttempt: true });
      const id = request.mediaUrls?.length
        ? await publishContainer({ accessToken, userId, creationId: container.id, fetchImpl }) : container.id;
      return { ok: true, provider: "threads", providerPostId: id, status: "published" };
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "threads") {
        throw new Error(
          `Threads provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (request.mediaUrls && request.mediaUrls.length > THREADS_CAROUSEL_MAX_ITEMS) {
        throw new Error(
          `Threads publish supports at most ${THREADS_CAROUSEL_MAX_ITEMS} media URLs`,
        );
      }
      if (!request.connectionId) {
        throw new Error("Threads publish requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Threads provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `Threads credentials not found for connection ${request.connectionId}`,
        );
      }
      const accessToken = await resolveThreadsAccessToken(
        credentials,
        request.connectionId,
        options,
      );
      if (!accessToken) {
        throw new Error(
          "Threads credentials missing accessToken; re-run the OAuth flow",
        );
      }
      const userId = resolveUserId(credentials);
      if (!userId) {
        throw new Error(
          "Threads credentials missing user id; re-run the OAuth flow",
        );
      }
      const text = stringValue(request.text);
      const mediaUrls = request.mediaUrls ?? [];

      // Two to twenty URLs publish one carousel post. Before this path existed
      // every multi-image request (including scheduled ones) failed outright.
      if (mediaUrls.length > 1) {
        const postId = await publishThreadsCarousel({
          accessToken,
          userId,
          text,
          mediaUrls,
          fetchImpl,
          sleep: options.sleep ?? defaultSleep,
          singleAttempt: request.connectorRetryPolicy === "single-attempt",
        });
        return { ok: true, provider: "threads", providerPostId: postId, status: "published" };
      }

      const imageUrl = mediaUrls[0];
      if (imageUrl && isThreadsVideoUrl(imageUrl)) {
        const mediaFetch = boundedThreadsMediaFetch(fetchImpl);
        const video = await createContainer({
          accessToken,
          userId,
          text,
          videoUrl: imageUrl,
          fetchImpl: mediaFetch,
          singleAttempt: request.connectorRetryPolicy === "single-attempt",
          retryTransient: request.connectorRetryPolicy === "single-attempt" ? undefined : { sleep: options.sleep ?? defaultSleep },
        });
        await waitForThreadsContainer({
          accessToken,
          containerId: video.id,
          video: true,
          fetchImpl: mediaFetch,
          sleep: options.sleep ?? defaultSleep,
        });
        const postId = await publishContainer({
          accessToken,
          userId: video.userId,
          creationId: video.id,
          fetchImpl: mediaFetch,
          requireConfirmedOutcome: true,
        });
        return { ok: true, provider: "threads", providerPostId: postId, status: "published" };
      }

      if (!text && !imageUrl) {
        throw new Error(
          "Threads publish requires either text or at least one mediaUrl",
        );
      }

      // Step 1: create container
      const container = await createContainer({
        accessToken,
        userId,
        text,
        imageUrl,
        fetchImpl,
        retryTransient: request.connectorRetryPolicy === "single-attempt" ? undefined : { sleep: options.sleep ?? defaultSleep },
      });

      // Meta's current Threads API supports publishing text posts directly from
      // the container call. The legacy two-step flow is still required for
      // media, but its `/threads_publish` step is rejected for some otherwise
      // valid text containers (400 "The requested resource does not exist").
      // `auto_publish_text=true` makes the successful container response the
      // post receipt, so do not send that unsupported second request.
      if (!imageUrl) {
        return {
          ok: true,
          provider: "threads",
          providerPostId: container.id,
          status: "published",
        };
      }

      // Step 2: publish container. A creation id is scoped to the Threads
      // identity that created it. If a legacy numeric id accepts container
      // creation but rejects publishing, retry the whole transaction via
      // `me`; retrying only `/threads_publish` with the original creation id
      // produces Meta's misleading "requested resource does not exist".
      let postId: string;
      try {
        postId = await publishContainer({
          accessToken,
          userId: container.userId,
          creationId: container.id,
          fetchImpl,
        });
      } catch (error) {
        if (!shouldRetryThreadsPublishTransaction(container.userId, error)) {
          throw error;
        }
        const fallbackContainer = await createContainer({
          accessToken,
          userId: "me",
          text,
          imageUrl,
          fetchImpl,
        });
        postId = await publishContainer({
          accessToken,
          userId: fallbackContainer.userId,
          creationId: fallbackContainer.id,
          fetchImpl,
        });
      }

      return {
        ok: true,
        provider: "threads",
        providerPostId: postId,
        status: "published",
      };
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.appId || !options.redirectUri) {
        throw new Error(
          "THREADS_APP_ID and THREADS_REDIRECT_URI are required to start Threads OAuth",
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

      const url = new URL("https://threads.net/oauth/authorize");
      url.searchParams.set("client_id", options.appId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", THREADS_OAUTH_SCOPES.join(","));
      url.searchParams.set("state", state);
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.appId || !options.appSecret || !options.redirectUri) {
        throw new Error("Threads OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("Threads OAuth requires a connections store");
      }

      const token = await exchangeToken({
        code: context.code,
        appId: options.appId,
        appSecret: options.appSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
      });

      const accessToken = token.access_token!;
      const tokenUserId = String(token.user_id ?? "");
      const user = await fetchUserInfo({ accessToken, userId: tokenUserId, fetchImpl });
      const userId = exactThreadsUserId(tokenUserId, stringValue(user.id)) ?? tokenUserId;

      const handle =
        stringValue(user.username) ??
        stringValue(user.name) ??
        stringValue(user.id) ??
        "Threads user";

      const connection = await options.connectionsStore.create({
        apiKeyId: context.apiKeyFingerprint,
        provider: "threads",
        handle,
        credentials: {
          accessToken,
          userId,
          expiresIn: token.expires_in,
          // Absolute expiry so resolveThreadsAccessToken's freshness gate works
          // from the first publish (otherwise it would attempt a refresh on
          // every post) and the health probe can reason about the token.
          expiresAt: expiresAtFromSeconds(token.expires_in),
          tokenType: token.token_type,
          user,
        },
      });

      return {
        ok: true,
        provider: "threads",
        user,
        connection,
        token: redactToken(token),
      };
    },
  };
}

async function exchangeToken(options: {
  code: string;
  appId: string;
  appSecret: string;
  redirectUri: string;
  fetchImpl: typeof fetch;
}): Promise<ThreadsTokenResponse & { access_token: string }> {
  const body = new URLSearchParams({
    client_id: options.appId,
    client_secret: options.appSecret,
    grant_type: "authorization_code",
    redirect_uri: options.redirectUri,
    code: options.code,
  });
  const response = await options.fetchImpl(
    "https://graph.threads.net/oauth/access_token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as ThreadsTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(
      `Threads token exchange failed: ${response.status}${formatProviderError(payload.error?.message)}`,
    );
  }
  // The auth-code grant above yields only a SHORT-lived token (~1h) with no
  // expires_in, so the stored credential would carry no expiry and the token
  // would silently die within the hour. Worse, every later publish would then
  // attempt a doomed th_refresh_token (that grant only renews long-lived
  // tokens) and ultimately fail with "Session has expired". Exchange it now for
  // a long-lived token (~60d) that carries expires_in and can self-renew.
  // Fail-safe: if the exchange fails, keep the short-lived token so the
  // connection still completes (it just won't outlive the hour).
  const longLived = await exchangeForLongLivedToken({
    shortLivedToken: payload.access_token,
    appSecret: options.appSecret,
    fetchImpl: options.fetchImpl,
  });
  if (longLived?.access_token) {
    return {
      ...payload,
      access_token: longLived.access_token,
      expires_in: longLived.expires_in,
      token_type: longLived.token_type ?? payload.token_type,
    };
  }
  return payload as ThreadsTokenResponse & { access_token: string };
}

/**
 * Exchange a short-lived Threads token for a long-lived one (~60 days) via the
 * th_exchange_token grant. The response carries `expires_in`, which is what lets
 * resolveThreadsAccessToken stamp `expiresAt` and keep the token renewed.
 * Fail-safe: returns undefined on any failure so connect falls back to the
 * short-lived token rather than hard-failing.
 */
async function exchangeForLongLivedToken(input: {
  shortLivedToken: string;
  appSecret: string;
  fetchImpl: typeof fetch;
}): Promise<ThreadsTokenResponse | undefined> {
  const url = new URL(THREADS_LONG_LIVED_EXCHANGE_ENDPOINT);
  url.searchParams.set("grant_type", "th_exchange_token");
  url.searchParams.set("client_secret", input.appSecret);
  url.searchParams.set("access_token", input.shortLivedToken);
  try {
    const response = await input.fetchImpl(url.toString());
    const payload = (await response
      .json()
      .catch(() => ({}))) as ThreadsTokenResponse;
    if (!response.ok || !payload.access_token) {
      console.error(
        "[threads] long-lived token exchange failed; keeping short-lived token",
        `${response.status}${formatProviderError(payload.error?.message)}`,
      );
      return undefined;
    }
    return payload;
  } catch (error) {
    console.error(
      "[threads] long-lived token exchange threw; keeping short-lived token",
      error instanceof Error ? error.message : error,
    );
    return undefined;
  }
}

async function fetchUserInfo(input: {
  accessToken: string;
  userId: string;
  fetchImpl: typeof fetch;
}): Promise<ThreadsUserInfo> {
  const errors: string[] = [];
  for (const url of threadsProfileUrls(input)) {
    const response = await input.fetchImpl(url.toString());
    const payload = (await response
      .json()
      .catch(() => ({}))) as ThreadsUserInfo & {
      error?: { message?: string };
    };
    if (response.ok && payload.id) return payload;
    errors.push(
      `${response.status}${formatProviderError(payload.error?.message)}`,
    );
  }
  throw new Error(
    `Threads user lookup failed: ${errors[errors.length - 1] ?? "unknown"}`,
  );
}

function threadsProfileUrls(input: {
  accessToken: string;
  userId: string;
}): URL[] {
  const fields = "id,username,name,threads_profile_picture_url";
  const meUrl = new URL("https://graph.threads.net/v1.0/me");
  meUrl.searchParams.set("fields", fields);
  meUrl.searchParams.set("access_token", input.accessToken);

  const urls = [meUrl];
  if (input.userId) {
    const userUrl = new URL(`https://graph.threads.net/v1.0/${input.userId}`);
    userUrl.searchParams.set("fields", fields);
    userUrl.searchParams.set("access_token", input.accessToken);
    urls.push(userUrl);
  }
  return urls;
}

async function createContainer(input: {
  accessToken: string;
  userId: string;
  text?: string;
  imageUrl?: string;
  videoUrl?: string;
  isCarouselItem?: boolean;
  children?: string[];
  fetchImpl: typeof fetch;
  singleAttempt?: boolean;
  /** Retry Threads' transient container-creation errors (media containers only). */
  retryTransient?: { sleep: (ms: number) => Promise<void> };
  /** Which container this is, for the failure message (e.g. "carousel item 2 of 4"). */
  label?: string;
}): Promise<{ id: string; userId: string }> {
  const params = new URLSearchParams();
  params.set("access_token", input.accessToken);
  if (input.children) {
    params.set("media_type", "CAROUSEL");
    params.set("children", input.children.join(","));
  } else if (input.videoUrl) {
    params.set("media_type", "VIDEO");
    params.set("video_url", input.videoUrl);
  } else if (input.imageUrl) {
    params.set("media_type", "IMAGE");
    params.set("image_url", input.imageUrl);
  } else {
    params.set("media_type", "TEXT");
    params.set("auto_publish_text", "true");
  }
  if (input.isCarouselItem) {
    params.set("is_carousel_item", "true");
  } else if (input.text) {
    params.set("text", input.text);
  }

  // A media container is unpublished until threads_publish, so retrying its
  // creation cannot double-post. TEXT containers auto-publish: never retried.
  const retry = params.get("media_type") === "TEXT" ? undefined : input.retryTransient;
  const errors: string[] = [];
  for (const userId of (input.singleAttempt ? [input.userId] : threadsPublishUserIds(input.userId))) {
    const url = new URL(`https://graph.threads.net/v1.0/${userId}/threads`);
    let response!: Response;
    let payload: { id?: string; error?: ThreadsApiError } = {};
    for (let attempt = 0; ; attempt += 1) {
      response = await input.fetchImpl(url.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params,
      });
      payload = (await response.json().catch(() => ({}))) as typeof payload;
      if (response.ok && payload.id) return { id: payload.id, userId };
      if (!retry || attempt >= THREADS_CONTAINER_RETRY_DELAYS_MS.length) break;
      if (!isTransientThreadsContainerError(response.status, payload.error)) break;
      await retry.sleep(THREADS_CONTAINER_RETRY_DELAYS_MS[attempt]!);
    }
    errors.push(
      `${response.status}${formatProviderError(payload.error?.message)}${threadsErrorDetail(input.label, payload.error)}`,
    );
    if (
      !shouldRetryThreadsMe(userId, response.status, payload.error?.message)
    ) {
      break;
    }
  }
  throw new Error(
    `Threads container creation failed: ${errors[errors.length - 1] ?? "unknown"}`,
  );
}

type ThreadsApiError = {
  message?: string;
  code?: number;
  error_subcode?: number;
  is_transient?: boolean;
  error_user_msg?: string;
  fbtrace_id?: string;
};

/** Which container failed plus Meta's codes, so a failed job says what to fix. */
function threadsErrorDetail(label: string | undefined, error: ThreadsApiError | undefined): string {
  const parts = [
    label,
    error?.error_user_msg ? `detail: ${error.error_user_msg}` : undefined,
    typeof error?.code === "number" ? `code ${error.code}` : undefined,
    typeof error?.error_subcode === "number" ? `subcode ${error.error_subcode}` : undefined,
    error?.fbtrace_id ? `trace ${error.fbtrace_id}` : undefined,
  ].filter(Boolean);
  return parts.length ? ` [${parts.join("; ")}]` : "";
}

/** Waits before the 2nd and 3rd container-creation attempts. */
export const THREADS_CONTAINER_RETRY_DELAYS_MS = [2_000, 5_000];

/**
 * Meta's own transient signals: is_transient, codes 1 (unknown error) and 2
 * (service unavailable), rate limits, server errors, and the bare
 * "An unknown error occurred" 400 Threads returns intermittently.
 */
function isTransientThreadsContainerError(status: number, error: ThreadsApiError | undefined): boolean {
  if (status === 429 || status >= 500) return true;
  if (error?.is_transient === true) return true;
  if (error?.code === 1 || error?.code === 2) return true;
  return /unknown error|unexpected error|temporarily unavailable|try again later/i.test(error?.message ?? "");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function boundedThreadsMediaFetch(fetchImpl: typeof fetch): typeof fetch {
  return (url, init) => fetchImpl(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}

/**
 * Threads carousel: one item container per URL (is_carousel_item), a
 * CAROUSEL parent carrying the text, then threads_publish on the parent.
 * Prepare children concurrently in input order. Once publication is sent,
 * an uncertain response must never cause a second carousel to be created.
 */
async function publishThreadsCarousel(input: {
  accessToken: string;
  userId: string;
  text?: string;
  mediaUrls: string[];
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  singleAttempt: boolean;
}): Promise<string> {
  const { accessToken, text, mediaUrls, sleep } = input;
  const fetchImpl = boundedThreadsMediaFetch(input.fetchImpl);
  const retryTransient = input.singleAttempt ? undefined : { sleep };
  const item = (mediaUrl: string, userId: string, singleAttempt: boolean, index: number) => {
    const video = isThreadsVideoUrl(mediaUrl);
    return createContainer({
      label: `carousel item ${index + 1} of ${mediaUrls.length}`,
      accessToken,
      userId,
      imageUrl: video ? undefined : mediaUrl,
      videoUrl: video ? mediaUrl : undefined,
      isCarouselItem: true,
      fetchImpl,
      singleAttempt,
      retryTransient,
    });
  };
  // The first item settles which identity (numeric id or `me`) Threads
  // accepts; the rest reuse it so every container shares one owner.
  const first = await item(mediaUrls[0]!, input.userId, input.singleAttempt, 0);
  const owner = first.userId;
  const rest = await Promise.all(mediaUrls.slice(1).map((url, i) => item(url, owner, true, i + 1)));
  const children = [first, ...rest].map((c) => c.id);
  await Promise.all(
    children.map((id, index) =>
      waitForThreadsContainer({ accessToken, containerId: id, video: isThreadsVideoUrl(mediaUrls[index]!), fetchImpl, sleep }),
    ),
  );
  const parent = await createContainer({ accessToken, userId: owner, text, children, fetchImpl, singleAttempt: true, retryTransient, label: "carousel" });
  await waitForThreadsContainer({ accessToken, containerId: parent.id, video: mediaUrls.some(isThreadsVideoUrl), fetchImpl, sleep });
  return publishContainer({
    accessToken,
    userId: owner,
    creationId: parent.id,
    fetchImpl,
    requireConfirmedOutcome: true,
  });
}

/** Wait for explicit readiness before submitting a container for publication. */
async function waitForThreadsContainer(input: {
  accessToken: string;
  containerId: string;
  video: boolean;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  const maxAttempts = input.video ? 9 : 6;
  const maxDelayMs = input.video ? 15_000 : 5_000;
  let delayMs = input.video ? 5_000 : 1_000;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const url = new URL(`https://graph.threads.net/v1.0/${input.containerId}`);
    url.searchParams.set("fields", "status,error_message");
    url.searchParams.set("access_token", input.accessToken);
    const response = await input.fetchImpl(url.toString());
    const payload = (await response.json().catch(() => ({}))) as {
      status?: string;
      error_message?: string;
    };
    if (!response.ok) throw new Error(`Threads media status lookup failed: ${response.status}`);
    const status = stringValue(payload.status);
    if (status === "FINISHED") return;
    if (status === "ERROR" || status === "EXPIRED") {
      throw new Error(
        `Threads media container ${status.toLowerCase()} before publish${payload.error_message ? `: ${payload.error_message}` : ""}`,
      );
    }
    if (status !== "IN_PROGRESS") throw new Error("Threads media container readiness could not be confirmed");
    if (attempt < maxAttempts - 1) {
      await input.sleep(delayMs);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
  throw new Error(`Threads media container not ready after ${maxAttempts} attempts`);
}

const THREADS_OUTCOME_UNCONFIRMED =
  "Threads media publication could not be confirmed. Check the original post on Threads before trying again.";

async function publishContainer(input: {
  accessToken: string;
  userId: string;
  creationId: string;
  fetchImpl: typeof fetch;
  requireConfirmedOutcome?: boolean;
}): Promise<string> {
  const params = new URLSearchParams();
  params.set("access_token", input.accessToken);
  params.set("creation_id", input.creationId);

  const url = new URL(
    `https://graph.threads.net/v1.0/${input.userId}/threads_publish`,
  );
  const response = await input.fetchImpl(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  }).catch((error: unknown) => {
    if (input.requireConfirmedOutcome) throw new PublishOutcomeUnknown(THREADS_OUTCOME_UNCONFIRMED);
    throw error;
  });
  const payload = ((await response.json().catch(() => ({}))) ?? {}) as {
    id?: string;
    error?: { message?: string };
  };
  if (response.ok && payload.id && (!input.requireConfirmedOutcome || !payload.error)) return payload.id;
  if (input.requireConfirmedOutcome && (response.ok || payload.id || response.status === 408 || response.status >= 500)) {
    // A terminal message also prevents the shared publish retry wrapper from
    // replaying an attempt that may have produced a post.
    throw new PublishOutcomeUnknown(THREADS_OUTCOME_UNCONFIRMED);
  }
  const error = new Error(
    `Threads publish failed: ${response.status}${formatProviderError(payload.error?.message)}`,
  );
  throw input.requireConfirmedOutcome ? Object.assign(error, { status: response.status }) : error;
}

function threadsPublishUserIds(userId: string): string[] {
  return userId && userId !== "me" ? [userId, "me"] : ["me"];
}

function shouldRetryThreadsMe(
  attemptedUserId: string,
  status: number,
  message: string | undefined,
): boolean {
  return (
    attemptedUserId !== "me" &&
    status === 400 &&
    /unsupported|does not exist|missing permissions|does not support/i.test(
      message ?? "",
    )
  );
}

function shouldRetryThreadsPublishTransaction(
  userId: string,
  error: unknown,
): boolean {
  return (
    userId !== "me" &&
    error instanceof Error &&
    /Threads publish failed: 400.*(?:unsupported|does not exist|missing permissions|does not support)/i.test(
      error.message,
    )
  );
}

function redactToken(token: ThreadsTokenResponse): Record<string, unknown> {
  return {
    expiresIn: token.expires_in,
    tokenType: token.token_type,
    userId: token.user_id,
  };
}

function resolveUserId(
  credentials: Record<string, unknown>,
): string | undefined {
  const direct = stringValue(credentials.userId);
  const user = credentials.user as Record<string, unknown> | undefined;
  const profileId = user ? stringValue(user.id) : undefined;
  return exactThreadsUserId(direct, profileId) ?? profileId;
}

/**
 * The token exchange returns `user_id` as a JSON number, and Threads ids are
 * larger than 2^53, so stored ids were rounded (…526 became …530). That id
 * does not exist. The `/me` profile id is an exact string; prefer it when it
 * is the same number as the stored id, and keep any other stored id unchanged.
 */
function exactThreadsUserId(
  stored: string | undefined,
  profileId: string | undefined,
): string | undefined {
  if (
    stored &&
    profileId &&
    stored !== profileId &&
    /^\d+$/.test(stored) &&
    /^\d+$/.test(profileId) &&
    Number(stored) === Number(profileId)
  ) {
    return profileId;
  }
  return stored;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

function formatProviderError(message?: string): string {
  return message ? ` (${message})` : "";
}
