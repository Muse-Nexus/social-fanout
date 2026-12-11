import { Router, type Request, type Response } from "express";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type { ProviderRegistry } from "../providers/types.js";
import type { ProviderId } from "../adapters/types.js";
import {
  assessConnectionGrant,
  grantNeedsReconnect,
  type GrantReason,
} from "../lib/connection-lifecycle.js";

export type ConnectionsHealthRouterOptions = {
  store: ConnectionsStore;
  registry: ProviderRegistry;
};

type HealthStatus =
  | "healthy"
  | "degraded"
  | "unauthorized"
  | "not_configured"
  | "unknown";

type ConnectionHealth = {
  id: string;
  provider: string;
  handle: string;
  status: HealthStatus;
  lastCheckedAt: string;
  lastError?: string;
  hint?: string;
  /** Machine-readable cause for a non-healthy lane. */
  reason?: GrantReason;
  /** Stored token expiry, when the lane has one. */
  expiresAt?: string;
};

function apiKeyIdFromRequest(request: Request): string | undefined {
  return request.apiKeyFingerprint;
}

function requireApiKeyFingerprint(
  request: Request,
  response: Response,
): string | undefined {
  const apiKeyId = apiKeyIdFromRequest(request);
  if (apiKeyId) return apiKeyId;

  response.status(401).json({
    ok: false,
    error: {
      code: "unauthorized",
      message: "A valid API key is required.",
    },
  });
  return undefined;
}

function hintForHealth(
  status: HealthStatus,
  provider: string,
  reason?: GrantReason,
): string | undefined {
  if (reason === "provider_rejected_login") {
    return `${provider} rejected this connection's login. Reconnect from /dashboard.`;
  }
  if (reason === "grant_pending") {
    return `Finish authorizing ${provider} from /dashboard.`;
  }
  if (reason === "reconnect_before_expiry") {
    return `${provider} still works, but its login can't renew itself. Reconnect from /dashboard before it expires (see expiresAt).`;
  }
  switch (status) {
    case "unauthorized":
      return `OAuth token for ${provider} is invalid or expired. Reconnect from /dashboard.`;
    case "not_configured":
      return `${provider} adapter is not configured on the server. Set the provider env vars in Railway.`;
    case "degraded":
      return `${provider} responded with an error. Retry shortly; if it persists, reconnect the account.`;
    case "unknown":
      return `Could not determine ${provider} status. Try GET /v1/accounts to force a probe.`;
    default:
      return undefined;
  }
}

async function probeConnection(
  store: ConnectionsStore,
  registry: ProviderRegistry,
  connection: { id: string; provider: string; handle: string }
): Promise<{
  status: HealthStatus;
  lastError?: string;
  reason?: GrantReason;
  expiresAt?: string;
}> {
  const { provider, handle } = connection;
  const p = registry.get(provider as ProviderId);
  if (!p) return { status: "not_configured", lastError: `No provider registered for "${provider}"` };
  if (!p.descriptor.configured) {
    return { status: "not_configured", lastError: `${provider} provider is not configured` };
  }

  try {
    const accounts = await p.listAccounts();
    if (accounts && accounts.length > 0) {
      // Bridge providers expose real accounts — match the handle for full health.
      const match = accounts.find((a) => a.displayName === handle || a.id === handle);
      if (match) return { status: "healthy" };
      return { status: "degraded", lastError: `Handle "${handle}" not found in current account list` };
    }
    // listAccounts() is a deliberate no-op stub for native OAuth providers
    // (returns []), so reporting "degraded" here was misleading for every native
    // connection and meant a genuinely dead token never surfaced. Fall through
    // to a credential-based check instead.
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const lower = message.toLowerCase();
    if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("token")) {
      return { status: "unauthorized", lastError: message };
    }
    return { status: "degraded", lastError: message };
  }

  // Credential-based health for native providers (listAccounts is a stub).
  // The shared lifecycle assessment judges each lane exactly as its own action
  // path does, including stored reconnect states and logins a provider has
  // rejected, so health cannot say "healthy" for a lane that would refuse work.
  let credentials: Record<string, unknown> | undefined;
  try {
    credentials = await store.getCredentials(connection.id);
  } catch (err) {
    return {
      status: "unknown",
      lastError: err instanceof Error ? err.message : String(err),
    };
  }
  if (!credentials) {
    return {
      status: "unknown",
      lastError: "No stored credentials found for this connection",
    };
  }
  const assessment = assessConnectionGrant(provider, credentials);
  const expiresAt =
    assessment.expiresAt === undefined
      ? undefined
      : new Date(assessment.expiresAt).toISOString();
  if (grantNeedsReconnect(assessment)) {
    return {
      status: "unauthorized",
      reason: assessment.reason,
      expiresAt,
      lastError: reasonMessage(assessment.reason),
    };
  }
  if (assessment.status === "pending") {
    return {
      status: "degraded",
      reason: assessment.reason,
      lastError: "Authorization was started but not completed",
    };
  }
  return {
    status: "healthy",
    expiresAt,
    ...(assessment.reason === "reconnect_before_expiry" ? { reason: assessment.reason } : {}),
  };
}

function reasonMessage(reason: GrantReason | undefined): string {
  switch (reason) {
    case "provider_rejected_login":
      return "The provider rejected this connection's login; reconnect required";
    case "refresh_access_expired":
      return "Refresh access expired; reconnect required";
    case "token_missing":
      return "No usable login is stored for this connection; reconnect required";
    case "grant_reconnect_required":
      return "This connection's login could not be renewed; reconnect required";
    default:
      return "Access token expired and cannot be refreshed; reconnect required";
  }
}

export function createConnectionsHealthRouter(options: ConnectionsHealthRouterOptions): Router {
  const router = Router();

  router.get("/health", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const connections = await options.store.list(apiKeyId);

      const results: ConnectionHealth[] = await Promise.all(
        connections.map(async (c) => {
          const probe = await probeConnection(options.store, options.registry, c);
          return {
            id: c.id,
            provider: c.provider,
            handle: c.handle,
            status: probe.status,
            lastCheckedAt: new Date().toISOString(),
            lastError: probe.lastError,
            hint: hintForHealth(probe.status, c.provider, probe.reason),
            ...(probe.reason ? { reason: probe.reason } : {}),
            ...(probe.expiresAt ? { expiresAt: probe.expiresAt } : {}),
          };
        })
      );

      const summary = {
        total: results.length,
        healthy: results.filter((r) => r.status === "healthy").length,
        degraded: results.filter((r) => r.status === "degraded").length,
        unauthorized: results.filter((r) => r.status === "unauthorized").length,
        not_configured: results.filter((r) => r.status === "not_configured").length
      };

      response.json({ ok: true, summary, connections: results });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/health", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const connections = await options.store.list(apiKeyId);
      const conn = connections.find((c) => c.id === request.params.id);
      if (!conn) {
        response.status(404).json({
          ok: false,
          error: { code: "connection_not_found", message: `No connection with id ${request.params.id}` }
        });
        return;
      }
      const probe = await probeConnection(options.store, options.registry, conn);
      const health: ConnectionHealth = {
        id: conn.id,
        provider: conn.provider,
        handle: conn.handle,
        status: probe.status,
        lastCheckedAt: new Date().toISOString(),
        lastError: probe.lastError,
        hint: hintForHealth(probe.status, conn.provider, probe.reason),
        ...(probe.reason ? { reason: probe.reason } : {}),
        ...(probe.expiresAt ? { expiresAt: probe.expiresAt } : {}),
      };
      response.json({ ok: true, health });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
