import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { randomBytes } from "node:crypto";
import { fetchSafePublicUrl } from "../lib/ssrf.js";
import { isVideoMediaUrl } from "../lib/media-url.js";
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
  ProviderPublishStatus,
} from "./types.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import {
  accessTokenIsFresh,
  credentialRefreshPatch,
  expiresAtFromSeconds,
  persistRefreshedCredentials,
  refreshTokenIsFresh,
  type LoginRefresher,
  withRefreshTimeout,
} from "./credential-refresh.js";

export type TikTokProviderOptions = {
  clientKey?: string;
  clientSecret?: string;
  redirectUri?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
  /**
   * Turns a customer image URL into a short-lived URL on a TikTok-verified
   * origin (see lib/tiktok-photo-relay.ts). Photo posts are unavailable
   * without it, because TikTok only pulls photos from verified URL prefixes.
   */
  photoUrlSigner?: (sourceUrl: string) => string;
};

/** TikTok photo mode: up to 35 JPEG/WebP images, pulled by TikTok. */
export const TIKTOK_PHOTO_MAX_ITEMS = 35;
const TIKTOK_PHOTO_DESCRIPTION_MAX = 4000;
const TIKTOK_PHOTO_TITLE_MAX = 90;
const TIKTOK_IMAGE_URL_PATTERN = /\.(jpe?g|webp|png)([?#]|$)/i;

type TikTokTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_expires_in?: number;
  open_id?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

type TikTokUserInfoResponse = {
  data?: {
    user?: {
      open_id?: string;
      union_id?: string;
      avatar_url?: string;
      display_name?: string;
    };
  };
  error?: { code?: string; message?: string };
};

type TikTokDirectPostResponse = {
  data?: {
    publish_id?: string;
    upload_url?: string;
  };
  error?: {
    code?: string;
    message?: string;
    log_id?: string;
  };
};

type TikTokCreatorInfoResponse = {
  data?: {
    creator_username?: string;
    creator_nickname?: string;
    privacy_level_options?: string[];
    comment_disabled?: boolean;
    duet_disabled?: boolean;
    stitch_disabled?: boolean;
    max_video_post_duration_sec?: number;
  };
  error?: {
    code?: string;
    message?: string;
    log_id?: string;
  };
};

export type TikTokCreatorInfo = Required<
  Pick<NonNullable<TikTokCreatorInfoResponse["data"]>, "privacy_level_options">
> &
  NonNullable<TikTokCreatorInfoResponse["data"]>;

type TikTokPublishStatusResponse = {
  data?: {
    status?: string;
    fail_reason?: string;
    publicaly_available_post_id?: Array<string | number>;
    uploaded_bytes?: number;
    downloaded_bytes?: number;
  };
  error?: {
    code?: string;
    message?: string;
    log_id?: string;
  };
};

export type TikTokPublishStatus = {
  publishId: string;
  status: string;
  failReason?: string;
  publiclyAvailablePostIds: string[];
  uploadedBytes?: number;
  downloadedBytes?: number;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "tiktok",
  name: "TikTok",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.tiktok,
    platforms: ["tiktok"],
    supportsPublishText: false,
    supportsMedia: true,
    supportsSchedule: false,
  },
};

export function createTikTokProvider(
  options: TikTokProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configured = Boolean(
    options.clientKey && options.clientSecret && options.redirectUri,
  );

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "tiktok") {
        throw new Error(
          `TikTok provider cannot publish to platform "${request.platform}"`,
        );
      }
      const requestedMedia = request.mediaUrls ?? [];
      const hasVideo = requestedMedia.some(isVideoMediaUrl);
      if (hasVideo && (requestedMedia.length > 1 || request.tiktokMediaType === "photo")) {
        throw new Error(
          "TikTok publish supports at most 1 media URL for a video; photo posts take 1 to 35 images and no video",
        );
      }
      if (requestedMedia.length > TIKTOK_PHOTO_MAX_ITEMS) {
        throw new Error(
          `TikTok publish supports at most ${TIKTOK_PHOTO_MAX_ITEMS} media URLs`,
        );
      }
      // Several URLs (no video) are a photo post. A single URL stays on the
      // video path unless it plainly names an image, so extensionless video
      // URLs keep working as before.
      const photoPost = request.tiktokMediaType === "photo" || (
        requestedMedia.length > 1
          ? !hasVideo
          : requestedMedia.length === 1 && TIKTOK_IMAGE_URL_PATTERN.test(requestedMedia[0]!)
      );
      const photoTitle = photoPost ? request.subject?.trim() : undefined;
      if (photoTitle && photoTitle.length > TIKTOK_PHOTO_TITLE_MAX) {
        throw new Error(`TikTok photo post title exceeds ${TIKTOK_PHOTO_TITLE_MAX} UTF-16 code units`);
      }
      if (
        photoPost &&
        request.text.length > TIKTOK_PHOTO_DESCRIPTION_MAX
      ) {
        throw new Error(
          `TikTok photo post description exceeds ${TIKTOK_PHOTO_DESCRIPTION_MAX} UTF-16 code units`,
        );
      }
      if (
        !photoPost &&
        request.publishMode !== "draft" &&
        request.text.length > 2200
      ) {
        throw new Error("TikTok Direct Post caption exceeds 2200 UTF-16 code units");
      }
      if (photoPost && !options.photoUrlSigner) {
        throw new Error(
          "TikTok photo posts are not configured on this server",
        );
      }
      if (!request.connectionId) {
        throw new Error("TikTok publish requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "TikTok provider has no credential resolver configured",
        );
      }

      const videoUrl = request.mediaUrls?.[0];
      if (!videoUrl) {
        throw new Error(
          photoPost
            ? "TikTok photo publishing requires at least one image URL in mediaUrls[]"
            : "TikTok publish requires at least one video URL in mediaUrls[]",
        );
      }

      const publishMode = request.publishMode ?? "direct";
      // The production app has not passed TikTok's public Direct Post audit.
      if (publishMode === "direct" && !request.privacyLevel?.trim()) {
        throw new Error("TikTok direct post requires an explicit privacyLevel. Select Only me.");
      }
      if (publishMode === "direct" && request.privacyLevel !== "SELF_ONLY") {
        throw new Error("TikTok Direct Post is private-only until TikTok approves public posting. Select Only me.");
      }
      if (publishMode === "direct" && request.brandContentToggle) {
        throw new Error("TikTok branded content requires Everyone or Friends visibility and is unavailable for private Direct Post.");
      }

      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `TikTok credentials not found for connection ${request.connectionId}`,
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
          "TikTok credentials missing accessToken; re-run the OAuth flow",
        );
      }

      if (
        publishMode === "draft" &&
        hasKnownScope(credentials.scope) &&
        !hasScope(credentials.scope, "video.upload")
      ) {
        throw new Error(
          "TikTok draft upload requires the video.upload scope; reconnect TikTok from the dashboard to grant draft uploads.",
        );
      }

      if (photoPost) {
        const photoImages = requestedMedia.map((url) =>
          options.photoUrlSigner!(url),
        );
        const publishId = await postPhotosFromUrls({
          accessToken,
          photoImages,
          title: photoTitle,
          description: request.text || undefined,
          mode: publishMode,
          privacyLevel: request.privacyLevel,
          allowComment: request.allowComment,
          brandContentToggle: request.brandContentToggle,
          brandOrganicToggle: request.brandOrganicToggle,
          isAiGenerated: request.isAiGenerated,
          fetchImpl,
        });
        return {
          ok: true,
          provider: "tiktok",
          providerPostId: publishId,
          status: "queued",
        };
      }

      const publishId =
        publishMode === "draft"
          ? await uploadDraftFromUrl({
              accessToken,
              videoUrl,
              fetchImpl,
              mediaFetchImpl: options.fetchImpl,
            })
          : await directPostFromUrl({
              accessToken,
              videoUrl,
              title: request.text || undefined,
              privacyLevel: request.privacyLevel,
              allowComment: request.allowComment,
              allowDuet: request.allowDuet,
              allowStitch: request.allowStitch,
              brandContentToggle: request.brandContentToggle,
              brandOrganicToggle: request.brandOrganicToggle,
              isAiGenerated: request.isAiGenerated,
              fetchImpl,
              mediaFetchImpl: options.fetchImpl,
            });

      return {
        ok: true,
        provider: "tiktok",
        providerPostId: publishId,
        status: "queued",
      };
    },

    async getPublishStatus({ connectionId, providerPostId }) {
      if (!options.resolveCredentials) {
        throw new Error(
          "TikTok provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(connectionId);
      if (!credentials) {
        throw new Error(
          `TikTok credentials not found for connection ${connectionId}`,
        );
      }
      const accessToken = await resolveAccessToken({
        connectionId,
        credentials,
        options,
        fetchImpl,
      });
      if (!accessToken) {
        throw new Error(
          "TikTok credentials missing accessToken; reconnect TikTok.",
        );
      }
      const status = await fetchTikTokPublishStatus({
        accessToken,
        publishId: providerPostId,
        fetchImpl,
      });
      return normalizeTikTokPublishStatus(status);
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.clientKey || !options.redirectUri) {
        throw new Error(
          "TIKTOK_CLIENT_KEY and TIKTOK_REDIRECT_URI are required to start TikTok OAuth",
        );
      }

      const state = encodeProviderState({
        apiKeyFingerprint: context.apiKeyFingerprint,
        nonce: randomBytes(16).toString("hex"),
        returnTo: context.returnTo,
      });
      const url = new URL("https://www.tiktok.com/v2/auth/authorize/");
      url.searchParams.set("client_key", options.clientKey);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set(
        "scope",
        "user.info.basic,video.publish,video.upload",
      );
      url.searchParams.set("state", state);
      // Always show TikTok's authorization page. Without this, a browser
      // already signed in to one TikTok account silently re-authorizes that
      // account, so a second account can never be connected or reconnected.
      url.searchParams.set("disable_auto_auth", "1");
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.clientKey || !options.clientSecret || !options.redirectUri) {
        throw new Error("TikTok OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("TikTok OAuth requires a connections store");
      }

      const token = await exchangeToken({
        code: context.code,
        clientKey: options.clientKey,
        clientSecret: options.clientSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
      });
      const user = await fetchUserInfo(token.access_token, fetchImpl);
      const openId = stringValue(user.open_id) ?? token.open_id;
      const handle =
        stringValue(user.display_name) ?? openId ?? "TikTok account";
      const connection = await options.connectionsStore.create({
        apiKeyId: context.apiKeyFingerprint,
        provider: "tiktok",
        handle,
        credentials: {
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresIn: token.expires_in,
          expiresAt: expiresAtFromSeconds(token.expires_in),
          refreshExpiresIn: token.refresh_expires_in,
          refreshTokenExpiresAt: expiresAtFromSeconds(token.refresh_expires_in),
          openId,
          scope: token.scope,
          tokenType: token.token_type,
          user,
        },
      });

      return {
        ok: true,
        provider: "tiktok",
        user,
        connection,
        token: redactToken(token),
      };
    },
  };
}

function encodeProviderState(payload: {
  apiKeyFingerprint: string;
  nonce: string;
  returnTo?: string;
}): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

async function exchangeToken(options: {
  code: string;
  clientKey: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl: typeof fetch;
}): Promise<
  Required<Pick<TikTokTokenResponse, "access_token">> & TikTokTokenResponse
> {
  const body = new URLSearchParams({
    client_key: options.clientKey,
    client_secret: options.clientSecret,
    code: options.code,
    grant_type: "authorization_code",
    redirect_uri: options.redirectUri,
  });
  const response = await options.fetchImpl(
    "https://open.tiktokapis.com/v2/oauth/token/",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(
      `TikTok token exchange failed: ${response.status}${formatProviderError(payload.error_description ?? payload.error)}`,
    );
  }
  return payload as Required<Pick<TikTokTokenResponse, "access_token">> &
    TikTokTokenResponse;
}

async function resolveAccessToken(input: {
  connectionId?: string;
  credentials: Record<string, unknown>;
  options: TikTokProviderOptions;
  fetchImpl: typeof fetch;
}): Promise<string | undefined> {
  if (accessTokenIsFresh(input.credentials)) {
    return stringValue(input.credentials.accessToken);
  }
  const refreshToken = stringValue(input.credentials.refreshToken);
  if (refreshToken && input.options.clientKey && input.options.clientSecret) {
    if (!refreshTokenIsFresh(input.credentials)) {
      throw new Error(
        "TikTok refresh token has expired; reconnect TikTok from the dashboard to keep publishing.",
      );
    }
    const refreshed = await refreshTikTokToken({
      clientKey: input.options.clientKey,
      clientSecret: input.options.clientSecret,
      refreshToken,
      fetchImpl: input.fetchImpl,
    });
    if (refreshed.access_token) {
      // TikTok rotates the refresh token on refresh — persist the new one.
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
 * Background keepalive for TikTok logins; see {@link LoginRefresher}. TikTok
 * rotates the refresh token, so callers must persist the returned patch.
 */
export function createTikTokLoginRefresher(
  options: Pick<TikTokProviderOptions, "clientKey" | "clientSecret" | "fetchImpl">,
): LoginRefresher | undefined {
  const { clientKey, clientSecret } = options;
  if (!clientKey || !clientSecret) return undefined;
  return async (refreshToken, now) =>
    credentialRefreshPatch(
      await refreshTikTokToken({
        clientKey,
        clientSecret,
        refreshToken,
        fetchImpl: withRefreshTimeout(options.fetchImpl ?? fetch),
      }),
      now,
    );
}

async function refreshTikTokToken(options: {
  clientKey: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl: typeof fetch;
}): Promise<TikTokTokenResponse> {
  const body = new URLSearchParams({
    client_key: options.clientKey,
    client_secret: options.clientSecret,
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
  });
  const response = await options.fetchImpl(
    "https://open.tiktokapis.com/v2/oauth/token/",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(
      `TikTok token refresh failed: ${response.status}${formatProviderError(payload.error_description ?? payload.error)}`,
    );
  }
  return payload;
}

async function fetchUserInfo(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const url = new URL("https://open.tiktokapis.com/v2/user/info/");
  url.searchParams.set("fields", "open_id,union_id,avatar_url,display_name");
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokUserInfoResponse;
  if (!response.ok || !payload.data?.user) {
    throw new Error(
      `TikTok user lookup failed: ${response.status}${formatProviderError(payload.error?.message ?? payload.error?.code)}`,
    );
  }
  return payload.data.user;
}

/** TikTok pulls videos hosted on Social Fanout’s verified origin. */
async function directPostFromUrl(input: {
  accessToken: string;
  videoUrl: string;
  title?: string;
  privacyLevel?: string;
  allowComment?: boolean;
  allowDuet?: boolean;
  allowStitch?: boolean;
  brandContentToggle?: boolean;
  brandOrganicToggle?: boolean;
  isAiGenerated?: boolean;
  fetchImpl: typeof fetch;
  mediaFetchImpl?: typeof fetch;
}): Promise<string> {
  const creatorInfo = await fetchTikTokCreatorInfo({
    accessToken: input.accessToken,
    fetchImpl: input.fetchImpl,
  });
  const privacyLevel = selectPrivacyLevel(
    input.privacyLevel,
    creatorInfo.privacy_level_options,
  );
  const sourceUrl = new URL(input.videoUrl);
  if (sourceUrl.username || sourceUrl.password) throw new Error("TikTok video URLs cannot include credentials.");
  const hosted = sourceUrl.origin === "https://socialfanout.com";
  const media = hosted ? undefined : await downloadVideoForUpload(input.videoUrl, input.mediaFetchImpl);
  const plan = media ? planUploadChunks(media.size) : undefined;
  const body = {
    post_info: {
      title: input.title ?? "",
      privacy_level: privacyLevel,
      disable_duet: creatorInfo.duet_disabled
        ? true
        : !(input.allowDuet ?? false),
      disable_comment: creatorInfo.comment_disabled
        ? true
        : !(input.allowComment ?? false),
      disable_stitch: creatorInfo.stitch_disabled
        ? true
        : !(input.allowStitch ?? false),
      brand_content_toggle: input.brandContentToggle ?? false,
      brand_organic_toggle: input.brandOrganicToggle ?? false,
      is_aigc: input.isAiGenerated ?? false,
    },
    source_info: media && plan ? {
      source: "FILE_UPLOAD",
      video_size: media.size,
      chunk_size: plan.chunkSize,
      total_chunk_count: plan.totalChunks,
    } : { source: "PULL_FROM_URL", video_url: sourceUrl.href },
  };

  const response = await input.fetchImpl(
    "https://open.tiktokapis.com/v2/post/publish/video/init/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify(body),
    },
  );

  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokDirectPostResponse;
  const publishId = stringValue(payload.data?.publish_id);
  const uploadUrl = stringValue(payload.data?.upload_url);
  if (!response.ok || (payload.error?.code && payload.error.code !== "ok") || !publishId || (!hosted && !uploadUrl)) {
    throw new Error(
      `TikTok direct post failed: ${response.status}${formatProviderError(payload.error)}`,
    );
  }
  if (media && plan && uploadUrl) {
    await uploadVideoChunks({ uploadUrl, media, plan, fetchImpl: input.fetchImpl });
  }
  return publishId;
}

/**
 * TikTok photo mode (Content Posting API, media_type PHOTO). TikTok only
 * accepts PULL_FROM_URL for photos, from URL prefixes the app has verified, so
 * `photoImages` are relay URLs on our own verified origin. The first image is
 * the cover. Direct Post needs a fresh creator-info privacy choice; draft
 * (MEDIA_UPLOAD) sends the photos to the creator's TikTok inbox.
 */
async function postPhotosFromUrls(input: {
  accessToken: string;
  photoImages: string[];
  title?: string;
  description?: string;
  mode: "direct" | "draft";
  privacyLevel?: string;
  allowComment?: boolean;
  brandContentToggle?: boolean;
  brandOrganicToggle?: boolean;
  isAiGenerated?: boolean;
  fetchImpl: typeof fetch;
}): Promise<string> {
  let postInfo: Record<string, unknown>;
  if (input.mode === "draft") {
    postInfo = { ...(input.title ? { title: input.title } : {}), description: input.description ?? "" };
  } else {
    const creatorInfo = await fetchTikTokCreatorInfo({
      accessToken: input.accessToken,
      fetchImpl: input.fetchImpl,
    });
    const privacyLevel = selectPrivacyLevel(
      input.privacyLevel,
      creatorInfo.privacy_level_options,
    );
    postInfo = {
      ...(input.title ? { title: input.title } : {}),
      description: input.description ?? "",
      privacy_level: privacyLevel,
      disable_comment: creatorInfo.comment_disabled
        ? true
        : !(input.allowComment ?? false),
      auto_add_music: true,
      brand_content_toggle: input.brandContentToggle ?? false,
      brand_organic_toggle: input.brandOrganicToggle ?? false,
    };
  }
  const body = {
    media_type: "PHOTO",
    post_mode: input.mode === "draft" ? "MEDIA_UPLOAD" : "DIRECT_POST",
    is_aigc: input.isAiGenerated ?? false,
    post_info: postInfo,
    source_info: {
      source: "PULL_FROM_URL",
      photo_images: input.photoImages,
      photo_cover_index: 0,
    },
  };
  const response = await input.fetchImpl(
    "https://open.tiktokapis.com/v2/post/publish/content/init/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify(body),
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokDirectPostResponse;
  const publishId = stringValue(payload.data?.publish_id);
  const providerError = payload.error?.code && payload.error.code !== "ok";
  if (!response.ok || providerError || !publishId) {
    throw new Error(
      `TikTok photo post failed: ${response.status}${formatProviderError(payload.error)}`,
    );
  }
  return publishId;
}

async function uploadDraftFromUrl(input: {
  accessToken: string;
  videoUrl: string;
  fetchImpl: typeof fetch;
  mediaFetchImpl?: typeof fetch;
}): Promise<string> {
  const media = await downloadVideoForUpload(
    input.videoUrl,
    input.mediaFetchImpl,
  );
  const plan = planUploadChunks(media.size);
  const body = {
    source_info: {
      source: "FILE_UPLOAD",
      video_size: media.size,
      chunk_size: plan.chunkSize,
      total_chunk_count: plan.totalChunks,
    },
  };

  const response = await input.fetchImpl(
    "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify(body),
    },
  );

  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokDirectPostResponse;
  const publishId = stringValue(payload.data?.publish_id);
  const uploadUrl = stringValue(payload.data?.upload_url);
  if (!response.ok || !publishId || !uploadUrl) {
    throw new Error(
      `TikTok draft upload failed: ${response.status}${formatProviderError(payload.error)}`,
    );
  }
  await uploadVideoChunks({
    uploadUrl,
    media,
    plan,
    fetchImpl: input.fetchImpl,
  });
  return publishId;
}

type DownloadedVideo = {
  buffer: Buffer;
  size: number;
  mimeType: string;
};

type ChunkPlan = {
  chunkSize: number;
  totalChunks: number;
};

// TikTok FILE_UPLOAD chunk rules: each non-final chunk must be 5-64 MB and the
// final chunk carries the remainder. Files <= 64 MB go up as a single whole
// chunk; larger files use 32 MB chunks so the final (chunk + remainder) stays
// under the 64 MB per-chunk ceiling.
const TIKTOK_MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const TIKTOK_MULTI_CHUNK_BYTES = 32 * 1024 * 1024;

/**
 * Download the source video so it can be sent to TikTok via FILE_UPLOAD. Using
 * FILE_UPLOAD (instead of PULL_FROM_URL) means TikTok never fetches the URL
 * itself, so the caller's media can live on ANY domain with no per-domain URL
 * ownership verification — in sandbox or production.
 */
async function downloadVideoForUpload(
  videoUrl: string,
  fetchImpl?: typeof fetch,
): Promise<DownloadedVideo> {
  const response = await fetchSafePublicUrl(videoUrl, { fetchImpl });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `TikTok upload could not download the video (${response.status}) from ${videoUrl}`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error("TikTok upload: the downloaded video is empty.");
  }
  const rawType = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  const mimeType =
    rawType && rawType.startsWith("video/") ? rawType : "video/mp4";
  return { buffer, size: buffer.length, mimeType };
}

/** Plan FILE_UPLOAD chunking for a given byte size (see chunk rules above). */
function planUploadChunks(size: number): ChunkPlan {
  if (size <= TIKTOK_MAX_CHUNK_BYTES) {
    return { chunkSize: size, totalChunks: 1 };
  }
  const chunkSize = TIKTOK_MULTI_CHUNK_BYTES;
  const totalChunks = Math.floor(size / chunkSize);
  return { chunkSize, totalChunks };
}

/**
 * PUT the video bytes to the TikTok-provided upload_url. The final chunk's range
 * runs to the last byte so it absorbs any remainder, matching total_chunk_count.
 */
async function uploadVideoChunks(input: {
  uploadUrl: string;
  media: DownloadedVideo;
  plan: ChunkPlan;
  fetchImpl: typeof fetch;
}): Promise<void> {
  const { buffer, size, mimeType } = input.media;
  const { chunkSize, totalChunks } = input.plan;
  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * chunkSize;
    const end = index === totalChunks - 1 ? size - 1 : start + chunkSize - 1;
    const chunk = buffer.subarray(start, end + 1);
    const response = await input.fetchImpl(input.uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": mimeType,
        "Content-Length": String(chunk.length),
        "Content-Range": `bytes ${start}-${end}/${size}`,
      },
      body: new Uint8Array(chunk),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `TikTok video upload failed on chunk ${index + 1}/${totalChunks}: ${response.status}${detail ? ` ${detail.slice(0, 200)}` : ""}`,
      );
    }
  }
}

export async function fetchTikTokCreatorInfo(input: {
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<TikTokCreatorInfo> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(
    "https://open.tiktokapis.com/v2/post/publish/creator_info/query/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
    },
  );

  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokCreatorInfoResponse;
  const options = payload.data?.privacy_level_options;
  const providerError = payload.error?.code && payload.error.code !== "ok";
  if (
    !response.ok ||
    providerError ||
    !Array.isArray(options) ||
    options.length === 0
  ) {
    throw new Error(
      `TikTok creator info failed: ${response.status}${formatProviderError(payload.error)}`,
    );
  }
  return {
    ...payload.data,
    privacy_level_options: options,
  };
}

function selectPrivacyLevel(
  requested: string | undefined,
  options: string[],
): string {
  if (typeof requested !== "string" || !requested.trim()) {
    throw new Error(
      "TikTok direct post requires an explicit privacyLevel selected from the latest creator-info options.",
    );
  }
  if (!options.includes(requested)) {
    throw new Error(
      "TikTok privacyLevel is no longer available. Refresh creator info and explicitly select an available privacy option before posting.",
    );
  }
  return requested;
}

function redactToken(token: TikTokTokenResponse): Record<string, unknown> {
  return {
    expiresIn: token.expires_in,
    refreshExpiresIn: token.refresh_expires_in,
    openId: token.open_id,
    scope: token.scope,
    tokenType: token.token_type,
  };
}

export async function fetchTikTokPublishStatus(input: {
  accessToken: string;
  publishId: string;
  fetchImpl?: typeof fetch;
}): Promise<TikTokPublishStatus> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(
    "https://open.tiktokapis.com/v2/post/publish/status/fetch/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({ publish_id: input.publishId }),
    },
  );

  const payload = (await response
    .json()
    .catch(() => ({}))) as TikTokPublishStatusResponse;
  const providerError = payload.error?.code && payload.error.code !== "ok";
  if (!response.ok || providerError || !payload.data?.status) {
    throw new Error(
      `TikTok status fetch failed: ${response.status}${formatProviderError(payload.error)}`,
    );
  }

  return {
    publishId: input.publishId,
    status: payload.data.status,
    ...(payload.data.fail_reason
      ? { failReason: payload.data.fail_reason }
      : {}),
    publiclyAvailablePostIds: (
      payload.data.publicaly_available_post_id ?? []
    ).map(String),
    ...(typeof payload.data.uploaded_bytes === "number"
      ? { uploadedBytes: payload.data.uploaded_bytes }
      : {}),
    ...(typeof payload.data.downloaded_bytes === "number"
      ? { downloadedBytes: payload.data.downloaded_bytes }
      : {}),
  };
}

export function normalizeTikTokPublishStatus(
  status: TikTokPublishStatus,
): ProviderPublishStatus {
  if (status.status === "PUBLISH_COMPLETE") {
    return {
      status: "published",
      providerStatus: status.status,
    };
  }
  if (status.status === "FAILED") {
    return {
      status: "failed",
      providerStatus: status.status,
      message:
        status.failReason?.trim() ||
        "TikTok failed after accepting the publish.",
    };
  }
  if (status.status === "SEND_TO_USER_INBOX") {
    return {
      status: "action_required",
      providerStatus: status.status,
      message:
        "TikTok delivered this draft to the connected account. Open TikTok Inbox/Activity and finish or dismiss it.",
    };
  }
  return {
    status: "processing",
    providerStatus: status.status,
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasKnownScope(scope: unknown): boolean {
  return typeof scope === "string" && scope.trim() !== "";
}

function hasScope(scope: unknown, requiredScope: string): boolean {
  if (!hasKnownScope(scope)) return false;
  return String(scope)
    .split(/[\s,]+/)
    .includes(requiredScope);
}

function formatProviderError(
  error?: string | { code?: string; message?: string; log_id?: string },
): string {
  if (!error) return "";
  if (typeof error === "string") return error ? ` (${error})` : "";
  const parts = [
    error.code,
    error.message,
    error.log_id ? `log_id=${error.log_id}` : undefined,
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(": ")})` : "";
}
