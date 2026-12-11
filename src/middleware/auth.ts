import type { NextFunction, Request, Response } from "express";
import {
  fingerprintApiKey,
  type ApiKeyBillingMetadata,
  type ApiKeyEntitlements,
  type ApiKeyStore,
  type ApiKeyUsageMetadata,
} from "../lib/api-key-store.js";

declare global {
  namespace Express {
    interface Request {
      apiKeyFingerprint?: string;
      apiKeyRecordId?: string;
      apiKeyOwnerUserId?: string;
      apiKeyBilling?: ApiKeyBillingMetadata;
      apiKeyUsage?: ApiKeyUsageMetadata;
      apiKeyEntitlements?: ApiKeyEntitlements;
      /** Set only after resolving a short-lived server-generated MCP grant. */
      mcpInternalGrant?: true;
    }
  }
}

type ApiKeyAuthOptions = {
  staticApiKeys: string[];
  apiKeyStore: ApiKeyStore;
  /** Path patterns where auth is optional — valid key attaches fingerprint, missing key still passes */
  optionalPaths?: RegExp[];
  /**
   * Resolves a Supabase access token to a user id. When provided, requests
   * may select an owned key WITHOUT its plaintext by sending
   * `x-api-key: id:<keyId>` together with `Authorization: Bearer <supabase JWT>`.
   */
  resolveUserId?: (bearerToken: string) => Promise<string | undefined>;
  /**
   * Resolves a short-lived server-only MCP grant for the exact requested key.
   * The external OAuth token terminates at /mcp and never reaches this layer.
   */
  resolveMcpGrant?: (
    bearerToken: string,
    apiKeyId: string,
  ) => Promise<string | undefined>;
  /** Exact method/path pairs the remote MCP implementation is allowed to use. */
  mcpAllowedRequests?: ReadonlyArray<{
    method: string;
    path: RegExp;
  }>;
};

type AuthenticatedKeyContext = Pick<
  Request,
  | "apiKeyFingerprint"
  | "apiKeyRecordId"
  | "apiKeyOwnerUserId"
  | "apiKeyBilling"
  | "apiKeyUsage"
  | "apiKeyEntitlements"
  | "mcpInternalGrant"
>;

export function createApiKeyAuth(
  options: ApiKeyAuthOptions,
): (request: Request, response: Response, next: NextFunction) => Promise<void> {
  const optionalPaths = options.optionalPaths ?? [];
  // Root-mounted routers can encounter this middleware repeatedly during one
  // request. Reuse only this instance's successful result for the exact same
  // credentials; never cache a session/key across requests or trust req fields.
  const authenticatedRequests = new WeakMap<Request, {
    authHeader: string;
    apiKeyHeader: string;
    context: AuthenticatedKeyContext;
  }>();

  function accept(
    request: Request,
    authHeader: string,
    apiKeyHeader: string,
    context: AuthenticatedKeyContext,
  ): void {
    authenticatedRequests.set(request, {
      authHeader,
      apiKeyHeader,
      context: structuredClone(context),
    });
    Object.assign(request, context);
  }

  return async function apiKeyAuth(
    request: Request,
    response: Response,
    next: NextFunction,
  ): Promise<void> {
    const authHeader = request.header("authorization") ?? "";
    const apiKeyHeader = request.header("x-api-key") ?? "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length)
      : "";
    const candidate = apiKeyHeader || bearerToken;

    const pathCandidates = [
      request.path,
      request.originalUrl?.split("?")[0],
    ].filter((path): path is string => Boolean(path));
    // For optional paths: attach fingerprint if key present, but don't block if missing.
    // Mounted middleware sees request.path without the mount prefix, so also check originalUrl.
    const isOptional = optionalPaths.some((re) =>
      pathCandidates.some((path) => re.test(path)),
    );

    try {
      const authenticated = authenticatedRequests.get(request);
      // Clear untrusted/stale attachments even when credentials become invalid
      // on an optional path. Successful reuse restores our private snapshot.
      delete request.apiKeyFingerprint;
      delete request.apiKeyRecordId;
      delete request.apiKeyOwnerUserId;
      delete request.apiKeyBilling;
      delete request.apiKeyUsage;
      delete request.apiKeyEntitlements;
      delete request.mcpInternalGrant;
      if (
        authenticated?.authHeader === authHeader &&
        authenticated.apiKeyHeader === apiKeyHeader
      ) {
        Object.assign(request, structuredClone(authenticated.context));
        next();
        return;
      }
      authenticatedRequests.delete(request);

      // Dashboard key selection: `x-api-key: id:<keyId>` + a Supabase session
      // belonging to the key's owner. The plaintext key never leaves the
      // user's original copy; we use the fingerprint stored at creation.
      if (
        apiKeyHeader.startsWith("id:") &&
        (options.resolveUserId || options.resolveMcpGrant)
      ) {
        const keyId = apiKeyHeader.slice("id:".length);
        const mcpRequestAllowed = (options.mcpAllowedRequests ?? []).some(
          (allowed) =>
            allowed.method === request.method &&
            pathCandidates.some((path) => allowed.path.test(path)),
        );
        const mcpUserId =
          bearerToken &&
          keyId &&
          options.resolveMcpGrant &&
          mcpRequestAllowed
            ? await options.resolveMcpGrant(bearerToken, keyId)
            : undefined;
        const userId =
          mcpUserId ??
          (bearerToken && options.resolveUserId
            ? await options.resolveUserId(bearerToken)
            : undefined);
        const record =
          userId && keyId
            ? await options.apiKeyStore.getOwnedRecord(userId, keyId)
            : undefined;
        if (record?.keyFingerprint) {
          accept(request, authHeader, apiKeyHeader, {
            apiKeyFingerprint: record.keyFingerprint,
            apiKeyRecordId: record.id,
            apiKeyOwnerUserId: record.userId,
            apiKeyBilling: record.billing,
            apiKeyUsage: record.usage,
            apiKeyEntitlements: record.entitlements,
            ...(mcpUserId ? { mcpInternalGrant: true as const } : {}),
          });
          next();
          return;
        }
        if (record && !record.keyFingerprint) {
          response.status(409).json({
            ok: false,
            error: {
              code: "key_fingerprint_unknown",
              message:
                "This key predates key selection. Use it once (paste it under Use existing key, or make any API call with it) and it becomes selectable.",
            },
          });
          return;
        }
        if (!isOptional) {
          response.status(401).json({
            ok: false,
            error: {
              code: "unauthorized",
              message:
                "Key selection requires a signed-in session that owns the key.",
            },
          });
          return;
        }
        next();
        return;
      }

      if (candidate && options.staticApiKeys.includes(candidate)) {
        accept(request, authHeader, apiKeyHeader, {
          apiKeyFingerprint: fingerprintApiKey(candidate),
        });
        next();
        return;
      }

      const storedKey = candidate
        ? await options.apiKeyStore.lookup(candidate)
        : undefined;
      if (storedKey) {
        accept(request, authHeader, apiKeyHeader, {
          apiKeyFingerprint: fingerprintApiKey(candidate),
          apiKeyRecordId: storedKey.id,
          apiKeyOwnerUserId: storedKey.userId,
          apiKeyBilling: storedKey.billing,
          apiKeyUsage: storedKey.usage,
          apiKeyEntitlements: storedKey.entitlements,
        });
        next();
        return;
      }

      if (isOptional) {
        // No key or invalid key — still allow through (fingerprint will be undefined)
        next();
        return;
      }

      response.status(401).json({
        ok: false,
        error: {
          code: "unauthorized",
          message: "A valid API key is required.",
        },
      });
    } catch (error) {
      next(error);
    }
  };
}
