import { linkedInReviewScopes, validLinkedInReviewBinding } from '../lib/linkedin-review-scope.js';
import { assessConnectionGrant, expiryMs } from "../lib/connection-lifecycle.js";
import { writeOperationalLog } from '../lib/operational-log.js';
import { PublishOutcomeUnknown } from '../lib/publish-outcome-unknown.js';
import { readLinkedInEngagement } from "../lib/linkedin-engagement.js";
import { LINKEDIN_MAX_URL_IMAGES, PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { assertLinkedInUploadUrl, uploadLinkedInVideo } from "./linkedin-media.js";
import { randomBytes } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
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
  StrictPublishTarget,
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

export type LinkedInProviderOptions = {
  id?: string;
  name?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes?: string[];
  apiVersion?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<Record<string, unknown> | undefined>;
};

type LinkedInTokenResponse = {
  access_token?: string;
  expires_in?: number;
  // Present when LinkedIn issues refresh access for this app and grant.
  // Connections without it use the documented periodic reconnect lifecycle.
  refresh_token?: string;
  refresh_token_expires_in?: number;
  id_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

type LinkedInUserInfo = {
  sub?: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
  email?: string;
};

type LinkedInOrganizationAcl = {
  role?: string;
  state?: string;
  organization?: string;
  organizationTarget?: string;
};

type LinkedInOrganizationAclsResponse = {
  elements?: LinkedInOrganizationAcl[];
  message?: string;
  error?: string;
  error_description?: string;
};

type LinkedInOrganizationInfo = {
  id?: string | number;
  localizedName?: string;
  vanityName?: string;
  name?: {
    localized?: Record<string, string>;
  };
};

type LinkedInOrganizationLookupResponse = {
  results?: Record<string, LinkedInOrganizationInfo>;
  message?: string;
  error?: string;
  error_description?: string;
};

type LinkedInOrganizationTarget = {
  id: string;
  urn: string;
  role: string;
  name: string;
  vanityName?: string;
};

type LinkedInAuthorTarget =
  | { kind: "member"; urn: string }
  | { kind: "organization"; urn: string };

const DEFAULT_LINKEDIN_OAUTH_SCOPES = [
  "openid",
  "profile",
  "w_member_social",
] as const;

// LinkedIn's Community Management API grants "rw_organization_admin"; older app
// configurations used "r_organization_admin". Accept either as the Page-discovery
// admin scope so Company Page connections are discovered in both cases.
const LINKEDIN_ORGANIZATION_ADMIN_SCOPES = [
  "rw_organization_admin",
  "r_organization_admin",
] as const;
const LINKEDIN_ORGANIZATION_WRITE_SCOPE = "w_organization_social";

/** True when the granted scopes include an organization-admin scope (either variant). */
export function hasOrganizationAdminScope(granted: Set<string>): boolean {
  return LINKEDIN_ORGANIZATION_ADMIN_SCOPES.some((scope) => granted.has(scope));
}
const DEFAULT_LINKEDIN_API_VERSION = "202610";

const LINKEDIN_PAGE_POST_ROLES = new Set([
  "ADMINISTRATOR",
  "CONTENT_ADMIN",
  "CONTENT_ADMINISTRATOR",
  "DIRECT_SPONSORED_CONTENT_POSTER",
  "RECRUITING_POSTER",
]);

// LinkedIn token handling (see resolveLinkedInAccessToken + the OAuth callback):
// the access token's expiry is stamped at connect time, and on publish we (1)
// auto-refresh via grant_type=refresh_token when the connection has refresh
// access, else (2) surface an actionable "reconnect required" error. Member
// publishing is available with the explicit periodic-reconnect lifecycle in
// readiness.ts; the dashboard warns before expiry. Pages retain their separate
// approval gate. Availability does not imply automatic renewal for every grant.
const LINKEDIN_MAX_REVIEWED_IMAGES = 9;

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "linkedin",
  name: "LinkedIn",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.linkedin,
    strictPublish: { version: "strict-v1", maxMedia: LINKEDIN_MAX_REVIEWED_IMAGES, minMedia: 0, receipt: "provider_reported" },
    platforms: ["linkedin"],
    supportsPublishText: true,
    // Hosted media attaches via the versioned Images or Videos API, followed
    // by one /rest/posts write. The reviewed and owned lanes admit images only.
    supportsMedia: true,
    supportsSchedule: false,
  },
};

export function createLinkedInProvider(
  options: LinkedInProviderOptions = {},
): OAuthProvider {
  return buildLinkedInProvider(options);
}

function buildLinkedInProvider(
  options: LinkedInProviderOptions,
  reviewed = false,
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const providerId = options.id ?? "linkedin";
  const providerName = options.name ?? "LinkedIn";
  const scopes = normalizeScopes(options.scopes);
  const apiVersion = options.apiVersion ?? DEFAULT_LINKEDIN_API_VERSION;
  const configured = Boolean(
    options.clientId && options.clientSecret && options.redirectUri,
  );

  return {
    descriptor: {
      ...descriptorBase,
      id: providerId,
      name: providerName,
      configured,
      capabilities: { ...descriptorBase.capabilities, supportsPostEngagement: providerId === "linkedin-pages" },
    },

    ...(providerId === "linkedin-pages" ? {
      getPostEngagement: (input: { postUrn: string; credentials: Record<string, unknown> }) =>
        readLinkedInEngagement({ ...input, apiVersion, fetchImpl }),
    } : {}),

    resolveStrictPublishTarget(credentials: Record<string, unknown>): StrictPublishTarget | undefined {
      return resolveStrictLinkedInTarget(credentials);
    },

    async publishStrictPost(request: PublishRequest, credentials: Record<string, unknown>): Promise<PublishResult> {
      if (!resolveStrictLinkedInTarget(credentials)) throw new Error("Strict LinkedIn author is unresolved");
      return buildLinkedInProvider({ ...options, connectionsStore: undefined, clientId: undefined, clientSecret: undefined, resolveCredentials: async (id) => id === request.connectionId ? structuredClone(credentials) : undefined }, true).publishPost(request);
    },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "linkedin") {
        throw new Error(
          `LinkedIn provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (!request.connectionId) {
        throw new Error("LinkedIn publish requires a connectionId");
      }
      const mediaUrls = request.mediaUrls ?? [];
      const videoUrl = mediaUrls.find(isVideoMediaUrl);
      if (videoUrl && reviewed) {
        throw new Error("Reviewed LinkedIn publishing accepts image URLs only.");
      }
      if (videoUrl && (mediaUrls.length !== 1 || !/\.mp4$/i.test(new URL(videoUrl).pathname))) {
        throw new Error("LinkedIn video publishing requires one MP4 URL and no other media.");
      }
      const maxImages = reviewed ? LINKEDIN_MAX_REVIEWED_IMAGES : LINKEDIN_MAX_URL_IMAGES;
      if (mediaUrls.length > maxImages) {
        throw new Error(
          `LinkedIn posts support up to ${maxImages} images per post (got ${mediaUrls.length}).`,
        );
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "LinkedIn provider has no credential resolver configured",
        );
      }
      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `LinkedIn credentials not found for connection ${request.connectionId}`,
        );
      }
      const accessToken = await resolveLinkedInAccessToken(
        credentials,
        request.connectionId,
        options,
      );
      if (!accessToken) {
        throw new Error(
          "LinkedIn credentials missing accessToken; re-run the OAuth flow",
        );
      }
      const author = resolveAuthorTarget(credentials);
      if (!author) {
        throw new Error(
          "LinkedIn credentials missing member id or organization urn; re-run the OAuth flow",
        );
      }
      if (videoUrl && providerId === "linkedin-pages" && author.kind !== "organization") {
        throw new Error("LinkedIn Page video requires the connected Page's organization id.");
      }
      const text = stringValue(request.text);
      if (!text) {
        throw new Error("LinkedIn publish requires text");
      }

      // Both member and Page media posts use /rest/posts for versioned asset
      // URNs. Existing text-only member posts still use /v2/ugcPosts.
      let content: LinkedInPostContent | undefined;
      const ordinaryImageBatch = !reviewed && mediaUrls.length > 1;
      if (videoUrl) {
        const id = await uploadLinkedInVideo({
          ownerUrn: author.urn,
          url: videoUrl,
          headers: linkedInRestHeaders(accessToken, apiVersion),
          fetchImpl,
          mediaFetchImpl: options.fetchImpl,
        });
        content = { media: { id } };
      } else if (mediaUrls.length > 0) {
        const uploadOptions = {
          accessToken,
          ownerUrn: author.urn,
          apiVersion,
          fetchImpl,
          mediaFetchImpl: options.fetchImpl,
        };
        const imageUrns = ordinaryImageBatch
          ? await uploadLinkedInImageBatch(uploadOptions, mediaUrls)
          : [];
        if (!ordinaryImageBatch) {
          for (const url of mediaUrls) {
            imageUrns.push(await uploadLinkedInImage({ ...uploadOptions, url }));
          }
        }
        content =
          imageUrns.length === 1
            ? { media: { id: imageUrns[0] } }
            : { multiImage: { images: imageUrns.map((id) => ({ id })) } };
      }

      const postId =
        author.kind === "organization" || content
          ? await postRestPost({
              accessToken,
              authorUrn: author.urn,
              text,
              content,
              apiVersion,
              fetchImpl,
              requireConfirmedOutcome: ordinaryImageBatch || videoUrl !== undefined,
            })
          : await postUgc({
              accessToken,
              authorUrn: author.urn,
              text,
              fetchImpl,
            });

      return {
        ok: true,
        provider: providerId,
        providerPostId: postId,
        status: "published",
      };
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.clientId || !options.redirectUri) {
        throw new Error(
          "LINKEDIN_CLIENT_ID and LINKEDIN_REDIRECT_URI are required to start LinkedIn OAuth",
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
      const url = new URL("https://www.linkedin.com/oauth/v2/authorization");
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", (context.linkedInReview ? linkedInReviewScopes(context.linkedInReview) : scopes).join(" "));
      url.searchParams.set("state", state);
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.clientId || !options.clientSecret || !options.redirectUri) {
        throw new Error("LinkedIn OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("LinkedIn OAuth requires a connections store");
      }

      const token = await exchangeToken({
        code: context.code,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
      });
      if (context.linkedInReview) {
        const binding=context.linkedInReview;
        if (providerId!=='linkedin-pages' || !validLinkedInReviewBinding(binding) || !options.connectionsStore.completeLinkedInReview) throw new Error('Page review reconnect is unavailable.');
        const expected=linkedInReviewScopes(binding);
        const granted=typeof token.scope==='string' ? [...new Set(token.scope.split(/[\s,]+/).filter(Boolean))] : [];
        if(granted.length!==expected.length || expected.some(scope=>!granted.includes(scope))) throw new Error('LinkedIn did not return exactly the requested Page permissions. Reconnect was not saved.');
        const organizations=await fetchAdminOrganizations({accessToken:token.access_token,apiVersion,fetchImpl,onlyOrganizationId:binding.organizationId});
        const organization=organizations.find(item=>item.id===binding.organizationId);
        if(!organization)throw new Error('Administrator access to the selected Page could not be verified.');
        const connection=await options.connectionsStore.completeLinkedInReview(binding,context.apiKeyFingerprint,{
          accountType:'organization', organizationId:organization.id, organizationUrn:organization.urn,
          organization, organizationRole:organization.role, accessToken:token.access_token,
          expiresIn:token.expires_in, expiresAt:expiresAtFromSeconds(token.expires_in),
          refreshToken:token.refresh_token, refreshTokenExpiresAt:expiresAtFromSeconds(token.refresh_token_expires_in),
          scope:granted.join(' '), tokenType:token.token_type,
        });
        if(!connection)throw new Error('The selected Page or its owner changed during consent. Reconnect was not saved.');
        return {ok:true,provider:providerId,accounts:[organization as unknown as Record<string,unknown>],connection,connections:[connection],token:redactToken(token)};
      }
      const user = shouldFetchUserInfo(token.scope, scopes)
        ? await fetchUserInfo(token.access_token, fetchImpl)
        : undefined;
      const memberConnection =
        user && shouldCreateMemberConnection(token.scope, scopes)
          ? await persistLinkedInConnection({
              connectionsStore: options.connectionsStore,
              apiKeyId: context.apiKeyFingerprint,
              provider: providerId,
              handle:
                stringValue(user.name) ??
                stringValue(user.email) ??
                stringValue(user.sub) ??
                "LinkedIn member",
              credentials: {
                accountType: "member",
                accessToken: token.access_token,
                expiresIn: token.expires_in,
                // Absolute expiry so the publish path can tell a stale token
                // from a fresh one (accessTokenIsFresh reads `expiresAt`).
                expiresAt: expiresAtFromSeconds(token.expires_in),
                refreshToken: token.refresh_token,
                refreshTokenExpiresAt: expiresAtFromSeconds(
                  token.refresh_token_expires_in,
                ),
                idToken: token.id_token,
                memberId: stringValue(user.sub),
                scope: token.scope,
                tokenType: token.token_type,
                user,
              },
              identityField: "memberId",
              identityValue: stringValue(user.sub),
            })
          : undefined;
      const pageConnections = shouldDiscoverOrganizations(token.scope, scopes)
        ? await createOrganizationConnections({
            providerId,
            accessToken: token.access_token,
            apiKeyFingerprint: context.apiKeyFingerprint,
            apiVersion,
            baseCredentials: {
              accessToken: token.access_token,
              expiresIn: token.expires_in,
              expiresAt: expiresAtFromSeconds(token.expires_in),
              refreshToken: token.refresh_token,
              refreshTokenExpiresAt: expiresAtFromSeconds(
                token.refresh_token_expires_in,
              ),
              idToken: token.id_token,
              memberId: user ? stringValue(user.sub) : undefined,
              scope: token.scope,
              tokenType: token.token_type,
              user,
            },
            connectionsStore: options.connectionsStore,
            fetchImpl,
          })
        : [];
      const connections = [
        ...(memberConnection ? [memberConnection] : []),
        ...pageConnections.map((page) => page.connection),
      ];

      // Anti-silent-success guard: LinkedIn can complete the OAuth handshake
      // yet yield nothing postable — e.g. the Pages flow when the member
      // administers no Page, or a sign-in-only app that never granted
      // w_member_social. Returning ok with an empty connection list makes the
      // dashboard toast "connected" while the account list stays empty. Fail
      // loudly with an actionable, scope-aware message instead.
      if (connections.length === 0) {
        throw linkedInNoConnectionError(scopeSet(token.scope, scopes));
      }

      return {
        ok: true,
        provider: providerId,
        user,
        accounts: pageConnections.map((page) => page.account),
        connection: connections[0],
        connections,
        token: redactToken(token),
      };
    },
  };
}

/**
 * Resolve a usable LinkedIn access token for publishing.
 *
 * - Fresh token (or a legacy connection with no stamped expiry) → use as-is.
 *   Legacy connections have no `expiresAt`, so we can't know freshness and must
 *   pass through unchanged (today's behaviour) rather than block a working post.
 * - Known-stale + a refresh token available → refresh via grant_type=refresh_token
 *   and persist (LinkedIn issues refresh tokens only to apps in its refresh-token
 *   program; until then this branch is simply never taken).
 * - Known-stale + no refresh token → throw an actionable "reconnect required"
 *   error instead of firing a doomed publish that returns an opaque 401. This is
 *   the fix for the silent ~60-day death.
 */
async function resolveLinkedInAccessToken(
  credentials: Record<string, unknown>,
  connectionId: string | undefined,
  options: LinkedInProviderOptions,
): Promise<string> {
  const current = stringValue(credentials.accessToken) ?? "";
  const hasKnownExpiry = typeof credentials.expiresAt === "number";
  if (!current || !hasKnownExpiry || accessTokenIsFresh(credentials)) {
    return current;
  }

  const refreshToken = stringValue(credentials.refreshToken);
  if (refreshToken && options.clientId && options.clientSecret) {
    try {
      const refreshed = await refreshLinkedInAccessToken({
        refreshToken,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        fetchImpl: options.fetchImpl ?? fetch,
      });
      if (refreshed.access_token) {
        await persistRefreshedCredentials(
          options.connectionsStore,
          connectionId,
          credentialRefreshPatch(refreshed),
        );
        return refreshed.access_token;
      }
    } catch {
      writeOperationalLog('error', 'linkedin_token_refresh_failed_reconnect_required');
    }
  }

  const reconnect = new Error(
    "LinkedIn access token has expired and could not be refreshed. Reconnect the LinkedIn account to keep publishing.",
  ) as Error & { code?: string };
  reconnect.code = "linkedin_reconnect_required";
  throw reconnect;
}

/**
 * Background keepalive for LinkedIn logins issued refresh access (LinkedIn
 * Pages today); see {@link LoginRefresher}.
 */
export function createLinkedInLoginRefresher(
  options: Pick<LinkedInProviderOptions, "clientId" | "clientSecret" | "fetchImpl">,
): LoginRefresher | undefined {
  const { clientId, clientSecret } = options;
  if (!clientId || !clientSecret) return undefined;
  return async (refreshToken, now) =>
    credentialRefreshPatch(
      await refreshLinkedInAccessToken({
        refreshToken,
        clientId,
        clientSecret,
        fetchImpl: withRefreshTimeout(options.fetchImpl ?? fetch),
      }),
      now,
    );
}

async function refreshLinkedInAccessToken(input: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  fetchImpl: typeof fetch;
}): Promise<LinkedInTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  const response = await input.fetchImpl(
    "https://www.linkedin.com/oauth/v2/accessToken",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    },
  );
  const json = (await response.json().catch(() => ({}))) as LinkedInTokenResponse;
  if (!response.ok || !json.access_token) {
    const detail = [json.error, json.error_description].filter(Boolean).join(": ");
    throw new Error(
      `LinkedIn token refresh failed (${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  return json;
}

function normalizeScopes(scopes: string[] | undefined): string[] {
  const selected =
    scopes && scopes.length > 0 ? scopes : DEFAULT_LINKEDIN_OAUTH_SCOPES;
  return Array.from(
    new Set(
      selected.map((scope) => scope.trim()).filter((scope) => scope.length > 0),
    ),
  );
}

async function exchangeToken(options: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl: typeof fetch;
}): Promise<
  Required<Pick<LinkedInTokenResponse, "access_token">> & LinkedInTokenResponse
> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    client_id: options.clientId,
    client_secret: options.clientSecret,
    redirect_uri: options.redirectUri,
  });
  const response = await options.fetchImpl(
    "https://www.linkedin.com/oauth/v2/accessToken",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as LinkedInTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(
      `LinkedIn token exchange failed: ${response.status}${formatProviderError(payload.error_description ?? payload.error)}`,
    );
  }
  return payload as Required<Pick<LinkedInTokenResponse, "access_token">> &
    LinkedInTokenResponse;
}

async function fetchUserInfo(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const payload = (await response.json().catch(() => ({}))) as LinkedInUserInfo;
  if (!response.ok || !payload.sub) {
    throw new Error(
      `LinkedIn user lookup failed: ${response.status}${formatProviderError(payload.sub ? undefined : "missing sub")}`,
    );
  }
  return payload;
}

function redactToken(token: LinkedInTokenResponse): Record<string, unknown> {
  return {
    expiresIn: token.expires_in,
    scope: token.scope,
    tokenType: token.token_type,
  };
}

function shouldDiscoverOrganizations(
  tokenScope: string | undefined,
  requestedScopes: string[],
): boolean {
  const granted = new Set(
    (tokenScope ? tokenScope.split(/[\s,]+/) : requestedScopes)
      .map((scope) => scope.trim())
      .filter(Boolean),
  );
  return (
    hasOrganizationAdminScope(granted) &&
    granted.has(LINKEDIN_ORGANIZATION_WRITE_SCOPE)
  );
}

function shouldFetchUserInfo(
  tokenScope: string | undefined,
  requestedScopes: string[],
): boolean {
  const granted = scopeSet(tokenScope, requestedScopes);
  return granted.has("openid") || granted.has("profile");
}

function shouldCreateMemberConnection(
  tokenScope: string | undefined,
  requestedScopes: string[],
): boolean {
  return scopeSet(tokenScope, requestedScopes).has("w_member_social");
}

function scopeSet(
  tokenScope: string | undefined,
  requestedScopes: string[],
): Set<string> {
  return new Set(
    (tokenScope ? tokenScope.split(/[\s,]+/) : requestedScopes)
      .map((scope) => scope.trim())
      .filter(Boolean),
  );
}

/**
 * Build the actionable error thrown when a LinkedIn OAuth callback completes
 * but produces no postable connection. The message is grounded in the scopes
 * LinkedIn actually granted so the user is told the real gap (no admin Page,
 * missing posting scope, or missing identity scope) rather than a generic
 * "connection failed". The `code` lets the callback router pass it straight
 * through to the popup without re-wrapping it in generic Page guidance.
 */
function linkedInNoConnectionError(
  granted: Set<string>,
): Error & { code?: string } {
  const canPostAsMember = granted.has("w_member_social");
  const canIdentifyMember = granted.has("openid") || granted.has("profile");
  const isPageFlow =
    hasOrganizationAdminScope(granted) &&
    granted.has(LINKEDIN_ORGANIZATION_WRITE_SCOPE);

  let detail: string;
  if (isPageFlow) {
    detail =
      "This LinkedIn account does not administer any Company Page with a content-posting role (e.g. ADMINISTRATOR or CONTENT_ADMIN), so there is no Page to connect. Sign in as a member who administers the Page, or have that member granted a posting role on the Page in LinkedIn.";
  } else if (canPostAsMember && !canIdentifyMember) {
    detail =
      "LinkedIn granted posting access (w_member_social) but not the openid/profile scopes needed to identify your member account. Enable 'Sign In with LinkedIn using OpenID Connect' on the LinkedIn app and reconnect.";
  } else if (canIdentifyMember && !canPostAsMember) {
    detail =
      "LinkedIn signed you in but did not grant the w_member_social permission required to post, so no postable account was connected. Enable 'Share on LinkedIn' (w_member_social) on the LinkedIn app and reconnect.";
  } else {
    detail =
      "LinkedIn returned no postable account for the granted scopes. Confirm the LinkedIn app has the right products (Sign In with LinkedIn + Share on LinkedIn for members, or Community Management for Pages) and reconnect.";
  }

  const error = new Error(
    `LinkedIn authorization completed but no postable account was connected. ${detail}`,
  ) as Error & { code?: string };
  error.code = "linkedin_no_connection_created";
  return error;
}

async function createOrganizationConnections(input: {
  providerId: string;
  accessToken: string;
  apiKeyFingerprint: string;
  apiVersion: string;
  baseCredentials: Record<string, unknown>;
  connectionsStore: ConnectionsStore;
  fetchImpl: typeof fetch;
}): Promise<
  Array<{
    account: Record<string, unknown>;
    connection: Awaited<ReturnType<ConnectionsStore["create"]>>;
  }>
> {
  let organizations: LinkedInOrganizationTarget[];
  try {
    organizations = await fetchAdminOrganizations(input);
  } catch (error) {
    writeOperationalLog('warn', 'linkedin_organization_discovery_failed');
    return [];
  }

  const created = [];
  for (const organization of organizations) {
    const connection = await persistLinkedInConnection({
      connectionsStore: input.connectionsStore,
      apiKeyId: input.apiKeyFingerprint,
      provider: input.providerId,
      handle: `${organization.name} (LinkedIn Page ${organization.id})`,
      credentials: {
        ...input.baseCredentials,
        accountType: "organization",
        organization,
        organizationId: organization.id,
        organizationRole: organization.role,
        organizationUrn: organization.urn,
      },
      identityField: "organizationId",
      identityValue: organization.id,
    });
    created.push({
      account: organization as unknown as Record<string, unknown>,
      connection,
    });
  }
  return created;
}

/**
 * Re-OAuth must rotate the credentials on the existing LinkedIn identity even
 * when the member or Page display name changed. The production store's normal
 * upsert key includes the mutable handle; matching the provider-issued stable
 * id first prevents a second active row from being created during reconnect.
 */
async function persistLinkedInConnection(input: {
  connectionsStore: ConnectionsStore;
  apiKeyId: string;
  provider: string;
  handle: string;
  credentials: Record<string, unknown>;
  identityField: "memberId" | "organizationId";
  identityValue?: string;
}): Promise<Awaited<ReturnType<ConnectionsStore["create"]>>> {
  if (input.identityValue && input.connectionsStore.updateCredentials) {
    const candidates = await input.connectionsStore.list(input.apiKeyId);
    for (const candidate of candidates) {
      if (candidate.provider !== input.provider) continue;
      const credentials = await input.connectionsStore.getCredentials(
        candidate.id,
      );
      if (
        stringValue(credentials?.accountType) !==
          stringValue(input.credentials.accountType) ||
        stringValue(credentials?.[input.identityField]) !== input.identityValue
      ) {
        continue;
      }
      await input.connectionsStore.updateCredentials(
        candidate.id,
        input.credentials,
      );
      return candidate;
    }
  }

  return input.connectionsStore.create({
    apiKeyId: input.apiKeyId,
    provider: input.provider,
    handle: input.handle,
    credentials: input.credentials,
  });
}

async function fetchAdminOrganizations(input: {
  onlyOrganizationId?: string;
  accessToken: string;
  apiVersion: string;
  fetchImpl: typeof fetch;
}): Promise<LinkedInOrganizationTarget[]> {
  const response = await input.fetchImpl(
    "https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=100",
    {
      headers: linkedInRestHeaders(input.accessToken, input.apiVersion),
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as LinkedInOrganizationAclsResponse;
  if (!response.ok) {
    throw new Error(
      `LinkedIn organization ACL lookup failed: ${response.status}${formatProviderError(providerMessage(payload))}`,
    );
  }

  const byId = new Map<string, LinkedInOrganizationTarget>();
  for (const acl of payload.elements ?? []) {
    const role = stringValue(acl.role)?.toUpperCase();
    const rawUrn =
      stringValue(acl.organizationTarget) ?? stringValue(acl.organization);
    const organizationId = rawUrn ? organizationIdFromUrn(rawUrn) : undefined;
    if (!role || !organizationId || !LINKEDIN_PAGE_POST_ROLES.has(role)) {
      continue;
    }
    if (input.onlyOrganizationId && organizationId !== input.onlyOrganizationId) continue;
    byId.set(organizationId, {
      id: organizationId,
      urn: `urn:li:organization:${organizationId}`,
      role,
      name: `LinkedIn Page ${organizationId}`,
    });
  }

  if (input.onlyOrganizationId) {
    const selected=byId.get(input.onlyOrganizationId);
    if (!selected) return [];
    // Development Tier does not permit BATCH_GET. Read only the selected Page.
    const detailResponse=await input.fetchImpl(`https://api.linkedin.com/rest/organizations/${selected.id}`,{headers:linkedInRestHeaders(input.accessToken,input.apiVersion)});
    if(detailResponse.ok) { const detail=await detailResponse.json() as LinkedInOrganizationInfo; selected.name=organizationName(detail) ?? selected.name; }
    else { await detailResponse.body?.cancel().catch(()=>undefined); }
    return [selected];
  }
  const details = await fetchOrganizationDetails({
    accessToken: input.accessToken,
    apiVersion: input.apiVersion,
    ids: [...byId.keys()],
    fetchImpl: input.fetchImpl,
  });
  for (const [id, organization] of byId) {
    const detail = details.get(id);
    if (!detail) continue;
    organization.name = organizationName(detail) ?? organization.name;
    const vanityName = stringValue(detail.vanityName);
    if (vanityName) organization.vanityName = vanityName;
  }
  return [...byId.values()];
}

async function fetchOrganizationDetails(input: {
  accessToken: string;
  apiVersion: string;
  ids: string[];
  fetchImpl: typeof fetch;
}): Promise<Map<string, LinkedInOrganizationInfo>> {
  const details = new Map<string, LinkedInOrganizationInfo>();
  if (input.ids.length === 0) return details;
  const response = await input.fetchImpl(
    `https://api.linkedin.com/rest/organizations?ids=List(${input.ids.join(",")})`,
    {
      headers: linkedInRestHeaders(input.accessToken, input.apiVersion),
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as LinkedInOrganizationLookupResponse;
  if (!response.ok) {
    writeOperationalLog('warn', 'linkedin_organization_details_lookup_failed', { status: response.status });
    return details;
  }
  for (const [id, organization] of Object.entries(payload.results ?? {})) {
    details.set(id, organization);
  }
  return details;
}

function linkedInRestHeaders(
  accessToken: string,
  apiVersion: string,
): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Linkedin-Version": apiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  };
}

function organizationName(
  organization: LinkedInOrganizationInfo,
): string | undefined {
  const direct = stringValue(organization.localizedName);
  if (direct) return direct;
  const localized = organization.name?.localized;
  if (localized) {
    const first = Object.values(localized).find(
      (value) => typeof value === "string" && value.length > 0,
    );
    if (first) return first;
  }
  return stringValue(organization.vanityName);
}

function organizationIdFromUrn(urn: string): string | undefined {
  return /^urn:li:organization(?:Brand)?:(\d+)$/i.exec(urn)?.[1];
}

function resolveMemberId(
  credentials: Record<string, unknown>,
): string | undefined {
  const direct = stringValue(credentials.memberId);
  if (direct) return direct;
  const user = credentials.user as Record<string, unknown> | undefined;
  if (user) {
    const sub = stringValue(user.sub);
    if (sub) return sub;
  }
  return undefined;
}

function resolveAuthorTarget(
  credentials: Record<string, unknown>,
): LinkedInAuthorTarget | undefined {
  const organizationUrn =
    stringValue(credentials.organizationUrn) ??
    stringValue(
      (credentials.organization as Record<string, unknown> | undefined)?.urn,
    );
  if (organizationUrn) {
    return { kind: "organization", urn: organizationUrn };
  }
  const memberId = resolveMemberId(credentials);
  return memberId
    ? { kind: "member", urn: `urn:li:person:${memberId}` }
    : undefined;
}

function resolveStrictLinkedInTarget(
  credentials: Record<string, unknown>,
): StrictPublishTarget | undefined {
  const author = resolveAuthorTarget(credentials);
  if (!author) return undefined;
  // Validate the selected author without changing native precedence or falling
  // through from a malformed organization selector to a different member.
  const valid = author.kind === "organization"
    ? organizationIdFromUrn(author.urn) !== undefined
    : /^urn:li:person:[A-Za-z0-9_-]+$/.test(author.urn);
  return valid ? { platform: "linkedin", kind: author.kind, id: author.urn } : undefined;
}

/** Local discovery only. LinkedIn can still reject or revoke a previously granted permission. */
export function hasLinkedInPublishingGrant(
  provider: "linkedin" | "linkedin-pages",
  credentials: Record<string, unknown>,
): boolean {
  const author = resolveStrictLinkedInTarget(credentials);
  if (!author || typeof credentials.scope !== "string") return false;
  if (credentials.accountType !== undefined && credentials.accountType !== author.kind) return false;
  if (!matchesSavedLinkedInOrganization(credentials, author)) return false;
  for (const value of [credentials.expiresAt, credentials.refreshTokenExpiresAt]) {
    if (value !== undefined && !Number.isFinite(expiryMs(value))) return false;
  }
  const writeScope = author.kind === "organization" ? LINKEDIN_ORGANIZATION_WRITE_SCOPE : "w_member_social";
  if (!scopeSet(credentials.scope, []).has(writeScope)) return false;
  // The native adapter renews only numeric expiry stamps. A serialized stamp
  // can establish current access, but cannot establish refresh-on-publish.
  const assessable = typeof credentials.expiresAt === "string" ? { ...credentials, refreshToken: undefined } : credentials;
  const { status } = assessConnectionGrant(provider, assessable);
  return status === "active" || status === "renewal_due";
}

function matchesSavedLinkedInOrganization(credentials: Record<string, unknown>, author: StrictPublishTarget): boolean {
  const organization = credentials.organization;
  if (organization !== undefined && (!organization || typeof organization !== "object" || Array.isArray(organization))) return false;
  const nested = organization as Record<string, unknown> | undefined;
  const ids = [credentials.organizationId, nested?.id].filter(value => value !== undefined);
  const urns = [credentials.organizationUrn, nested?.urn].filter(value => value !== undefined);
  const roles = [credentials.organizationRole, nested?.role].filter(value => value !== undefined);
  if (author.kind !== "organization") {
    // A Page row can include the signing member's ID. Never fall back to that member.
    return organization === undefined && ids.length === 0 && urns.length === 0 && roles.length === 0;
  }
  const id = organizationIdFromUrn(author.id);
  const matchingIds = ids.every(value => {
    if (typeof value === "number") return Number.isSafeInteger(value) && String(value) === id;
    return value === id;
  });
  if (!matchingIds) return false;
  if (urns.some(value => value !== author.id)) return false;
  const normalizedRoles = roles.map(value => typeof value === "string" ? value.toUpperCase() : "");
  return new Set(normalizedRoles).size <= 1 && normalizedRoles.every(role => LINKEDIN_PAGE_POST_ROLES.has(role));
}

async function postUgc(input: {
  accessToken: string;
  authorUrn: string;
  text: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const body = {
    author: input.authorUrn,
    lifecycleState: "PUBLISHED",
    specificContent: {
      "com.linkedin.ugc.ShareContent": {
        shareCommentary: { text: input.text },
        shareMediaCategory: "NONE",
      },
    },
    visibility: {
      "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC",
    },
  };
  const response = await input.fetchImpl(
    "https://api.linkedin.com/v2/ugcPosts",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
        "X-Restli-Protocol-Version": "2.0.0",
      },
      body: JSON.stringify(body),
    },
  );

  // LinkedIn returns the URN in the x-restli-id header on 201, and includes
  // it as `id` in the JSON body. We accept either.
  const headerId = response.headers?.get?.("x-restli-id") ?? undefined;
  const payload = (await response.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
  };
  const ugcId = stringValue(headerId) ?? stringValue(payload.id);

  if (!response.ok || !ugcId) {
    throw new Error(
      `LinkedIn UGC post failed: ${response.status}${formatProviderError(payload.message)}`,
    );
  }
  return ugcId;
}

const LINKEDIN_IMAGE_BATCH_DEADLINE_MS = 120_000;
const LINKEDIN_IMAGE_UPLOAD_CONCURRENCY = 2;
const LINKEDIN_OUTCOME_UNCONFIRMED =
  "LinkedIn publication could not be confirmed. Check the original post on LinkedIn before trying again.";

type LinkedInPostContent =
  | { media: { id: string } }
  | { multiImage: { images: Array<{ id: string }> } };

/**
 * Publish via the versioned /rest/posts surface. Used for every organization
 * post and for member posts that carry media (image URNs from /rest/images
 * only attach here — legacy ugcPosts can't take them).
 */
async function postRestPost(input: {
  accessToken: string;
  authorUrn: string;
  text: string;
  content?: LinkedInPostContent;
  requireConfirmedOutcome: boolean;
  apiVersion: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const body = {
    author: input.authorUrn,
    commentary: input.text,
    visibility: "PUBLIC",
    distribution: {
      feedDistribution: "MAIN_FEED",
      targetEntities: [],
      thirdPartyDistributionChannels: [],
    },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
    ...(input.content ? { content: input.content } : {}),
  };
  const response = await input.fetchImpl(
    "https://api.linkedin.com/rest/posts",
    {
      method: "POST",
      headers: {
        ...linkedInRestHeaders(input.accessToken, input.apiVersion),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      ...(input.requireConfirmedOutcome
        ? { redirect: "error" as const, signal: AbortSignal.timeout(15_000) }
        : {}),
    },
  ).catch((error: unknown) => {
    if (input.requireConfirmedOutcome) throw new PublishOutcomeUnknown(LINKEDIN_OUTCOME_UNCONFIRMED);
    throw error;
  });
  const headerId = response.headers?.get?.("x-restli-id") ?? undefined;
  const payload = ((await response.json().catch(() => ({}))) ?? {}) as {
    id?: string;
    message?: string;
  };
  const postId = stringValue(headerId) ?? stringValue(payload.id);
  if (!response.ok || !postId) {
    if (input.requireConfirmedOutcome && (response.ok || postId || response.status === 408 || response.status >= 500)) {
      // The provider may have committed the public post. Suppress automatic replay.
      throw new PublishOutcomeUnknown(LINKEDIN_OUTCOME_UNCONFIRMED);
    }
    const error = new Error(
      `LinkedIn post failed: ${response.status}${formatProviderError(payload.message)}`,
    );
    throw input.requireConfirmedOutcome ? Object.assign(error, { status: response.status }) : error;
  }
  return postId;
}

/**
 * Upload one hosted image to LinkedIn via the versioned Images API:
 * POST /rest/images?action=initializeUpload → PUT the bytes to the returned
 * uploadUrl → return the image URN to attach in the post's content block.
 * Works for both member (person URN) and organization owners.
 */
type LinkedInImageUploadOptions = {
  accessToken: string;
  ownerUrn: string;
  apiVersion: string;
  fetchImpl: typeof fetch;
  mediaFetchImpl?: typeof fetch;
};

async function uploadLinkedInImageBatch(
  options: LinkedInImageUploadOptions,
  mediaUrls: string[],
): Promise<string[]> {
  const directory = await mkdtemp(join(tmpdir(), "socialfanout-linkedin-"));
  const failure = new AbortController();
  const signal = AbortSignal.any([failure.signal, AbortSignal.timeout(LINKEDIN_IMAGE_BATCH_DEADLINE_MS)]);
  const images = new Array<string>(mediaUrls.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    try {
      while (!signal.aborted && nextIndex < mediaUrls.length) {
        const index = nextIndex++;
        const file = join(directory, String(index));
        try {
          images[index] = await uploadLinkedInImage(
            { ...options, url: mediaUrls[index]! },
            { file, signal },
          );
        } catch (error) {
          failure.abort(error);
          return;
        } finally {
          await rm(file, { force: true });
        }
      }
    } catch (error) {
      failure.abort(error);
    }
  }

  try {
    await Promise.all(Array.from({ length: LINKEDIN_IMAGE_UPLOAD_CONCURRENCY }, worker));
    signal.throwIfAborted();
    return images;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function uploadLinkedInImage(
  input: LinkedInImageUploadOptions & { url: string },
  batch?: { file: string; signal: AbortSignal },
): Promise<string> {
  const transportOptions = batch ? { signal: batch.signal, redirect: "error" as const } : {};
  const initResponse = await input.fetchImpl(
    "https://api.linkedin.com/rest/images?action=initializeUpload",
    {
      method: "POST",
      headers: {
        ...linkedInRestHeaders(input.accessToken, input.apiVersion),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        initializeUploadRequest: { owner: input.ownerUrn },
      }),
      ...transportOptions,
    },
  );
  const initPayload = (await initResponse.json().catch(() => ({}))) as {
    value?: { uploadUrl?: string; image?: string };
    message?: string;
  };
  const uploadUrl = stringValue(initPayload.value?.uploadUrl);
  const imageUrn = stringValue(initPayload.value?.image);
  if (!initResponse.ok || !uploadUrl || !imageUrn) {
    throw new Error(
      `LinkedIn image upload initialize failed: ${initResponse.status}${formatProviderError(initPayload.message)}`,
    );
  }
  if (batch) assertLinkedInUploadUrl(uploadUrl, "image");

  // The pinned public downloader bounds each source and validates every redirect.
  const download = await fetchSafePublicUrl(input.url, {
    fetchImpl: input.mediaFetchImpl,
    signal: batch?.signal,
  });
  if (!download.ok) {
    await download.body?.cancel();
    throw new Error(`LinkedIn media fetch failed (${download.status}).`);
  }
  const contentType = download.headers.get("content-type") ?? "";
  if (contentType && !contentType.startsWith("image/")) {
    await download.body?.cancel();
    throw new Error("LinkedIn image upload requires an image.");
  }

  let body: Uint8Array<ArrayBuffer> | Blob;
  if (batch) {
    if (!download.body) throw new Error("LinkedIn media fetch returned an empty body.");
    // Stream to a temporary file so concurrent uploads do not retain the images
    // in memory. The native PUT uses the Blob's exact Content-Length.
    await pipeline(download.body, createWriteStream(batch.file, { mode: 0o600 }), {
      signal: batch.signal,
    });
    body = await openAsBlob(batch.file);
  } else {
    body = new Uint8Array(await download.arrayBuffer());
  }
  if ((body instanceof Uint8Array ? body.byteLength : body.size) === 0) {
    throw new Error("LinkedIn media fetch returned an empty body.");
  }

  const putResponse = await input.fetchImpl(uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/octet-stream",
    },
    body,
    ...transportOptions,
  });
  await putResponse.body?.cancel();
  if (!putResponse.ok) {
    throw new Error(`LinkedIn image binary upload failed (${putResponse.status}).`);
  }

  return imageUrn;
}


function providerMessage(
  payload:
    | LinkedInOrganizationAclsResponse
    | LinkedInOrganizationLookupResponse,
): string | undefined {
  return payload.message ?? payload.error_description ?? payload.error;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function formatProviderError(message?: string): string {
  return message ? ` (${message})` : "";
}
