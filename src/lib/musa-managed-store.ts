import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fingerprintApiKey } from "./api-key-store.js";
export type MusaManagedScope = {
  tenantId: string;
  ownerId: string;
  keyId: string;
};
export interface MusaManagedStore {
  get(tenantId: string): Promise<MusaManagedScope | undefined>;
  ensure(tenantId: string, name: string): Promise<MusaManagedScope>;
}
export function createSupabaseMusaManagedStore(options: {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}): MusaManagedStore {
  const call = async (fn: string, body: object) => {
    const r = await (options.fetchImpl ?? fetch)(
      `${options.url.replace(/\/+$/, "")}/rest/v1/rpc/${fn}`,
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          apikey: options.serviceRoleKey,
          authorization: `Bearer ${options.serviceRoleKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    if (!r.ok) throw new Error("Managed social storage unavailable");
    const v = (await r.json()) as MusaManagedScope | null;
    if (
      v &&
      (v.tenantId !== (body as { p_tenant_id: string }).p_tenant_id ||
        !/^[a-f0-9-]{36}$/i.test(v.ownerId) ||
        !/^[a-f0-9]{24}$/.test(v.keyId))
    )
      throw new Error("Invalid managed scope");
    return v ?? undefined;
  };
  return {
    get: (tenantId) => call("musa_managed_scope", { p_tenant_id: tenantId }),
    async ensure(tenantId, name) {
      // Only the hash/fingerprint persist. No usable API key is returned or stored.
      const key = `spk_${randomBytes(24).toString("hex")}`;
      const scope = await call("musa_managed_scope_ensure", {
        p_tenant_id: tenantId,
        p_name: name.slice(0, 160),
        p_owner_id: randomUUID(),
        p_key_id: randomBytes(12).toString("hex"),
        p_key_hash: createHash("sha256").update(key).digest("hex"),
        p_fingerprint: fingerprintApiKey(key),
      });
      if (!scope) throw new Error("Managed scope unavailable");
      return scope;
    },
  };
}
