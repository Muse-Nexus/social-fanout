import { Router } from "express";
import type { MusaOAuthClients } from "../lib/musa-oauth-clients.js";
const MUSA_URL = process.env.MUSA_SUPABASE_URL ?? "https://musa-project.invalid";
const REDIRECT = "https://connect.bookmusa.com/social/return";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function createMusaWorkspaceClientRouter(options: {
  store?: MusaOAuthClients;
  musaPublicKey?: string;
  supabaseUrl?: string;
  serviceRoleKey?: string;
  fetchImpl?: typeof fetch;
}): Router {
  const router = Router();
  const transport = options.fetchImpl ?? fetch;
  router.post("/integrations/musa/client", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const fail = (status: number, code: string) =>
      res
        .status(status)
        .json({
          ok: false,
          error: {
            code,
            message:
              "Social account connection could not be started. Check its status in Musa.",
          },
        });
    if (
      !options.store ||
      !options.musaPublicKey ||
      !options.supabaseUrl ||
      !options.serviceRoleKey
    ) {
      fail(503, "musa_registration_unconfigured");
      return;
    }
    const bearer = req.header("authorization") ?? "";
    if (
      !bearer.startsWith("Bearer ") ||
      bearer.length > 16391 ||
      !UUID.test(String(req.body?.expectedTenantId)) ||
      Object.keys(req.body ?? {}).some((k) => k !== "expectedTenantId")
    ) {
      fail(401, "musa_authorization_required");
      return;
    }
    try {
      // The fixed Musa auth service verifies issuer/signature/current account. Its
      // narrow RPC then derives fresh active admin, tenant and demo classification.
      const headers = {
        apikey: options.musaPublicKey,
        authorization: bearer,
        "content-type": "application/json",
      };
      const user = await transport(`${MUSA_URL}/auth/v1/user`, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!user.ok) {
        fail(401, "musa_authorization_invalid");
        return;
      }
      const actor = (await user.json()) as { id?: unknown };
      const context = await transport(
        `${MUSA_URL}/rest/v1/rpc/musa_socialfanout_registration_context`,
        {
          method: "POST",
          headers,
          body: "{}",
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        },
      );
      const scope = (await context.json()) as {
        actorId?: unknown;
        tenantId?: unknown;
        name?: unknown;
      };
      if (
        !context.ok ||
        scope.actorId !== actor.id ||
        scope.tenantId !== req.body.expectedTenantId ||
        !UUID.test(String(scope.actorId)) ||
        typeof scope.name !== "string" ||
        scope.name.length > 160
      ) {
        fail(403, "musa_workspace_unavailable");
        return;
      }
      const tenantId = scope.tenantId as string;
      const claim = await options.store.claim(tenantId);
      if (claim.status === "ready") {
        res.json({ ok: true, tenantId, clientId: claim.clientId });
        return;
      }
      if (claim.status === "busy") {
        fail(409, "musa_registration_pending");
        return;
      }
      const clientUri = `https://bookmusa.com/#social-workspace-${tenantId}-${claim.leaseId}`;
      if (claim.status === "uncertain") {
        // Recover the exact earlier creation by its server-generated workspace URI.
        // Never create again after an ambiguous response. Ambiguous/no matches stay held.
        const matches: { client_id: string }[] = [];
        let complete = false;
        for (let page = 1; page <= 20; page++) {
          const list = await transport(
            `${options.supabaseUrl.replace(/\/+$/, "")}/auth/v1/admin/oauth/clients?page=${page}&per_page=100`,
            {
              headers: {
                authorization: `Bearer ${options.serviceRoleKey}`,
                apikey: options.serviceRoleKey,
              },
              redirect: "error",
              signal: AbortSignal.timeout(10000),
            },
          );
          const data = (await list.json()) as {
            clients?: {
              client_id: string;
              client_uri?: string;
              client_type?: string;
              registration_type?: string;
              grant_types?: string[];
              redirect_uris?: string[];
              token_endpoint_auth_method?: string;
            }[];
          };
          if (!list.ok || !Array.isArray(data.clients))
            throw new Error("Client lookup unavailable");
          for (const c of data.clients)
            if (
              c.registration_type === "manual" &&
              c.grant_types?.length === 2 &&
              c.grant_types.includes("authorization_code") &&
              c.grant_types.includes("refresh_token") &&
              c.client_uri === clientUri &&
              c.client_type === "public" &&
              c.token_endpoint_auth_method === "none" &&
              c.redirect_uris?.length === 1 &&
              c.redirect_uris[0] === REDIRECT &&
              UUID.test(c.client_id)
            )
              matches.push(c);
          if (data.clients.length < 100) {
            complete = true;
            break;
          }
        }
        if (!complete || matches.length !== 1) {
          fail(409, "musa_registration_needs_review");
          return;
        }
        await options.store.finish(
          tenantId,
          claim.leaseId,
          matches[0]!.client_id,
        );
        res.json({ ok: true, tenantId, clientId: matches[0]!.client_id });
        return;
      }
      if (claim.status !== "create") {
        fail(409, "musa_registration_pending");
        return;
      }
      const adminHeaders = {
        authorization: `Bearer ${options.serviceRoleKey}`,
        apikey: options.serviceRoleKey,
        "content-type": "application/json",
      };
      const created = await transport(
        `${options.supabaseUrl.replace(/\/+$/, "")}/auth/v1/admin/oauth/clients`,
        {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            client_name: `Musa · ${scope.name}`,
            client_uri: clientUri,
            redirect_uris: [REDIRECT],
            grant_types: ["authorization_code", "refresh_token"],
            client_type: "public",
            token_endpoint_auth_method: "none",
          }),
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        },
      );
      const client = (await created.json()) as { client_id?: unknown };
      if (
        !created.ok ||
        typeof client.client_id !== "string" ||
        !UUID.test(client.client_id)
      )
        throw new Error("Client registration uncertain");
      await options.store.finish(tenantId, claim.leaseId, client.client_id);
      res.json({ ok: true, tenantId, clientId: client.client_id });
    } catch {
      fail(503, "musa_registration_unavailable");
    }
  });
  return router;
}
