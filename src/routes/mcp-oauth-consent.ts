import { createHash } from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { Analytics } from "../lib/analytics.js";
import type {
  ApiKeyAuthRecord,
  ApiKeyListItem,
  ApiKeyStore,
} from "../lib/api-key-store.js";
import type {
  McpOAuthGrantStore,
  McpOAuthSource,
} from "../lib/mcp-oauth-grant-store.js";

type JsonObject = Record<string, unknown>;

export const MCP_OAUTH_CAPABILITIES = [
  "Read your connected accounts, publishing capabilities, post history, and job receipts.",
  "Create a provider-connection link for you to finish in the browser.",
  "Prepare a dry run before publishing.",
  "Publish, schedule, or cancel through clearly labeled write tools after your explicit confirmation.",
] as const;

export type McpOAuthConsentRouterOptions = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  apiKeyStore: Pick<ApiKeyStore, "list" | "getOwnedRecord">;
  grantStore: Pick<
    McpOAuthGrantStore,
    | "upsertActive"
    | "getActive"
    | "revokeActive"
    | "list"
    | "rollbackFailedApproval"
  >;
  /** Must validate a normal browser session, not an MCP OAuth access token. */
  resolveBrowserUserId(accessToken: string): Promise<string | undefined>;
  /** Resolve only exact, server-configured client ids; unknown is the default. */
  resolveMusaTenant?: (clientId: string) => Promise<string | undefined>;
  resolveClientSource?: (clientId: string) => McpOAuthSource;
  resolveClientSurface?: (
    clientId: string,
  ) => "claude" | "chatgpt" | "codex" | "unknown";
  analytics?: Analytics;
  fetchImpl?: typeof fetch;
};

type AuthorizationDetails = {
  authorization_id: string;
  redirect_uri: string;
  client: {
    id: string;
    name?: string;
    uri?: string;
    logo_uri?: string;
  };
  user: {
    id: string;
    email?: string;
  };
  scope?: string;
};

type AuthorizationRedirect = {
  redirect_url: string;
};

const AUTHORIZATION_ID_PATTERN = /^[A-Za-z0-9._~-]{1,1024}$/;
const API_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_BEARER_LENGTH = 16_384;

export function createMcpOAuthConsentRouter(
  options: McpOAuthConsentRouterOptions,
): Router {
  const router = Router();
  const fetchImpl = options.fetchImpl ?? fetch;
  const supabaseAuthUrl = `${options.supabaseUrl.replace(/\/+$/, "")}/auth/v1`;

  router.get("/oauth/consent/details", async (request, response, next) => {
    try {
      const session = await authenticateBrowserSession(request, options);
      if (!session) {
        sendError(
          response,
          401,
          "browser_session_required",
          "Sign in to Social Fanout to review this connection.",
        );
        return;
      }

      const authorizationId = authorizationIdFromQuery(request);
      if (!authorizationId) {
        sendError(
          response,
          400,
          "invalid_authorization_id",
          "The authorization request is missing or invalid.",
        );
        return;
      }

      const details = await getAuthorizationDetails(
        fetchImpl,
        supabaseAuthUrl,
        options.supabaseAnonKey,
        session.accessToken,
        authorizationId,
      );
      if (isAuthorizationRedirect(details)) {
        if (
          !(await hasUsableExistingMcpGrant(
            options,
            fetchImpl,
            supabaseAuthUrl,
            session,
          ))
        ) {
          sendError(
            response,
            409,
            "oauth_reconnect_required",
            "Disconnect the existing authorized assistant under Dashboard > Key settings, then start this connection again.",
          );
          return;
        }
        response.setHeader("Cache-Control", "no-store");
        response.json({ ok: true, redirectUrl: details.redirect_url });
        return;
      }

      if (
        !authorizationDetailsBelongTo(details, authorizationId, session.userId)
      ) {
        sendError(
          response,
          403,
          "authorization_owner_mismatch",
          "This authorization request does not belong to the signed-in account.",
        );
        return;
      }

      const keys = await selectionReadyKeys(
        options.apiKeyStore,
        session.userId,
      );
      const musa = Boolean(
        await options.resolveMusaTenant?.(details.client.id),
      );
      response.setHeader("Cache-Control", "no-store");
      response.json({
        ok: true,
        authorizationId,
        client: publicClient(details.client),
        redirectUri: details.redirect_uri,
        scopes: scopesFrom(details.scope),
        mode: musa ? "musa" : "assistant",
        capabilities: musa
          ? [
              "Read connected accounts and publishing support for the selected workspace. Other workspaces require separate account-sync approval.",
              "Start connections to supported social networks through SocialFanout. You approve access on each network before an account is added.",
              "Publish posts you explicitly review in Musa to supported accounts in the selected workspace, including saved images where supported, and read their receipts. Platform permissions and format limits apply. Nothing publishes during connection.",
            ]
          : [...MCP_OAUTH_CAPABILITIES],
        keys: keys.map(publicKey),
      });
    } catch (error) {
      handleConsentError(error, response, next);
    }
  });

  router.post("/oauth/consent/decision", async (request, response, next) => {
    try {
      const session = await authenticateBrowserSession(request, options);
      if (!session) {
        sendError(
          response,
          401,
          "browser_session_required",
          "Sign in to Social Fanout to review this connection.",
        );
        return;
      }

      const body = isRecord(request.body) ? request.body : {};
      const authorizationId = validAuthorizationId(body.authorizationId);
      const action = body.action;
      if (!authorizationId || (action !== "approve" && action !== "deny")) {
        sendError(
          response,
          400,
          "invalid_consent_decision",
          "Provide a valid authorization request and approve or deny decision.",
        );
        return;
      }

      const details = await getAuthorizationDetails(
        fetchImpl,
        supabaseAuthUrl,
        options.supabaseAnonKey,
        session.accessToken,
        authorizationId,
      );
      if (isAuthorizationRedirect(details)) {
        if (
          !(await hasUsableExistingMcpGrant(
            options,
            fetchImpl,
            supabaseAuthUrl,
            session,
          ))
        ) {
          sendError(
            response,
            409,
            "oauth_reconnect_required",
            "Disconnect the existing authorized assistant under Dashboard > Key settings, then start this connection again.",
          );
          return;
        }
        response.setHeader("Cache-Control", "no-store");
        response.json({ ok: true, redirectUrl: details.redirect_url });
        return;
      }

      if (
        !authorizationDetailsBelongTo(details, authorizationId, session.userId)
      ) {
        sendError(
          response,
          403,
          "authorization_owner_mismatch",
          "This authorization request does not belong to the signed-in account.",
        );
        return;
      }

      if (action === "deny") {
        const denied = await decideAuthorization(
          fetchImpl,
          supabaseAuthUrl,
          options.supabaseAnonKey,
          session.accessToken,
          authorizationId,
          "deny",
        );
        response.setHeader("Cache-Control", "no-store");
        response.json({ ok: true, redirectUrl: denied.redirect_url });
        return;
      }

      const apiKeyId = validApiKeyId(body.apiKeyId);
      if (!apiKeyId) {
        sendError(
          response,
          400,
          "api_key_selection_required",
          "Select one active Social Fanout API key before allowing access.",
        );
        return;
      }

      const selected = await options.apiKeyStore.getOwnedRecord(
        session.userId,
        apiKeyId,
      );
      if (!selectionReadyRecord(selected, session.userId)) {
        sendError(
          response,
          403,
          "api_key_not_selectable",
          "The selected API key is not active, selection-ready, and owned by the signed-in account.",
        );
        return;
      }

      const source =
        options.resolveClientSource?.(details.client.id) ?? "other";
      // The durable binding must exist before Supabase approves the request.
      // A custom access-token hook can then issue the authorization code's
      // access token for the exact MCP resource and selected key.
      const grant = await options.grantStore.upsertActive({
        userId: session.userId,
        oauthClientId: details.client.id,
        apiKeyId: selected.id,
        source,
      });
      let approved: AuthorizationRedirect;
      try {
        approved = await decideAuthorization(
          fetchImpl,
          supabaseAuthUrl,
          options.supabaseAnonKey,
          session.accessToken,
          authorizationId,
          "approve",
        );
      } catch (error) {
        await options.grantStore.rollbackFailedApproval(
          session.userId,
          details.client.id,
          grant.id,
          grant.approvalAttemptId,
        );
        throw error;
      }
      options.analytics?.record({
        eventType: "mcp_connector_authorized",
        apiKeyId: selected.id,
        apiKeyFingerprint: selected.keyFingerprint,
        properties: {
          source,
          productSurface:
            options.resolveClientSurface?.(details.client.id) ?? "unknown",
          clientIdFingerprint: createHash("sha256")
            .update(details.client.id)
            .digest("hex"),
          grantId: grant.id,
        },
      });
      response.setHeader("Cache-Control", "no-store");
      response.json({ ok: true, redirectUrl: approved.redirect_url });
    } catch (error) {
      handleConsentError(error, response, next);
    }
  });

  router.get("/oauth/grants", async (request, response, next) => {
    try {
      const session = await authenticateBrowserSession(request, options);
      if (!session) {
        sendError(
          response,
          401,
          "browser_session_required",
          "Sign in to review authorized applications.",
        );
        return;
      }

      const [oauthGrants, localGrants] = await Promise.all([
        listSupabaseOAuthGrants(
          fetchImpl,
          supabaseAuthUrl,
          options.supabaseAnonKey,
          session.accessToken,
        ),
        options.grantStore.list(session.userId),
      ]);
      const activeByClient = new Map(
        localGrants
          .filter((grant) => grant.revokedAt === null)
          .map((grant) => [grant.oauthClientId, grant]),
      );
      response.setHeader("Cache-Control", "no-store");
      response.json({
        ok: true,
        grants: oauthGrants.map((grant) => {
          const local = activeByClient.get(grant.client_id);
          return {
            clientId: grant.client_id,
            name: grant.client_name?.trim() || "Authorized application",
            scopes: grant.scopes,
            ...(grant.created_at ? { authorizedAt: grant.created_at } : {}),
            ...(grant.updated_at ? { updatedAt: grant.updated_at } : {}),
            connectorBound: Boolean(local),
            source: local?.source ?? "other",
          };
        }),
      });
    } catch (error) {
      handleConsentError(error, response, next);
    }
  });

  router.post("/oauth/grants/revoke", async (request, response, next) => {
    try {
      const session = await authenticateBrowserSession(request, options);
      if (!session) {
        sendError(
          response,
          401,
          "browser_session_required",
          "Sign in to revoke an authorized application.",
        );
        return;
      }
      const body = isRecord(request.body) ? request.body : {};
      const clientId = validClientId(body.clientId);
      if (!clientId) {
        sendError(
          response,
          400,
          "invalid_oauth_client",
          "Choose a valid authorized application to revoke.",
        );
        return;
      }

      const oauthGrants = await listSupabaseOAuthGrants(
        fetchImpl,
        supabaseAuthUrl,
        options.supabaseAnonKey,
        session.accessToken,
      );
      if (!oauthGrants.some((grant) => grant.client_id === clientId)) {
        sendError(
          response,
          404,
          "oauth_grant_not_found",
          "That authorized application is no longer connected.",
        );
        return;
      }

      const local = await options.grantStore.getActive(
        session.userId,
        clientId,
      );
      const key = local
        ? await options.apiKeyStore.getOwnedRecord(
            session.userId,
            local.apiKeyId,
          )
        : undefined;
      // Deny Social Fanout access first. Even if the upstream revocation call
      // fails, any still-live OAuth token can no longer resolve a key grant.
      await options.grantStore.revokeActive(session.userId, clientId);
      await revokeSupabaseOAuthGrant(
        fetchImpl,
        supabaseAuthUrl,
        options.supabaseAnonKey,
        session.accessToken,
        clientId,
      );
      if (local && key?.keyFingerprint) {
        options.analytics?.record({
          eventType: "mcp_connector_revoked",
          apiKeyId: local.apiKeyId,
          apiKeyFingerprint: key.keyFingerprint,
          properties: {
            source: local.source,
            productSurface:
              options.resolveClientSurface?.(clientId) ?? "unknown",
            clientIdFingerprint: createHash("sha256")
              .update(clientId)
              .digest("hex"),
            grantId: local.id,
          },
        });
      }
      response.setHeader("Cache-Control", "no-store");
      response.json({ ok: true });
    } catch (error) {
      handleConsentError(error, response, next);
    }
  });

  return router;
}

type SupabaseUserOAuthGrant = {
  client_id: string;
  client_name?: string;
  scopes: string[];
  created_at?: string;
  updated_at?: string;
};

async function hasUsableExistingMcpGrant(
  options: McpOAuthConsentRouterOptions,
  fetchImpl: typeof fetch,
  supabaseAuthUrl: string,
  session: { accessToken: string; userId: string },
): Promise<boolean> {
  const [oauthGrants, localHistory] = await Promise.all([
    listSupabaseOAuthGrants(
      fetchImpl,
      supabaseAuthUrl,
      options.supabaseAnonKey,
      session.accessToken,
    ),
    options.grantStore.list(session.userId),
  ]);
  const usableClientIds = new Set<string>();
  for (const grant of localHistory) {
    if (grant.revokedAt !== null) continue;
    const key = await options.apiKeyStore.getOwnedRecord(
      session.userId,
      grant.apiKeyId,
    );
    if (selectionReadyRecord(key, session.userId)) {
      usableClientIds.add(grant.oauthClientId);
    }
  }

  const configuredConnectors = oauthGrants.filter(
    (grant) =>
      (options.resolveClientSource?.(grant.client_id) ?? "other") !== "other",
  );
  if (configuredConnectors.length > 0) {
    return configuredConnectors.every((grant) =>
      usableClientIds.has(grant.client_id),
    );
  }
  // Dynamic clients may be unknown until their first approved authorization.
  // In that case, never auto-complete consent without at least one usable,
  // server-owned binding for this user.
  return usableClientIds.size > 0;
}

async function authenticateBrowserSession(
  request: Request,
  options: McpOAuthConsentRouterOptions,
): Promise<{ accessToken: string; userId: string } | undefined> {
  const header = request.header("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return undefined;
  const accessToken = header.slice("Bearer ".length).trim();
  if (!accessToken || accessToken.length > MAX_BEARER_LENGTH) return undefined;
  const userId = await options.resolveBrowserUserId(accessToken);
  return userId ? { accessToken, userId } : undefined;
}

async function getAuthorizationDetails(
  fetchImpl: typeof fetch,
  supabaseAuthUrl: string,
  anonKey: string,
  accessToken: string,
  authorizationId: string,
): Promise<AuthorizationDetails | AuthorizationRedirect> {
  const response = await fetchImpl(
    `${supabaseAuthUrl}/oauth/authorizations/${encodeURIComponent(authorizationId)}`,
    {
      headers: supabaseHeaders(anonKey, accessToken),
    },
  );
  return parseSupabaseOAuthResponse(response, isAuthorizationResponse);
}

async function decideAuthorization(
  fetchImpl: typeof fetch,
  supabaseAuthUrl: string,
  anonKey: string,
  accessToken: string,
  authorizationId: string,
  action: "approve" | "deny",
): Promise<AuthorizationRedirect> {
  const response = await fetchImpl(
    `${supabaseAuthUrl}/oauth/authorizations/${encodeURIComponent(authorizationId)}/consent`,
    {
      method: "POST",
      headers: {
        ...supabaseHeaders(anonKey, accessToken),
        "content-type": "application/json",
      },
      body: JSON.stringify({ action }),
    },
  );
  return parseSupabaseOAuthResponse(response, isAuthorizationRedirect);
}

async function listSupabaseOAuthGrants(
  fetchImpl: typeof fetch,
  supabaseAuthUrl: string,
  anonKey: string,
  accessToken: string,
): Promise<SupabaseUserOAuthGrant[]> {
  const response = await fetchImpl(`${supabaseAuthUrl}/user/oauth/grants`, {
    headers: supabaseHeaders(anonKey, accessToken),
  });
  const payload = await parseSupabaseOAuthResponse(response, (value): value is unknown[] => Array.isArray(value));
  const grants = normalizeSupabaseUserOAuthGrants(payload);
  if (!grants) throw new SupabaseOAuthError(502, "The authorization server returned an invalid response.");
  return grants;
}

async function revokeSupabaseOAuthGrant(
  fetchImpl: typeof fetch,
  supabaseAuthUrl: string,
  anonKey: string,
  accessToken: string,
  clientId: string,
): Promise<void> {
  const url = new URL(`${supabaseAuthUrl}/user/oauth/grants`);
  url.searchParams.set("client_id", clientId);
  const response = await fetchImpl(url, {
    method: "DELETE",
    headers: supabaseHeaders(anonKey, accessToken),
  });
  if (!response.ok) {
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    throw new SupabaseOAuthError(
      response.status,
      publicUpstreamMessage(payload) ??
        "The authorization server could not revoke this application.",
    );
  }
}

function supabaseHeaders(
  anonKey: string,
  accessToken: string,
): Record<string, string> {
  return {
    apikey: anonKey,
    Authorization: `Bearer ${accessToken}`,
  };
}

async function parseSupabaseOAuthResponse<T>(
  response: globalThis.Response,
  validate: (value: unknown) => value is T,
): Promise<T> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    throw new SupabaseOAuthError(
      response.status,
      publicUpstreamMessage(payload) ??
        "The authorization server rejected the request.",
    );
  }
  if (!validate(payload)) {
    throw new SupabaseOAuthError(
      502,
      "The authorization server returned an invalid response.",
    );
  }
  return payload;
}

function authorizationDetailsBelongTo(
  details: AuthorizationDetails,
  authorizationId: string,
  userId: string,
): boolean {
  return (
    details.authorization_id === authorizationId &&
    details.user.id === userId &&
    Boolean(details.client.id)
  );
}

async function selectionReadyKeys(
  apiKeyStore: Pick<ApiKeyStore, "list">,
  userId: string,
): Promise<ApiKeyListItem[]> {
  return (await apiKeyStore.list(userId)).filter(
    (key) => key.selectionReady && key.userId === userId,
  );
}

function selectionReadyRecord(
  record: ApiKeyAuthRecord | undefined,
  expectedUserId: string,
): record is ApiKeyAuthRecord & { keyFingerprint: string } {
  return Boolean(record?.keyFingerprint && record.userId === expectedUserId);
}

function publicKey(key: ApiKeyListItem): JsonObject {
  return {
    id: key.id,
    name: key.name,
    keyPrefix: key.keyPrefix,
    createdAt: key.createdAt,
    plan: key.billing.plan,
    billingStatus: key.billing.status,
  };
}

function publicClient(client: AuthorizationDetails["client"]): JsonObject {
  return {
    id: client.id,
    name: client.name?.trim() || "This assistant",
    ...(safeDisplayUrl(client.uri) ? { uri: safeDisplayUrl(client.uri) } : {}),
    ...(safeDisplayUrl(client.logo_uri)
      ? { logoUri: safeDisplayUrl(client.logo_uri) }
      : {}),
  };
}

function safeDisplayUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function scopesFrom(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(/\s+/).filter(Boolean))];
}

function authorizationIdFromQuery(request: Request): string | undefined {
  return validAuthorizationId(request.query.authorization_id);
}

function validAuthorizationId(value: unknown): string | undefined {
  return typeof value === "string" && AUTHORIZATION_ID_PATTERN.test(value)
    ? value
    : undefined;
}

function validApiKeyId(value: unknown): string | undefined {
  return typeof value === "string" && API_KEY_ID_PATTERN.test(value)
    ? value
    : undefined;
}

function validClientId(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 512 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

function isAuthorizationResponse(
  value: unknown,
): value is AuthorizationDetails | AuthorizationRedirect {
  return isAuthorizationRedirect(value) || isAuthorizationDetails(value);
}

function isAuthorizationRedirect(
  value: unknown,
): value is AuthorizationRedirect {
  return isRecord(value) && typeof value.redirect_url === "string";
}

function isAuthorizationDetails(value: unknown): value is AuthorizationDetails {
  if (!isRecord(value) || !isRecord(value.client) || !isRecord(value.user)) {
    return false;
  }
  return (
    typeof value.authorization_id === "string" &&
    typeof value.redirect_uri === "string" &&
    typeof value.client.id === "string" &&
    typeof value.user.id === "string" &&
    (value.scope === undefined || typeof value.scope === "string")
  );
}

/** Supabase Auth's current contract nests the provider-owned client identity.
 * Keep legacy flat responses compatible, but never merge conflicting shapes.
 * Client URI/logo fields are intentionally not returned or loaded by this UI.
 */
function normalizeSupabaseUserOAuthGrants(value: unknown[]): SupabaseUserOAuthGrant[] | undefined {
  if (value.length > 1000) return undefined;
  const grants: SupabaseUserOAuthGrant[] = [];
  const seen = new Set<string>();
  const optionalDate = (date: unknown) => date === undefined ||
    (typeof date === "string" && date.length <= 64 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(date) && Number.isFinite(Date.parse(date)));
  for (const row of value) {
    if (!isRecord(row)) return undefined;
    const nested = Object.prototype.hasOwnProperty.call(row, "client");
    if (nested && (!isRecord(row.client) || row.client_id !== undefined || row.client_name !== undefined)) return undefined;
    const client = nested ? row.client as JsonObject : row;
    const id = validClientId(nested ? client.id : row.client_id);
    const name = nested ? client.name : row.client_name;
    const created = nested ? row.granted_at : row.created_at;
    const updated = nested ? undefined : row.updated_at;
    if (!id || seen.has(id) ||
        (name !== undefined && (typeof name !== "string" || name.length > 200 || /[\x00-\x1f\x7f]/.test(name))) ||
        !Array.isArray(row.scopes) || row.scopes.length > 64 ||
        !row.scopes.every(scope => typeof scope === "string" && /^[A-Za-z0-9:._/-]{1,128}$/.test(scope)) ||
        !optionalDate(created) || !optionalDate(updated)) return undefined;
    seen.add(id);
    grants.push({client_id:id, ...(typeof name === "string" ? {client_name:name} : {}), scopes:[...row.scopes] as string[],
      ...(typeof created === "string" ? {created_at:created} : {}), ...(typeof updated === "string" ? {updated_at:updated} : {})});
  }
  return grants;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function publicUpstreamMessage(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const candidate of [value.msg, value.message, value.error_description]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, 500);
    }
  }
  return undefined;
}

class SupabaseOAuthError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SupabaseOAuthError";
  }
}

function handleConsentError(
  error: unknown,
  response: Response,
  next: (error?: unknown) => void,
): void {
  if (error instanceof SupabaseOAuthError) {
    const status = error.status >= 400 && error.status < 500 ? 400 : 502;
    sendError(response, status, "oauth_authorization_failed", error.message);
    return;
  }
  next(error);
}

function sendError(
  response: Response,
  status: number,
  code: string,
  message: string,
): void {
  response.setHeader("Cache-Control", "no-store");
  response.status(status).json({
    ok: false,
    error: { code, message },
  });
}
