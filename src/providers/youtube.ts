import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { randomBytes } from "node:crypto";
import { fetchSafePublicUrl } from "../lib/ssrf.js";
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
import {
  accessTokenIsFresh,
  credentialRefreshPatch,
  expiresAtFromSeconds,
  persistRefreshedCredentials,
  type LoginRefresher,
  withRefreshTimeout,
} from "./credential-refresh.js";

export type YouTubeProviderOptions = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
};

type YouTubeTokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

type YouTubeChannelInfo = {
  id?: string;
  snippet?: {
    title?: string;
    description?: string;
  };
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "youtube",
  name: "YouTube",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.youtube,
    platforms: ["youtube"],
    supportsPublishText: false,
    supportsMedia: true,
    supportsSchedule: false,
  },
};

export function createYouTubeProvider(
  options: YouTubeProviderOptions = {},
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

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.mediaUrls && request.mediaUrls.length > 1) {
        throw new Error("YouTube publish supports at most 1 media URL");
      }
      if (request.platform !== "youtube") {
        throw new Error(
          `YouTube provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (!request.connectionId) {
        throw new Error("YouTube publish requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "YouTube provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `YouTube credentials not found for connection ${request.connectionId}`,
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
          "YouTube credentials missing accessToken; re-run the OAuth flow",
        );
      }

      const videoUrl = request.mediaUrls?.[0];
      if (!videoUrl) {
        throw new Error("YouTube publish requires a video URL in mediaUrls[0]");
      }
      const title =
        stringValue(request.text)?.split("\n")[0]?.slice(0, 100) ?? "Untitled";
      const description = stringValue(request.text) ?? "";
      const privacyStatus = resolveYouTubePrivacyStatus(request.privacyLevel);

      const videoId = await uploadVideo({
        accessToken,
        videoUrl,
        title,
        description,
        privacyStatus,
        fetchImpl,
        mediaFetchImpl: options.fetchImpl,
      });

      return {
        ok: true,
        provider: "youtube",
        providerPostId: videoId,
        status: "published",
      };
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.clientId || !options.redirectUri) {
        throw new Error(
          "YOUTUBE_CLIENT_ID and YOUTUBE_REDIRECT_URI are required to start YouTube OAuth",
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
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set(
        "scope",
        "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
      );
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
      url.searchParams.set("state", state);
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.clientId || !options.clientSecret || !options.redirectUri) {
        throw new Error("YouTube OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("YouTube OAuth requires a connections store");
      }

      const token = await exchangeToken({
        code: context.code,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
      });
      const channel = await fetchChannelInfo(token.access_token, fetchImpl);
      const handle =
        stringValue(channel.snippet?.title) ??
        stringValue(channel.id) ??
        "YouTube channel";

      const connection = await options.connectionsStore.create({
        apiKeyId: context.apiKeyFingerprint,
        provider: "youtube",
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
          channelId: channel.id,
          channel,
        },
      });

      return {
        ok: true,
        provider: "youtube",
        user: { id: channel.id, title: channel.snippet?.title },
        connection,
        token: redactToken(token),
      };
    },
  };
}

async function exchangeToken(input: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl: typeof fetch;
}): Promise<
  Required<Pick<YouTubeTokenResponse, "access_token">> & YouTubeTokenResponse
> {
  const params = new URLSearchParams({
    code: input.code,
    client_id: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
    grant_type: "authorization_code",
  });
  const res = await input.fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as YouTubeTokenResponse;
  if (!res.ok || !json.access_token) {
    throw new Error(
      `YouTube token exchange failed: ${res.status} ${formatProviderError(
        json.error_description ?? json.error,
      )}`,
    );
  }
  return json as Required<Pick<YouTubeTokenResponse, "access_token">> &
    YouTubeTokenResponse;
}

async function resolveAccessToken(input: {
  connectionId?: string;
  credentials: Record<string, unknown>;
  options: YouTubeProviderOptions;
  fetchImpl: typeof fetch;
}): Promise<string | undefined> {
  if (accessTokenIsFresh(input.credentials)) {
    return stringValue(input.credentials.accessToken);
  }
  const refreshToken = stringValue(input.credentials.refreshToken);
  if (refreshToken && input.options.clientId && input.options.clientSecret) {
    const refreshed = await refreshAccessToken({
      clientId: input.options.clientId,
      clientSecret: input.options.clientSecret,
      refreshToken,
      fetchImpl: input.fetchImpl,
    });
    if (refreshed.access_token) {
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

/** Background keepalive for YouTube logins; see {@link LoginRefresher}. */
export function createYouTubeLoginRefresher(
  options: Pick<YouTubeProviderOptions, "clientId" | "clientSecret" | "fetchImpl">,
): LoginRefresher | undefined {
  const { clientId, clientSecret } = options;
  if (!clientId || !clientSecret) return undefined;
  return async (refreshToken, now) =>
    credentialRefreshPatch(
      await refreshAccessToken({
        clientId,
        clientSecret,
        refreshToken,
        fetchImpl: withRefreshTimeout(options.fetchImpl ?? fetch),
      }),
      now,
    );
}

async function refreshAccessToken(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl: typeof fetch;
}): Promise<YouTubeTokenResponse> {
  const params = new URLSearchParams({
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken,
    grant_type: "refresh_token",
  });
  const res = await input.fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as YouTubeTokenResponse;
  if (!res.ok || !json.access_token) {
    // Keep Google's error code: a dead refresh token comes back as
    // invalid_grant with a description as bare as "Bad Request".
    throw new Error(
      `YouTube token refresh failed: ${res.status} ${formatProviderError(
        [json.error, json.error_description].filter(Boolean).join(": "),
      )}`,
    );
  }
  return json;
}

async function fetchChannelInfo(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<YouTubeChannelInfo> {
  const res = await fetchImpl(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  const json = (await res.json().catch(() => ({}))) as {
    items?: YouTubeChannelInfo[];
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(
      `YouTube channel lookup failed: ${res.status} ${formatProviderError(
        json.error?.message,
      )}`,
    );
  }
  return json.items?.[0] ?? {};
}

async function uploadVideo(input: {
  accessToken: string;
  videoUrl: string;
  title: string;
  description: string;
  privacyStatus: string;
  fetchImpl: typeof fetch;
  mediaFetchImpl?: typeof fetch;
}): Promise<string> {
  // Refuse to fetch private/internal addresses server-side (SSRF guard).
  const videoRes = await fetchSafePublicUrl(input.videoUrl, {
    protocols: ["http:", "https:"],
    fetchImpl: input.mediaFetchImpl,
  });
  if (!videoRes.ok) {
    await videoRes.body?.cancel();
    throw new Error(
      `Failed to fetch source video (${videoRes.status}) from ${input.videoUrl}`,
    );
  }
  const contentType = videoRes.headers.get("content-type") ?? "video/mp4";
  const videoBytes = await videoRes.arrayBuffer();

  const metadata = {
    snippet: {
      title: input.title,
      description: input.description,
    },
    status: {
      privacyStatus: input.privacyStatus,
    },
  };

  // Initiate resumable upload
  const initRes = await input.fetchImpl(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": contentType,
        "X-Upload-Content-Length": String(videoBytes.byteLength),
      },
      body: JSON.stringify(metadata),
    },
  );
  if (!initRes.ok) {
    const errBody = await initRes.json().catch(() => ({}));
    throw new Error(
      `YouTube upload init failed: ${initRes.status} ${formatProviderError(
        (errBody as { error?: { message?: string } }).error?.message,
      )}`,
    );
  }
  const uploadUrl = initRes.headers.get("location");
  if (!uploadUrl) {
    throw new Error("YouTube upload init missing Location header");
  }

  // PUT video bytes
  const putRes = await input.fetchImpl(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(videoBytes.byteLength),
    },
    body: videoBytes,
  });
  const putJson = (await putRes.json().catch(() => ({}))) as {
    id?: string;
    error?: { message?: string };
  };
  if (!putRes.ok || !putJson.id) {
    throw new Error(
      `YouTube upload failed: ${putRes.status} ${formatProviderError(
        putJson.error?.message,
      )}`,
    );
  }
  return putJson.id;
}

function redactToken(token: YouTubeTokenResponse): Record<string, unknown> {
  return {
    expiresIn: token.expires_in,
    scope: token.scope,
    tokenType: token.token_type,
    hasRefreshToken: Boolean(token.refresh_token),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resolveYouTubePrivacyStatus(value: string | undefined): string {
  if (value === "public" || value === "unlisted" || value === "private") {
    return value;
  }
  return "private";
}

function formatProviderError(message?: string | null): string {
  return message ? `(${message})` : "";
}
