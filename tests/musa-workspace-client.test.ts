import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createMusaWorkspaceClientRouter } from "../src/routes/musa-workspace-client.js";
import type {
  MusaOAuthClients,
  MusaClientClaim,
} from "../src/lib/musa-oauth-clients.js";
const tenant = "11111111-1111-4111-8111-111111111111",
  actor = "22222222-2222-4222-8222-222222222222",
  client = "33333333-3333-4333-8333-333333333333",
  lease = "44444444-4444-4444-8444-444444444444";
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), {
    status,
    headers: { "content-type": "application/json" },
  });
function setup(
  options: {
    scope?: unknown;
    claim?: MusaClientClaim;
    candidate?: Record<string, unknown>;
    fullPages?: boolean;
  } = {},
) {
  const finish = vi.fn(async () => {});
  const claim = vi.fn(
    async () => options.claim ?? { status: "create" as const, leaseId: lease },
  );
  const store: MusaOAuthClients = {
    claim,
    finish,
    tenantForClient: async () => tenant,
  };
  const transport = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/v1/user")) return json({ id: actor });
      if (url.endsWith("/rpc/musa_socialfanout_registration_context"))
        return json(
          options.scope ?? {
            actorId: actor,
            tenantId: tenant,
            name: "Synthetic operator",
          },
        );
      if (init?.method === "POST")
        return json({
          client_id: client,
          client_secret: "MUST-NOT-LEAVE-SERVER",
        });
      const candidate = options.candidate ?? {};
      return json({
        clients: options.fullPages ? Array(100).fill(candidate) : [candidate],
      });
    },
  );
  const app = express();
  app.use(express.json());
  app.use(
    createMusaWorkspaceClientRouter({
      store,
      musaPublicKey: "public-key",
      supabaseUrl: "https://sf.supabase.co",
      serviceRoleKey: "server-secret",
      fetchImpl: transport,
    }),
  );
  return { app, transport, claim, finish };
}
const post = (app: express.Express) =>
  request(app)
    .post("/integrations/musa/client")
    .auth("synthetic-musa-jwt", { type: "bearer" })
    .send({ expectedTenantId: tenant });
describe("Musa workspace public OAuth registration", () => {
  it("derives a current Musa admin context and returns only a public client id", async () => {
    const { app, transport, finish } = setup();
    const response = await post(app).expect(200);
    expect(response.body).toEqual({
      ok: true,
      tenantId: tenant,
      clientId: client,
    });
    expect(JSON.stringify(response.body)).not.toMatch(/secret|jwt/);
    const adminCall = transport.mock.calls.find(([, i]) =>
      String(i?.body).includes("redirect_uris"),
    )!;
    const body = JSON.parse(String(adminCall[1]?.body));
    expect(body).toMatchObject({
      client_type: "public",
      token_endpoint_auth_method: "none",
      redirect_uris: ["https://connect.bookmusa.com/social/return"],
    });
    expect(body.client_uri).toContain(lease);
    expect(JSON.stringify(adminCall)).not.toContain("synthetic-musa-jwt");
    expect(finish).toHaveBeenCalledWith(tenant, lease, client);
  });
  it("refuses a stale actor or another tenant before registration", async () => {
    for (const scope of [
      { actorId: client, tenantId: tenant, name: "Other" },
      { actorId: actor, tenantId: client, name: "Other" },
      {},
    ]) {
      const { app, claim, finish } = setup({ scope });
      await post(app).expect(403);
      expect(claim).not.toHaveBeenCalled();
      expect(finish).not.toHaveBeenCalled();
    }
  });
  it("reuses an existing client without creating another", async () => {
    const { app, transport } = setup({
      claim: { status: "ready", clientId: client },
    });
    await post(app).expect(200);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("does not retry an in-flight creation", async () => {
    const { app, transport } = setup({ claim: { status: "busy" } });
    await post(app).expect(409);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("recovers only the exact manually created public client with persisted random marker", async () => {
    const candidate = {
      client_id: client,
      registration_type: "manual",
      grant_types: ["authorization_code", "refresh_token"],
      client_type: "public",
      token_endpoint_auth_method: "none",
      redirect_uris: ["https://connect.bookmusa.com/social/return"],
      client_uri: `https://bookmusa.com/#social-workspace-${tenant}-${lease}`,
    };
    const good = setup({
      claim: { status: "uncertain", leaseId: lease },
      candidate,
    });
    await post(good.app).expect(200);
    expect(good.finish).toHaveBeenCalledWith(tenant, lease, client);
    for (const changed of [
      { registration_type: "dynamic" },
      { client_uri: `https://bookmusa.com/#social-workspace-${tenant}` },
      { redirect_uris: ["https://evil.example"] },
      { grant_types: ["authorization_code"] },
    ]) {
      const bad = setup({
        claim: { status: "uncertain", leaseId: lease },
        candidate: { ...candidate, ...changed },
      });
      await post(bad.app).expect(409);
      expect(bad.finish).not.toHaveBeenCalled();
    }
    const partial = setup({
      claim: { status: "uncertain", leaseId: lease },
      candidate,
      fullPages: true,
    });
    await post(partial.app).expect(409);
    expect(partial.finish).not.toHaveBeenCalled();
  });
});
