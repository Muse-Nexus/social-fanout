import {runFacebookOAuthEnrollment} from '../lib/facebook-oauth-enrollment-flow.js';
import {createCapturedFacebookRefreshTransport,type FacebookRefreshCapture,type FacebookRefreshRequestScope} from '../lib/facebook-refresh-lifecycle.js';
import { createHash, randomBytes } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type {
  ConnectionsStore,
  PublicConnection,
} from "../lib/connections-store.js";
import {
  exchangeForLongLivedMetaToken,
  exchangeMetaCodeForToken,
  fetchMetaUserInfo,
  listMetaPages,
  listMetaPagesFromGranularScopes,
  refreshMetaLongLivedToken,
  type MetaPage,
} from "./meta.js";
import type {
  OAuthCallbackContext,
  OAuthCallbackResult,
  OAuthProvider,
  OAuthStartContext,
  OAuthStartResult,
} from "./types.js";

export const FACEBOOK_COMMENTS_PROVIDER_ID = "facebook_comments";
export const FACEBOOK_MESSAGES_PROVIDER_ID = "facebook_messages";
export const FACEBOOK_COMMENTS_USE_CASE = "comments";
export const FACEBOOK_MESSAGES_USE_CASE = "messages";

export const FACEBOOK_COMMENTS_OAUTH_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_read_user_content",
  "pages_manage_metadata",
  "pages_manage_engagement",
] as const;

export const FACEBOOK_MESSAGES_OAUTH_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_metadata",
  "pages_messaging",
] as const;

export const FACEBOOK_MESSAGES_TEXT_REPLY_MAX_CHARACTERS = 2_000;
export const FACEBOOK_MESSAGES_STANDARD_REPLY_WINDOW_MS =
  24 * 60 * 60 * 1_000;

const FACEBOOK_ENGAGEMENT_TOKEN_REFRESH_SKEW_MS =
  7 * 24 * 60 * 60 * 1_000;

type FacebookEngagementLane = "comments" | "messages";

export type FacebookEngagementPage = {
  id: string;
  name: string;
  accessToken: string;
};

export type FacebookEngagementConnectionCredentials = {
  userId: string;
  userName?: string;
  userEmail?: string;
  userAccessToken: string;
  expiresAt: string;
  scopes: string[];
  useCase: FacebookEngagementLane;
  grantState: "active" | "reconnect_required";
  pages: FacebookEngagementPage[];
};

export type FacebookEngagementProviderOptions = {
  lane: FacebookEngagementLane;
  appId?: string;
  appSecret?: string;
  redirectUri?: string;
  graphApiVersion?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  subscriptionTimeoutMs?: number;
};

type MetaPermissionsResponse = {
  data?: Array<{ permission?: string; status?: string }>;
  error?: { message?: string };
};

export function createFacebookCommentsProvider(
  options: Omit<FacebookEngagementProviderOptions, "lane"> = {},
): OAuthProvider {
  return createFacebookEngagementProvider({ ...options, lane: "comments" });
}

export function createFacebookMessagesProvider(
  options: Omit<FacebookEngagementProviderOptions, "lane"> = {},
): OAuthProvider {
  return createFacebookEngagementProvider({ ...options, lane: "messages" });
}

export function createFacebookEngagementProvider(
  options: FacebookEngagementProviderOptions,
): OAuthProvider {
  const providerId = providerIdForLane(options.lane);
  const useCase = options.lane;
  const scopes = scopesForLane(options.lane);
  const subscribedFields =
    options.lane === "comments" ? (["feed"] as const) : (["messages"] as const);
  const configured = Boolean(
    options.appId && options.appSecret && options.redirectUri,
  );
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    descriptor: {
      id: providerId,
      name:
        options.lane === "comments"
          ? "Facebook Comments"
          : "Facebook Messenger",
      kind: "native",
      capabilities: {
        platforms: [],
        supportsPublishText: false,
        supportsMedia: false,
        supportsSchedule: false,
      },
      configured,
    },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishPost(_request: PublishRequest): Promise<PublishResult> {
      throw new Error(
        `${providerId} is an engagement-only provider and cannot publish posts`,
      );
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      assertUseCase(context.useCase, useCase, providerId);
      if (!options.appId || !options.appSecret || !options.redirectUri) {
        throw new Error(
          `${envPrefixForLane(options.lane)}_APP_ID, ${envPrefixForLane(options.lane)}_APP_SECRET, and ${envPrefixForLane(options.lane)}_REDIRECT_URI are required`,
        );
      }
      const state = Buffer.from(
        JSON.stringify({
          apiKeyFingerprint: context.apiKeyFingerprint,
          nonce: randomBytes(16).toString("hex"),
          returnTo: context.returnTo,
          useCase,
        }),
        "utf8",
      ).toString("base64url");
      const url = new URL(
        `https://www.facebook.com/${normalizeGraphVersion(options.graphApiVersion)}/dialog/oauth`,
      );
      url.searchParams.set("client_id", options.appId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("state", state);
      url.searchParams.set("scope", scopes.join(","));
      url.searchParams.set("response_type", "code");
      return { state, authorizationUrl: url.toString() };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      assertUseCase(context.useCase, useCase, providerId);
      if (
        !options.appId ||
        !options.appSecret ||
        !options.redirectUri ||
        !options.connectionsStore
      ) {
        throw new Error(`${providerId} OAuth is not configured`);
      }

      if(context.facebookOAuthEnrollment){
        const {capture,enrollment}=context.facebookOAuthEnrollment;
        if(capture.appId!==options.appId||capture.lane!==options.lane||capture.keyFingerprint!==context.apiKeyFingerprint)throw Error('facebook_oauth_capture_scope_mismatch');
        return runFacebookOAuthEnrollment({session:enrollment.session(capture,fetchImpl),code:context.code,providerId,appId:options.appId,appSecret:options.appSecret,redirectUri:options.redirectUri,graphApiVersion:options.graphApiVersion,lane:options.lane,scopes,subscribedFields});
      }

      const shortLived = await exchangeMetaCodeForToken(context.code, {
        appId: options.appId,
        appSecret: options.appSecret,
        redirectUri: options.redirectUri,
        graphApiVersion: options.graphApiVersion,
        fetchImpl,
      });
      let accessToken = shortLived.accessToken;
      let expiresIn = shortLived.expiresIn;
      try {
        const longLived = await exchangeForLongLivedMetaToken(accessToken, {
          appId: options.appId,
          appSecret: options.appSecret,
          graphApiVersion: options.graphApiVersion,
          fetchImpl,
        });
        accessToken = longLived.accessToken;
        expiresIn = longLived.expiresIn;
      } catch (error) {
        console.warn(
          `[${providerId}] long-lived token exchange failed; using the short-lived token`,
          error instanceof Error ? error.message : error,
        );
      }

      const [user, grantedScopes] = await Promise.all([
        fetchMetaUserInfo(accessToken, {
          graphApiVersion: options.graphApiVersion,
          fetchImpl,
        }),
        fetchGrantedFacebookPermissions(accessToken, {
          graphApiVersion: options.graphApiVersion,
          fetchImpl,
        }),
      ]);
      const missing = scopes.filter((scope) => !grantedScopes.includes(scope));
      if (missing.length > 0) {
        throw new Error(
          `Facebook authorization did not grant required permissions: ${missing.join(", ")}`,
        );
      }

      let pages = await listMetaPages(user.id, accessToken, {
        graphApiVersion: options.graphApiVersion,
        fetchImpl,
      });
      if (pages.length === 0) {
        pages = await listMetaPagesFromGranularScopes(accessToken, {
          appId: options.appId,
          appSecret: options.appSecret,
          graphApiVersion: options.graphApiVersion,
          fetchImpl,
        });
      }
      if (pages.length === 0) {
        throw new Error(
          "No Facebook Pages were authorized. Select at least one Page you manage and retry.",
        );
      }

      for (const page of pages) {
        const subscribed = await subscribeFacebookPageToFields({
          page,
          fields: subscribedFields,
          graphApiVersion: options.graphApiVersion,
          fetchImpl,
          timeoutMs: options.subscriptionTimeoutMs,
        });
        if (!subscribed.ok) {
          throw new Error(
            `${providerId} could not activate Page ${page.name} (${page.id}): ${subscribed.error}`,
          );
        }
      }

      const expiresAt = new Date(Date.now() + expiresIn * 1_000).toISOString();
      const credentials: FacebookEngagementConnectionCredentials = {
        userId: user.id,
        userName: user.name,
        userEmail: user.email,
        userAccessToken: accessToken,
        expiresAt,
        scopes: [...grantedScopes],
        useCase,
        grantState: "active",
        pages: pages.map((page) => ({
          id: page.id,
          name: page.name,
          accessToken: page.accessToken,
        })),
      };
      const connection = await persistFacebookEngagementConnection({
        store: options.connectionsStore,
        providerId,
        apiKeyFingerprint: context.apiKeyFingerprint,
        handle: user.name ?? user.email ?? user.id,
        credentials,
      });

      return {
        ok: true,
        provider: providerId,
        user: { id: user.id, name: user.name },
        accounts: pages.map(({ id, name }) => ({ id, name })),
        connection: connection as unknown as Record<string, unknown>,
      };
    },
  };
}

async function persistFacebookEngagementConnection(input: {
  store: ConnectionsStore;
  providerId: string;
  apiKeyFingerprint: string;
  handle: string;
  credentials: FacebookEngagementConnectionCredentials;
}): Promise<PublicConnection> {
  // Every API key is independent: the same Facebook login and Pages may be
  // connected on any number of keys, so only this key's rows are considered.
  const rows = ((await input.store.listByProvider?.(input.providerId)) ?? []).filter(
    (row) => row.apiKeyId === input.apiKeyFingerprint,
  );
  const pageIds = new Set(input.credentials.pages.map((page) => page.id));
  let sameUser:
    | { id: string; apiKeyId: string; credentials: Record<string, unknown> }
    | undefined;

  for (const row of rows) {
    const parsed = parseFacebookEngagementConnectionCredentials(
      row.credentials,
    );
    if (!parsed) continue;
    if (parsed.userId === input.credentials.userId) {
      sameUser = row;
      continue;
    }
    if (
      parsed.pages.some((page) => pageIds.has(page.id))
    ) {
      throw new Error(
        `A selected Facebook Page already belongs to another ${engagementLaneName(input.providerId)} connection on this key. Disconnect it before reconnecting with a different Facebook identity.`,
      );
    }
  }

  if (!sameUser) {
    return input.store.create({
      apiKeyId: input.apiKeyFingerprint,
      provider: input.providerId,
      handle: input.handle,
      credentials: input.credentials,
    });
  }
  if (!input.store.updateCredentials) {
    throw new Error(
      `${input.providerId} cannot be reauthorized because credential updates are unavailable`,
    );
  }
  await input.store.updateCredentials(sameUser.id, input.credentials);
  const refreshed = (await input.store.list(input.apiKeyFingerprint)).find(
    (connection) => connection.id === sameUser!.id,
  );
  if (!refreshed) {
    throw new Error(
      `${input.providerId} reauthorization could not confirm the refreshed connection`,
    );
  }
  return refreshed;
}

export function parseFacebookEngagementConnectionCredentials(
  value: Record<string, unknown> | undefined,
): FacebookEngagementConnectionCredentials | undefined {
  if (!value) return undefined;
  const userId = stringValue(value.userId);
  const userAccessToken = stringValue(value.userAccessToken);
  const expiresAt = stringValue(value.expiresAt);
  const useCase =
    value.useCase === "comments" || value.useCase === "messages"
      ? value.useCase
      : undefined;
  const grantState =
    value.grantState === "active" ||
    value.grantState === "reconnect_required"
      ? value.grantState
      : undefined;
  const pages = (Array.isArray(value.pages) ? value.pages : [])
    .map(parsePage)
    .filter((page): page is FacebookEngagementPage => Boolean(page));
  if (
    !userId ||
    !userAccessToken ||
    !expiresAt ||
    !useCase ||
    !grantState ||
    pages.length === 0
  ) {
    return undefined;
  }
  return {
    userId,
    userName: stringValue(value.userName),
    userEmail: stringValue(value.userEmail),
    userAccessToken,
    expiresAt,
    scopes: stringArray(value.scopes),
    useCase,
    grantState,
    pages,
  };
}

function engagementLaneName(providerId: string): string {
  return providerId === "facebook_messages" ? "Facebook Messenger" : "Facebook Comments";
}

export function hasActiveFacebookEngagementGrant(
  credentials: FacebookEngagementConnectionCredentials | undefined,
  lane: FacebookEngagementLane,
  now = Date.now(),
): boolean {
  const expiresAt = credentials
    ? Date.parse(credentials.expiresAt)
    : Number.NaN;
  if (
    !credentials ||
    credentials.useCase !== lane ||
    credentials.grantState !== "active" ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= now
  ) {
    return false;
  }
  const granted = new Set(credentials.scopes);
  return scopesForLane(lane).every((scope) => granted.has(scope));
}

/**
 * Resolve a dedicated Facebook engagement grant for native work, renewing its
 * long-lived user token and every selected Page token before the 60-day cliff.
 * The caller must pass the credentials for this lane's own Meta app; publishing
 * and the sibling engagement app are never consulted.
 *
 * Refresh writes are source-grant guarded by
 * ConnectionsStore.compareAndUpdateCredentials and read back before use. A
 * still-valid token remains usable if proactive renewal has a transient
 * failure, while an expired or unpersisted grant fails closed.
 */
export async function resolveActiveFacebookEngagementCredentials(input: {
  credentials: FacebookEngagementConnectionCredentials;
  connectionId: string;
  refreshRequestScope?: FacebookRefreshRequestScope;
  lane: FacebookEngagementLane;
  appId?: string;
  appSecret?: string;
  graphApiVersion?: string;
  connectionsStore: ConnectionsStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<FacebookEngagementConnectionCredentials | undefined> {
  const now = input.now?.() ?? Date.now();
  const currentExpiresAt = Date.parse(input.credentials.expiresAt);
  const requiredScopes = scopesForLane(input.lane);
  const grantedScopes = new Set(input.credentials.scopes);
  if (
    input.credentials.useCase !== input.lane ||
    input.credentials.grantState !== "active" ||
    !Number.isFinite(currentExpiresAt) ||
    input.credentials.pages.length === 0 ||
    !requiredScopes.every((scope) => grantedScopes.has(scope))
  ) {
    return undefined;
  }

  if (
    currentExpiresAt >
    now + FACEBOOK_ENGAGEMENT_TOKEN_REFRESH_SKEW_MS
  ) {
    return input.credentials;
  }

  const currentStillValid = currentExpiresAt > now;
  if (
    !input.appId ||
    !input.appSecret ||
    !input.connectionsStore.compareAndUpdateCredentials
  ) {
    return currentStillValid ? input.credentials : undefined;
  }

  const compareCredentials=input.connectionsStore.compareAndUpdateCredentials.bind(input.connectionsStore);
  const authority=input.connectionsStore.facebookRefresh;
  let capture:FacebookRefreshCapture|undefined;
  if(authority){
    try {
      if(!input.refreshRequestScope)return undefined;
      capture=await authority.capture(input.connectionId,input.lane,input.refreshRequestScope);
      if(!capture)return undefined;
      const captured=parseFacebookEngagementConnectionCredentials(capture.credentials);
      if(!captured||captured.useCase!==input.lane||captured.grantState!=="active"||!requiredScopes.every(scope=>captured.scopes.includes(scope)))throw Error('facebook_refresh_invalid_capture');
      if(capture.semanticAuthority&&(capture.semanticAuthority.appId!==input.appId||capture.semanticAuthority.subjectId!==captured.userId))throw Error('facebook_refresh_invalid_capture');
      input={...input,credentials:captured};
    }catch{if(capture)await authority.finish(capture.operationId,null,'failed').catch(()=>{});return undefined;}
  }

  const expectedSourceGrant = {
    userId: input.credentials.userId,
    userAccessToken: input.credentials.userAccessToken,
    expiresAt: input.credentials.expiresAt,
    scopes: [...input.credentials.scopes],
    useCase: input.credentials.useCase,
    grantState: input.credentials.grantState,
    pages: input.credentials.pages.map((page) => ({ ...page })),
  };

  const refreshTransport=authority&&capture ? createCapturedFacebookRefreshTransport(authority,capture,input.fetchImpl??fetch,input.now??Date.now,now):undefined;
  const fetchImpl=refreshTransport?.fetchImpl??input.fetchImpl??fetch;
  let providerGrantInvalid = false;
  let refreshPersistenceStarted = false;
  try {
    const refreshed = await refreshMetaLongLivedToken(
      input.credentials.userAccessToken,
      {
        appId: input.appId,
        appSecret: input.appSecret,
        graphApiVersion: input.graphApiVersion,
        fetchImpl,
      },
    );
    const [user, refreshedScopes] = await Promise.all([
      fetchMetaUserInfo(refreshed.accessToken, {
        graphApiVersion: input.graphApiVersion,
        fetchImpl,
      }),
      authority ? fetchGuardedFacebookList('permissions',refreshed.accessToken,input.graphApiVersion,fetchImpl).then(rows=>rows.filter(row=>row.status==='granted'&&typeof row.permission==='string').map(row=>row.permission as string)) : fetchGrantedFacebookPermissions(refreshed.accessToken, {
        graphApiVersion: input.graphApiVersion,
        fetchImpl,
      }),
    ]);
    if (user.id !== input.credentials.userId) {
      providerGrantInvalid = true;
      throw new Error("refreshed Facebook identity did not match the connection");
    }
    const refreshedScopeSet = new Set(refreshedScopes);
    const missingScopes = requiredScopes.filter(
      (scope) => !refreshedScopeSet.has(scope),
    );
    if (missingScopes.length > 0) {
      providerGrantInvalid = true;
      throw new Error(
        `refreshed Facebook grant is missing required permissions: ${missingScopes.join(", ")}`,
      );
    }

    let refreshedPages = authority ? (await fetchGuardedFacebookList('accounts',refreshed.accessToken,input.graphApiVersion,fetchImpl)).map(row=>({id:row.id as string,name:row.name as string,accessToken:row.access_token as string})) : await listMetaPages(user.id, refreshed.accessToken, {
      graphApiVersion: input.graphApiVersion,
      fetchImpl,
    });
    if (refreshedPages.length === 0) {
      refreshedPages = await listMetaPagesFromGranularScopes(
        refreshed.accessToken,
        {
          appId: input.appId,
          appSecret: input.appSecret,
          graphApiVersion: input.graphApiVersion,
          fetchImpl,
        },
      );
    }
    const refreshedPagesById = new Map(
      refreshedPages.map((page) => [page.id, page]),
    );
    // Preserve the exact Page selection made during this app's OAuth grant.
    // Newly-visible Pages are not silently added, and a missing selected Page
    // invalidates the refresh instead of partially shrinking the connection.
    const selectedPages = input.credentials.pages.map((page) => {
      const refreshedPage = refreshedPagesById.get(page.id);
      if (
        !refreshedPage ||
        !refreshedPage.id?.trim() ||
        !refreshedPage.name?.trim() ||
        !refreshedPage.accessToken?.trim()
      ) {
        providerGrantInvalid = true;
        throw new Error(
          `refreshed Facebook grant no longer includes selected Page ${page.id}`,
        );
      }
      return refreshedPage;
    });

    // subscribed_apps is an app-to-Page binding established during OAuth, not
    // a property of the rotating user/Page token. Do not re-subscribe here:
    // doing so would add a provider mutation and multiple round trips to an
    // ordinary sync/reply. The dedicated app namespace and selected Page ids
    // remain unchanged; only their token material is refreshed.

    const refreshedExpiresAt = new Date(
      now + refreshed.expiresIn * 1_000,
    ).toISOString();
    const refreshedPageCredentials = selectedPages.map((page) => ({
      id: page.id,
      name: page.name,
      accessToken: page.accessToken,
    }));
    // From this point onward a write may have won even if its response is
    // interrupted. Any unresolved CAS/readback outcome must fail closed rather
    // than falling back to the stale source credential.
    refreshPersistenceStarted = true;
    if(authority&&capture){
      await refreshTransport!.seal();
      const outcome=await authority.finish(capture.operationId,{
        userAccessToken:refreshed.accessToken,expiresAt:refreshedExpiresAt,
        scopes:[...refreshedScopes],pages:refreshedPageCredentials,refreshedAt:now,
      },'commit');
      if(outcome.status!=='committed')return undefined;
      const committed=parseFacebookEngagementConnectionCredentials(outcome.credentials);
      if(!committed||committed.userId!==input.credentials.userId||committed.useCase!==input.lane||committed.grantState!=='active'||committed.userAccessToken!==refreshed.accessToken||committed.expiresAt!==refreshedExpiresAt||!sameStringSet(committed.scopes,refreshedScopes)||!sameFacebookPages(committed.pages,refreshedPageCredentials))return undefined;
      return committed;
    }
    const applied = await compareCredentials(
      input.connectionId,
      expectedSourceGrant,
      {
        userAccessToken: refreshed.accessToken,
        expiresAt: refreshedExpiresAt,
        scopes: [...refreshedScopes],
        pages: refreshedPageCredentials,
        refreshedAt: now,
      },
    );

    const persisted = parseFacebookEngagementConnectionCredentials(
      await input.connectionsStore.getCredentials(input.connectionId),
    );
    if (!applied) {
      if (
        isUsableConcurrentFacebookGrant(
          persisted,
          input.credentials,
          input.lane,
          now,
        )
      ) {
        return persisted;
      }
      throw new Error("Facebook grant changed before refresh could be saved");
    }
    if (
      persisted &&
      persisted.userAccessToken === refreshed.accessToken &&
      persisted.expiresAt === refreshedExpiresAt &&
      sameStringSet(persisted.scopes, refreshedScopes) &&
      sameFacebookPages(persisted.pages, refreshedPageCredentials)
    ) {
      return persisted;
    }
    // A reauthorization may legitimately win immediately after our guarded
    // write. Accept only a different, currently usable grant; never return the
    // stale source token or unverified refreshed material.
    if (
      isUsableConcurrentFacebookGrant(
        persisted,
        input.credentials,
        input.lane,
        now,
      )
    ) {
      return persisted;
    }
    throw new Error("refreshed Facebook grant was not durably persisted");
  } catch (error) {
    if(authority&&capture){
      await refreshTransport?.close();
      await authority.finish(capture.operationId,null,'failed').catch(()=>{});
      console.error('[facebook-refresh] guarded_refresh_unavailable');
      return undefined;
    }
    console.error(
      `[${providerIdForLane(input.lane)}] long-lived token refresh failed`,
      error instanceof Error ? error.message : error,
    );
    if (providerGrantInvalid) {
      try {
        const invalidated =
          await compareCredentials(
            input.connectionId,
            expectedSourceGrant,
            {
              grantState: "reconnect_required",
              grantStateUpdatedAt: now,
            },
          );
        if (!invalidated) {
          const current = parseFacebookEngagementConnectionCredentials(
            await input.connectionsStore.getCredentials(input.connectionId),
          );
          if (
            isUsableConcurrentFacebookGrant(
              current,
              input.credentials,
              input.lane,
              now,
            )
          ) {
            return current;
          }
        }
      } catch (persistenceError) {
        console.error(
          `[${providerIdForLane(input.lane)}] failed to persist reconnect-required state`,
          persistenceError instanceof Error
            ? persistenceError.message
            : persistenceError,
        );
      }
      return undefined;
    }
    if (refreshPersistenceStarted) return undefined;
    return currentStillValid ? input.credentials : undefined;
  }
}

function sameStringSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return (
    leftSet.size === rightSet.size &&
    [...leftSet].every((value) => rightSet.has(value))
  );
}

function sameFacebookPages(
  left: readonly FacebookEngagementPage[],
  right: readonly FacebookEngagementPage[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((page, index) => {
    const other = right[index];
    return Boolean(
      other &&
        page.id === other.id &&
        page.name === other.name &&
        page.accessToken === other.accessToken,
    );
  });
}

function isUsableConcurrentFacebookGrant(
  candidate: FacebookEngagementConnectionCredentials | undefined,
  source: FacebookEngagementConnectionCredentials,
  lane: FacebookEngagementLane,
  now: number,
): candidate is FacebookEngagementConnectionCredentials {
  return Boolean(
    candidate &&
      candidate.userId === source.userId &&
      !sameFacebookGrantVersion(candidate, source) &&
      hasActiveFacebookEngagementGrant(candidate, lane, now),
  );
}

function sameFacebookGrantVersion(
  left: FacebookEngagementConnectionCredentials,
  right: FacebookEngagementConnectionCredentials,
): boolean {
  return Boolean(
    left.userId === right.userId &&
      left.userAccessToken === right.userAccessToken &&
      left.expiresAt === right.expiresAt &&
      left.useCase === right.useCase &&
      left.grantState === right.grantState &&
      left.scopes.length === right.scopes.length &&
      left.scopes.every((scope, index) => scope === right.scopes[index]) &&
      sameFacebookPages(left.pages, right.pages),
  );
}

export function facebookMessagesReplyWindow(
  event: { providerOccurredAt?: string; receivedAt: string },
  nowMs = Date.now(),
): { anchorMs: number; expiresAtMs: number } | undefined {
  if (!event.providerOccurredAt) return undefined;
  const providerOccurredAt = Date.parse(event.providerOccurredAt);
  const receivedAt = Date.parse(event.receivedAt);
  if (
    !Number.isFinite(providerOccurredAt) ||
    !Number.isFinite(receivedAt) ||
    !Number.isFinite(nowMs)
  ) {
    return undefined;
  }
  const anchorMs = Math.min(providerOccurredAt, receivedAt);
  if (anchorMs > nowMs) return undefined;
  return {
    anchorMs,
    expiresAtMs: anchorMs + FACEBOOK_MESSAGES_STANDARD_REPLY_WINDOW_MS,
  };
}

export async function sendFacebookTextMessage(input: {
  pageId: string;
  recipientPsid: string;
  pageAccessToken: string;
  text: string;
  graphApiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{
  status: "confirmed" | "rejected" | "outcome_unknown";
  httpStatus?: number;
  messageId?: string;
  error?: string;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? 15_000);
  timeout.unref?.();
  try {
    const url = new URL(
      `https://graph.facebook.com/${normalizeGraphVersion(input.graphApiVersion)}/${encodeURIComponent(input.pageId)}/messages`,
    );
    url.searchParams.set("access_token", input.pageAccessToken);
    let response: Response;
    try {
      response = await (input.fetchImpl ?? fetch)(url.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: { id: input.recipientPsid },
          messaging_type: "RESPONSE",
          message: { text: input.text },
        }),
        signal: controller.signal,
      });
    } catch (error) {
      return {
        status: "outcome_unknown",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const payload = (await response.json().catch(() => ({}))) as {
      message_id?: string;
      error?: { message?: string };
    };
    if (response.ok && payload.message_id) {
      return {
        status: "confirmed",
        httpStatus: response.status,
        messageId: payload.message_id,
      };
    }
    const definitive =
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      response.status !== 429;
    return {
      status: definitive ? "rejected" : "outcome_unknown",
      httpStatus: response.status,
      error: payload.error?.message ?? `Facebook returned ${response.status}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function fingerprintFacebookValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function subscribeFacebookPageToFields(input: {
  page: Pick<MetaPage, "id" | "accessToken">;
  fields: readonly ("feed" | "messages")[];
  graphApiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? 15_000);
  timeout.unref?.();
  try {
    const url = new URL(
      `https://graph.facebook.com/${normalizeGraphVersion(input.graphApiVersion)}/${encodeURIComponent(input.page.id)}/subscribed_apps`,
    );
    url.searchParams.set("subscribed_fields", input.fields.join(","));
    url.searchParams.set("access_token", input.page.accessToken);
    const response = await (input.fetchImpl ?? fetch)(url.toString(), {
      method: "POST",
      signal: controller.signal,
    });
    if (response.ok) return { ok: true };
    const payload = await response.text().catch(() => "");
    return {
      ok: false,
      error: `${response.status}${payload ? `: ${payload}` : ""}`,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchGrantedFacebookPermissions(
  accessToken: string,
  options: { graphApiVersion?: string; fetchImpl: typeof fetch },
): Promise<string[]> {
  const url = new URL(
    `https://graph.facebook.com/${normalizeGraphVersion(options.graphApiVersion)}/me/permissions`,
  );
  url.searchParams.set("access_token", accessToken);
  const response = await options.fetchImpl(url.toString());
  const payload = (await response.json().catch(() => ({}))) as MetaPermissionsResponse;
  if (!response.ok) {
    throw new Error(
      `Facebook permissions lookup failed (${response.status}): ${payload.error?.message ?? "unknown error"}`,
    );
  }
  return (payload.data ?? [])
    .filter((row) => row.status === "granted" && row.permission)
    .map((row) => row.permission!);
}

function providerIdForLane(lane: FacebookEngagementLane): string {
  return lane === "comments"
    ? FACEBOOK_COMMENTS_PROVIDER_ID
    : FACEBOOK_MESSAGES_PROVIDER_ID;
}

function envPrefixForLane(lane: FacebookEngagementLane): string {
  return lane === "comments" ? "FACEBOOK_COMMENTS" : "FACEBOOK_MESSAGES";
}

function scopesForLane(
  lane: FacebookEngagementLane,
): readonly string[] {
  return lane === "comments"
    ? FACEBOOK_COMMENTS_OAUTH_SCOPES
    : FACEBOOK_MESSAGES_OAUTH_SCOPES;
}

function assertUseCase(
  actual: string | undefined,
  expected: FacebookEngagementLane,
  providerId: string,
): void {
  if (actual !== expected) {
    throw new Error(`${providerId} requires useCase="${expected}"`);
  }
}

function normalizeGraphVersion(value?: string): string {
  const normalized = (value ?? "v23.0").trim();
  return normalized.startsWith("v") ? normalized : `v${normalized}`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value
    : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim() !== "",
  );
}

function parsePage(value: unknown): FacebookEngagementPage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const id = stringValue(record.id);
  const name = stringValue(record.name);
  const accessToken = stringValue(record.accessToken);
  return id && name && accessToken ? { id, name, accessToken } : undefined;
}

/** Guarded refresh only: bounded pagination, every page passes the admitted fetch. */
async function fetchGuardedFacebookList(edge:'accounts'|'permissions',token:string,version:string|undefined,transport:typeof fetch):Promise<Record<string,unknown>[]> {
 const initial=new URL(`https://graph.facebook.com/${normalizeGraphVersion(version)}/me/${edge}`);
 initial.searchParams.set('access_token',token);
 if(edge==='accounts')initial.searchParams.set('fields','id,name,access_token');
 let url=initial;const seen=new Set<string>();const rows:Record<string,unknown>[]=[];
 for(let page=0;page<32;page++){
  if(seen.has(url.href))throw Error('facebook_refresh_pagination_loop');seen.add(url.href);
  const response=await transport(url.href);const body:unknown=await response.json();
  if(!response.ok||!body||typeof body!=='object'||Array.isArray(body))throw Error('facebook_refresh_invalid_page');
  const payload=body as Record<string,unknown>;
  if(!Array.isArray(payload.data)||payload.data.some(row=>!row||typeof row!=='object'||Array.isArray(row))||rows.length+payload.data.length>5000)throw Error('facebook_refresh_invalid_page');
  rows.push(...payload.data as Record<string,unknown>[]);
  const paging=payload.paging;
  if(paging!==undefined&&(!paging||typeof paging!=='object'||Array.isArray(paging)))throw Error('facebook_refresh_invalid_page');
  const next=(paging as Record<string,unknown>|undefined)?.next;
  if(next===undefined)return rows;
  if(typeof next!=='string'||next.length>16384)throw Error('facebook_refresh_invalid_page');
  const candidate=new URL(next);
  if(candidate.origin!==initial.origin||candidate.pathname!==initial.pathname||candidate.username||candidate.password||candidate.hash||candidate.searchParams.get('access_token')!==token)throw Error('facebook_refresh_invalid_next');
  url=candidate;
 }
 throw Error('facebook_refresh_page_limit');
}
