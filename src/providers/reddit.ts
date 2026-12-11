import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { randomBytes } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import {
  accessTokenIsFresh,
  credentialRefreshPatch,
  expiresAtFromSeconds,
  persistRefreshedCredentials,
  type LoginRefresher,
  withRefreshTimeout,
} from "./credential-refresh.js";
import type {
  OAuthCallbackContext,
  OAuthCallbackResult,
  OAuthProvider,
  OAuthStartContext,
  OAuthStartResult,
  ProviderDescriptor,
} from "./types.js";

export type RedditProviderOptions = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  userAgent?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
};

type RedditTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string | number;
  error_description?: string;
  message?: string;
  reason?: string;
};

type RedditUser = {
  id?: string;
  name?: string;
  icon_img?: string;
};

type RedditSubmitResponse = {
  json?: {
    errors?: Array<[string, string, string?]>;
    data?: {
      id?: string;
      name?: string;
      url?: string;
    };
  };
  message?: string;
  reason?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "reddit",
  name: "Reddit",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.reddit,
    strictPublish: { version: "strict-v1", minMedia: 0, maxMedia: 0, receipt: "provider_reported" },
    platforms: ["reddit"],
    supportsPublishText: true,
    supportsMedia: true,
    supportsSchedule: false,
  },
};

const defaultUserAgent = "social-publisher-api/0.1.0 (socialfanout.com)";

export function createRedditProvider(
  options: RedditProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const userAgent = options.userAgent ?? defaultUserAgent;
  const configured = Boolean(
    options.clientId && options.clientSecret && options.redirectUri,
  );

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishStrictPost(request, credentials) {
      return createRedditProvider({ ...options, connectionsStore: undefined,
        clientId: undefined, clientSecret: undefined,
        resolveCredentials: async (id) => id === request.connectionId ? structuredClone(credentials) : undefined,
      }).publishPost(request);
    },

    resolveStrictPublishTarget(credentials) {
      const user = credentials.user as Record<string, unknown> | undefined;
      const username = stringValue(user?.name);
      const id = normalizeRedditTarget(stringValue(credentials.defaultSubreddit) ?? stringValue(credentials.defaultTarget) ?? (username ? `u_${username}` : undefined));
      return id ? { platform: "reddit", kind: "profile", id, pageId: id, label: id } : undefined;
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.mediaUrls && request.mediaUrls.length > 1) {
        throw new Error("Reddit publish supports at most 1 media URL");
      }
      if (request.platform !== "reddit") {
        throw new Error(
          `Reddit provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (!request.connectionId) {
        throw new Error("Reddit publish requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Reddit provider has no credential resolver configured",
        );
      }

      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `Reddit credentials not found for connection ${request.connectionId}`,
        );
      }
      const accessToken = await resolveAccessToken({
        connectionId: request.connectionId,
        credentials,
        options,
        fetchImpl,
        userAgent,
      });
      if (!accessToken) {
        throw new Error(
          "Reddit credentials missing accessToken; re-run the OAuth flow",
        );
      }

      const target = resolveTarget(request, credentials);
      if (!target) {
        throw new Error(
          'Reddit publish requires pageId as a subreddit or profile target, for example "postfizz" or "u_postfizz"',
        );
      }
      const text = stringValue(request.text);
      if (!text) throw new Error("Reddit publish requires text");

      const submitted = await submitRedditPost({
        accessToken,
        fetchImpl,
        mediaUrl: request.mediaUrls?.[0],
        target,
        text,
        userAgent,
      });

      return {
        ok: true,
        provider: "reddit",
        providerPostId: submitted,
        status: "published",
      };
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.clientId || !options.redirectUri) {
        throw new Error(
          "REDDIT_CLIENT_ID and REDDIT_REDIRECT_URI are required to start Reddit OAuth",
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

      const url = new URL("https://www.reddit.com/api/v1/authorize");
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("state", state);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("duration", "permanent");
      url.searchParams.set("scope", "identity submit");
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.clientId || !options.clientSecret || !options.redirectUri) {
        throw new Error("Reddit OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("Reddit OAuth requires a connections store");
      }

      const token = await exchangeAuthorizationCode({
        code: context.code,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
        userAgent,
      });
      const user = await fetchCurrentUser({
        accessToken: token.access_token,
        fetchImpl,
        userAgent,
      });
      const handle = stringValue(user.name) ?? "Reddit user";
      const connection = await options.connectionsStore.create({
        apiKeyId: context.apiKeyFingerprint,
        provider: "reddit",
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
        provider: "reddit",
        user,
        connection,
        token: redactToken(token),
      };
    },
  };
}

async function resolveAccessToken(input: {
  connectionId?: string;
  credentials: Record<string, unknown>;
  options: RedditProviderOptions;
  fetchImpl: typeof fetch;
  userAgent: string;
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
      userAgent: input.userAgent,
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

async function exchangeAuthorizationCode(options: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl: typeof fetch;
  userAgent: string;
}): Promise<
  Required<Pick<RedditTokenResponse, "access_token">> & RedditTokenResponse
> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    redirect_uri: options.redirectUri,
  });
  const payload = await tokenRequest({
    body,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    fetchImpl: options.fetchImpl,
    userAgent: options.userAgent,
  });
  if (!payload.access_token) {
    throw new Error("Reddit token exchange failed: missing access_token");
  }
  return payload as Required<Pick<RedditTokenResponse, "access_token">> &
    RedditTokenResponse;
}

/** Background keepalive for Reddit logins; see {@link LoginRefresher}. */
export function createRedditLoginRefresher(
  options: Pick<
    RedditProviderOptions,
    "clientId" | "clientSecret" | "fetchImpl" | "userAgent"
  >,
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
        userAgent: options.userAgent ?? defaultUserAgent,
      }),
      now,
    );
}

async function refreshAccessToken(options: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl: typeof fetch;
  userAgent: string;
}): Promise<RedditTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
  });
  return tokenRequest({
    body,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    fetchImpl: options.fetchImpl,
    userAgent: options.userAgent,
  });
}

async function tokenRequest(options: {
  body: URLSearchParams;
  clientId: string;
  clientSecret: string;
  fetchImpl: typeof fetch;
  userAgent: string;
}): Promise<RedditTokenResponse> {
  const response = await options.fetchImpl(
    "https://www.reddit.com/api/v1/access_token",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(
          `${options.clientId}:${options.clientSecret}`,
          "utf8",
        ).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": options.userAgent,
      },
      body: options.body,
    },
  );
  const rawPayload = await readResponseText(response);
  const payload = parseRedditTokenPayload(rawPayload);
  if (!response.ok || typeof payload === "string") {
    const message =
      typeof payload === "string"
        ? compactProviderText(payload)
        : redditTokenErrorMessage(payload);
    throw new Error(
      `Reddit token exchange failed: ${response.status}${formatProviderError(
        message,
      )}`,
    );
  }
  if (payload.error) {
    throw new Error(
      `Reddit token exchange failed: ${response.status}${formatProviderError(
        redditTokenErrorMessage(payload),
      )}`,
    );
  }
  return payload;
}

async function readResponseText(response: Response): Promise<string> {
  if (typeof response.text === "function") {
    return response.text().catch(() => "");
  }
  const json = await response.json().catch(() => undefined);
  return json === undefined ? "" : JSON.stringify(json);
}

function parseRedditTokenPayload(
  rawPayload: string,
): RedditTokenResponse | string {
  const trimmed = rawPayload.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed) as RedditTokenResponse;
  } catch {
    return trimmed;
  }
}

function compactProviderText(value: string): string | undefined {
  const compacted = value.replace(/\s+/g, " ").trim();
  return compacted ? compacted.slice(0, 240) : undefined;
}

function redditTokenErrorMessage(
  payload: RedditTokenResponse,
): string | undefined {
  const values = [
    payload.error_description,
    payload.message,
    payload.reason,
    payload.error,
  ];
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

async function fetchCurrentUser(options: {
  accessToken: string;
  fetchImpl: typeof fetch;
  userAgent: string;
}): Promise<RedditUser> {
  const response = await options.fetchImpl(
    "https://oauth.reddit.com/api/v1/me",
    {
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        "User-Agent": options.userAgent,
      },
    },
  );
  const payload = (await response.json().catch(() => ({}))) as RedditUser & {
    message?: string;
  };
  if (!response.ok || !payload.name) {
    throw new Error(
      `Reddit user lookup failed: ${response.status}${formatProviderError(
        payload.message ?? (payload.name ? undefined : "missing username"),
      )}`,
    );
  }
  return payload;
}

async function submitRedditPost(input: {
  accessToken: string;
  fetchImpl: typeof fetch;
  mediaUrl?: string;
  target: string;
  text: string;
  userAgent: string;
}): Promise<string> {
  const content = splitPostText(input.text);
  const body = new URLSearchParams({
    api_type: "json",
    kind: input.mediaUrl ? "link" : "self",
    sr: input.target,
    title: content.title,
    sendreplies: "true",
  });
  if (input.mediaUrl) {
    body.set("url", input.mediaUrl);
  } else {
    body.set("text", content.body);
  }

  const response = await input.fetchImpl(
    "https://oauth.reddit.com/api/submit",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": input.userAgent,
      },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as RedditSubmitResponse;
  const apiError = payload.json?.errors?.[0];
  const providerPostId =
    stringValue(payload.json?.data?.name) ??
    stringValue(payload.json?.data?.id) ??
    stringValue(payload.json?.data?.url);
  if (!response.ok || apiError || !providerPostId) {
    const message = apiError
      ? apiError.filter(Boolean).join(": ")
      : (payload.reason ?? payload.message);
    throw new Error(
      `Reddit post submit failed: ${response.status}${formatProviderError(
        message,
      )}`,
    );
  }
  return providerPostId;
}

function splitPostText(text: string): { title: string; body: string } {
  const trimmed = text.trim();
  const [firstLine = trimmed, ...rest] = trimmed.split(/\r?\n/);
  const title = firstLine.replace(/\s+/g, " ").trim().slice(0, 300);
  const body = rest.join("\n").trim() || trimmed;
  return { title: title || "Social Fanout update", body };
}

function resolveTarget(
  request: PublishRequest,
  credentials: Record<string, unknown>,
): string | undefined {
  return normalizeRedditTarget(
    stringValue(request.pageId) ??
      (request.accountId !== request.connectionId
        ? stringValue(request.accountId)
        : undefined) ??
      stringValue(credentials.defaultSubreddit) ??
      stringValue(credentials.defaultTarget),
  );
}

function normalizeRedditTarget(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let target = value.trim();
  target = target.replace(/^https?:\/\/(www\.)?reddit\.com\//i, "");
  target = target.replace(/^\/+|\/+$/g, "");
  target = target.replace(/^r\//i, "");
  target = target.replace(/^user\//i, "u/");
  if (/^u\//i.test(target)) {
    target = `u_${target.slice(2)}`;
  }
  if (/^u_[A-Za-z0-9_-]{3,20}$/.test(target)) return target;
  if (/^[A-Za-z0-9_]{3,21}$/.test(target)) return target;
  return undefined;
}

function redactToken(token: RedditTokenResponse): Record<string, unknown> {
  return {
    expiresIn: token.expires_in,
    scope: token.scope,
    tokenType: token.token_type,
    hasRefreshToken: Boolean(token.refresh_token),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function formatProviderError(message?: string): string {
  return message ? ` (${message})` : "";
}
