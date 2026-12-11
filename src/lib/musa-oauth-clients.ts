export type MusaClientClaim =
  | { status: "ready"; clientId: string }
  | { status: "create"; leaseId: string }
  | { status: "busy" }
  | { status: "uncertain"; leaseId: string };
export interface MusaOAuthClients {
  claim(tenantId: string): Promise<MusaClientClaim>;
  finish(tenantId: string, leaseId: string, clientId: string): Promise<void>;
  tenantForClient(clientId: string): Promise<string | undefined>;
}
export function createSupabaseMusaOAuthClients(options: {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}): MusaOAuthClients {
  const call = async (name: string, body: Record<string, unknown>) => {
    const r = await (options.fetchImpl ?? fetch)(
      `${options.url.replace(/\/+$/, "")}/rest/v1/rpc/${name}`,
      {
        method: "POST",
        headers: {
          apikey: options.serviceRoleKey,
          authorization: `Bearer ${options.serviceRoleKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!r.ok) throw new Error("Musa client registry unavailable");
    return r.json();
  };
  return {
    async claim(tenantId) {
      const r = await call("musa_oauth_client_claim", {
        p_tenant_id: tenantId,
      });
      if (!r || !["ready", "create", "busy", "uncertain"].includes(r.status))
        throw new Error("Musa client registry unavailable");
      return r;
    },
    async finish(tenantId, leaseId, clientId) {
      if (
        (await call("musa_oauth_client_finish", {
          p_tenant_id: tenantId,
          p_lease_id: leaseId,
          p_client_id: clientId,
        })) !== true
      )
        throw new Error("Musa client registration uncertain");
    },
    async tenantForClient(clientId) {
      const r = await call("musa_oauth_client_tenant", {
        p_client_id: clientId,
      });
      return typeof r === "string" ? r : undefined;
    },
  };
}
