import {MusaInboxError,MUSA_INBOX_PROVIDERS} from "../lib/musa-inbox.js";
import { randomBytes } from "node:crypto";
import { Router, urlencoded } from "express";
import type { ApiKeyStore, ApiKeyAuthRecord } from "../lib/api-key-store.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type { MusaManagedStore } from "../lib/musa-managed-store.js";
import type {
  OAuthTransactionStore,
  OAuthTransaction,
} from "../lib/oauth-transaction-store.js";
import { isOpaqueOAuthState } from "../lib/oauth-transaction-store.js";
import {
  oauthBrowserCookieName,
  oauthCookieOptions,
  oauthSecretHash,
} from "../lib/oauth-browser.js";
import type {
  McpInternalGrantBroker,
  VerifiedMcpPrincipal,
} from "../mcp/remote.js";
import { supportsOAuth } from "../providers/types.js";
import type { ProviderRegistry } from "../providers/types.js";
import {
  MUSA_REQUESTS,
  MUSA_SOCIAL_PROVIDERS,
  musaConnectionProviders,
} from "./musa-connect.js";
// The Musa project address is deployment configuration. Without it every
// Musa call fails closed against a reserved, unroutable host.
const MUSA = process.env.MUSA_SUPABASE_URL ?? "https://musa-project.invalid";
const APP = "https://bookmusa.com";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
type Binding = {
  mode: "managed" | "oauth";
  subject: string;
  keyId: string;
  clientId: string;
};
export type MusaManagedContext = {
  tenantId: string;
  actorId: string;
  name: string;
  binding?: Binding;
};
export async function verifyMusaManagedContext(
  bearer: string,
  publicKey: string,
  transport: typeof fetch = fetch,
  inbox = false,
): Promise<MusaManagedContext> {
  const headers = {
    apikey: publicKey,
    authorization: bearer,
    "content-type": "application/json",
  };
  const user = await transport(`${MUSA}/auth/v1/user`, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!user.ok) throw new Error("Unauthorized");
  const actor = (await user.json()) as { id?: unknown };
  const result = await transport(
    `${MUSA}/rest/v1/rpc/${inbox ? "musa_social_inbox_context" : "musa_social_managed_context"}`,
    {
      method: "POST",
      headers,
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!result.ok) throw new Error("Forbidden");
  const c = (await result.json()) as MusaManagedContext;
  if (
    !UUID.test(c?.tenantId) ||
    !UUID.test(c?.actorId) ||
    c.actorId !== actor.id ||
    typeof c.name !== "string" ||
    c.name.length > 160 ||
    (c.binding &&
      (!["managed", "oauth"].includes(c.binding.mode) ||
        !UUID.test(c.binding.subject) ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(c.binding.keyId) ||
        typeof c.binding.clientId !== "string"))
  )
    throw new Error("Forbidden");
  return c;
}
export function createMusaManagedRouter(options: {
  enabled: boolean;
  inboxEnabled?: boolean;
  inbox?: (key: string, body: Record<string, unknown>, dispatch: (path:string,text:string,requestKey:string)=>Promise<Response>) => Promise<Record<string, unknown>>;
  publicKey?: string;
  store?: MusaManagedStore;
  keys: ApiKeyStore;
  connections: ConnectionsStore;
  transactions: OAuthTransactionStore;
  registry?: ProviderRegistry;
  broker: McpInternalGrantBroker;
  legacyInventory?: (
    binding: Binding,
  ) => Promise<
    Array<{
      id: string;
      provider: string;
      handle: string;
      status: string;
      workspaceName: string;
      selectedWorkspace: boolean;
    }>
  >;
  resolveLegacy: (binding: Binding, tenantId: string) => Promise<boolean>;
  dispatch: (
    path: string,
    init: { method: string; headers: Record<string, string>; body?: unknown },
    verifiedTenantId: string,
  ) => Promise<Response>;
  fetchImpl?: typeof fetch;
}): Router {
  const router = Router();
  const transport = options.fetchImpl ?? fetch;
  const providers = () => [
    ...musaConnectionProviders(options.registry),
    {
      id: "bluesky",
      available: Boolean(
        options.registry?.get("bluesky")?.descriptor.configured,
      ),
      readiness: "production",
    },
    {
      id: "discord",
      available: Boolean(
        options.registry?.get("discord")?.descriptor.configured &&
        supportsOAuth(options.registry.get("discord")!),
      ),
      readiness: "production",
    },
  ];
  router.post("/integrations/musa/bridge", async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const fail = (status: number, code: string) =>
      res
        .status(status)
        .json({
          ok: false,
          error: {
            code,
            message:
              "Social account request unavailable. Refresh your accounts in Musa.",
          },
        });
    if (!options.enabled || !options.publicKey || !options.store) {
      fail(503, "musa_managed_unavailable");
      return;
    }
    const b = req.body;
    const bearer = req.header("authorization") ?? "";
    if (
      !bearer.startsWith("Bearer ") ||
      bearer.length > 16391 ||
      !b ||
      Array.isArray(b) ||
      Object.keys(b).some(
        (k) =>
          ![
            "operation",
            "inbox",
            "expectedTenantId",
            "expectedActorId",
            "provider",
            "attemptToken",
            "connectionId",
            "credentials",
            "path",
            "method",
            "body",
            "requestKey",
            "expectedSubject",
            "expectedKeyId",
            "dispatchToken",
          ].includes(k),
      )
    ) {
      fail(400, "invalid_request");
      return;
    }
    try {
      const c = await verifyMusaManagedContext(
        bearer,
        options.publicKey,
        transport,
        b.operation === "inbox" || b.operation === "inbox-provider",
      );
      if (
        c.tenantId !== b.expectedTenantId ||
        c.actorId !== b.expectedActorId
      ) {
        fail(403, "workspace_changed");
        return;
      }
      let key: ApiKeyAuthRecord | undefined;
      if (c.binding?.mode === "oauth") {
        if (!(await options.resolveLegacy(c.binding, c.tenantId))) {
          fail(409, "linked_authorization_changed");
          return;
        }
        key = await options.keys.getOwnedRecord(
          c.binding.subject,
          c.binding.keyId,
        );
      } else {
        let s = await options.store.get(c.tenantId);
        if (!s && b.operation === "setup" && !c.binding)
          s = await options.store.ensure(c.tenantId, c.name);
        if (
          s &&
          (!c.binding ||
            (c.binding.mode === "managed" &&
              c.binding.subject === s.ownerId &&
              c.binding.keyId === s.keyId))
        )
          key = await options.keys.getOwnedRecord(s.ownerId, s.keyId);
      }
      if (!key?.keyFingerprint || !key.userId) {
        if (b.operation === "status" && !c.binding) {
          res.json({
            ok: true,
            state: "none",
            connectionProviders: providers(),
          });
          return;
        }
        fail(409, "social_scope_unavailable");
        return;
      }
      if (
        (b.expectedSubject !== undefined && b.expectedSubject !== key.userId) ||
        (b.expectedKeyId !== undefined && b.expectedKeyId !== key.id)
      ) {
        fail(409, "connection_binding_changed");
        return;
      }
      if (b.operation === "status" || b.operation === "setup") {
        res.json({
          ok: true,
          state: "connected",
          subject: key.userId,
          keyId: key.id,
          mode: c.binding?.mode ?? "managed",
          connectionProviders: providers(),
        });
        return;
      }
      // Mutating/reading accounts requires a persisted Musa connection binding.
      if (!c.binding) {
        fail(409, "connection_setup_required");
        return;
      }
      if (b.operation === "accounts") {
        const rows = await options.connections.list(key.keyFingerprint);
        if (rows.length > 200) throw new Error("Inventory too large");
        res.json({
          ok: true,
          approvalRequired: false,
          connections:
            c.binding.mode === "oauth" && options.legacyInventory
              ? await options.legacyInventory(c.binding)
              : rows.map((r) => ({
                  id: r.id,
                  provider: r.provider,
                  handle: r.handle,
                  status: r.status,
                  workspaceName: c.name,
                  selectedWorkspace: true,
                })),
          connectionProviders: providers(),
        });
        return;
      }
      const principal: VerifiedMcpPrincipal = {
        userId: key.userId,
        apiKeyId: key.id,
        apiKeyFingerprint: key.keyFingerprint,
        clientId: "musa-managed",
        source: "other",
        productSurface: "unknown",
        expiresAt: Math.floor(Date.now() / 1000) + 30,
        scopes: [],
      };
      const forward = (path: string, method: string, body?: unknown) =>
        options.broker.runWithGrant(principal, (token) =>
          options.dispatch(path, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              "x-api-key": `id:${key!.id}`,
              "content-type": "application/json",
              ...(b.requestKey ? { "idempotency-key": b.requestKey } : {}),
            },
            body,
          }, c.tenantId),
        );
      if (b.operation === "inbox") {
        if (c.binding.mode !== "managed" || !options.inbox || !b.inbox || typeof b.inbox !== "object" || Array.isArray(b.inbox) ||
          Object.keys(b).some(k=>!["operation","expectedTenantId","expectedActorId","expectedSubject","expectedKeyId","inbox"].includes(k))) {
          fail(400,"inbox_unavailable"); return;
        }
        const result=await options.inbox(key.keyFingerprint,b.inbox,async(path,text,requestKey)=>{
          const fresh=await verifyMusaManagedContext(bearer,options.publicKey!,transport,true);
          if(fresh.tenantId!==c.tenantId||fresh.actorId!==c.actorId||fresh.binding?.mode!=="managed"||fresh.binding?.subject!==key!.userId||fresh.binding?.keyId!==key!.id)throw new MusaInboxError("changed");
          return options.broker.runWithGrant(principal,token=>options.dispatch(path,{
            method:"POST",headers:{authorization:`Bearer ${token}`,"x-api-key":`id:${key!.id}`,"content-type":"application/json","idempotency-key":requestKey},body:{text}
          },c.tenantId));});
        res.json(result);return;
      }
      if (b.operation === "provider" || b.operation === "inbox-provider") {
        if (
          (b.operation === "inbox-provider" ?
            (!options.inboxEnabled || c.binding.mode !== "managed" || !(MUSA_INBOX_PROVIDERS as readonly unknown[]).includes(b.provider) || Object.keys(b).some(k=>!["operation","expectedTenantId","expectedActorId","provider","attemptToken"].includes(k))) :
            ![...MUSA_SOCIAL_PROVIDERS, "discord"].includes(b.provider)) ||
          !/^[-A-Za-z0-9_]{43}$/.test(b.attemptToken ?? "")
        ) {
          fail(400, "invalid_provider");
          return;
        }
        const path = `/v1/connections/${b.provider}/start?returnTo=${encodeURIComponent("/integrations/musa/return")}${b.provider === "instagram" ? "&useCase=publishing" : b.operation === "inbox-provider" ? `&useCase=${b.provider.endsWith("_messages") ? "messages" : "comments"}` : ""}`;
        const r = await forward(path, "GET");
        const v = (await r.json()) as {
          state?: string;
          authorizationUrl?: string;
        };
        const state =
          v.state ??
          (v.authorizationUrl
            ? new URL(v.authorizationUrl).searchParams.get("state")
            : null);
        if (
          !r.ok ||
          !state ||
          !isOpaqueOAuthState(state) ||
          !(await options.transactions.markMusa?.(state, {
            ownerId: key.userId,
            keyId: key.id,
            tenantId: c.tenantId,
            actorId: c.actorId,
            attemptToken: b.attemptToken,
          }))
        )
          throw new Error("Provider start unavailable");
        res.json({
          ok: true,
          authorizeUrl: "https://socialfanout.com/integrations/musa/authorize",
          state,
        });
        return;
      }
      if (b.operation === "manual") {
        if (
          b.provider !== "bluesky" ||
          !b.credentials ||
          Object.keys(b.credentials).some(
            (k) => !["identifier", "appPassword"].includes(k),
          ) ||
          typeof b.credentials.identifier !== "string" ||
          typeof b.credentials.appPassword !== "string"
        ) {
          fail(400, "invalid_manual_connection");
          return;
        }
        const r = await forward("/v1/connections", "POST", {
          provider: "bluesky",
          handle: b.credentials.identifier,
          credentials: b.credentials,
        });
        res
          .status(r.status)
          .json(
            r.ok
              ? { ok: true }
              : {
                  ok: false,
                  error: {
                    code: "connection_failed",
                    message: "Check your Bluesky handle and App Password.",
                  },
                },
          );
        return;
      }
      if (b.operation === "disconnect") {
        if (!/^[A-Za-z0-9_-]{1,120}$/.test(b.connectionId ?? "")) {
          fail(400, "invalid_connection");
          return;
        }
        const owned = (await options.connections.list(key.keyFingerprint)).some(
          (r) => r.id === b.connectionId,
        );
        if (!owned) {
          fail(404, "connection_unavailable");
          return;
        }
        const r = await forward(`/v1/connections/${b.connectionId}`, "DELETE");
        res.status(r.status === 204 ? 200 : r.status).json({ ok: r.ok });
        return;
      }
      if (b.operation === "request") {
        if (
          typeof b.path !== "string" ||
          b.path.includes("?") ||
          b.path.includes("#") ||
          !MUSA_REQUESTS.some(
            (p) => p.method === b.method && p.path.test(b.path),
          ) ||
          b.path.endsWith("/start") ||
          JSON.stringify(b.body ?? {}).length > 32768 ||
          (b.requestKey !== undefined &&
            !/^strict-v1:[A-Za-z0-9._:-]{1,118}$/.test(b.requestKey))
        ) {
          fail(400, "operation_not_allowed");
          return;
        }
        if (b.method === "POST") {
          if (!/^[A-Za-z0-9_-]{43}$/.test(b.dispatchToken ?? "")) {
            fail(403, "saved_dispatch_required");
            return;
          }
          const proof = await transport(
            `${MUSA}/rest/v1/rpc/musa_social_managed_dispatch_consume`,
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(10000),
              headers: {
                apikey: options.publicKey,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                p_token: b.dispatchToken,
                p_tenant_id: c.tenantId,
                p_actor_id: c.actorId,
                p_request_key: b.requestKey,
                p_body: b.body,
                p_subject: key.userId,
                p_key_id: key.id,
              }),
            },
          );
          if (!proof.ok || (await proof.json()) !== true) {
            fail(403, "saved_dispatch_required");
            return;
          }
        }
        const r = await forward(b.path, b.method, b.body);
        const v = await r.json();
        res.status(r.status).json(v);
        return;
      }
      fail(400, "operation_not_allowed");
    } catch (error) {
      if (error instanceof MusaInboxError) {
        fail(error.code === "changed" ? 409 : error.code === "request" ? 400 : 503,
          error.code === "changed" ? "inbox_review_changed" : "inbox_unavailable");
        return;
      }
      fail(
        error instanceof Error && error.message === "Unauthorized"
          ? 401
          : error instanceof Error && error.message === "Forbidden"
            ? 403
            : 503,
        "social_request_unavailable",
      );
    }
  });
  // An Origin-checked form POST from Musa replaces the separate SF browser login.
  // The unguessable transaction is single-use and still binds a HttpOnly browser cookie.
  router.post(
    "/integrations/musa/authorize",
    urlencoded({ extended: false, limit: "2kb" }),
    async (req, res) => {
      res.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Opener-Policy": "unsafe-none",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      });
      if (
        !options.enabled ||
        req.header("origin") !== APP ||
        !isOpaqueOAuthState(req.body?.state) ||
        Object.keys(req.body).some((k) => k !== "state")
      ) {
        res.status(403).send("Start this connection from Musa.");
        return;
      }
      try {
        const secret = randomBytes(32).toString("base64url");
        const t = await options.transactions.bindMusa?.(
          req.body.state,
          oauthSecretHash(secret),
        );
        if (!t) {
          res
            .status(409)
            .send("This connection has expired. Start again in Musa.");
          return;
        }
        const u = new URL(t.authorizationUrl);
        if (u.protocol !== "https:") throw new Error("Invalid authorization");
        u.searchParams.set("state", req.body.state);
        res.cookie(
          oauthBrowserCookieName(req.body.state),
          secret,
          oauthCookieOptions,
        );
        res.redirect(303, u.href);
      } catch {
        res
          .status(503)
          .send("Connection unavailable. Return to Musa and try again.");
      }
    },
  );
  return router;
}
export function musaManagedCallbackValidator(
  publicKey: string | undefined,
  transport: typeof fetch = fetch,
) {
  return async (t: OAuthTransaction): Promise<boolean> => {
    if (!t.musaTenantId) return true;
    if (!publicKey || !t.musaActorId || !t.musaAttemptToken) return false;
    try {
      const r = await transport(
        `${MUSA}/rest/v1/rpc/musa_social_managed_attempt_consume`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10000),
          headers: { apikey: publicKey, "content-type": "application/json" },
          body: JSON.stringify({
            p_token: t.musaAttemptToken,
            p_tenant_id: t.musaTenantId,
            p_actor_id: t.musaActorId,
          }),
        },
      );
      return r.ok && (await r.json()) === true;
    } catch {
      return false;
    }
  };
}
