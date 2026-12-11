import type { ApiKeyStore } from "./api-key-store.js";
import type { ConnectionsStore } from "./connections-store.js";
export type MusaInventoryApprovalStore = {
  allowed(userId: string, clientId: string, grantId: string, attemptId: string): Promise<boolean>;
  approve(userId: string, clientId: string, grantId: string, attemptId: string): Promise<boolean>;
};
export function createMusaInventoryApprovalStore(options: { url: string; serviceRoleKey: string; fetchImpl?: typeof fetch }): MusaInventoryApprovalStore {
  const call = async (name: string, userId: string, clientId: string, grantId: string, attemptId: string) => {
    const response = await (options.fetchImpl ?? fetch)(`${options.url.replace(/\/+$/, "")}/rest/v1/rpc/${name}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { apikey: options.serviceRoleKey, authorization: `Bearer ${options.serviceRoleKey}`, "content-type": "application/json" },
      body: JSON.stringify({ p_user_id: userId, p_client_id: clientId, p_grant_id: grantId, p_attempt_id: attemptId }),
    });
    if (!response.ok) throw new Error("Account sync unavailable");
    return await response.json() === true;
  };
  return { allowed: (u,c,g,a) => call("musa_inventory_allowed",u,c,g,a), approve: (u,c,g,a) => call("musa_inventory_approve",u,c,g,a) };
}
/** Cross-workspace labels only. Never returns keys, owner ids, credentials or notes. */
export async function musaAccountInventory(userId: string, selectedKeyId: string,
  keys: Pick<ApiKeyStore,"list" | "getOwnedRecord">, connections: Pick<ConnectionsStore,"list">, all: boolean) {
  const owned = (await keys.list(userId)).filter((key) => all || key.id === selectedKeyId);
  if (owned.length > 100) throw new Error("Account inventory too large");
  const groups = await Promise.all(owned.map(async (key) => {
    const record = await keys.getOwnedRecord(userId, key.id);
    if (!record?.keyFingerprint || record.userId !== userId) return [];
    const rows = await connections.list(record.keyFingerprint);
    return rows.map((row) => ({ id: row.id, provider: row.provider, handle: row.handle,
      status: row.status, workspaceName: record.name.slice(0,160), selectedWorkspace: key.id === selectedKeyId }));
  }));
  const rows = groups.flat();
  if (rows.length > 200) throw new Error("Account inventory too large");
  return rows;
}
