import { Router } from "express";
import type {
  McpAccessTokenVerifier,
  McpInternalGrantBroker,
} from "../mcp/remote.js";
import type { VerifiedMcpPrincipal } from "../mcp/remote.js";
import { supportsOAuth, type ProviderRegistry } from "../providers/types.js";
import {
  resolveProviderReadiness,
  type ProviderReadinessOverrides,
  type ProviderReadinessNoteOverrides,
  type ProviderReadinessStatus,
} from "../providers/readiness.js";

export const MUSA_SOCIAL_PROVIDERS = [
  "linkedin",
  "linkedin-pages",
  "meta",
  "instagram",
  "threads",
  "twitter",
  "youtube",
  "tiktok",
  "pinterest",
  "reddit",
] as const;

export function musaConnectionProviders(
  registry?: ProviderRegistry,
  readinessOverrides?: ProviderReadinessOverrides,
  readinessNotes?: ProviderReadinessNoteOverrides,
): Array<{
  id: (typeof MUSA_SOCIAL_PROVIDERS)[number];
  available: boolean;
  readiness: ProviderReadinessStatus;
}> {
  return MUSA_SOCIAL_PROVIDERS.map((id) => {
    const provider = registry?.get(id);
    return {
      id,
      available: Boolean(
        provider?.descriptor.configured && supportsOAuth(provider),
      ),
      readiness: provider
        ? resolveProviderReadiness(provider.descriptor, {
            overrides: readinessOverrides,
            notes: readinessNotes,
          }).status
        : "unconfigured",
    };
  });
}

// The external OAuth credential terminates inside the /mcp resource. Only these
// reviewed native Musa operations may use a short-lived internal key selector.
export const MUSA_REQUESTS = [
  { method: "GET", path: /^\/v1\/connections$/ },
  {
    method: "GET",
    path: new RegExp(
      `^/v1/connections/(?:${MUSA_SOCIAL_PROVIDERS.join("|")})/start$`,
    ),
  },
  { method: "GET", path: /^\/v1\/publish\/strict\/capabilities$/ },
  {
    method: "GET",
    path: /^\/v1\/publish\/strict\/connections\/[A-Za-z0-9_-]{1,120}\/targets?$/,
  },
  { method: "GET", path: /^\/v1\/publish\/strict\/requests\/by-key$/ },
  { method: "POST", path: /^\/v1\/publish\/strict$/ },
] as const;

export function createMusaConnectRouter(options: {
  resolveClientTenant: (clientId: string) => Promise<string | undefined>;
  verifier?: McpAccessTokenVerifier;
  broker: McpInternalGrantBroker;
  publicOrigin: string;
  fetchImpl?: typeof fetch;
  accountInventory?: (principal: VerifiedMcpPrincipal) => Promise<unknown>;
  providerRegistry?: ProviderRegistry;
  readinessOverrides?: ProviderReadinessOverrides;
  readinessNotes?: ProviderReadinessNoteOverrides;
}): Router {
  const router = Router();
  router.get("/integrations/musa/return", (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Cross-Origin-Opener-Policy":"unsafe-none" });
    res.set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    const outcome=typeof req.query.oauth_error==="string"?"not_completed":"check_accounts";
    const notice=outcome==="not_completed"?"Authorization wasn’t completed. Return to Musa to try again.":"Return to Musa to see your accounts.";
    res.type("html").send(`<!doctype html><meta name="robots" content="noindex"><title>Return to Musa</title><p>${notice}</p><a href="https://bookmusa.com/dashboard/marketing">Return to Musa</a><script>if(window.opener){window.opener.postMessage({type:"musa-social-connection-changed",outcome:${JSON.stringify(outcome)}},"https://bookmusa.com");window.close();}else{window.location.replace("https://bookmusa.com/dashboard/marketing");}</script>`);
  });
  router.use("/mcp/musa", async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const fail = (status: number, code: string) =>
      res.status(status).json({
        ok: false,
        error: {
          code,
          message: "Reconnect SocialFanout from Musa to continue.",
        },
      });
    if (!options.verifier) {
      fail(503, "musa_connect_unconfigured");
      return;
    }
    const raw = req.header("authorization") ?? "";
    if (!raw.startsWith("Bearer ") || raw.length > 16391) {
      fail(401, "authorization_required");
      return;
    }
    let principal;
    try {
      principal = await options.verifier.verifyAccessToken(raw.slice(7));
    } catch {
      fail(401, "authorization_invalid");
      return;
    }
    let tenantId;
    try {
      tenantId = await options.resolveClientTenant(principal.clientId);
    } catch {
      fail(503, "client_registry_unavailable");
      return;
    }
    if (!tenantId || req.header("x-musa-tenant-id") !== tenantId) {
      fail(403, "client_not_allowed");
      return;
    }
    if (
      req.path === "/identity" &&
      req.method === "GET" &&
      !req.url.includes("?")
    ) {
      res.json({
        ok: true,
        subject: principal.userId,
        keyId: principal.apiKeyId,
      });
      return;
    }
    if (
      req.header("x-musa-subject") !== principal.userId ||
      req.header("x-musa-key-id") !== principal.apiKeyId
    ) {
      fail(409, "connection_binding_changed");
      return;
    }
    if (
      req.path === "/accounts" &&
      req.method === "GET" &&
      !req.url.includes("?")
    ) {
      try {
        if (!options.accountInventory) {
          fail(503, "account_sync_unavailable");
          return;
        }
        const inventory = await options.accountInventory(principal);
        res.json({
          ...(inventory as Record<string, unknown>),
          connectionProviders: musaConnectionProviders(
            options.providerRegistry,
            options.readinessOverrides,
            options.readinessNotes,
          ),
        });
      } catch {
        fail(503, "account_sync_unavailable");
      }
      return;
    }
    if (
      !MUSA_REQUESTS.some(
        (r) => r.method === req.method && r.path.test(req.path),
      )
    ) {
      fail(403, "operation_not_allowed");
      return;
    }
    // No caller-selected host, provider, return URL, headers, key, or query.
    // Request receipt lookup uses its Idempotency-Key header, never a query.
    if (req.url.includes("?")) {
      fail(400, "query_not_allowed");
      return;
    }
    try {
      await options.broker.runWithGrant(principal, async (token) => {
        const url = new URL(req.path, options.publicOrigin);
        if (req.path.endsWith("/start"))
          url.searchParams.set("returnTo", "/integrations/musa/return");
        if (req.path === "/v1/connections/instagram/start")
          url.searchParams.set("useCase", "publishing");
        const headers: Record<string, string> = {
          authorization: `Bearer ${token}`,
          "x-api-key": `id:${principal.apiKeyId}`,
        };
        const key = req.header("idempotency-key");
        if (key) {
          if (!/^strict-v1:[A-Za-z0-9._:-]{1,118}$/.test(key)) {
            fail(400, "invalid_request_key");
            return;
          }
          headers["idempotency-key"] = key;
        }
        const body =
          req.method === "POST" ? JSON.stringify(req.body) : undefined;
        if (body && body.length > 32768) {
          fail(413, "body_too_large");
          return;
        }
        if (body) headers["content-type"] = "application/json";
        const reply = await (options.fetchImpl ?? fetch)(url, {
          method: req.method,
          headers,
          body,
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        });
        const text = await reply.text();
        if (
          text.length > 524288 ||
          !reply.headers.get("content-type")?.includes("application/json")
        )
          throw new Error("Invalid upstream response");
        JSON.parse(text);
        res.status(reply.status).type("application/json").send(text);
      });
    } catch {
      fail(502, "connection_outcome_unavailable");
    }
  });
  return router;
}
