import type {FacebookOAuthEnrollment,FacebookOAuthEnrollmentCapture} from '../lib/facebook-oauth-enrollment.js';
import { LINKEDIN_REVIEW_USE_CASE, validLinkedInReviewBinding, type LinkedInReviewBinding } from '../lib/linkedin-review-scope.js';
import { writeOperationalLog } from '../lib/operational-log.js';
import { clearOAuthBrowserCookie, oauthBrowserHash, oauthHandoffUrl } from "../lib/oauth-browser.js";
import { safeOAuthReturnTo as safeReturnTo } from "../lib/oauth-return-to.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type { ProviderRegistry } from "../providers/types.js";
import { supportsOAuth } from "../providers/types.js";
import type { OAuthTransactionStore, OAuthTransaction } from "../lib/oauth-transaction-store.js";
import { oauthReturnMarkers, sendOAuthPopupResult } from "../lib/oauth-popup.js";
import { normalizeInstagramHandle } from "../lib/instagram-handle.js";

const STATE_TTL_MS = 10 * 60 * 1000;

type OAuthRouterOptions = {
  facebookOAuthEnrollment?:FacebookOAuthEnrollment;
  validateMusaTransaction?: (transaction: OAuthTransaction) => Promise<boolean>;
  providerRegistry: ProviderRegistry;
  connectionsStore: ConnectionsStore;
  stateSecret: string;
  transactions: OAuthTransactionStore;
  publicOrigin: string;
  now?: () => Date;
  analytics?: import("../lib/analytics.js").Analytics;
  /**
   * Optional auth middleware applied to the OAuth *start* route only. When
   * provided it resolves `request.apiKeyFingerprint` exactly the way the
   * dashboard's connection list/claim routes do (plaintext key OR
   * `x-api-key: id:<keyId>` + Supabase session), so a freshly-connected
   * account is filed under the SAME fingerprint the dashboard queries.
   * Without it the start handler can only best-effort hash a plaintext key.
   */
  authMiddleware?: import("express").RequestHandler;
};

type ProviderOAuthStatePayload = {
  apiKeyFingerprint: string;
  /** Durable key row id when start auth resolved a persisted API key. */
  apiKeyRecordId?: string;
  /** Exact owned connection to rotate instead of creating a duplicate row. */
  replaceConnectionId?: string;
  provider?: string;
  nonce?: string;
  issuedAt?: string;
  returnTo?: string;
  /** Optional least-privilege provider lane (for example, Instagram comments). */
  useCase?: string;
  /** PKCE verifier in private provider context only for providers like Twitter/X. */
  pkceCodeVerifier?: string;
};

type ProviderOAuthState = ProviderOAuthStatePayload & {
  expiresAt: string;
};

function getOAuthProvider(registry: ProviderRegistry, providerId: string) {
  const provider = registry.get(providerId);
  if (!provider || !supportsOAuth(provider)) {
    return undefined;
  }
  return provider;
}


function safeProviderId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(value)) return undefined;
  return value;
}

function safeOAuthUseCase(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/i.test(value)) return undefined;
  return value;
}

function safeApiKeyRecordId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (!/^[a-z0-9_-]{1,128}$/i.test(value)) return undefined;
  return value;
}

function safeConnectionId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (!/^[a-z0-9_-]{1,128}$/i.test(value)) return undefined;
  return value;
}

function providerOAuthErrorMessage(request: Request): string | undefined {
  const message = firstString(
    request.query.error_message,
    request.query.error_description,
    request.query.error,
    request.query.error_code,
  );
  if (!message) return undefined;
  const code = firstString(request.query.error_code, request.query.error);
  return code && !message.includes(code) ? `${code}: ${message}` : message;
}

function providerOAuthCallbackErrorMessage(
  providerId: string,
  error: unknown,
): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    providerId === "threads" &&
    /threads_basic|Threads user lookup failed|Threads Testers?/i.test(message)
  ) {
    return (
      "Threads connection requires the threads_basic permission. Verify that the approved production app is configured and that the logged-in account granted the required Threads scopes; app-role accounts in development mode must also be accepted Threads Testers. Technical detail: " +
      message
    );
  }
  if (
    (providerId === "facebook_comments" ||
      providerId === "facebook_messages") &&
    // Our own connection rules already say exactly what to do.
    !/on this key/i.test(message) &&
    /facebook|page|permission|app review|tester|not authorized|business/i.test(
      message,
    )
  ) {
    return (
      "Facebook engagement requires a Page the logged-in person manages, the dedicated app role during development, and Advanced Access before public accounts can connect. Technical detail: " +
      message
    );
  }
  if (
    providerId === "tiktok_comments" &&
    /tiktok|business|permission|scope|account|authorization/i.test(message)
  ) {
    return (
      "TikTok Comments requires a separate TikTok API for Business app with TikTok Accounts comment permissions and an authorized Business Account. Technical detail: " +
      message
    );
  }
  if (
    providerId === "meta" &&
    /instagram|pages_|permission|app review|tester|not authorized/i.test(
      message,
    )
  ) {
    return (
      "Meta/Facebook/Instagram connection requires the logged-in user to have app role or tester access, and requested permissions may require App Review before non-test users can connect. Technical detail: " +
      message
    );
  }
  if (
    (providerId === "instagram" ||
      providerId === "instagram_comments" ||
      providerId === "instagram_messages") &&
    /instagram|permission|app review|tester|not authorized|professional account/i.test(
      message,
    )
  ) {
    return (
      "Instagram connection requires a Professional (Business or Creator) account, and requested instagram_business_* permissions may require App Review before non-test users can connect. Technical detail: " +
      message
    );
  }
  if (providerId.startsWith("linkedin")) {
    // Errors that already carry their own actionable guidance (no postable
    // account connected, reconnect-required) must pass through unchanged —
    // re-wrapping them in the generic "company Page" message would bury or
    // contradict the real cause.
    if (
      /no postable account was connected|reconnect the linkedin account/i.test(
        message,
      )
    ) {
      return message;
    }
    if (
      /w_organization_social|r_organization_admin|organization|company page|scope|permission|not enough permissions|access_denied|unauthorized|403/i.test(
        message,
      )
    ) {
      return (
        "LinkedIn company Page connection requires Community Management/Page permissions, and the logged-in member must administer the Page. Request LinkedIn Page publishing access, enable r_organization_admin and w_organization_social, then retry. Technical detail: " +
        message
      );
    }
  }
  return message;
}

function logOAuthCallbackFailure(providerId: string, message: string): void {
  if (process.env.NODE_ENV === "test") return;
  writeOperationalLog('error', 'oauth_callback_failed', { provider: providerId });
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function signPayload(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function signaturesMatch(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right)) {
    return false;
  }
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function isSignedState(value: string): boolean {
  return value.split(".").length === 2;
}

export function encodeProviderOAuthState(
  state: ProviderOAuthStatePayload,
  secret: string,
): string {
  const payload = Buffer.from(JSON.stringify(state), "utf8").toString(
    "base64url",
  );
  return `${payload}.${signPayload(payload, secret)}`;
}

export function decodeProviderOAuthState(
  encoded: string,
  secret: string,
  now: Date = new Date(),
): ProviderOAuthState | undefined {
  const [payload, signature] = encoded.split(".");
  if (
    !payload ||
    !signature ||
    !signaturesMatch(signature, signPayload(payload, secret))
  ) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as Partial<ProviderOAuthStatePayload>;
    if (
      typeof parsed.apiKeyFingerprint !== "string" ||
      typeof parsed.nonce !== "string" ||
      !/^[a-f0-9]{32,}$/i.test(parsed.nonce) ||
      typeof parsed.issuedAt !== "string" ||
      (parsed.provider !== undefined &&
        safeProviderId(parsed.provider) === undefined) ||
      (parsed.returnTo !== undefined &&
        safeReturnTo(parsed.returnTo) === undefined) ||
      (parsed.useCase !== undefined &&
        safeOAuthUseCase(parsed.useCase) === undefined) ||
      (parsed.apiKeyRecordId !== undefined &&
        safeApiKeyRecordId(parsed.apiKeyRecordId) === undefined) ||
      (parsed.replaceConnectionId !== undefined &&
        (parsed.provider !== "pinterest" ||
          safeConnectionId(parsed.replaceConnectionId) === undefined))
    ) {
      return undefined;
    }

    const issuedAtMs = Date.parse(parsed.issuedAt);
    if (
      Number.isNaN(issuedAtMs) ||
      now.getTime() - issuedAtMs > STATE_TTL_MS ||
      issuedAtMs - now.getTime() > 60_000
    ) {
      return undefined;
    }
    return {
      apiKeyFingerprint: parsed.apiKeyFingerprint,
      apiKeyRecordId: safeApiKeyRecordId(parsed.apiKeyRecordId),
      replaceConnectionId: safeConnectionId(parsed.replaceConnectionId),
      provider: safeProviderId(parsed.provider),
      nonce: parsed.nonce,
      issuedAt: parsed.issuedAt,
      expiresAt: new Date(issuedAtMs + STATE_TTL_MS).toISOString(),
      returnTo: parsed.returnTo,
      useCase: safeOAuthUseCase(parsed.useCase),
      ...(typeof parsed.pkceCodeVerifier === "string"
        ? { pkceCodeVerifier: parsed.pkceCodeVerifier }
        : {}),
    };
  } catch {
    return undefined;
  }
}

// Parse the provider's OWN locally-generated inner OAuth state. This value is
// produced server-side by provider.startOAuth() (e.g. Twitter embeds a
// base64url JSON blob carrying the PKCE verifier) and is NOT attacker-
// controllable, so an unsigned payload is acceptable here. NEVER call this on a
// value that arrived from the redirect query string — use
// the one-use transaction store for that.
function decodeTrustedInnerState(
  value: string,
  secret: string,
  now: Date,
): ProviderOAuthState | undefined {
  if (isSignedState(value)) {
    return decodeProviderOAuthState(value, secret, now);
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as {
      apiKeyFingerprint?: unknown;
      provider?: unknown;
      returnTo?: unknown;
      useCase?: unknown;
    };
    if (
      typeof parsed.apiKeyFingerprint !== "string" ||
      (parsed.provider !== undefined &&
        safeProviderId(parsed.provider) === undefined) ||
      (parsed.returnTo !== undefined &&
        safeReturnTo(parsed.returnTo) === undefined) ||
      (parsed.useCase !== undefined &&
        safeOAuthUseCase(parsed.useCase) === undefined)
    ) {
      return undefined;
    }
    return {
      apiKeyFingerprint: parsed.apiKeyFingerprint,
      provider: safeProviderId(parsed.provider),
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + STATE_TTL_MS).toISOString(),
      returnTo:
        typeof parsed.returnTo === "string" ? parsed.returnTo : undefined,
      useCase: safeOAuthUseCase(parsed.useCase),
    };
  } catch {
    return undefined;
  }
}

export function createOAuthStartRouter(options: OAuthRouterOptions): Router {
  const router = Router();
  router.use((_request, response, next) => {
    response.set("Cache-Control", "no-store, private");
    response.set("Pragma", "no-cache");
    next();
  });

  // Resolve request.apiKeyFingerprint the same way the dashboard's list/claim
  // routes do, scoped to the start path only. The auth middleware treats this
  // path as optional (it also matches on originalUrl), so a keyless connect
  // still passes through. Without this, the fingerprint had to be guessed from
  // raw headers — and a Supabase JWT got hashed into a phantom owner.
  if (options.authMiddleware) {
    router.use("/v1/connections/:provider/start", options.authMiddleware);
  }
  router.get(
    "/v1/connections/:provider/start",
    async (request, response, next) => {
      try {
        const providerId = request.params.provider;
        const provider = getOAuthProvider(options.providerRegistry, providerId);
        if (!provider) {
          response.status(404).json({
            error: {
              code: "oauth_provider_not_found",
              message: `OAuth provider \"${providerId}\" is not available`,
            },
          });
          return;
        }
        if (!provider.descriptor.configured) {
          response.status(503).json({
            error: {
              code: "oauth_provider_not_configured",
              message: `OAuth provider \"${providerId}\" is not configured`,
            },
          });
          return;
        }

        const returnTo = (request.query.returnTo ?? request.query.redirect) as
          string | undefined;
        if (returnTo !== undefined && safeReturnTo(returnTo) === undefined) {
          response.status(400).json({
            error: {
              code: "invalid_return_to",
              message: "returnTo must be a relative path beginning with /",
            },
          });
          return;
        }

        const useCase = firstString(request.query.useCase);
        const isLinkedInReview = providerId === 'linkedin-pages' && useCase === LINKEDIN_REVIEW_USE_CASE;
        const requestedReplacement = request.query.replaceConnectionId;
        if (useCase === LINKEDIN_REVIEW_USE_CASE && (!isLinkedInReview || !safeConnectionId(requestedReplacement))) {
          response.status(400).json({error:{code:'invalid_linkedin_review',message:'Select one existing LinkedIn Page connection for read-access review.'}}); return;
        }
        if (
          requestedReplacement !== undefined &&
          ((providerId !== "pinterest" && !isLinkedInReview && !(options.facebookOAuthEnrollment && ["facebook_comments","facebook_messages"].includes(providerId))) ||
            safeConnectionId(requestedReplacement) === undefined)
        ) {
          response.status(400).json({
            error: {
              code: "invalid_oauth_reconnect",
              message:
                "replaceConnectionId requires an owned supported reconnect target.",
            },
          });
          return;
        }

        if (useCase !== undefined && safeOAuthUseCase(useCase) === undefined) {
          response.status(400).json({
            error: {
              code: "invalid_oauth_use_case",
              message: "useCase must be a short alphanumeric identifier",
            },
          });
          return;
        }

        const delegatedHandleRequested = request.query.delegateTo !== undefined;
        const expectedAccountHandle = normalizeInstagramHandle(
          request.query.delegateTo,
        );
        if (
          delegatedHandleRequested &&
          (!expectedAccountHandle ||
            providerId !== "instagram" ||
            useCase !== "publishing")
        ) {
          response.status(400).json({
            error: {
              code: "invalid_oauth_delegate",
              message:
                'delegateTo requires an Instagram username and useCase="publishing".',
            },
          });
          return;
        }
        if (
          (providerId === "instagram" &&
            useCase !== undefined &&
            useCase !== "publishing") ||
          (providerId === "instagram_comments" && useCase !== "comments") ||
          (providerId === "instagram_messages" && useCase !== "messages") ||
          (providerId === "facebook_comments" && useCase !== "comments") ||
          (providerId === "facebook_messages" && useCase !== "messages") ||
          (providerId === "tiktok_comments" && useCase !== "comments")
        ) {
          response.status(400).json({
            error: {
              code: "invalid_oauth_use_case",
              message:
                providerId === "instagram_comments"
                  ? 'Instagram Comments requires useCase="comments"'
                  : providerId === "instagram_messages"
                    ? 'Instagram Messages requires useCase="messages"'
                    : providerId === "facebook_comments"
                      ? 'Facebook Comments requires useCase="comments"'
                    : providerId === "facebook_messages"
                      ? 'Facebook Messenger requires useCase="messages"'
                      : providerId === "tiktok_comments"
                        ? 'TikTok Comments requires useCase="comments"'
                    : 'Instagram publishing accepts only useCase="publishing"',
            },
          });
          return;
        }

        // Best-effort fingerprint when the auth middleware did not resolve one.
        // ONLY a plaintext API key may be hashed into a connection owner. A
        // Supabase session JWT (Bearer, prefixed "eyJ") and an `id:<keyId>`
        // key selector are NOT API keys — hashing either files the new
        // connection under a fingerprint the dashboard never queries, so the
        // account "connects" but never appears in the list (and the post-OAuth
        // /claim cannot re-link it, because the row is already owned by that
        // garbage fingerprint). For key-selection auth the mounted auth
        // middleware has already set request.apiKeyFingerprint to the real
        // stored fingerprint, so this fallback is only a safety net.
        const authHeader = (request.headers["authorization"] ?? "") as string;
        const bearer = authHeader.startsWith("Bearer ")
          ? authHeader.slice(7)
          : "";
        const headerKey = request.headers["x-api-key"];
        const apiKeyHeader = Array.isArray(headerKey)
          ? headerKey[0]
          : headerKey;
        const plaintextApiKey = [apiKeyHeader, bearer].find(
          (value): value is string =>
            typeof value === "string" &&
            value.length > 0 &&
            !value.startsWith("id:") &&
            !value.startsWith("eyJ"),
        );
        const fingerprint =
          request.apiKeyFingerprint ??
          (plaintextApiKey
            ? createHmac("sha256", "social-publisher-api-key-fingerprint")
                .update(plaintextApiKey)
                .digest("hex")
            : "");

        if (!fingerprint) {
          response.status(401).json({
            error: {
              code: "api_key_required",
              message: "An API key is required before connecting an account.",
            },
          });
          return;
        }

        let linkedInReview: LinkedInReviewBinding | undefined;
        const replaceConnectionId = safeConnectionId(requestedReplacement);
        if (replaceConnectionId) {
          if (!options.connectionsStore.replaceCredentialsForOAuth && !(options.facebookOAuthEnrollment && ['facebook_comments','facebook_messages'].includes(providerId))) {
            response.status(503).json({
              error: {
                code: "oauth_reconnect_unavailable",
                message: "Selected connection reconnect is not configured.",
              },
            });
            return;
          }
          const ownedConnection = (
            await options.connectionsStore.list(fingerprint)
          ).find(
            (connection) =>
              connection.id === replaceConnectionId &&
              connection.provider === providerId,
          );
          if (!ownedConnection || ownedConnection.status !== "active") {
            response.status(404).json({
              error: {
                code: "oauth_reconnect_not_found",
                message: "The selected connection was not found.",
              },
            });
            return;
          }
        }

        if (isLinkedInReview && replaceConnectionId) {
          if (!options.connectionsStore.completeLinkedInReview || !options.connectionsStore.captureLinkedInReview) { response.status(503).json({error:{code:'linkedin_review_unavailable',message:'Page read-access upgrade is not configured.'}}); return; }
          const binding=await options.connectionsStore.captureLinkedInReview(replaceConnectionId,request.apiKeyRecordId ?? '',request.apiKeyOwnerUserId ?? '',fingerprint);
          if (!validLinkedInReviewBinding(binding)) {response.status(409).json({error:{code:'linkedin_review_scope_unresolved',message:'The selected Page owner, version or current permissions could not be verified.'}});return;}
          linkedInReview=binding;
        }

        if (!request.apiKeyRecordId || !request.apiKeyOwnerUserId) {
          response.status(403).json({ error: { code: "oauth_owned_key_required", message: "Connect with an API key owned by your signed-in SocialFanout account. Create or select one in the dashboard." } });
          return;
        }
        const started = await provider.startOAuth({
          apiKeyFingerprint: fingerprint,
          returnTo: safeReturnTo(returnTo),
          useCase: safeOAuthUseCase(useCase),
          ...(linkedInReview ? {linkedInReview} : {}),
        });
        const providerState = decodeTrustedInnerState(
          started.state,
          options.stateSecret,
          options.now?.() ?? new Date(),
        );
        if (!providerState) {
          response.status(500).json({
            error: {
              code: "invalid_provider_state",
              message: `OAuth provider \"${providerId}\" returned invalid state`,
            },
          });
          return;
        }

        // The provider's locally-created state may contain a PKCE verifier. It
        // remains private; the browser receives only a random transaction token.
        let pkceCodeVerifier: string | undefined;
        try {
          const inner = JSON.parse(Buffer.from(started.state.split(".")[0] ?? started.state, "base64url").toString("utf8")) as Record<string, unknown>;
          if (typeof inner.codeVerifier === "string") pkceCodeVerifier = inner.codeVerifier;
        } catch { /* Provider does not use PKCE. */ }
        const nonce = randomBytes(16).toString("hex");
        const privateAuthorizationUrl = new URL(started.authorizationUrl);
        if (privateAuthorizationUrl.protocol !== "https:") throw new Error("Provider authorization requires HTTPS");
        privateAuthorizationUrl.searchParams.delete("state");
        const transaction: OAuthTransaction = {
          apiKeyFingerprint: fingerprint,
          apiKeyRecordId: request.apiKeyRecordId,
          ownerUserId: request.apiKeyOwnerUserId,
          authorizationUrl: privateAuthorizationUrl.toString(),
          provider: providerId,
          nonce,
          issuedAt: (options.now?.() ?? new Date()).toISOString(),
          returnTo: safeReturnTo(returnTo) ?? providerState.returnTo,
          useCase: safeOAuthUseCase(useCase) ?? providerState.useCase,
          ...(expectedAccountHandle
            ? {
                expectedAccountHandle,
                handoffMode: "delegated_instagram" as const,
              }
            : {}),
          ...(replaceConnectionId ? { replaceConnectionId } : {}),
          ...(linkedInReview ? {linkedInReview} : {}),
          ...(pkceCodeVerifier ? { pkceCodeVerifier } : {}),
        };
        let publicState: string;
        try { publicState = options.facebookOAuthEnrollment && ['facebook_comments','facebook_messages'].includes(providerId) && !transaction.musaTenantId ? await options.facebookOAuthEnrollment.createTransaction(transaction) : await options.transactions.create(transaction); }
        catch {
          response.status(503).json({ error: { code: "oauth_state_store_unavailable", message: "Connection could not be started. Try again shortly." } });
          return;
        }
        const authorizationUrl = oauthHandoffUrl(options.publicOrigin, publicState);

        const wantsHtml = (request.headers.accept ?? "").includes("text/html");
        if (wantsHtml) {
          response.redirect(302, authorizationUrl.toString());
          return;
        }
        response.json({
          ok: true,
          provider: provider.descriptor.id,
          authorizationUrl: authorizationUrl.toString(),
          state: publicState,
          ...(expectedAccountHandle
            ? {
                delegated: true,
                type: "delegated_instagram_invite",
                expectedHandle: `@${expectedAccountHandle}`,
                expiresAt: new Date(
                  Date.parse(transaction.issuedAt) + STATE_TTL_MS,
                ).toISOString(),
              }
            : {}),
          ...(replaceConnectionId ? { oauthAttemptId: nonce } : {}),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}

export function createOAuthCallbackRouter(options: OAuthRouterOptions): Router {
  const router = Router();
  router.use((_request, response, next) => {
    response.set("Cache-Control", "no-store, private");
    response.set("Pragma", "no-cache");
    next();
  });

  router.get(
    "/v1/connections/:provider/callback",
    async (request, response, next) => {
      try {
        await handleOAuthCallback(request.params.provider, request, response);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get("/v1/oauth/callback", async (request, response, next) => {
    try {
      await handleOAuthCallback(undefined, request, response);
    } catch (error) {
      next(error);
    }
  });

  async function handleOAuthCallback(
    pathProviderId: string | undefined,
    request: Request,
    response: Response,
  ) {
    // TikTok API for Business names the account-holder callback parameter
    // `auth_code`; standard OAuth providers use `code`.
    const code = request.query.code ?? request.query.auth_code;
    const state = request.query.state;
    const providerError = providerOAuthErrorMessage(request);
    let decodedState: OAuthTransaction | undefined;
    let facebookCapture:FacebookOAuthEnrollmentCapture|undefined;
    if (typeof state === "string" && (providerError || typeof code === "string")) {
      try {
        const guarded=options.facebookOAuthEnrollment?await options.facebookOAuthEnrollment.consumeCallback(state,oauthBrowserHash(request,state),pathProviderId,providerError?undefined:typeof code==='string'?code:undefined):{handled:false as const};
        if(guarded.handled){
          if(guarded.outcome){response.status(409).json({error:{code:'facebook_oauth_outcome_unconfirmed',message:'Connection outcome is pending or already processed; no authorization was repeated.'}});return;}
          decodedState=guarded.transaction;facebookCapture=guarded.capture;if(decodedState&&!providerError&&!facebookCapture)throw Error('facebook_oauth_capture_missing');
        }
        else decodedState=await options.transactions.consume(state,pathProviderId,oauthBrowserHash(request,state));
      }
      catch {
        response.status(503).json({ error: { code: "oauth_state_store_unavailable", message: options.facebookOAuthEnrollment ? "Connection outcome could not be confirmed; no authorization was repeated." : "Connection could not be verified. Start connecting again." } });
        return;
      }
    }
    if (decodedState && typeof state === "string") clearOAuthBrowserCookie(response, state);
    if (providerError) {
      if(facebookCapture&&options.facebookOAuthEnrollment){await options.facebookOAuthEnrollment.abandon(facebookCapture).catch(()=>undefined);}
      const rejectedState = typeof state === "string" && !decodedState;
      const errorMessage = facebookCapture ? "Facebook authorization was not completed. No account connection was confirmed." : rejectedState ? "OAuth callback state is invalid, expired, or already used. Start connecting again." : providerError;
      const wantsHtml = (request.headers.accept ?? "").includes("text/html");
      if (wantsHtml) {
        sendOAuthPopupResult(response, {
          ok: false,
          provider: pathProviderId ?? decodedState?.provider,
          message: errorMessage,
          standalone:
            decodedState?.handoffMode === "delegated_instagram" &&
            Boolean(decodedState.expectedAccountHandle),
          ...(decodedState?.replaceConnectionId || decodedState?.musaTenantId ? { oauthAttemptId: decodedState.nonce, returnTo: decodedState.returnTo } : {}),
          // A denied consent inside a dashboard popup or multi-step setup must
          // keep its markers, or the isolated popup loads a dashboard and the
          // setup cannot offer its next step.
          ...(decodedState?.returnTo && !decodedState.replaceConnectionId && !decodedState.musaTenantId &&
            (oauthReturnMarkers(decodedState.returnTo).popup || oauthReturnMarkers(decodedState.returnTo).chain)
            ? { returnTo: decodedState.returnTo }
            : {}),
        });
        return;
      }
      response.status(400).json({ error: { code: rejectedState ? "invalid_oauth_state" : "provider_oauth_error", message: errorMessage } });
      return;
    }
    if (typeof code !== "string" || typeof state !== "string") {
      response.status(400).json({
        error: {
          code: "invalid_oauth_callback",
          message:
            "OAuth callback requires string code and state query parameters",
        },
      });
      return;
    }

    if (!decodedState) {
      response.status(400).json({
        error: {
          code: "invalid_oauth_state",
          message: "OAuth callback state is invalid, expired, or already used. Start connecting again.",
        },
      });
      return;
    }

    if (decodedState.musaTenantId && (!options.validateMusaTransaction || !await options.validateMusaTransaction(decodedState))) {
      sendOAuthPopupResult(response,{ok:false,provider:decodedState.provider,message:"Workspace access changed. Start again in Musa.",returnTo:"/integrations/musa/return"});return;
    }
    const providerId = pathProviderId ?? decodedState.provider;
    if (!providerId) {
      response.status(400).json({
        error: {
          code: "missing_oauth_provider",
          message: "Unified OAuth callback requires a stored provider",
        },
      });
      return;
    }
    if (
      decodedState.provider &&
      pathProviderId &&
      decodedState.provider !== pathProviderId
    ) {
      response.status(400).json({
        error: {
          code: "invalid_oauth_state",
          message: "OAuth callback state does not match the callback provider",
        },
      });
      return;
    }

    const provider = getOAuthProvider(options.providerRegistry, providerId);
    if (!provider) {
      response.status(404).json({
        error: {
          code: "oauth_provider_not_found",
          message: `OAuth provider \"${providerId}\" is not available`,
        },
      });
      return;
    }

    const wantsHtml = (request.headers.accept ?? "").includes("text/html");
    const returnTo = decodedState.returnTo;
    const safeReturn =
      safeReturnTo(returnTo) ?? "/dashboard";
    const oauthAttemptId = decodedState.replaceConnectionId
      ? decodedState.nonce
      : undefined;
    const delegated =
      decodedState.handoffMode === "delegated_instagram" &&
      Boolean(decodedState.expectedAccountHandle);
    let result;
    try {
      if(options.facebookOAuthEnrollment&&['facebook_comments','facebook_messages'].includes(providerId)&&!decodedState.musaTenantId&&!facebookCapture)throw Error('facebook_oauth_capture_required');
      if (decodedState.replaceConnectionId) {
        const ownedConnection = (
          await options.connectionsStore.list(decodedState.apiKeyFingerprint)
        ).find(
          (connection) =>
            connection.id === decodedState.replaceConnectionId &&
            connection.provider === providerId,
        );
        if (!ownedConnection || ownedConnection.status !== "active" || (decodedState.linkedInReview && ownedConnection.updatedAt !== decodedState.linkedInReview.connectionVersion)) {
          throw new Error("Selected reconnect target changed; start again.");
        }
      }
      result = await provider.handleOAuthCallback({
        code,
        ...(facebookCapture&&options.facebookOAuthEnrollment?{facebookOAuthEnrollment:{capture:facebookCapture,enrollment:options.facebookOAuthEnrollment}}:{}),
        // Internal compatibility for Pinterest's nonce-derived label and provider
        // helpers. This signed context never leaves this server.
        state: encodeProviderOAuthState({ ...decodedState, pkceCodeVerifier: undefined }, options.stateSecret),
        apiKeyFingerprint: decodedState.apiKeyFingerprint,
        ...(decodedState.expectedAccountHandle
          ? { expectedAccountHandle: decodedState.expectedAccountHandle }
          : {}),
        ...(decodedState.useCase ? { useCase: decodedState.useCase } : {}),
        ...(decodedState.linkedInReview ? {linkedInReview:decodedState.linkedInReview} : {}),
        ...(decodedState.replaceConnectionId
          ? { replaceConnectionId: decodedState.replaceConnectionId }
          : {}),
        ...(decodedState.pkceCodeVerifier
          ? { pkceCodeVerifier: decodedState.pkceCodeVerifier }
          : {}),
      });
    } catch (error) {
      const message = facebookCapture ? "Connection outcome could not be confirmed; no authorization was repeated." : providerOAuthCallbackErrorMessage(providerId, error);
      logOAuthCallbackFailure(providerId, message);
      if (wantsHtml) {
        sendOAuthPopupResult(response, {
          ok: false,
          provider: providerId,
          message,
          returnTo: safeReturn,
          oauthAttemptId,
          standalone: delegated,
        });
        return;
      }
      response.status(facebookCapture?503:400).json({
        error: {
          code: facebookCapture?"facebook_oauth_outcome_unconfirmed":"provider_oauth_callback_failed",
          message,
        },
      });
      return;
    }

    const connectionId =
      typeof result.connection?.id === "string"
        ? result.connection.id
        : undefined;

    // Backstop against connectionless "success": a provider must hand back at
    // least one connection, otherwise the popup would report ok while the
    // dashboard shows nothing (the LinkedIn "connected but not listed" bug).
    // Providers that can legitimately yield nothing (LinkedIn) now throw their
    // own scope-aware error above; this catches any future provider that
    // forgets to.
    const createdAnyConnection =
      Boolean(connectionId) ||
      (Array.isArray(result.connections) && result.connections.length > 0);
    if (!createdAnyConnection) {
      const message =
        "Authorization completed, but no account was connected. Re-check the app's permissions and scopes, then try connecting again.";
      logOAuthCallbackFailure(providerId, message);
      if (wantsHtml) {
        sendOAuthPopupResult(response, {
          ok: false,
          provider: providerId,
          message,
          returnTo: safeReturn,
          oauthAttemptId,
          standalone: delegated,
        });
        return;
      }
      response.status(400).json({
        error: { code: "oauth_no_connection_created", message },
      });
      return;
    }

    // One instrumentation point covers every OAuth provider — the connection
    // is created inside provider.handleOAuthCallback above.
    options.analytics?.record({
      eventType: "connection_created",
      ...(decodedState.apiKeyRecordId
        ? {
            apiKeyId: decodedState.apiKeyRecordId,
            apiKeyFingerprint: decodedState.apiKeyFingerprint,
          }
        : {}),
      properties: {
        provider: providerId,
        method: decodedState.replaceConnectionId ? "oauth_reconnect" : "oauth",
      },
    });

    if (wantsHtml) {
      sendOAuthPopupResult(response, {
        ok: true,
        provider: providerId,
        connectionId,
        returnTo: safeReturn,
        oauthAttemptId,
        standalone: delegated,
      });
      return;
    }
    response.json(result);
  }

  return router;
}
