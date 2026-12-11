import type {OAuthProvider} from "../src/providers/types.js";
import { renderOAuthPopupPage } from "../src/lib/oauth-popup.js";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { encodeProviderOAuthState } from "../src/routes/oauth.js";
import express from "express";
import request from "supertest";
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  createMusaManagedRouter,
  musaManagedCallbackValidator,
  type MusaManagedContext,
} from "../src/routes/musa-managed.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
} from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryOAuthTransactionStore } from "../src/lib/oauth-transaction-store.js";
import { createMcpInternalGrantBroker } from "../src/mcp/internal-grant.js";
import { createApiKeyAuth } from "../src/middleware/auth.js";
import { internalRequest } from "../src/lib/internal-request.js";
const tenant = "10000000-0000-4000-8000-000000000001",
  actor = "20000000-0000-4000-8000-000000000001";
const other = "30000000-0000-4000-8000-000000000001";
async function fixture(inbox?: Parameters<typeof createMusaManagedRouter>[0]["inbox"]) {
  const keys = createMemoryApiKeyStore(),
    connections = createMemoryConnectionsStore(),
    transactions = createMemoryOAuthTransactionStore(),
    broker = createMcpInternalGrantBroker();
  const owner = randomUUID(),
    // Production provisions managed workspace keys as Free + internal
    // (supabase/migrations/20261023120822_musa_managed_workspaces.sql).
    key = await keys.create("Musa scope", owner, {
      billing: { plan: "free", status: "active", source: "internal" },
    }),
    fp = fingerprintApiKey(key.key);
  let c: MusaManagedContext = {
    tenantId: tenant,
    actorId: actor,
    name: "Harbor",
    binding: {
      mode: "managed",
      subject: owner,
      keyId: key.id,
      clientId: "musa-managed-v1",
    },
  };
  let calls = 0,
    created = 0,
    authorized = true,
    dispatchProof = false;
  const transport = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (!authorized) return new Response("{}", { status: 401 });
    if (url.endsWith("/auth/v1/user")) return Response.json({ id: actor });
    if (url.endsWith("/rpc/musa_social_managed_context") || url.endsWith("/rpc/musa_social_inbox_context"))
      return Response.json(c);
    if (url.endsWith("/rpc/musa_social_managed_dispatch_consume"))
      return Response.json(dispatchProof);
    throw new Error("Unexpected external call");
  }) as typeof fetch;
  const app = express();
  app.use(express.json());
  const scope = { tenantId: tenant, ownerId: owner, keyId: key.id };
  app.use(
    createMusaManagedRouter({
      enabled: true,
      inbox,
      publicKey: "public",
      store: {
        get: async () => scope,
        ensure: async () => {
          created++;
          return scope;
        },
      },
      keys,
      connections,
      transactions,
      broker,
      fetchImpl: transport,
      resolveLegacy: async () => true,
      dispatch: async (path, init, verifiedTenantId) => {
        expect(verifiedTenantId).toBe(c.tenantId);
        calls++;
        return internalRequest(app, path, init, verifiedTenantId);
      },
    }),
  );
  const auth = createApiKeyAuth({
    staticApiKeys: [],
    apiKeyStore: keys,
    resolveMcpGrant: broker.resolve,
    mcpAllowedRequests: [
      { method: "GET", path: /^\/v1\/connections\/linkedin\/start$/ },
      { method: "POST", path: /^\/v1\/connections$/ },
      { method: "DELETE", path: /^\/v1\/connections\/[^/]+$/ },
      { method: "GET", path: /^\/v1\/publish\/strict\/capabilities$/ },
    ],
  });
  app.get("/v1/connections/linkedin/start", auth, async (req, res) => {
    const state = await transactions.create({
      apiKeyFingerprint: req.apiKeyFingerprint!,
      apiKeyRecordId: req.apiKeyRecordId!,
      ownerUserId: req.apiKeyOwnerUserId!,
      authorizationUrl: "https://network.example/authorize?client_id=fixture",
      provider: "linkedin",
      nonce: "a".repeat(32),
      issuedAt: new Date().toISOString(),
      returnTo: String(req.query.returnTo),
    });
    res.json({
      authorizationUrl: `https://socialfanout.com/v1/oauth/authorize?state=${state}`,
      state,
    });
  });
  app.get("/v1/publish/strict/capabilities", auth, (_req, res) =>
    res.status(409).json({ ok: false, error: { code: "strict_disabled" } }),
  );
  app.post("/v1/connections", auth, (_req, res) =>
    res.status(201).json({ ok: true }),
  );
  const post = (body: object) =>
    request(app)
      .post("/integrations/musa/bridge")
      .auth("musa-session", { type: "bearer" })
      .send({ expectedTenantId: tenant, expectedActorId: actor, ...body });
  return {
    app,
    post,
    keys,
    connections,
    transactions,
    owner,
    key,
    fp,
    scope,
    setContext: (v: MusaManagedContext) => {
      c = v;
    },
    revoke: () => {
      authorized = false;
    },
    counts: () => ({ calls, created }),
    transport,
  };
}
describe("Musa managed social boundary", () => {
  it("checks current Musa identity/tenant and does not provision on status", async () => {
    const f = await fixture();
    await f.post({ operation: "status" }).expect(200);
    await f.post({ operation: "setup", expectedTenantId: other }).expect(403);
    await f.post({ operation: "setup", expectedActorId: other }).expect(403);
    expect(f.counts()).toEqual({ calls: 0, created: 0 });
    f.revoke();
    await f.post({ operation: "accounts" }).expect(401);
  });
  it("requires persisted binding before account operations and pins exact identity", async () => {
    const f = await fixture();
    f.setContext({ tenantId: tenant, actorId: actor, name: "Harbor" });
    await f.post({ operation: "accounts" }).expect(409);
    await f.post({ operation: "setup" }).expect(200);
    await f
      .post({
        operation: "request",
        expectedSubject: other,
        path: "/v1/publish/strict/capabilities",
        method: "GET",
      })
      .expect(409);
    expect(f.counts().calls).toBe(0);
  });
  it("returns only current scope metadata, never credentials or key fingerprints", async () => {
    const f = await fixture();
    await f.connections.create({
      apiKeyId: f.fp,
      provider: "linkedin",
      handle: "Harbor",
      credentials: { accessToken: "synthetic-private-token" },
    });
    await f.connections.create({
      apiKeyId: "other-scope",
      provider: "linkedin",
      handle: "Other business",
      credentials: {},
    });
    const r = await f.post({ operation: "accounts" }).expect(200);
    expect(r.body.connections).toHaveLength(1);
    expect(r.text).not.toMatch(
      /synthetic-private-token|other-scope|Other business|apiKeyFingerprint/,
    );
  });
  it("starts provider OAuth in-process without an SF session, then binds only a Musa-origin form", async () => {
    const f = await fixture();
    const r = await f
      .post({
        operation: "provider",
        provider: "linkedin",
        attemptToken: "a".repeat(43),
      })
      .expect(200);
    expect(r.body.authorizeUrl).toBe(
      "https://socialfanout.com/integrations/musa/authorize",
    );
    expect(r.text).not.toContain(f.key.key);
    await request(f.app)
      .post("/integrations/musa/authorize")
      .set("Origin", "https://attacker.example")
      .type("form")
      .send({ state: r.body.state })
      .expect(403);
    const b = await request(f.app)
      .post("/integrations/musa/authorize")
      .set("Origin", "https://bookmusa.com")
      .type("form")
      .send({ state: r.body.state })
      .expect(303);
    expect(b.headers.location).toContain("https://network.example/authorize?");
    expect(b.headers["set-cookie"][0]).toContain("HttpOnly");
    await request(f.app)
      .post("/integrations/musa/authorize")
      .set("Origin", "https://bookmusa.com")
      .type("form")
      .send({ state: r.body.state })
      .expect(409);
  });
  it("does not accept legacy/unmarked transactions through the login-free handoff", async () => {
    const f = await fixture();
    const state = await f.transactions.create({
      apiKeyFingerprint: f.fp,
      apiKeyRecordId: f.key.id,
      ownerUserId: f.owner,
      authorizationUrl: "https://network.example/auth",
      provider: "linkedin",
      nonce: "a".repeat(32),
      issuedAt: new Date().toISOString(),
    });
    await request(f.app)
      .post("/integrations/musa/authorize")
      .set("Origin", "https://bookmusa.com")
      .type("form")
      .send({ state })
      .expect(409);
  });
  it("rejects paths, bodies, credentials and operations outside the native contract", async () => {
    const f = await fixture();
    for (const path of [
      "https://attacker.example",
      "/v1/billing/provision",
      "/v1/connections/linkedin/start",
      "/v1/publish/strict?extra=1",
    ]) {
      await f.post({ operation: "request", path, method: "GET" }).expect(400);
    }
    await f
      .post({
        operation: "manual",
        provider: "instagram",
        credentials: { accessToken: "bad" },
      })
      .expect(400);
    await f
      .post({
        operation: "manual",
        provider: "bluesky",
        credentials: {
          identifier: "me",
          appPassword: "synthetic",
          service: "http://localhost",
        },
      })
      .expect(400);
    await f
      .post({ operation: "disconnect", connectionId: "not-owned" })
      .expect(404);
    expect(f.counts().calls).toBe(0);
  });
  it("preserves downstream status so an unavailable publish is never retried or relabelled success", async () => {
    const f = await fixture();
    const r = await f
      .post({
        operation: "request",
        path: "/v1/publish/strict/capabilities",
        method: "GET",
      })
      .expect(409);
    expect(r.body.error.code).toBe("strict_disabled");
    expect(f.counts().calls).toBe(1);
  });
  it("a browser JWT cannot bypass saved-review dispatch authorization", async () => {
    const f = await fixture();
    const b = {
      operation: "request",
      path: "/v1/publish/strict",
      method: "POST",
      requestKey: "strict-v1:one",
      body: { text: "unreviewed" },
    };
    await f.post(b).expect(403);
    await f.post({ ...b, dispatchToken: "a".repeat(43) }).expect(403);
    expect(f.counts().calls).toBe(0);
  });
  it("requires callback membership capability and fails closed on outage", async () => {
    const t = {
      musaTenantId: tenant,
      musaActorId: actor,
      musaAttemptToken: "a".repeat(43),
    } as any;
    const yes = vi.fn(async () => Response.json(true));
    expect(await musaManagedCallbackValidator("public", yes)(t)).toBe(true);
    expect(yes).toHaveBeenCalledTimes(1);
    expect(await musaManagedCallbackValidator(undefined, yes)(t)).toBe(false);
    expect(
      await musaManagedCallbackValidator("public", async () => {
        throw new Error("offline");
      })(t),
    ).toBe(false);
    expect(
      await musaManagedCallbackValidator("public", async () =>
        Response.json(false),
      )(t),
    ).toBe(false);
  });
});

it("actual app dispatch starts each managed OAuth network without another product login",async()=>{
 const f=await fixture();
 const secret="synthetic-managed-state-secret";
 const registry=createProviderRegistry({providers:["linkedin","discord"].map(id=>({
  descriptor:{id,name:id,kind:"native" as const,configured:true,capabilities:{platforms:["discord" as const],supportsPublishText:true,supportsMedia:false,supportsSchedule:false}},
  async listAccounts(){return [];},async publishPost(){throw new Error("Publishing forbidden in connection fixture");},
  async startOAuth(c:any){const state=encodeProviderOAuthState({apiKeyFingerprint:c.apiKeyFingerprint,nonce:"a".repeat(32),issuedAt:new Date().toISOString(),returnTo:c.returnTo},secret);return {state,authorizationUrl:`https://network.example/${id}?state=${state}`};},
  async handleOAuthCallback(){throw new Error("Provider callback forbidden in fixture");},
 }))});
 const app=createApp({apiKeys:[],adapter:createTestAdapter(),apiKeyStore:f.keys,connectionsStore:f.connections,oauthTransactionStore:f.transactions,providerRegistry:registry,
  dashboardUrl:"https://socialfanout.com",oauthStateSecret:secret,enableRateLimiting:true,musaManagedEnabled:true,musaPublicKey:"public",musaManagedStore:{get:async()=>f.scope,ensure:async()=>f.scope},mcpFetchImpl:f.transport,
  mcpTokenVerifier:{verifyAccessToken:async()=>{throw new Error("No second-product token required");}},
 });
 for(const provider of ["linkedin","discord"]){
  const r=await request(app).post("/integrations/musa/bridge").auth("musa-session",{type:"bearer"}).send({expectedTenantId:tenant,expectedActorId:actor,operation:"provider",provider,attemptToken:"a".repeat(43)}).expect(200);
  expect(r.body.authorizeUrl).toBe("https://socialfanout.com/integrations/musa/authorize");expect(r.body.state).toMatch(/^sfoauth_/);
 }
});

it("Musa completion URLs carry bounded outcomes and no raw provider error",()=>{
 const html=renderOAuthPopupPage({ok:false,returnTo:"/integrations/musa/return",message:"synthetic provider private detail"});
 expect(html).toContain('/integrations/musa/return?oauth_error=not_completed');
 expect(html).not.toContain('oauth_error=synthetic');
});

it("private inbox uses independent retained-session context and only the managed selected key",async()=>{
 const inbox=vi.fn(async()=>({ok:true,contract:"musa-inbox-v1",events:[],limit:50}));const f=await fixture(inbox);
 await f.post({operation:"inbox",inbox:{action:"list"}}).expect(200);
 expect(inbox).toHaveBeenCalledExactlyOnceWith(f.fp,{action:"list"},expect.any(Function));
 expect(f.transport).toHaveBeenCalledWith(expect.stringContaining("/rpc/musa_social_inbox_context"),expect.any(Object));
 await f.post({operation:"inbox",inbox:{action:"list"},path:"/v1/publish"}).expect(400);
 await f.post({operation:"inbox",expectedTenantId:other,inbox:{action:"list"}}).expect(403);
 f.setContext({tenantId:tenant,actorId:actor,name:"Legacy",binding:{mode:"oauth",subject:f.owner,keyId:f.key.id,clientId:"legacy"}});
 await f.post({operation:"inbox",inbox:{action:"list"}}).expect(400);
 expect(inbox).toHaveBeenCalledOnce();
});
it("complete managed bridge reuses native Instagram reply claims and sends once under concurrency",async()=>{
 const {createMemoryEngagementStore}=await import("../src/lib/engagement-store.js");
 const {INSTAGRAM_COMMENTS_OAUTH_SCOPES}=await import("../src/providers/instagram.js");
 const f=await fixture(),events=createMemoryEngagementStore();
 const c=await f.connections.create({apiKeyId:f.fp,provider:"instagram_comments",handle:"Synthetic theatre",credentials:{accessToken:"synthetic-token",commentsAccessToken:"synthetic-token",commentsExpiresAt:Date.now()+30*24*3600000,userId:"app-user",appScopedUserId:"app-user",instagramUserId:"ig-professional-1",scopes:[...INSTAGRAM_COMMENTS_OAUTH_SCOPES],commentsScopes:[...INSTAGRAM_COMMENTS_OAUTH_SCOPES],commentsGrantedViaOAuth:true,commentsGrantState:"active",useCase:"comments"}});
 const event=(await events.ingest({provider:"instagram_comments",platform:"instagram",eventType:"comment",externalId:"ig_comment_synthetic",parentExternalId:"media_synthetic",pageId:"ig-professional-1",connectionId:c.id,apiKeyFingerprint:f.fp,text:"When is the show?",raw:{}}))!;
 const provider=vi.fn(async()=>new Response(JSON.stringify({id:"reply_synthetic"}),{headers:{"content-type":"application/json"}}));
 const app=createApp({apiKeys:[],adapter:createTestAdapter(),apiKeyStore:f.keys,connectionsStore:f.connections,engagementStore:events,musaManagedEnabled:true,musaInboxEnabled:true,musaPublicKey:"public",musaManagedStore:{get:async()=>f.scope,ensure:async()=>f.scope},mcpFetchImpl:f.transport,mcpTokenVerifier:{verifyAccessToken:async()=>{throw Error("No external token");}},instagramCommentsOAuth:{fetchImpl:provider}});
 const post=(inbox:unknown)=>request(app).post("/integrations/musa/bridge").auth("musa-session",{type:"bearer"}).send({expectedTenantId:tenant,expectedActorId:actor,operation:"inbox",inbox});
 const reviewed=await post({action:"review",id:event.id,text:"Friday at 7."}).expect(200);expect(provider).not.toHaveBeenCalled();
 const body={action:"reply",id:event.id,text:reviewed.body.review.text,digest:reviewed.body.review.digest,expiresAt:reviewed.body.review.expiresAt,confirmed:true};
 const results=await Promise.all([post(body),post(body)]);expect(provider).toHaveBeenCalledOnce();expect(results.filter(r=>r.body?.receipt?.state==="confirmed")).toHaveLength(1);
 expect(JSON.stringify(results.map(r=>r.body))).not.toMatch(/synthetic-token|ig_comment_synthetic|reply_synthetic/);
 const check=await post({action:"get",id:event.id}).expect(200);expect(check.body.event).toMatchObject({status:"replied",repliedText:"Friday at 7.",canReply:false});
 await post(body).expect(409);expect(provider).toHaveBeenCalledOnce();
});
it("engagement connection starts use their own default-off managed boundary and fixed return",async()=>{
 const f=await fixture(),secret="synthetic-oauth-state-secret-for-engagement";
 const engagementProvider={descriptor:{id:"instagram_comments",name:"Instagram comments",kind:"native" as const,configured:true,capabilities:{platforms:["instagram" as const],supportsPublishText:false,supportsMedia:false,supportsSchedule:false}},async listAccounts(){return [];},async publishPost(){throw Error("No publishing");},async startOAuth(c:any){const state=encodeProviderOAuthState({apiKeyFingerprint:c.apiKeyFingerprint,nonce:"a".repeat(32),issuedAt:new Date().toISOString(),returnTo:c.returnTo},secret);return {state,authorizationUrl:`https://network.example/authorize?state=${state}`};},async handleOAuthCallback(){throw Error("No callback");}} satisfies OAuthProvider;
 const registry=createProviderRegistry({providers:[engagementProvider]});
 for(const enabled of [false,true]){
 const app=createApp({apiKeys:[],adapter:createTestAdapter(),apiKeyStore:f.keys,connectionsStore:f.connections,oauthTransactionStore:f.transactions,providerRegistry:registry,dashboardUrl:"https://socialfanout.com",oauthStateSecret:secret,musaManagedEnabled:true,musaInboxEnabled:enabled,musaPublicKey:"public",musaManagedStore:{get:async()=>f.scope,ensure:async()=>f.scope},mcpFetchImpl:f.transport,mcpTokenVerifier:{verifyAccessToken:async()=>{throw Error("No external OAuth");}}});
 const r=await request(app).post("/integrations/musa/bridge").auth("musa-session",{type:"bearer"}).send({expectedTenantId:tenant,expectedActorId:actor,operation:"inbox-provider",provider:"instagram_comments",attemptToken:"a".repeat(43)}).expect(enabled?200:400);
 if(enabled){expect(r.body.authorizeUrl).toBe("https://socialfanout.com/integrations/musa/authorize");expect(r.body.state).toMatch(/^sfoauth_/);expect(f.transport).toHaveBeenCalledWith(expect.stringContaining("/rpc/musa_social_inbox_context"),expect.any(Object));}
 }
});
