import { randomBytes } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type { ConnectionsStore, PublicConnection } from "../lib/connections-store.js";
import type {
  OAuthCallbackContext,
  OAuthCallbackResult,
  OAuthProvider,
  OAuthStartContext,
  OAuthStartResult,
  ProviderDescriptor,
} from "./types.js";

export const TIKTOK_COMMENTS_PROVIDER_ID = "tiktok_comments";
export const DEFAULT_TIKTOK_BUSINESS_API_VERSION = "v1.3";
export const TIKTOK_COMMENTS_OAUTH_SCOPES = [
  "user.info.basic",
  "video.list",
  "comment.list",
  "comment.list.manage",
] as const;

const TIKTOK_BUSINESS_API_BASE_URL =
  "https://business-api.tiktok.com/open_api";
const TIKTOK_ACCOUNT_AUTHORIZATION_URL =
  "https://ads.tiktok.com/marketing_api/auth";

/** A rejection is safe to retry; an unknown write outcome must stay claimed. */
export class TikTokCommentsRequestError extends Error {
  constructor(
    readonly outcome: "rejected" | "unknown",
    message: string,
    readonly httpStatus?: number,
    readonly providerCode?: number,
  ) {
    super(message);
    this.name = "TikTokCommentsRequestError";
  }
}

const TIKTOK_COMMENTS_REQUEST_TIMEOUT_MS = 15_000;

export type TikTokCommentsConnectionCredentials = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshTokenExpiresAt: number;
  openId: string;
  businessId: string;
  scope: string[];
  tokenType: string;
  useCase: "comments";
  grantState: "active" | "reconnect_required";
  displayName?: string;
  username?: string;
};

export type TikTokBusinessComment = {
  id: string;
  videoId: string;
  text?: string;
  authorId?: string;
  authorName?: string;
  createdAt?: string;
  hidden?: boolean;
};

export type TikTokCommentsProviderOptions = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  apiVersion?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

type TikTokBusinessApiEnvelope = {
  code?: number;
  message?: string;
  request_id?: string;
  data?: Record<string, unknown>;
};

type TikTokBusinessTokenData = {
  access_token?: string;
  expires_in?: number;
  open_id?: string;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
  token_type?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: TIKTOK_COMMENTS_PROVIDER_ID,
  name: "TikTok Comments",
  kind: "native",
  capabilities: {
    // Engagement-only: do not let the publishing provider resolver select it.
    platforms: [],
    supportsPublishText: false,
    supportsMedia: false,
    supportsSchedule: false,
  },
};

export function createTikTokCommentsProvider(
  options: TikTokCommentsProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const apiVersion = normalizeApiVersion(
    options.apiVersion ?? DEFAULT_TIKTOK_BUSINESS_API_VERSION,
  );
  const configured = Boolean(
    options.clientId &&
      options.clientSecret &&
      options.redirectUri &&
      options.connectionsStore,
  );

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishPost(_request: PublishRequest): Promise<PublishResult> {
      throw new Error(
        "TikTok Comments is an engagement-only provider and cannot publish posts",
      );
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      assertCommentsUseCase(context.useCase);
      if (!options.clientId || !options.redirectUri) {
        throw new Error(
          "TIKTOK_COMMENTS_CLIENT_ID and TIKTOK_COMMENTS_REDIRECT_URI are required",
        );
      }
      const state = Buffer.from(
        JSON.stringify({
          apiKeyFingerprint: context.apiKeyFingerprint,
          nonce: randomBytes(16).toString("hex"),
          returnTo: context.returnTo,
          useCase: "comments",
        }),
        "utf8",
      ).toString("base64url");
      const url = new URL(TIKTOK_ACCOUNT_AUTHORIZATION_URL);
      url.searchParams.set("app_id", options.clientId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("scope", TIKTOK_COMMENTS_OAUTH_SCOPES.join(","));
      url.searchParams.set("state", state);
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      assertCommentsUseCase(context.useCase);
      if (
        !options.clientId ||
        !options.clientSecret ||
        !options.redirectUri ||
        !options.connectionsStore
      ) {
        throw new Error("TikTok Comments OAuth is not configured");
      }

      const token = await exchangeTikTokBusinessToken({
        authCode: context.code,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        redirectUri: options.redirectUri,
        apiVersion,
        fetchImpl,
      });
      const grantedScopes = parseScopeList(token.scope);
      const missingScopes = TIKTOK_COMMENTS_OAUTH_SCOPES.filter(
        (scope) => !grantedScopes.includes(scope),
      );
      if (missingScopes.length > 0) {
        throw new Error(
          `TikTok authorization did not grant required comment permissions: ${missingScopes.join(", ")}`,
        );
      }
      if (!token.open_id) {
        throw new Error("TikTok token response did not include open_id");
      }
      const profile = await getTikTokBusinessProfile({
        accessToken: token.access_token,
        businessId: token.open_id,
        apiVersion,
        fetchImpl,
      });
      const displayName =
        stringValue(profile.display_name) ??
        stringValue(profile.username) ??
        token.open_id;
      const credentials: TikTokCommentsConnectionCredentials = {
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        expiresAt: now() + token.expires_in * 1_000,
        refreshTokenExpiresAt:
          now() + token.refresh_token_expires_in * 1_000,
        openId: token.open_id,
        businessId: token.open_id,
        scope: grantedScopes,
        tokenType: token.token_type || "Bearer",
        useCase: "comments",
        grantState: "active",
        ...(stringValue(profile.display_name)
          ? { displayName: stringValue(profile.display_name) }
          : {}),
        ...(stringValue(profile.username)
          ? { username: stringValue(profile.username) }
          : {}),
      };
      const connection = await persistTikTokCommentsConnection({
        store: options.connectionsStore,
        apiKeyFingerprint: context.apiKeyFingerprint,
        handle: displayName,
        credentials,
      });

      return {
        ok: true,
        provider: TIKTOK_COMMENTS_PROVIDER_ID,
        user: {
          openId: token.open_id,
          displayName,
          username: stringValue(profile.username),
        },
        connection: connection as unknown as Record<string, unknown>,
        token: {
          expiresIn: token.expires_in,
          refreshTokenExpiresIn: token.refresh_token_expires_in,
          scope: grantedScopes,
          tokenType: token.token_type,
        },
      };
    },
  };
}

export function parseTikTokCommentsConnectionCredentials(
  value: Record<string, unknown> | undefined,
): TikTokCommentsConnectionCredentials | undefined {
  if (!value) return undefined;
  const accessToken = stringValue(value.accessToken);
  const refreshToken = stringValue(value.refreshToken);
  const openId = stringValue(value.openId);
  const businessId = stringValue(value.businessId);
  const tokenType = stringValue(value.tokenType) ?? "Bearer";
  const scope = Array.isArray(value.scope)
    ? value.scope.filter((item): item is string => typeof item === "string")
    : parseScopeList(stringValue(value.scope));
  const expiresAt = numberValue(value.expiresAt);
  const refreshTokenExpiresAt = numberValue(value.refreshTokenExpiresAt);
  const grantState =
    value.grantState === "active" || value.grantState === "reconnect_required"
      ? value.grantState
      : undefined;
  if (
    !accessToken ||
    !refreshToken ||
    !openId ||
    !businessId ||
    expiresAt === undefined ||
    refreshTokenExpiresAt === undefined ||
    value.useCase !== "comments" ||
    !grantState
  ) {
    return undefined;
  }
  return {
    accessToken,
    refreshToken,
    expiresAt,
    refreshTokenExpiresAt,
    openId,
    businessId,
    scope,
    tokenType,
    useCase: "comments",
    grantState,
    ...(stringValue(value.displayName)
      ? { displayName: stringValue(value.displayName) }
      : {}),
    ...(stringValue(value.username)
      ? { username: stringValue(value.username) }
      : {}),
  };
}

export function hasActiveTikTokCommentsGrant(
  credentials: TikTokCommentsConnectionCredentials | undefined,
  now = Date.now(),
): boolean {
  if (
    !credentials ||
    credentials.grantState !== "active" ||
    credentials.openId !== credentials.businessId ||
    credentials.expiresAt <= now
  ) {
    return false;
  }
  const scopes = new Set(credentials.scope);
  return TIKTOK_COMMENTS_OAUTH_SCOPES.every((scope) => scopes.has(scope));
}

export async function refreshTikTokCommentsCredentials(input: {
  credentials: TikTokCommentsConnectionCredentials;
  connectionId: string;
  clientId: string;
  clientSecret: string;
  connectionsStore: ConnectionsStore;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<TikTokCommentsConnectionCredentials> {
  const now = input.now ?? Date.now;
  const hasRequiredScopes = TIKTOK_COMMENTS_OAUTH_SCOPES.every((scope) =>
    input.credentials.scope.includes(scope),
  );
  // Refresh can renew this exact authorized grant, not restore revoked or
  // missing permissions or move an existing connection to another account.
  if (
    input.credentials.grantState !== "active" ||
    input.credentials.openId !== input.credentials.businessId ||
    !hasRequiredScopes
  ) {
    throw new Error(
      "TikTok Comments grant is incomplete or inactive; reconnect TikTok Comments.",
    );
  }
  if (input.credentials.expiresAt > now() + 60_000) {
    return input.credentials;
  }
  if (input.credentials.refreshTokenExpiresAt <= now()) {
    throw new Error(
      "TikTok Comments refresh token expired; reconnect TikTok Comments.",
    );
  }
  const token = await refreshTikTokBusinessToken({
    refreshToken: input.credentials.refreshToken,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    apiVersion: normalizeApiVersion(
      input.apiVersion ?? DEFAULT_TIKTOK_BUSINESS_API_VERSION,
    ),
    fetchImpl: input.fetchImpl ?? fetch,
  });
  if (token.open_id !== input.credentials.openId) {
    throw new Error(
      "TikTok Comments refresh changed the authorized account; reconnect TikTok Comments.",
    );
  }
  const refreshedScopes = parseScopeList(token.scope);
  if (
    !TIKTOK_COMMENTS_OAUTH_SCOPES.every((scope) => refreshedScopes.includes(scope))
  ) {
    throw new Error(
      "TikTok Comments refresh did not retain required permissions; reconnect TikTok Comments.",
    );
  }
  const refreshed: TikTokCommentsConnectionCredentials = {
    ...input.credentials,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: now() + token.expires_in * 1_000,
    refreshTokenExpiresAt:
      now() + token.refresh_token_expires_in * 1_000,
    scope: refreshedScopes,
    tokenType: token.token_type || "Bearer",
    grantState: "active",
  };
  if (!input.connectionsStore.updateCredentials) {
    throw new Error(
      "TikTok Comments token refresh cannot be saved by this connections store",
    );
  }
  await input.connectionsStore.updateCredentials(input.connectionId, refreshed);
  return refreshed;
}

export async function listTikTokBusinessVideoIds(input: {
  accessToken: string;
  businessId: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
}): Promise<string[]> {
  const url = businessApiUrl(
    input.apiVersion,
    "/business/video/list/",
  );
  url.searchParams.set("business_id", input.businessId);
  url.searchParams.set(
    "fields",
    JSON.stringify(["item_id", "caption", "create_time"]),
  );
  const data = await requestTikTokBusiness({
    url,
    accessToken: input.accessToken,
    fetchImpl: input.fetchImpl ?? fetch,
  });
  const rows = arrayValue(
    data.videos ??
      data.video_list ??
      data.list ??
      data.item_list ??
      data.items,
  );
  return rows
    .map((row) => stringValue(row.item_id ?? row.video_id ?? row.id))
    .filter((value): value is string => Boolean(value));
}

export async function listTikTokBusinessComments(input: {
  accessToken: string;
  businessId: string;
  videoId: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
}): Promise<TikTokBusinessComment[]> {
  const url = businessApiUrl(
    input.apiVersion,
    "/business/comment/list/",
  );
  url.searchParams.set("business_id", input.businessId);
  url.searchParams.set("video_id", input.videoId);
  url.searchParams.set("status", "ALL");
  const data = await requestTikTokBusiness({
    url,
    accessToken: input.accessToken,
    fetchImpl: input.fetchImpl ?? fetch,
  });
  const rows = arrayValue(
    data.comments ?? data.comment_list ?? data.list ?? data.items,
  );
  return rows
    .map((row) => parseTikTokBusinessComment(row, input.videoId))
    .filter((comment): comment is TikTokBusinessComment => Boolean(comment));
}

export async function replyToTikTokBusinessComment(input: {
  accessToken: string;
  businessId: string;
  videoId: string;
  commentId: string;
  text: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<string> {
  const data = await requestTikTokBusiness({
    url: businessApiUrl(
      input.apiVersion,
      "/business/comment/reply/create/",
    ),
    accessToken: input.accessToken,
    timeoutMs: input.timeoutMs,
    method: "POST",
    body: {
      business_id: input.businessId,
      video_id: input.videoId,
      comment_id: input.commentId,
      text: input.text,
    },
    fetchImpl: input.fetchImpl ?? fetch,
  });
  const reply =
    recordValue(data.comment) ??
    recordValue(data.reply) ??
    recordValue(data.comment_info);
  const replyId = stringValue(
    data.comment_id ??
      data.reply_id ??
      data.id ??
      reply?.comment_id ??
      reply?.reply_id ??
      reply?.id,
  );
  if (!replyId) {
    throw new TikTokCommentsRequestError(
      "unknown",
      "TikTok comment reply returned no confirmed reply identifier",
    );
  }
  return replyId;
}

export async function setTikTokBusinessCommentHidden(input: {
  accessToken: string;
  businessId: string;
  videoId: string;
  commentId: string;
  hidden: boolean;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  await requestTikTokBusiness({
    url: businessApiUrl(input.apiVersion, "/business/comment/hide/"),
    accessToken: input.accessToken,
    method: "POST",
    body: {
      business_id: input.businessId,
      video_id: input.videoId,
      comment_id: input.commentId,
      action: input.hidden ? "HIDE" : "UNHIDE",
    },
    fetchImpl: input.fetchImpl ?? fetch,
  });
}

async function exchangeTikTokBusinessToken(input: {
  authCode: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  apiVersion: string;
  fetchImpl: typeof fetch;
}): Promise<Required<TikTokBusinessTokenData>> {
  return requestTikTokBusinessToken(
    businessApiUrl(input.apiVersion, "/tt_user/oauth2/token/"),
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      grant_type: "authorization_code",
      auth_code: input.authCode,
      redirect_uri: input.redirectUri,
    },
    input.fetchImpl,
  );
}

async function refreshTikTokBusinessToken(input: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  apiVersion: string;
  fetchImpl: typeof fetch;
}): Promise<Required<TikTokBusinessTokenData>> {
  return requestTikTokBusinessToken(
    businessApiUrl(input.apiVersion, "/tt_user/oauth2/refresh_token/"),
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
    },
    input.fetchImpl,
  );
}

async function requestTikTokBusinessToken(
  url: URL,
  body: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Required<TikTokBusinessTokenData>> {
  const { response, envelope } = await fetchTikTokBusinessEnvelope(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    fetchImpl,
  );
  const data = (envelope.data ?? {}) as TikTokBusinessTokenData;
  if (
    !response.ok ||
    envelope.code !== 0 ||
    !data.access_token ||
    !data.refresh_token ||
    typeof data.expires_in !== "number" ||
    typeof data.refresh_token_expires_in !== "number" ||
    !data.open_id ||
    !data.scope ||
    !data.token_type
  ) {
    throw new Error(
      tikTokBusinessError("TikTok token exchange failed", response, envelope),
    );
  }
  return data as Required<TikTokBusinessTokenData>;
}

async function getTikTokBusinessProfile(input: {
  accessToken: string;
  businessId: string;
  apiVersion: string;
  fetchImpl: typeof fetch;
}): Promise<Record<string, unknown>> {
  const url = businessApiUrl(input.apiVersion, "/business/get/");
  url.searchParams.set("business_id", input.businessId);
  url.searchParams.set(
    "fields",
    JSON.stringify(["display_name", "username"]),
  );
  return requestTikTokBusiness({
    url,
    accessToken: input.accessToken,
    fetchImpl: input.fetchImpl,
  });
}

async function requestTikTokBusiness(input: {
  url: URL;
  accessToken: string;
  fetchImpl: typeof fetch;
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<Record<string, unknown>> {
  const { response, envelope } = await fetchTikTokBusinessEnvelope(
    input.url,
    {
      method: input.method ?? "GET",
      headers: {
        "Access-Token": input.accessToken,
        ...(input.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(input.body ? { body: JSON.stringify(input.body) } : {}),
    },
    input.fetchImpl,
    input.timeoutMs,
  );
  const data = recordValue(envelope.data);
  if (!response.ok || envelope.code !== 0 || !data) {
    // A parsed, explicit non-408 client-error rejection is the only safe
    // provider failure to release. 2xx API errors and 5xx may be ambiguous;
    // never infer rejection from an HTTP status embedded in an error string.
    const rejected =
      response.status >= 400 && response.status < 500 &&
      response.status !== 408 && Number.isInteger(envelope.code) &&
      envelope.code !== 0;
    throw new TikTokCommentsRequestError(
      rejected ? "rejected" : "unknown",
      `TikTok API for Business request ${rejected ? "rejected" : "outcome unknown"}: HTTP ${response.status}`,
      response.status,
      typeof envelope.code === "number" ? envelope.code : undefined,
    );
  }
  return data;
}

async function fetchTikTokBusinessEnvelope(
  url: URL,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs = TIKTOK_COMMENTS_REQUEST_TIMEOUT_MS,
): Promise<{ response: Response; envelope: TikTokBusinessApiEnvelope }> {
  const controller = new AbortController();
  const boundedTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, TIKTOK_COMMENTS_REQUEST_TIMEOUT_MS)
      : TIKTOK_COMMENTS_REQUEST_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TikTokCommentsRequestError(
        "unknown", "TikTok request timed out; outcome unknown",
      ));
    }, boundedTimeout);
  });
  try {
    // Race the entire response body as well as headers. An injected or broken
    // transport that ignores abort cannot leave the caller waiting forever.
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, {
          ...init, signal: controller.signal, redirect: "error",
        });
        const body: unknown = await response.json();
        const envelope = recordValue(body);
        if (!envelope) {
          throw new TikTokCommentsRequestError(
            "unknown", "TikTok response was malformed; outcome unknown",
          );
        }
        return { response, envelope: envelope as TikTokBusinessApiEnvelope };
      })(),
      deadline,
    ]);
  } catch (error) {
    if (error instanceof TikTokCommentsRequestError) throw error;
    // Do not expose a transport error that could contain credentials or URLs.
    throw new TikTokCommentsRequestError(
      "unknown", "TikTok request or response failed; outcome unknown",
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function persistTikTokCommentsConnection(input: {
  store: ConnectionsStore;
  apiKeyFingerprint: string;
  handle: string;
  credentials: TikTokCommentsConnectionCredentials;
}): Promise<PublicConnection> {
  const rows =
    (await input.store.listByProvider?.(TIKTOK_COMMENTS_PROVIDER_ID)) ?? [];
  // Every API key is independent: only this key's row for the account is
  // reauthorized; other keys may hold their own connection to it.
  const existing = rows.find((row) => {
    if (row.apiKeyId !== input.apiKeyFingerprint) return false;
    const parsed = parseTikTokCommentsConnectionCredentials(row.credentials);
    return parsed?.openId === input.credentials.openId;
  });
  if (!existing) {
    return input.store.create({
      apiKeyId: input.apiKeyFingerprint,
      provider: TIKTOK_COMMENTS_PROVIDER_ID,
      handle: input.handle,
      credentials: input.credentials,
    });
  }
  if (!input.store.updateCredentials) {
    throw new Error(
      "TikTok Comments cannot be reauthorized because credential updates are unavailable",
    );
  }
  await input.store.updateCredentials(existing.id, input.credentials);
  const refreshed = (await input.store.list(input.apiKeyFingerprint)).find(
    (connection) => connection.id === existing.id,
  );
  if (!refreshed) {
    throw new Error(
      "TikTok Comments reauthorization could not confirm the refreshed connection",
    );
  }
  return refreshed;
}

function parseTikTokBusinessComment(
  row: Record<string, unknown>,
  videoId: string,
): TikTokBusinessComment | undefined {
  const id = stringValue(row.comment_id ?? row.id);
  if (!id) return undefined;
  const author =
    recordValue(row.user) ??
    recordValue(row.author) ??
    recordValue(row.commenter);
  const createdAtValue =
    stringValue(row.create_time ?? row.created_at) ??
    numberValue(row.create_time ?? row.created_at);
  return {
    id,
    videoId,
    ...(stringValue(row.text ?? row.comment_text)
      ? { text: stringValue(row.text ?? row.comment_text) }
      : {}),
    ...(stringValue(
      row.user_id ?? row.author_id ?? author?.open_id ?? author?.id,
    )
      ? {
          authorId: stringValue(
            row.user_id ?? row.author_id ?? author?.open_id ?? author?.id,
          ),
        }
      : {}),
    ...(stringValue(
      row.username ??
        row.display_name ??
        author?.username ??
        author?.display_name,
    )
      ? {
          authorName: stringValue(
            row.username ??
              row.display_name ??
              author?.username ??
              author?.display_name,
          ),
        }
      : {}),
    ...(createdAtValue !== undefined
      ? { createdAt: normalizeProviderTime(createdAtValue) }
      : {}),
    ...(typeof row.is_hidden === "boolean"
      ? { hidden: row.is_hidden }
      : stringValue(row.status)
        ? { hidden: stringValue(row.status)?.toUpperCase() === "HIDDEN" }
        : {}),
  };
}

function normalizeProviderTime(value: string | number): string | undefined {
  const numeric =
    typeof value === "number"
      ? value
      : /^[0-9]+$/.test(value)
        ? Number(value)
        : undefined;
  const millis =
    numeric === undefined
      ? Date.parse(String(value))
      : numeric < 10_000_000_000
        ? numeric * 1_000
        : numeric;
  if (!Number.isFinite(millis)) return undefined;
  return new Date(millis).toISOString();
}

function businessApiUrl(apiVersion: string | undefined, path: string): URL {
  const version = normalizeApiVersion(
    apiVersion ?? DEFAULT_TIKTOK_BUSINESS_API_VERSION,
  );
  return new URL(`${TIKTOK_BUSINESS_API_BASE_URL}/${version}${path}`);
}

function normalizeApiVersion(value: string): string {
  return value.startsWith("v") ? value : `v${value}`;
}

function assertCommentsUseCase(value: string | undefined): void {
  if (value !== "comments") {
    throw new Error('TikTok Comments requires useCase="comments"');
  }
}

function parseScopeList(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[,\s]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function tikTokBusinessError(
  prefix: string,
  response: Response,
  envelope: TikTokBusinessApiEnvelope,
): string {
  const details = [
    envelope.code !== undefined ? `code ${envelope.code}` : undefined,
    stringValue(envelope.message),
    stringValue(envelope.request_id)
      ? `request ${stringValue(envelope.request_id)}`
      : undefined,
  ].filter(Boolean);
  return `${prefix}: HTTP ${response.status}${details.length ? ` (${details.join("; ")})` : ""}`;
}

function arrayValue(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
    : [];
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && value.trim() && Number.isFinite(Number(value))
      ? Number(value)
      : undefined;
}
