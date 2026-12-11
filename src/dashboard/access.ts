import type { NextFunction, Request, Response } from "express";
import type { ApiKeyStore } from "../lib/api-key-store.js";

/**
 * Tenant boundaries for the dashboard API.
 *
 * Static operator keys (the configured API_KEYS list) authenticate with a
 * fingerprint but no durable key record. Every persisted customer key,
 * including a Free key from open signup and an `id:<keyId>` dashboard
 * selection, carries `apiKeyRecordId`. This is the same convention the billing
 * routes use to decide who may name a Stripe id.
 */
export function isOperatorRequest(req: Request): boolean {
  return Boolean(req.apiKeyFingerprint) && !req.apiKeyRecordId;
}

/**
 * Gate for process-wide diagnostics (billing webhook ledger, server logs).
 * These have no owner column, so there is no per-customer view to offer.
 */
export function requireOperatorKey(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (isOperatorRequest(req)) {
    next();
    return;
  }
  res.status(403).json({
    ok: false,
    error: {
      code: "forbidden",
      message: "Operator key required.",
    },
  });
}

export type OwnedKeyScopeDeps = {
  apiKeyStore?: ApiKeyStore;
  resolveUserId?: (bearerToken: string) => Promise<string | undefined>;
};

/**
 * Durable key record ids the caller may read history for: the authenticated
 * key itself plus every active key owned by the signed-in Supabase user. This
 * mirrors the post-history scope, so jobs and posts show the same tenant.
 */
export async function collectOwnedApiKeyIds(
  req: Request,
  deps: OwnedKeyScopeDeps,
): Promise<string[]> {
  const apiKeyIds = new Set<string>();
  if (req.apiKeyRecordId) apiKeyIds.add(req.apiKeyRecordId);
  const { apiKeyStore, resolveUserId } = deps;
  if (apiKeyStore && resolveUserId) {
    const authHeader = req.header("authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length)
      : "";
    const userId = bearer ? await resolveUserId(bearer) : undefined;
    if (userId) {
      for (const key of await apiKeyStore.list(userId)) {
        apiKeyIds.add(key.id);
      }
    }
  }
  return [...apiKeyIds];
}
