import express from "express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import type {
  McpOAuthGrant,
  UpsertActiveMcpOAuthGrantInput,
} from "../src/lib/mcp-oauth-grant-store.js";
import { createMemoryMcpOAuthGrantStore } from "../src/lib/mcp-oauth-grant-store.js";
import {
  MCP_OAUTH_CAPABILITIES,
  createMcpOAuthConsentRouter,
} from "../src/routes/mcp-oauth-consent.js";

const SUPABASE_URL = "https://project.supabase.co";
const AUTHORIZATION_ID = "authorization_request-1";
const BROWSER_TOKEN = "verified-browser-session";

describe("server-owned MCP OAuth consent", () => {
  it("requires a verified browser session and a bounded authorization id", async () => {
    const fixture = await setup();

    const unsigned = await request(fixture.app)
      .get("/oauth/consent/details")
      .query({ authorization_id: AUTHORIZATION_ID })
      .expect(401);
    expect(unsigned.body.error.code).toBe("browser_session_required");

    const malformed = await request(fixture.app)
      .get("/oauth/consent/details")
      .set("Authorization", `Bearer ${BROWSER_TOKEN}`)
      .query({ authorization_id: "bad/id" })
      .expect(400);
    expect(malformed.body.error.code).toBe("invalid_authorization_id");
    expect(fixture.fetchMock).not.toHaveBeenCalled();
  });

  it("returns only masked, active, selection-ready keys owned by the session user", async () => {
    const store = createMemoryApiKeyStore();
    const selected = await store.create("Publishing", "user-1");
    const notReady = await store.create("Legacy", "user-1");
    const revoked = await store.create("Revoked", "user-1");
    const foreign = await store.create("Foreign", "user-2");
    await store.revoke(revoked.id, "user-1");

    const fixture = await setup({
      apiKeyStore: {
        list: async (userId) =>
          (await store.list(userId)).map((key) =>
            key.id === notReady.id ? { ...key, selectionReady: false } : key,
          ),
        getOwnedRecord: store.getOwnedRecord,
      },
    });

    const response = await getDetails(fixture.app).expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toMatchObject({
      ok: true,
      authorizationId: AUTHORIZATION_ID,
      client: {
        id: "registered-client-id",
        name: "Claude",
      },
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      scopes: ["openid", "email"],
      capabilities: [...MCP_OAUTH_CAPABILITIES],
      keys: [
        {
          id: selected.id,
          name: "Publishing",
          keyPrefix: selected.keyPrefix,
        },
      ],
    });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain(selected.key);
    expect(serialized).not.toContain(notReady.id);
    expect(serialized).not.toContain(revoked.id);
    expect(serialized).not.toContain(foreign.id);
  });

  it("describes supported connections and explicitly reviewed text/image publishing separately", async () => {
    const fixture = await setup({ musa: true });
    const response = await getDetails(fixture.app).expect(200);
    expect(response.body.mode).toBe("musa");
    expect(response.body.capabilities).toHaveLength(3);
    expect(response.body.capabilities[0]).toContain("separate account-sync approval");
    expect(response.body.capabilities[1]).toContain("approve access on each network");
    expect(response.body.capabilities[2]).toContain("posts you explicitly review in Musa");
    expect(fixture.grants).toEqual([]);
  });

  it("requires an explicit owned key, binds it before approval, and ignores browser client metadata", async () => {
    const fixture = await setup();

    const missing = await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "approve",
    }).expect(400);
    expect(missing.body.error.code).toBe("api_key_selection_required");
    expect(fixture.grants).toEqual([]);
    expect(fixture.sequence).toEqual(["details"]);

    fixture.sequence.length = 0;
    const approved = await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "approve",
      apiKeyId: fixture.owned.id,
      clientId: "browser-spoofed-client",
      source: "browser-spoofed-source",
      client: { id: "browser-spoofed-client" },
    }).expect(200);

    expect(approved.body).toEqual({
      ok: true,
      redirectUrl: "https://claude.ai/api/mcp/auth_callback?code=approved",
    });
    expect(fixture.sequence).toEqual(["details", "bind", "approve"]);
    expect(fixture.grants).toEqual([
      {
        userId: "user-1",
        oauthClientId: "registered-client-id",
        apiKeyId: fixture.owned.id,
        source: "claude",
      },
    ]);
  });

  it("rejects a foreign or non-selection-ready key before creating a grant", async () => {
    const fixture = await setup();

    const foreign = await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "approve",
      apiKeyId: fixture.foreign.id,
    }).expect(403);

    expect(foreign.body.error.code).toBe("api_key_not_selectable");
    expect(fixture.grants).toEqual([]);
    expect(fixture.sequence).toEqual(["details"]);
  });

  it("denies through Supabase without creating or changing a Social Fanout grant", async () => {
    const fixture = await setup();

    const denied = await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "deny",
      apiKeyId: fixture.owned.id,
    }).expect(200);

    expect(denied.body).toEqual({
      ok: true,
      redirectUrl:
        "https://claude.ai/api/mcp/auth_callback?error=access_denied",
    });
    expect(fixture.grants).toEqual([]);
    expect(fixture.sequence).toEqual(["details", "deny"]);
  });

  it("refuses authorization details for a different Supabase user", async () => {
    const fixture = await setup({
      details: authorizationDetails({ userId: "user-2" }),
    });

    const response = await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "approve",
      apiKeyId: fixture.owned.id,
    }).expect(403);

    expect(response.body.error.code).toBe("authorization_owner_mismatch");
    expect(fixture.grants).toEqual([]);
    expect(fixture.sequence).toEqual(["details"]);
  });

  it("requires a fresh manual consent when Supabase remembers a client but the local key binding is missing", async () => {
    const fixture = await setup({
      details: {
        redirect_url:
          "https://claude.ai/api/mcp/auth_callback?code=already-approved",
      },
    });

    const response = await getDetails(fixture.app).expect(409);
    expect(response.body.error.code).toBe("oauth_reconnect_required");
    expect(fixture.sequence).toEqual(["details", "list-grants"]);
    expect(fixture.grants).toEqual([]);
  });

  it("passes through remembered consent only when its owned key binding is still usable", async () => {
    const fixture = await setup({
      initialGrant: true,
      details: {
        redirect_url:
          "https://claude.ai/api/mcp/auth_callback?code=already-approved",
      },
    });

    const response = await getDetails(fixture.app).expect(200);
    expect(response.body).toEqual({
      ok: true,
      redirectUrl:
        "https://claude.ai/api/mcp/auth_callback?code=already-approved",
    });
    expect(fixture.sequence).toEqual(["details", "list-grants"]);
  });

  it("rolls back a new key binding when upstream approval fails", async () => {
    const fixture = await setup({ approvalStatus: 503 });

    await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "approve",
      apiKeyId: fixture.owned.id,
    }).expect(502);

    expect(fixture.sequence).toEqual([
      "details",
      "bind",
      "approve",
      "revoke-local",
    ]);
    expect(fixture.activeGrant()).toBeUndefined();
  });

  it.each(["disconnect", "different-key", "same-key"])("an older upstream failure cannot undo a newer %s decision", async (decision) => {
    const userId = "00000000-0000-4000-8000-000000000001";
    const clientId = "registered-client-id";
    const keys = createMemoryApiKeyStore();
    const priorKey = await keys.create("Prior", userId);
    const attemptedKey = await keys.create("Attempted", userId);
    const newerKey = await keys.create("Newer", userId);
    const grantStore = createMemoryMcpOAuthGrantStore();
    await grantStore.upsertActive({ userId, oauthClientId: clientId, apiKeyId: priorKey.id, source: "claude" });
    let signalStarted: () => void = () => {};
    let failFirst: () => void = () => {};
    const firstStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
    const firstFailed = new Promise<void>((resolve) => { failFirst = resolve; });
    const app = express();
    app.use(express.json());
    app.use(createMcpOAuthConsentRouter({
      supabaseUrl: SUPABASE_URL, supabaseAnonKey: "anon-key", apiKeyStore: keys,
      grantStore, resolveBrowserUserId: async () => userId, resolveClientSource: () => "claude",
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/approval-a/consent")) {
          signalStarted();
          await firstFailed;
          return Response.json({ message: "authorization service unavailable" }, { status: 503 });
        }
        if (url.endsWith("/approval-b/consent")) return Response.json({ redirect_url: "https://claude.ai/api/mcp/auth_callback?code=newer" });
        if (url.includes("/oauth/authorizations/")) return Response.json({ ...authorizationDetails({ userId }), authorization_id: url.split("/").at(-1) });
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        return Response.json([{ client_id: clientId, client_name: "Claude", scopes: ["openid", "email"] }]);
      },
    }));
    const olderRequest = postDecision(app, { authorizationId: "approval-a", action: "approve", apiKeyId: attemptedKey.id }).then((response) => response);
    await firstStarted;
    const attempted = await grantStore.getActive(userId, clientId);
    if (decision === "disconnect") {
      await request(app).post("/oauth/grants/revoke").set("Authorization", `Bearer ${BROWSER_TOKEN}`).send({ clientId }).expect(200);
    } else {
      await postDecision(app, { authorizationId: "approval-b", action: "approve", apiKeyId: decision === "same-key" ? attemptedKey.id : newerKey.id }).expect(200);
    }
    const newer = await grantStore.getActive(userId, clientId);
    if (decision === "same-key") {
      expect(newer?.id).toBe(attempted?.id);
      expect(newer?.approvalAttemptId).not.toBe(attempted?.approvalAttemptId);
    }
    failFirst();
    expect((await olderRequest).status).toBe(502);
    expect(await grantStore.getActive(userId, clientId)).toEqual(newer);
  });

  it("lists authorized applications with the server-owned connector binding", async () => {
    const fixture = await setup();
    await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "approve",
      apiKeyId: fixture.owned.id,
    }).expect(200);
    fixture.sequence.length = 0;

    const response = await request(fixture.app)
      .get("/oauth/grants")
      .set("Authorization", `Bearer ${BROWSER_TOKEN}`)
      .expect(200);

    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({
      ok: true,
      grants: [
        {
          clientId: "registered-client-id",
          name: "Claude",
          scopes: ["openid", "email"],
          authorizedAt: "2026-09-25T00:00:00.000Z",
          updatedAt: "2026-09-25T00:00:00.000Z",
          connectorBound: true,
          source: "claude",
        },
      ],
    });
    expect(fixture.sequence).toEqual(["list-grants"]);
  });

  it("normalizes the current nested Supabase grant contract without loading URI or logo fields", async () => {
    const fixture = await setup({initialGrant:true, grantsResponse:[{client:{id:"registered-client-id",name:"Claude",uri:"javascript:alert(1)",logo_uri:"https://untrusted.invalid/logo"},scopes:["openid","email"],granted_at:"2026-11-01T00:00:00Z"}]});
    const r=await request(fixture.app).get("/oauth/grants").set("Authorization",`Bearer ${BROWSER_TOKEN}`).expect(200);
    expect(r.body.grants[0]).toMatchObject({clientId:"registered-client-id",name:"Claude",connectorBound:true,authorizedAt:"2026-11-01T00:00:00Z"});
    expect(JSON.stringify(r.body)).not.toMatch(/javascript|untrusted|logo_uri/);
    await request(fixture.app).post("/oauth/grants/revoke").set("Authorization",`Bearer ${BROWSER_TOKEN}`).send({clientId:"registered-client-id"}).expect(200);
    expect(fixture.activeGrant()).toBeUndefined();
  });
  it.each([
    {client:{name:"Missing identity"},scopes:["openid"]},
    {client:{id:"registered-client-id"},client_id:"foreign-client",scopes:["openid"]},
    {client:{id:"registered-client-id"},scopes:"openid"},
    {client:{id:"registered-client-id"},scopes:["x".repeat(129)]},
    {client:{id:"registered-client-id",name:"x".repeat(201)},scopes:[]},
    {client:{id:"registered-client-id"},scopes:[],granted_at:"not-a-date"},
    {client:{id:"registered-client-id"},scopes:Array(65).fill("openid")},
    {client:{id:"registered-client-id",name:"bad\nname"},scopes:[]},
  ])("rejects malformed current grants without synthesizing authorization %j",async row=>{
    const fixture=await setup({initialGrant:true,grantsResponse:[row]});
    await request(fixture.app).get("/oauth/grants").set("Authorization",`Bearer ${BROWSER_TOKEN}`).expect(502);
    await request(fixture.app).post("/oauth/grants/revoke").set("Authorization",`Bearer ${BROWSER_TOKEN}`).send({clientId:"registered-client-id"}).expect(502);
    expect(fixture.sequence).not.toContain("revoke-local");expect(fixture.sequence).not.toContain("revoke-upstream");expect(fixture.activeGrant()).toBeDefined();
  });

  it("never treats a different provider-owned grant as the requested client binding", async()=>{
    const fixture=await setup({initialGrant:true,grantsResponse:[{client:{id:"other-provider-client",name:"Other"},scopes:["openid"]}]});
    const r=await request(fixture.app).get("/oauth/grants").set("Authorization",`Bearer ${BROWSER_TOKEN}`).expect(200);
    expect(r.body.grants[0]).toMatchObject({clientId:"other-provider-client",connectorBound:false});
    await request(fixture.app).post("/oauth/grants/revoke").set("Authorization",`Bearer ${BROWSER_TOKEN}`).send({clientId:"registered-client-id"}).expect(404);
    expect(fixture.sequence).not.toContain("revoke-local");expect(fixture.activeGrant()).toBeDefined();
  });

  it("revokes the local key binding before upstream OAuth sessions", async () => {
    const fixture = await setup();
    await postDecision(fixture.app, {
      authorizationId: AUTHORIZATION_ID,
      action: "approve",
      apiKeyId: fixture.owned.id,
    }).expect(200);
    fixture.sequence.length = 0;

    await request(fixture.app)
      .post("/oauth/grants/revoke")
      .set("Authorization", `Bearer ${BROWSER_TOKEN}`)
      .send({ clientId: "registered-client-id" })
      .expect(200, { ok: true });

    expect(fixture.sequence).toEqual([
      "list-grants",
      "revoke-local",
      "revoke-upstream",
    ]);
    expect(fixture.activeGrant()).toBeUndefined();
  });

  it("lists a key created through the store as ready for the approval step", async () => {
    // The consent page creates a new account's first key and then reads the
    // keys again; that only works if a fresh key is selection-ready at once.
    const store = createMemoryApiKeyStore();
    const fixture = await setup({ apiKeyStore: { list: store.list, getOwnedRecord: store.getOwnedRecord } });
    const before = await getDetails(fixture.app).expect(200);
    expect(before.body.keys).toEqual([]);
    const created = await store.create("Default", "user-1");
    const after = await getDetails(fixture.app).expect(200);
    expect(after.body.keys).toMatchObject([{ id: created.id, name: "Default" }]);
    expect(JSON.stringify(after.body)).not.toContain(created.key);
  });

  it("keeps approval and client discovery on the server-owned API", () => {
    const consent = readFileSync(
      join(process.cwd(), "public/oauth/consent.html"),
      "utf8",
    );
    const login = readFileSync(join(process.cwd(), "public/login.html"), "utf8");

    expect(consent).toContain("/oauth/consent/details");
    expect(consent).toContain("/oauth/consent/decision");
    expect(consent).toContain('input.name = "api-key"');
    // A new account arriving from an assistant has no key yet: the page creates
    // the first one through the signed-in key endpoint, never shows its value,
    // and selects it when it is the only key.
    expect(consent).toContain('fetch("/dashboard/api/api-keys"');
    expect(consent).toContain("if (!musa && availableKeys.length === 0)");
    expect(consent).toContain("if (availableKeys.length === 1)");
    expect(consent).not.toMatch(/createResponse\.json|created\.key/);
    // First visit opens on account creation; an expired session opens on sign-in.
    expect(consent).toContain('accessToken ? "" : "mode=signup&"');
    expect(consent).not.toContain("Select one API key");
    expect(consent).not.toContain("<strong>Callback</strong>");
    expect(consent).toContain("--accent: #00ACAC;");
    expect(login).toContain('target.pathname === "/oauth/consent"');
    expect(login).toContain("to finish connecting your assistant");
    // Email links can land on this page with a one-time token, so the address
    // people click is this site. The return address must be this page's own.
    expect(login).toContain("supabase.auth.verifyOtp({");
    expect(login).toContain("token_hash: emailTokenHash");
    expect(login).toContain("if (url.origin !== window.location.origin) return null;");
    expect(login).toContain('/^[A-Za-z0-9_-]{16,256}$/.test(emailTokenHash)');
    // A password-reset link verifies as a recovery token and stays on the page.
    expect(login).toContain('type: "recovery",');
    expect(login).toContain('window.history.replaceState(null, "", "/login.html?mode=recovery");');
    expect(consent).not.toContain("getAuthorizationDetails(");
    expect(consent).not.toContain("approveAuthorization(");
    expect(consent).not.toContain("denyAuthorization(");
    expect(consent).not.toContain("cdn.jsdelivr.net");
    expect(consent).not.toContain("@supabase/supabase-js");
    expect(consent).toContain('localStorage.getItem("spa_sb_token")');
    expect(login).toContain(
      "/oauth\\/consent\\?authorization_id=[A-Za-z0-9._~-]{1,1024}",
    );
  });
});

type SetupOptions = {
  musa?: boolean;
  grantsResponse?: unknown;
  details?: Record<string, unknown>;
  approvalStatus?: number;
  initialGrant?: boolean;
  apiKeyStore?: Pick<
    ReturnType<typeof createMemoryApiKeyStore>,
    "list" | "getOwnedRecord"
  >;
};

async function setup(options: SetupOptions = {}) {
  const store = createMemoryApiKeyStore();
  const owned = await store.create("Primary", "user-1");
  const foreign = await store.create("Foreign", "user-2");
  const sequence: string[] = [];
  const grants: UpsertActiveMcpOAuthGrantInput[] = [];
  const grantHistory: McpOAuthGrant[] = [];
  let active: McpOAuthGrant | undefined;
  let grantCounter = 0;
  const details = options.details ?? authorizationDetails();
  if (options.initialGrant) {
    grantCounter = 1;
    active = {
      id: "00000000-0000-4000-8000-000000000001",
      userId: "user-1",
      oauthClientId: "registered-client-id",
      apiKeyId: owned.id,
      source: "claude",
      approvedAt: "2026-09-25T00:00:00.000Z",
      approvalAttemptId: "00000000-0000-4000-8000-000000000020",
      revokedAt: null,
    };
    grantHistory.push(active);
  }

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (
      url ===
        `${SUPABASE_URL}/auth/v1/oauth/authorizations/${AUTHORIZATION_ID}` &&
      (!init?.method || init.method === "GET")
    ) {
      sequence.push("details");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${BROWSER_TOKEN}`,
      );
      expect(new Headers(init?.headers).get("apikey")).toBe("anon-key");
      return Response.json(details);
    }
    if (
      url ===
        `${SUPABASE_URL}/auth/v1/oauth/authorizations/${AUTHORIZATION_ID}/consent` &&
      init?.method === "POST"
    ) {
      const body = JSON.parse(String(init.body)) as { action: string };
      sequence.push(body.action);
      const status =
        body.action === "approve" ? (options.approvalStatus ?? 200) : 200;
      return Response.json(
        status >= 400
          ? { message: "authorization service unavailable" }
          : {
              redirect_url:
                body.action === "approve"
                  ? "https://claude.ai/api/mcp/auth_callback?code=approved"
                  : "https://claude.ai/api/mcp/auth_callback?error=access_denied",
            },
        { status },
      );
    }
    if (
      url === `${SUPABASE_URL}/auth/v1/user/oauth/grants` &&
      (!init?.method || init.method === "GET")
    ) {
      sequence.push("list-grants");
      return Response.json(options.grantsResponse ?? [
        {
          client_id: "registered-client-id",
          client_name: "Claude",
          scopes: ["openid", "email"],
          created_at: "2026-09-25T00:00:00.000Z",
          updated_at: "2026-09-25T00:00:00.000Z",
        },
      ]);
    }
    if (
      url ===
        `${SUPABASE_URL}/auth/v1/user/oauth/grants?client_id=registered-client-id` &&
      init?.method === "DELETE"
    ) {
      sequence.push("revoke-upstream");
      return new Response(null, { status: 204 });
    }
    return Response.json({ message: "unexpected request" }, { status: 500 });
  });

  const app = express();
  app.use(express.json());
  app.use(
    createMcpOAuthConsentRouter({
      resolveMusaTenant: async () => options.musa ? "tenant" : undefined,
      supabaseUrl: SUPABASE_URL,
      supabaseAnonKey: "anon-key",
      apiKeyStore: options.apiKeyStore ?? store,
      grantStore: {
        async upsertActive(grant) {
          sequence.push("bind");
          grants.push(grant);
          if (
            active &&
            active.userId === grant.userId &&
            active.oauthClientId === grant.oauthClientId &&
            active.apiKeyId === grant.apiKeyId &&
            active.source === grant.source
          ) {
            return { ...active };
          }
          if (active) {
            active.revokedAt = "2026-09-25T00:00:01.000Z";
          }
          grantCounter += 1;
          active = {
            id: `00000000-0000-4000-8000-${String(grantCounter).padStart(12, "0")}`,
            ...grant,
            approvedAt: "2026-09-25T00:00:00.000Z",
            approvalAttemptId: "00000000-0000-4000-8000-000000000020",
            revokedAt: null,
          };
          grantHistory.push(active);
          return { ...active };
        },
        async getActive(userId, oauthClientId) {
          return active &&
            active.userId === userId &&
            active.oauthClientId === oauthClientId &&
            active.revokedAt === null
            ? { ...active }
            : undefined;
        },
        async rollbackFailedApproval(userId, oauthClientId, grantId, attemptId) {
          if (active?.userId === userId && active.oauthClientId === oauthClientId &&
            active.id === grantId && active.approvalAttemptId === attemptId && active.revokedAt === null) {
            sequence.push("revoke-local");
            active.revokedAt = "2026-09-25T00:00:02.000Z";
          }
        },
        async revokeActive(userId, oauthClientId) {
          if (
            !active ||
            active.userId !== userId ||
            active.oauthClientId !== oauthClientId ||
            active.revokedAt !== null
          ) {
            return undefined;
          }
          sequence.push("revoke-local");
          active.revokedAt = "2026-09-25T00:00:02.000Z";
          return { ...active };
        },
        async list(userId) {
          return grantHistory
            .filter((grant) => grant.userId === userId)
            .map((grant) => ({ ...grant }));
        },
      },
      resolveBrowserUserId: async (token) =>
        token === BROWSER_TOKEN ? "user-1" : undefined,
      resolveClientSource: (clientId) =>
        clientId === "registered-client-id" ? "claude" : "other",
      fetchImpl: fetchMock,
    }),
  );
  app.use(
    (
      error: unknown,
      _request: express.Request,
      response: express.Response,
      _next: express.NextFunction,
    ) => {
      response.status(500).json({ message: String(error) });
    },
  );

  return {
    app,
    fetchMock,
    grants,
    sequence,
    owned,
    foreign,
    activeGrant: () => (active?.revokedAt === null ? { ...active } : undefined),
  };
}

function authorizationDetails(options: { userId?: string } = {}) {
  return {
    authorization_id: AUTHORIZATION_ID,
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    client: {
      id: "registered-client-id",
      name: "Claude",
      uri: "https://claude.ai/",
      logo_uri: "javascript:alert(1)",
    },
    user: {
      id: options.userId ?? "user-1",
      email: "reviewer@example.test",
    },
    scope: "openid email email",
  };
}

function getDetails(app: express.Express) {
  return request(app)
    .get("/oauth/consent/details")
    .set("Authorization", `Bearer ${BROWSER_TOKEN}`)
    .query({ authorization_id: AUTHORIZATION_ID });
}

function postDecision(app: express.Express, body: Record<string, unknown>) {
  return request(app)
    .post("/oauth/consent/decision")
    .set("Authorization", `Bearer ${BROWSER_TOKEN}`)
    .send(body);
}
