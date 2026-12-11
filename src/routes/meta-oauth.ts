import type {FacebookOAuthEnrollment,FacebookOAuthEnrollmentCapture} from '../lib/facebook-oauth-enrollment.js';
import {runFacebookOAuthEnrollment} from '../lib/facebook-oauth-enrollment-flow.js';
import { clearOAuthBrowserCookie, oauthBrowserHash, oauthHandoffUrl } from "../lib/oauth-browser.js";
import { safeOAuthReturnTo } from "../lib/oauth-return-to.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { OAuthTransaction, OAuthTransactionStore } from "../lib/oauth-transaction-store.js";
import { sendOAuthPopupResult } from "../lib/oauth-popup.js";
import {
  META_PUBLISHING_OAUTH_SCOPES,
  buildMetaAuthorizationUrl,
  exchangeForLongLivedMetaToken,
  exchangeMetaCodeForToken,
  fetchMetaUserInfo,
  listMetaPagesFromGranularScopes,
  listMetaPages,
  subscribeMetaPageToWebhooks,
  type MetaOAuthUseCase,
  type MetaProviderOptions,
} from "../providers/meta.js";
import type { ConnectionsStore } from "../lib/connections-store.js";

export type MetaOAuthRouterOptions = MetaProviderOptions & {
  facebookOAuthEnrollment?: FacebookOAuthEnrollment;
  validateMusaTransaction?: (transaction: OAuthTransaction) => Promise<boolean>;
  stateSecret?: string;
  transactions?: OAuthTransactionStore;
  publicOrigin?: string;
  now?: () => Date;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  /**
   * Shared API-key auth middleware. When provided it runs on the Meta start
   * path and resolves `request.apiKeyFingerprint` by looking the key up — which
   * backfills the key's stored fingerprint — so the connection is filed under a
   * fingerprint the dashboard actually lists. OAuth start fails when auth does
   * not resolve a fingerprint; raw key material is never trusted here.
   */
  authMiddleware?: (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => void | Promise<void>;
};

type MetaOAuthStatePayload = {
  apiKeyFingerprint: string;
  provider?: "meta";
  useCase?: MetaOAuthUseCase;
  nonce: string;
  issuedAt: string;
  returnTo?: string;
};

export type MetaOAuthState = MetaOAuthStatePayload & {
  expiresAt: string;
};

const STATE_TTL_MS = 10 * 60 * 1000;

const isSafeReturnTo = (value: unknown): value is string => safeOAuthReturnTo(value) !== undefined;

function stateSigningSecret(
  options: MetaOAuthRouterOptions,
): string | undefined {
  return options.stateSecret || options.appSecret;
}

function signPayload(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function signaturesMatch(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right))
    return false;
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

export function encodeMetaOAuthState(
  state: MetaOAuthStatePayload,
  secret: string,
): string {
  const payload = Buffer.from(JSON.stringify(state), "utf8").toString(
    "base64url",
  );
  return `${payload}.${signPayload(payload, secret)}`;
}

export function decodeMetaOAuthState(
  encoded: string,
  secret: string,
  now: Date = new Date(),
): MetaOAuthState | undefined {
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
    ) as Partial<MetaOAuthStatePayload>;
    if (
      typeof parsed.apiKeyFingerprint !== "string" ||
      parsed.apiKeyFingerprint.length === 0 ||
      (parsed.provider !== undefined && parsed.provider !== "meta") ||
      (parsed.useCase !== undefined &&
        parsed.useCase !== "publishing" &&
        parsed.useCase !== "engagement") ||
      typeof parsed.nonce !== "string" ||
      !/^[a-f0-9]{32,}$/i.test(parsed.nonce) ||
      typeof parsed.issuedAt !== "string" ||
      (parsed.returnTo !== undefined && !isSafeReturnTo(parsed.returnTo))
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
      provider: "meta",
      useCase: parsed.useCase,
      nonce: parsed.nonce,
      issuedAt: parsed.issuedAt,
      expiresAt: new Date(issuedAtMs + STATE_TTL_MS).toISOString(),
      returnTo: parsed.returnTo,
    };
  } catch {
    return undefined;
  }
}

function oauthConfigured(options: MetaOAuthRouterOptions): boolean {
  return Boolean(options.appId && options.appSecret && options.redirectUri);
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function hasStoredPageLinkedInstagram(
  credentials: Record<string, unknown>,
): boolean {
  if (
    firstString(
      credentials.igAccountId,
      credentials.ig_account_id,
      credentials.igUsername,
      credentials.ig_username,
    )
  ) {
    return true;
  }

  const pages = Array.isArray(credentials.pages) ? credentials.pages : [];
  return pages.some((page) => {
    if (!page || typeof page !== "object" || Array.isArray(page)) return false;
    const row = page as Record<string, unknown>;
    const linked =
      row.instagramBusinessAccount ?? row.instagram_business_account;
    if (!linked || typeof linked !== "object" || Array.isArray(linked)) {
      return false;
    }
    return Boolean(firstString((linked as Record<string, unknown>).id));
  });
}

async function facebookOnlyMetaConnectionTarget(
  store: ConnectionsStore,
  apiKeyId: string,
  userId: string,
  baseHandle: string,
): Promise<{ handle: string; existingConnectionId?: string }> {
  const connections = (await store.list(apiKeyId)).filter(
    (connection) => connection.provider === "meta",
  );
  const occupiedHandles = new Set(connections.map(({ handle }) => handle));
  let hasLegacyIdentity = false;

  for (const connection of connections) {
    const credentials = await store.getCredentials(connection.id);
    if (!credentials) continue;
    const storedUserId = firstString(
      credentials.userId,
      credentials.user_id,
    );
    if (storedUserId !== userId) {
      // Very old bridge rows may lack userId. Preserve a same-handle linked row
      // instead of risking an overwrite, but never treat an unidentifiable
      // Page-only row as safe to update.
      if (
        !storedUserId &&
        connection.handle === baseHandle &&
        hasStoredPageLinkedInstagram(credentials)
      ) {
        hasLegacyIdentity = true;
      }
      continue;
    }

    if (!hasStoredPageLinkedInstagram(credentials)) {
      // A prior split-safe callback already created this Page-only row. Reuse
      // the row directly so reconnect behavior is identical in the in-memory
      // and Supabase stores instead of depending on a store-specific upsert.
      return {
        handle: connection.handle,
        existingConnectionId: connection.id,
      };
    }
    hasLegacyIdentity = true;
  }

  if (!hasLegacyIdentity && !occupiedHandles.has(baseHandle)) {
    return { handle: baseHandle };
  }

  // Supabase upserts active connections by (API key, provider, handle). Give a
  // fresh Facebook-only grant a distinct stable handle so it cannot replace a
  // legacy Page-linked row and erase (or silently invalidate) its credentials.
  const preferred = `${baseHandle} · Facebook Pages`;
  if (!occupiedHandles.has(preferred)) return { handle: preferred };
  let suffix = 2;
  while (occupiedHandles.has(`${preferred} (${suffix})`)) suffix += 1;
  return { handle: `${preferred} (${suffix})` };
}

function metaProviderOAuthErrorMessage(request: Request): string | undefined {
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

export function createMetaOAuthStartRouter(
  options: MetaOAuthRouterOptions,
): Router {
  const router = Router();
  router.use((_request, response, next) => {
    response.set("Cache-Control", "no-store, private");
    response.set("Pragma", "no-cache");
    next();
  });

  // Resolve request.apiKeyFingerprint exactly the way the generic OAuth start
  // and the dashboard list/claim routes do, so a Meta connection is owned by the
  // SAME (backfilled, listable) fingerprint the dashboard queries.
  if (options.authMiddleware) {
    router.use("/v1/connections/meta/start", options.authMiddleware);
  }

  router.get("/v1/connections/meta/start", async (request, response) => {
    const secret = stateSigningSecret(options);
    if (!oauthConfigured(options) || !secret) {
      response.status(503).json({
        ok: false,
        error: {
          code: "meta_oauth_not_configured",
          message:
            "Meta OAuth requires META_APP_ID, META_APP_SECRET, and META_REDIRECT_URI",
        },
      });
      return;
    }

    const apiKeyFingerprint = request.apiKeyFingerprint;
    if (!apiKeyFingerprint) {
      response.status(401).json({
        ok: false,
        error: {
          code: "api_key_required",
          message: "An API key is required before connecting an account.",
        },
      });
      return;
    }

    const returnTo = (request.query.returnTo ?? request.query.redirect) as
      | string
      | undefined;
    if (returnTo !== undefined && !isSafeReturnTo(returnTo)) {
      response.status(400).json({
        ok: false,
        error: {
          code: "invalid_return_to",
          message: "returnTo must be a relative path beginning with /",
        },
      });
      return;
    }

    const requestedUseCase = firstString(request.query.useCase);
    if (
      requestedUseCase !== undefined &&
      requestedUseCase !== "publishing" &&
      requestedUseCase !== "engagement"
    ) {
      response.status(400).json({
        ok: false,
        error: {
          code: "invalid_meta_oauth_use_case",
          message: "useCase must be publishing or engagement",
        },
      });
      return;
    }
    const useCase: MetaOAuthUseCase =
      requestedUseCase === "engagement" ? "engagement" : "publishing";

    if (!request.apiKeyRecordId || !request.apiKeyOwnerUserId || !options.publicOrigin) {
      response.status(403).json({ error: { code: "oauth_owned_key_required", message: "Connect with an API key owned by your signed-in SocialFanout account. Create or select one in the dashboard." } });
      return;
    }
    if(options.facebookOAuthEnrollment&&(useCase!=='publishing'||Object.keys(request.query).some(k=>k.startsWith('useCase['))||(Object.hasOwn(request.query,'useCase')&&request.query.useCase!=='publishing'))){response.status(409).json({error:{code:'facebook_publishing_enrollment_unavailable',message:'This guarded connection supports Facebook publishing only.'}});return;}
    const replacement=firstString(request.query.replaceConnectionId);
    if(options.facebookOAuthEnrollment&&(Object.keys(request.query).some(k=>k.startsWith('replaceConnectionId['))||(Object.hasOwn(request.query,'replaceConnectionId')&&(typeof request.query.replaceConnectionId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(request.query.replaceConnectionId))))){response.status(400).json({error:{code:'invalid_replace_connection'}});return;}
    const privateAuthorizationUrl = new URL(buildMetaAuthorizationUrl({ ...options, state: "", useCase }));
    privateAuthorizationUrl.searchParams.delete("state");
    const metaAttemptId = randomBytes(16).toString("hex");
    let state: string;
    try {
      if (!options.transactions) throw new Error("OAuth transaction store is required.");
      const transaction:OAuthTransaction={
        apiKeyFingerprint,
        apiKeyRecordId: request.apiKeyRecordId,
        ownerUserId: request.apiKeyOwnerUserId,
        authorizationUrl: privateAuthorizationUrl.toString(),
        provider: "meta",
        useCase,
        nonce: metaAttemptId,
        issuedAt: (options.now?.() ?? new Date()).toISOString(),
        returnTo,
        ...(options.facebookOAuthEnrollment&&replacement?{replaceConnectionId:replacement}:{}),
      };
      state=options.facebookOAuthEnrollment?await options.facebookOAuthEnrollment.createTransaction(transaction):await options.transactions.create(transaction);
    } catch {
      response.status(503).json({ error: { code: "oauth_state_store_unavailable", message: "Connection could not be started. Try again shortly." } });
      return;
    }
    const authorizationUrl = oauthHandoffUrl(options.publicOrigin, state);

    const wantsHtml = (request.headers.accept ?? "").includes("text/html");
    if (wantsHtml) {
      response.redirect(302, authorizationUrl);
      return;
    }
    response.json({ ok: true, authorizationUrl, state, metaAttemptId });
  });

  return router;
}

export function createMetaOAuthCallbackRouter(
  options: MetaOAuthRouterOptions,
): Router {
  const router = Router();
  router.use((_request, response, next) => {
    response.set("Cache-Control", "no-store, private");
    response.set("Pragma", "no-cache");
    next();
  });

  router.get(
    "/v1/connections/meta/callback",
    async (request, response, next) => {
      try {
        await handleMetaOAuthCallback(request, response, next, {
          passOnNonMetaState: false,
        });
      } catch (error) {
        sendMetaCallbackError(error, request, response, next);
      }
    },
  );

  router.get("/v1/oauth/callback", async (request, response, next) => {
    try {
      await handleMetaOAuthCallback(request, response, next, {
        passOnNonMetaState: true,
      });
    } catch (error) {
      sendMetaCallbackError(error, request, response, next);
    }
  });

  async function handleMetaOAuthCallback(
    request: Request,
    response: Response,
    next: NextFunction,
    optionsForRoute: { passOnNonMetaState: boolean },
  ) {
    const code =
      typeof request.query.code === "string" ? request.query.code : "";
    const stateParam =
      typeof request.query.state === "string" ? request.query.state : "";
    const providerError = metaProviderOAuthErrorMessage(request);
    let state: OAuthTransaction | undefined;
    let capture:FacebookOAuthEnrollmentCapture|undefined;
    if (stateParam && (code || providerError)) {
      try {
        if (!options.transactions) throw new Error("OAuth transaction store is required.");
        if(options.facebookOAuthEnrollment){
          const guarded=await options.facebookOAuthEnrollment.consumeCallback(stateParam,oauthBrowserHash(request,stateParam),'meta',providerError?undefined:code);
          if(!guarded.handled){if(optionsForRoute.passOnNonMetaState){next('route');return;}response.status(400).json({error:{code:'invalid_meta_oauth_callback'}});return;}
          if(guarded.outcome){response.status(409).json({error:{code:'facebook_oauth_outcome_unconfirmed',message:'Connection is pending, unavailable, or already processed; no authorization was repeated.'}});return;}
          state=guarded.transaction;capture=guarded.capture;
        }else state = await options.transactions.consume(stateParam, "meta", oauthBrowserHash(request, stateParam));
      } catch {
        response.status(503).json({ error: { code: "oauth_state_store_unavailable", message: options.facebookOAuthEnrollment ? "Connection outcome could not be confirmed; no authorization was repeated." : "Connection could not be verified. Start connecting again." } });
        return;
      }
    }
    if (state) {
      clearOAuthBrowserCookie(response, stateParam);
      // Only a consumed, browser-bound transaction may supply correlation.
      // Keep credentials and the opaque transaction handle out of the receipt.
      response.locals.metaOAuthReceipt = {
        metaAttemptId: state.nonce,
        returnTo: safeOAuthReturnTo(state.returnTo) ?? "/dashboard",
      };
    }
    if (providerError) {
      if(capture&&options.facebookOAuthEnrollment)await options.facebookOAuthEnrollment.abandon(capture).catch(()=>{});
      if (!state && optionsForRoute.passOnNonMetaState) {
        next("route");
        return;
      }
      const rejectedState = Boolean(stateParam) && !state;
      const errorMessage = rejectedState ? "OAuth callback state is invalid, expired, or already used. Start connecting again." : providerError;
      const wantsHtml = (request.headers.accept ?? "").includes("text/html");
      if (wantsHtml) {
        sendOAuthPopupResult(response, {
          ok: false,
          provider: "meta",
          message: errorMessage,
          ...response.locals.metaOAuthReceipt,
        });
        return;
      }
      response.status(400).json({
        ok: false,
        ...(state ? { metaAttemptId: state.nonce } : {}),
        error: {
          code: rejectedState ? "invalid_oauth_state" : "meta_provider_oauth_error",
          message: errorMessage,
        },
      });
      return;
    }

    if (!state && optionsForRoute.passOnNonMetaState) {
      next("route");
      return;
    }

    if (!code || !state) {
      response.status(400).json({
        ok: false,
        error: {
          code: "invalid_meta_oauth_callback",
          message: "Meta OAuth callback requires code and a valid state",
        },
      });
      return;
    }

    if (state.musaTenantId && (!options.validateMusaTransaction || !await options.validateMusaTransaction(state))) {
      sendOAuthPopupResult(response,{ok:false,provider:"meta",message:"Workspace access changed. Start again in Musa.",returnTo:"/integrations/musa/return"});return;
    }
    if (!oauthConfigured(options)) {
      if ((request.headers.accept ?? "").includes("text/html")) {
        sendOAuthPopupResult(response, {
          ok: false,
          provider: "meta",
          message: "Facebook connection is not configured. Please contact support.",
          ...response.locals.metaOAuthReceipt,
        });
        return;
      }
      response.status(503).json({
        ok: false,
        metaAttemptId: state.nonce,
        error: {
          code: "meta_oauth_not_configured",
          message:
            "Meta OAuth callback received a code, but token exchange requires Meta credentials",
        },
      });
      return;
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    if(options.facebookOAuthEnrollment){
      if(!capture||state.provider!=='meta'||state.useCase!=='publishing'||state.musaTenantId||capture.lane!=='publishing'||capture.appId!==options.appId){response.status(409).json({error:{code:'facebook_publishing_enrollment_unavailable'}});return;}
      try{
        const result=await runFacebookOAuthEnrollment({session:options.facebookOAuthEnrollment.session(capture,fetchImpl),code,providerId:'meta',lane:'publishing',appId:options.appId!,appSecret:options.appSecret!,redirectUri:options.redirectUri!,graphApiVersion:options.graphApiVersion,scopes:META_PUBLISHING_OAUTH_SCOPES,subscribedFields:[],now:options.now?()=>options.now!().getTime():undefined});
        if((request.headers.accept??'').includes('text/html')){sendOAuthPopupResult(response,{ok:true,provider:'meta',connectionId:result.connection?.id,...response.locals.metaOAuthReceipt});return;}
        response.json({ok:true,metaAttemptId:state.nonce,connection:result.connection,user:result.user,pages:result.accounts,state:{returnTo:state.returnTo,useCase:'publishing'}});return;
      }catch{response.status(503).json({error:{code:'facebook_oauth_outcome_unconfirmed',message:'Connection outcome could not be confirmed; no authorization was repeated.'}});return;}
    }

    const shortLived = await exchangeMetaCodeForToken(code, {
      appId: options.appId,
      appSecret: options.appSecret,
      redirectUri: options.redirectUri,
      graphApiVersion: options.graphApiVersion,
      fetchImpl,
    });

    let longLivedToken = shortLived.accessToken;
    let expiresIn = shortLived.expiresIn;
    let expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    try {
      const longLived = await exchangeForLongLivedMetaToken(
        shortLived.accessToken,
        {
          appId: options.appId,
          appSecret: options.appSecret,
          graphApiVersion: options.graphApiVersion,
          fetchImpl,
        },
      );
      longLivedToken = longLived.accessToken;
      expiresIn = longLived.expiresIn;
      expiresAt = longLived.expiresAt;
    } catch (longLivedError) {
      console.warn(
        "[meta-oauth] long-lived token exchange failed, using short-lived token",
        (longLivedError as Error).message,
      );
    }

    const userInfo = await fetchMetaUserInfo(longLivedToken, {
      graphApiVersion: options.graphApiVersion,
      fetchImpl,
    });

    const pages = await listMetaPages(userInfo.id, longLivedToken, {
      graphApiVersion: options.graphApiVersion,
      fetchImpl,
    });

    // Facebook Login is a Facebook Pages-only grant. Do not probe Pages for a
    // linked Instagram account or persist new Page-linked Instagram metadata.
    // Existing stored Meta connections retain their legacy linkage and publish
    // path; this callback creates a clean Page-only credential record.
    let authorizedPages = pages;
    if (authorizedPages.length === 0) {
      authorizedPages = await listMetaPagesFromGranularScopes(longLivedToken, {
        appId: options.appId,
        appSecret: options.appSecret,
        graphApiVersion: options.graphApiVersion,
        fetchImpl,
      });
    }

    if (authorizedPages.length === 0) {
      const message =
        "No Facebook Pages were authorized. Select at least one Page you manage in the Facebook permission dialog, then reconnect.";
      const wantsHtml = (request.headers.accept ?? "").includes("text/html");
      if (wantsHtml) {
        sendOAuthPopupResult(response, {
          ok: false,
          provider: "meta",
          message,
          ...response.locals.metaOAuthReceipt,
        });
        return;
      }
      response.status(400).json({
        ok: false,
        metaAttemptId: state.nonce,
        error: {
          code: "meta_no_authorized_pages",
          message,
        },
      });
      return;
    }

    // Engagement inbox (slice 1): subscribe every Page to feed events so
    // Facebook delivers comments to the shared webhook receiver. Best-effort —
    // a subscription failure must never fail the connect; the Page still
    // publishes fine, it just won't surface in the inbox until this succeeds
    // (retried automatically on next reconnect).
    if (state.useCase === "engagement") {
      await Promise.all(
        authorizedPages.map(async (page) => {
          const result = await subscribeMetaPageToWebhooks(
            page.id,
            page.accessToken,
            { graphApiVersion: options.graphApiVersion, fetchImpl },
          );
          if (!result.ok) {
            console.warn(
              `[meta-oauth] webhook subscription failed for page ${page.id}`,
              result.error,
            );
          }
        }),
      );
    }

    const baseHandle = userInfo.name ?? userInfo.email ?? userInfo.id;
    let connectionHandle = baseHandle;
    let connectionId: string | undefined;
    if (options.connectionsStore) {
      const target = await facebookOnlyMetaConnectionTarget(
        options.connectionsStore,
        state.apiKeyFingerprint,
        userInfo.id,
        baseHandle,
      );
      connectionHandle = target.handle;
      const credentials = {
        userId: userInfo.id,
        userName: userInfo.name,
        userEmail: userInfo.email,
        accessToken: longLivedToken,
        tokenType: "long_lived",
        expiresIn,
        expiresAt,
        defaultPageId: authorizedPages[0]?.id,
        pages: authorizedPages.map((p) => ({
          id: p.id,
          name: p.name,
          accessToken: p.accessToken,
        })),
      };
      if (
        target.existingConnectionId &&
        options.connectionsStore.updateCredentials
      ) {
        await options.connectionsStore.updateCredentials(
          target.existingConnectionId,
          credentials,
        );
        connectionId = target.existingConnectionId;
      } else {
        const created = await options.connectionsStore.create({
          apiKeyId: state.apiKeyFingerprint,
          provider: "meta",
          handle: connectionHandle,
          credentials,
        });
        connectionId = created.id;
      }
    }

    const wantsHtml = (request.headers.accept ?? "").includes("text/html");
    if (wantsHtml) {
      const returnTo = state.returnTo;
      const safeReturn =
        safeOAuthReturnTo(returnTo) ?? "/dashboard";
      sendOAuthPopupResult(response, {
        ok: true,
        provider: "meta",
        connectionId,
        metaAttemptId: state.nonce,
        returnTo: safeReturn,
      });
      return;
    }

    response.json({
      ok: true,
      metaAttemptId: state.nonce,
      connection: {
        id: connectionId,
        provider: "meta",
        handle: connectionHandle,
      },
      user: { id: userInfo.id, name: userInfo.name, email: userInfo.email },
      pages: authorizedPages.map((p) => ({
        id: p.id,
        name: p.name,
      })),
      token: { expiresIn, expiresAt },
      state: { returnTo: state.returnTo, useCase: state.useCase },
    });
  }

  function sendMetaCallbackError(
    error: unknown,
    request: Request,
    response: Response,
    next: NextFunction,
  ) {
    const status = (error as { status?: number }).status ?? 502;
    console.error("[meta-oauth] callback failed", error);
    if ((request.headers.accept ?? "").includes("text/html")) {
      sendOAuthPopupResult(response, {
        ok: false,
        provider: "meta",
        message: "Facebook connection could not be completed. Please reconnect.",
        ...response.locals.metaOAuthReceipt,
      });
      return;
    }
    response.status(status).json({
      ok: false,
      ...(response.locals.metaOAuthReceipt
        ? { metaAttemptId: response.locals.metaOAuthReceipt.metaAttemptId }
        : {}),
      error: {
        code: "meta_oauth_callback_failed",
        message: (error as Error).message,
      },
    });
    next?.();
  }

  return router;
}
