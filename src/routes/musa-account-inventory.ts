import { Router } from "express";
import type { ApiKeyStore } from "../lib/api-key-store.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type { McpOAuthGrantStore } from "../lib/mcp-oauth-grant-store.js";
import { musaAccountInventory, type MusaInventoryApprovalStore } from "../lib/musa-account-inventory.js";
export function createMusaAccountInventoryRouter(options: {
  resolveBrowserUserId(token: string): Promise<string | undefined>;
  resolveClientTenant(clientId: string): Promise<string | undefined>;
  grants: Pick<McpOAuthGrantStore,"getActive">;
  approvals?: MusaInventoryApprovalStore;
  keys: Pick<ApiKeyStore,"list" | "getOwnedRecord">;
  connections: Pick<ConnectionsStore,"list">;
  publicOrigin: string;
}) {
  const router = Router();
  router.all("/integrations/musa/accounts/:action", async (req,res) => {
    res.set({"Cache-Control":"no-store","Referrer-Policy":"no-referrer"});
    const fail = (status: number) => res.status(status).json({ok:false,error:{message:"Account sync could not be confirmed. Return to Musa and check the connection."}});
    try {
      if (!options.approvals) { fail(503); return; }
      const details = req.params.action === "details" && req.method === "GET";
      const approve = req.params.action === "approve" && req.method === "POST";
      if (!details && !approve) { fail(405); return; }
      if (approve && (req.header("origin") !== options.publicOrigin || req.body?.scopeVersion !== "accounts-v1" ||
        Object.keys(req.body ?? {}).some((k) => !["clientId","scopeVersion","grantId","attemptId"].includes(k)))) { fail(400); return; }
      const clientId = details ? req.query.client_id : req.body?.clientId;
      if (typeof clientId !== "string" || !/^[a-f0-9-]{36}$/i.test(clientId)) { fail(400); return; }
      const auth = req.header("authorization") ?? "";
      if (!auth.startsWith("Bearer ") || auth.length > 16391) { fail(401); return; }
      const userId = await options.resolveBrowserUserId(auth.slice(7));
      if (!userId) { fail(401); return; }
      if (!await options.resolveClientTenant(clientId)) { fail(403); return; }
      const grant = await options.grants.getActive(userId,clientId);
      if (!grant) { fail(403); return; }
      const key = await options.keys.getOwnedRecord(userId,grant.apiKeyId);
      if (!key || key.userId !== userId || !key.keyFingerprint) { fail(403); return; }
      if (approve) {
        if (req.body?.grantId !== grant.id || req.body?.attemptId !== grant.approvalAttemptId || !await options.approvals.approve(userId,clientId,grant.id,grant.approvalAttemptId)) { fail(409); return; }
        res.json({ok:true,returnUrl:"https://bookmusa.com/dashboard/marketing"}); return;
      }
      res.json({ok:true,grantId:grant.id,attemptId:grant.approvalAttemptId,selectedWorkspace:key.name.slice(0,160),
        connections:await musaAccountInventory(userId,grant.apiKeyId,options.keys,options.connections,true)});
    } catch { fail(503); }
  });
  return router;
}
