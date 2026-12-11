import express from "express";
import { internalRequest } from "../src/lib/internal-request.js";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPublishRouter } from "../src/routes/publish.js";
import { createStrictPublishRouter, canonicalStrictBody, strictHash } from "../src/routes/strict-publish.js";
import { parseStrictPublishAcceptance } from "../src/lib/strict-publish-acceptance.js";
import { parseStrictLinkedInWorkspaces, strictLinkedInRequest } from "../src/lib/strict-linkedin-release.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createSupabaseRuntimeStore } from "../src/lib/supabase-runtime-store.js";
import { runScheduledPublishTick } from "../src/lib/scheduled-publish.js";
import { createLinkedInProvider } from "../src/providers/linkedin.js";
import type { Provider } from "../src/providers/types.js";

const result = { ok: true, provider: "linkedin", providerPostId: "synthetic-post", status: "published" } as const;
async function harness() {
  const runtimeStore = createMemoryRuntimeStore();
  // Explicit test-only emulation; deployed memory store never advertises durability.
  runtimeStore.strictPublishDurable = true;
  const apiKeyStore = createMemoryApiKeyStore();
  vi.spyOn(apiKeyStore, "checkPublishAttempt").mockResolvedValue({ ok: true });
  const usage = vi.spyOn(apiKeyStore, "recordPublishSuccess").mockResolvedValue({ ok: true });
  const connectionsStore = createMemoryConnectionsStore();
  const connection = await connectionsStore.create({ apiKeyId: "fingerprint-a", provider: "linkedin", handle: "synthetic", credentials: {} });
  const publishPost = vi.fn<Provider["publishPost"]>().mockResolvedValue(result);
  const provider: Provider = { descriptor: { id: "linkedin", name: "Synthetic", kind: "native", configured: true,
    capabilities: { platforms: ["linkedin"], supportsPublishText: true, supportsMedia: true, supportsSchedule: false,
      strictPublish: { version: "strict-v1", minMedia: 0, maxMedia: 9, receipt: "provider_reported" } } }, publishPost, publishStrictPost: publishPost, async listAccounts() { return []; } };
  const options = { runtimeStore, apiKeyStore, connectionsStore, providerRegistry: createProviderRegistry({ providers: [provider] }),
    adapter: { publishPost: vi.fn().mockRejectedValue(new Error("Fallback forbidden")), async listAccounts() { return []; } }, strictPublishEnabled: true };
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.apiKeyRecordId = req.headers["x-owner"] === "b" ? "owner-b" : "owner-a"; req.apiKeyFingerprint = req.headers["x-owner"] === "b" ? "fingerprint-b" : "fingerprint-a"; next(); });
  app.use(createPublishRouter(options));
  const body = { connectionVersion: connection.updatedAt, accountId: connection.id, connectionId: connection.id, platform: "linkedin", text: "Synthetic public draft", mediaUrls: [] };
  return { app, body, runtimeStore, connectionsStore, options, publishPost, usage, provider,
    send: (payload: object = body, key = "strict-v1:request-1") => request(app).post("/v1/publish/strict").set("Idempotency-Key", key).send(payload),
    lookup: (key = "strict-v1:request-1") => request(app).get("/v1/publish/strict/requests/by-key").set("Idempotency-Key", key) };
}
afterEach(() => vi.restoreAllMocks());
describe("normal LinkedIn release for verified Musa workspaces", () => {
  const tenant = "10000000-0000-4000-8000-000000000001", otherTenant = "10000000-0000-4000-8000-000000000002";
  async function released() {
    const h = await harness(), releases = [{ tenantId: tenant, apiKeyRecordId: "owner-a" }];
    const body = { ...h.body, scheduledAt: null, reviewedTarget: { kind: "member" as const, id: "urn:li:person:synthetic" } };
    h.provider.resolveStrictPublishTarget = () => ({ platform: "linkedin", ...body.reviewedTarget });
    const threads: Provider = { ...h.provider, descriptor: { ...h.provider.descriptor, id: "threads",
      capabilities: { ...h.provider.descriptor.capabilities, platforms: ["threads"] } } };
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.apiKeyRecordId = req.headers["x-owner"] === "b" ? "owner-b" : "owner-a"; req.apiKeyFingerprint = req.headers["x-owner"] === "b" ? "fingerprint-b" : "fingerprint-a"; if (req.headers["x-no-grant"] !== "true") req.mcpInternalGrant = true; next(); });
    // Test-only bridge simulation: production stamps the already-verified tenant,
    // after its POST has consumed Musa's one-use saved-review dispatch proof.
    app.all("/musa-proxy", async (req, res) => {
      const response = await internalRequest(app, req.method === "GET" ? "/v1/publish/strict/capabilities" : "/v1/publish/strict", {
        method: req.method, headers: { "content-type": "application/json", "idempotency-key": req.header("idempotency-key") ?? "", "x-owner": req.header("x-owner") ?? "a", "x-no-grant": req.header("x-no-grant") ?? "false" }, body: req.body,
      }, req.header("x-test-tenant") ?? tenant);
      res.status(response.status).json(await response.json());
    });
    app.use(createStrictPublishRouter({ ...h.options, providerRegistry: createProviderRegistry({ providers: [h.provider, threads] }), strictPublishEnabled: false, strictPublishLinkedInWorkspaces: releases }));
    return { ...h, app, releases, body,
      send: (value: object = body, key = "strict-v1:normal-1") => request(app).post("/musa-proxy").set("Idempotency-Key", key).send(value) };
  }
  it("permits multiple new reviewed LinkedIn posts without a temporary request scope", async () => {
    const h = await released();
    const caps = (await request(h.app).get("/musa-proxy")).body;
    expect(caps.enabled).toBe(true); expect(caps.providers.find((p: any) => p.provider === "linkedin").supported).toBe(true);
    expect(caps.providers.find((p: any) => p.provider === "threads").supported).toBe(false);
    expect((await request(h.app).get("/musa-proxy").set("x-owner", "b")).body.enabled).toBe(false);
    await h.send().expect(202); await h.send().expect(202);
    await h.send({ ...h.body, text: "Another reviewed post" }, "strict-v1:normal-2").expect(202);
    expect(h.publishPost).toHaveBeenCalledTimes(2); expect(h.usage).toHaveBeenCalledTimes(2);
  });
  it("rejects direct/generic grants, forged headers, another tenant and missing internal grant", async () => {
    const h = await released();
    await request(h.app).post("/v1/publish/strict").set("Idempotency-Key", "strict-v1:direct")
      .set("x-musa-tenant-id", tenant).set("x-musa-internal", "true").send(h.body).expect(503);
    expect((await request(h.app).get("/v1/publish/strict/capabilities").set("x-musa-tenant-id", tenant)).body.enabled).toBe(false);
    await h.send().set("x-test-tenant", otherTenant).expect(503);
    await h.send().set("x-no-grant", "true").expect(503);
    expect(h.publishPost).not.toHaveBeenCalled(); expect(await h.runtimeStore.listJobs()).toHaveLength(0);
  });
  it("denies another owner, network, unreviewed target and scheduling before claim", async () => {
    const h = await released(); await h.send().set("x-owner", "b").expect(503);
    for (const change of [{ platform: "threads", reviewedTarget: { kind: "account", id: "123" } },
      { reviewedTarget: undefined }, { reviewedTarget: { kind: "page", id: "123" } }, { scheduledAt: "2030-01-01T00:00:00Z" }])
      await h.send({ ...h.body, ...change }).expect(r => expect([400, 503]).toContain(r.status));
    expect(await h.runtimeStore.listJobs()).toHaveLength(0); expect(h.publishPost).not.toHaveBeenCalled();
  });
  it("retains version, format, entitlement checks and lookup after removing release", async () => {
    const h = await released(); await h.send({ ...h.body, connectionVersion: "changed" }).expect(409);
    await h.send({ ...h.body, mediaUrls: Array(10).fill("https://example.invalid/image.jpg") }).expect(400);
    expect(h.publishPost).not.toHaveBeenCalled(); await h.send().expect(202); h.releases.splice(0);
    await h.send({ ...h.body, text: "must not send" }, "strict-v1:normal-3").expect(503);
    const receipt = await request(h.app).get("/v1/publish/strict/requests/by-key").set("Idempotency-Key", "strict-v1:normal-1").expect(200);
    expect(receipt.body.receipt.state).toBe("published"); expect(h.publishPost).toHaveBeenCalledTimes(1);
  });
  it("requires exact tenant/key pairs and actual LinkedIn provider identity", () => {
    const pair = { tenantId: tenant, apiKeyRecordId: "owner-a" };
    expect(parseStrictLinkedInWorkspaces(JSON.stringify([pair]))).toEqual([pair]);
    for (const value of [undefined, "null", "{}", "owner-a", '["*"]', JSON.stringify([pair, pair]), JSON.stringify([{...pair, extra:true}]), JSON.stringify([{...pair, tenantId:"*"}]), JSON.stringify([{...pair, apiKeyRecordId:"*"}]), JSON.stringify(Array(101).fill(pair))])
      expect(parseStrictLinkedInWorkspaces(value)).toEqual([]);
    const body = { platform: "linkedin", scheduledAt: null, reviewedTarget: { kind: "organization", id: "synthetic" } };
    expect(strictLinkedInRequest([pair], "owner-a", body, tenant, "linkedin-pages")).toBe(true);
    expect(strictLinkedInRequest([pair], "owner-a", body, otherTenant, "linkedin-pages")).toBe(false);
    expect(strictLinkedInRequest([pair], "owner-a", body, tenant, "bridge")).toBe(false);
    expect(strictLinkedInRequest([pair], "owner-a", { ...body, reviewedTarget:{kind:{toString:"member"}} }, tenant, "linkedin")).toBe(false);
  });
});
describe("bounded personal LinkedIn release", () => {
  async function scoped() {
    const h = await harness(), key = "strict-v1:one-reviewed-request";
    const body = {...h.body, scheduledAt:null, reviewedTarget:{kind:"member" as const,id:"urn:li:person:synthetic"}};
    h.provider.resolveStrictPublishTarget = () => ({...body.reviewedTarget, platform:"linkedin"});
    const policy = {apiKeyRecordId:"owner-a", requestKeyHash:strictHash(key), bodyHash:strictHash(canonicalStrictBody(body)), expiresAt:Date.now()+60_000};
    const app=express(); app.use(express.json());
    app.use((req,_res,next)=>{req.apiKeyRecordId=req.headers["x-owner"]==="b"?"owner-b":"owner-a";req.apiKeyFingerprint=req.headers["x-owner"]==="b"?"fingerprint-b":"fingerprint-a";next();});
    app.use(createStrictPublishRouter({...h.options,strictPublishEnabled:false,strictPublishAcceptance:policy}));
    return {...h, app, key, body, policy,
      send:(value:object=body,k=key)=>request(app).post("/v1/publish/strict").set("Idempotency-Key",k).send(value)};
  }
  it("allows only the pinned owner/key/body, retains one dispatch and read-only recovery after expiry",async()=>{
    const h=await scoped();
    expect((await request(h.app).get("/v1/publish/strict/capabilities")).body.enabled).toBe(true);
    expect((await request(h.app).get("/v1/publish/strict/capabilities").set("x-owner","b")).body.enabled).toBe(false);
    await h.send({...h.body,text:"changed"}).expect(503);
    await h.send({...h.body,connectionVersion:"different"}).expect(503);
    await h.send({...h.body,accountId:"another",connectionId:"another"}).expect(503);
    await h.send({...h.body,reviewedTarget:{kind:"member",id:"urn:li:person:another"}}).expect(503);
    await h.send({...h.body,mediaUrls:["https://example.invalid/artwork.jpg"]}).expect(503);
    await h.send(h.body,"strict-v1:another-key").expect(503);
    await h.send().set("x-owner","b").expect(503);
    expect(h.publishPost).not.toHaveBeenCalled();
    await Promise.all([h.send().expect(202),h.send().expect(202)]);
    expect(h.publishPost).toHaveBeenCalledTimes(1);
    h.policy.expiresAt=Date.now()-1;
    await h.send().expect(503);
    const receipt=await request(h.app).get("/v1/publish/strict/requests/by-key").set("Idempotency-Key",h.key).expect(200);
    expect(receipt.body.receipt.state).toBe("published");
    expect(h.publishPost).toHaveBeenCalledTimes(1);
  });
  it("does not advertise or claim an expired scope",async()=>{
    const h=await scoped();h.policy.expiresAt=Date.now()-1;
    expect((await request(h.app).get("/v1/publish/strict/capabilities")).body.enabled).toBe(false);
    await h.send().expect(503);expect(await h.runtimeStore.listJobs()).toHaveLength(0);
  });
  it("rechecks expiry after awaited preflight and before provider dispatch",async()=>{
    const beforeClaim=await scoped();
    vi.mocked(beforeClaim.options.apiKeyStore.checkPublishAttempt).mockImplementation(async()=>{beforeClaim.policy.expiresAt=Date.now()-1;return {ok:true};});
    await beforeClaim.send().expect(503);expect(await beforeClaim.runtimeStore.listJobs()).toHaveLength(0);
    expect(beforeClaim.publishPost).not.toHaveBeenCalled();
    const afterClaim=await scoped(),claim=afterClaim.runtimeStore.claimStrictPublish!;
    afterClaim.runtimeStore.claimStrictPublish=async(...args)=>{const r=await claim(...args);afterClaim.policy.expiresAt=Date.now()-1;return r;};
    await afterClaim.send().expect(202);expect(afterClaim.publishPost).not.toHaveBeenCalled();
    await afterClaim.send().expect(503);
    await request(afterClaim.app).get("/v1/publish/strict/requests/by-key").set("Idempotency-Key",afterClaim.key).expect(200);
  });
  it("requires an exact short-lived configuration",()=>{
    const now=Date.now(), p={apiKeyRecordId:"owner-a",requestKeyHash:"a".repeat(64),bodyHash:"b".repeat(64),expiresAt:new Date(now+60_000).toISOString()};
    expect(parseStrictPublishAcceptance(JSON.stringify(p),now)).toBeDefined();
    for(const raw of [undefined,"{}","null","[]","invalid",JSON.stringify({...p,extra:true}),JSON.stringify({...p,apiKeyRecordId:"*"}),JSON.stringify({...p,bodyHash:"invalid"}),JSON.stringify({...p,expiresAt:new Date(now-1).toISOString()}),JSON.stringify({...p,expiresAt:new Date(now+3_600_001).toISOString()})])expect(parseStrictPublishAcceptance(raw,now)).toBeUndefined();
  });
});
describe("strict-v1 offline contract", () => {
  it("atomically permits one dispatch for concurrent identical requests and recovers lost initial receipt by key", async () => {
    const h = await harness(); let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; }); const started = new Promise<void>((r) => { entered = r; });
    h.publishPost.mockImplementation(async () => { entered(); await gate; return result; });
    const first = h.send().then((r) => r); await started;
    const pending = await h.lookup().expect(200); expect(pending.body.receipt.state).toBe("unknown");
    const replays = await Promise.all(Array.from({ length: 12 }, () => h.send().expect(202)));
    expect(replays.every((r) => r.body.replay === true && r.body.receipt.state === "unknown")).toBe(true);
    release(); const initial = await first;
    const lookup = await h.lookup().expect(200);
    expect(lookup.body.receipt).toMatchObject({ jobId: initial.body.receipt.jobId, state: "published", confirmationSource: "provider_reported", automaticRetryAllowed: false });
    expect(h.publishPost).toHaveBeenCalledTimes(1); expect(h.usage).toHaveBeenCalledTimes(1);
    expect(await h.runtimeStore.listJobs()).toHaveLength(1);
  });
  it("never retries a provider write followed by timeout, even across router restarts", async () => {
    const h = await harness(); h.publishPost.mockRejectedValue(new Error("timeout after upstream commit SECRET"));
    const first = await h.send().expect(202); expect(first.body.receipt.state).toBe("manual_review");
    await h.send().expect(202); const lookup = await h.lookup().expect(200);
    expect(lookup.text).not.toContain("SECRET"); expect(h.publishPost).toHaveBeenCalledTimes(1); expect(h.usage).not.toHaveBeenCalled();
    const app = express(); app.use(express.json()); app.use((req,_res,next) => { req.apiKeyRecordId="owner-a"; req.apiKeyFingerprint="fingerprint-a"; next(); });
    app.use(createStrictPublishRouter(h.options));
    await request(app).post("/v1/publish/strict").set("Idempotency-Key","strict-v1:request-1").send(h.body).expect(202);
    expect(h.publishPost).toHaveBeenCalledTimes(1);
  });
  it("fails closed on initial read and claim errors, including claim commit followed by lost DB response", async () => {
    const h = await harness(); const get = h.runtimeStore.getStrictPublish!;
    h.runtimeStore.getStrictPublish = async () => { throw new Error("storage down"); };
    await h.send().expect(503); expect(h.publishPost).not.toHaveBeenCalled();
    h.runtimeStore.getStrictPublish = get; const claim = h.runtimeStore.claimStrictPublish!;
    h.runtimeStore.claimStrictPublish = async (...args) => { await claim(...args); throw new Error("lost commit response"); };
    await h.send().expect(503); await h.send().expect(202);
    expect((await h.lookup()).body.receipt.state).toBe("unknown"); expect(h.publishPost).not.toHaveBeenCalled();
  });
  it("does not redispatch when receipt persistence fails after provider success", async () => {
    const h = await harness(); h.runtimeStore.finishStrictPublish = async () => { throw new Error("DB unavailable"); };
    const failed = await h.send().expect(503); expect(failed.body.receipt.state).toBe("unknown");
    await h.send().expect(202); expect(h.publishPost).toHaveBeenCalledTimes(1);
    expect((await h.lookup()).body.receipt.state).toBe("unknown");
  });
  it("recovers a committed receipt when finalization response is lost and never repeats accounting", async () => {
    const h = await harness(); const finish=h.runtimeStore.finishStrictPublish!;
    h.runtimeStore.finishStrictPublish=async (...args) => { await finish(...args); throw new Error("response lost"); };
    await h.send().expect(503);
    expect((await h.lookup()).body.receipt).toMatchObject({state:"published",usageAccounting:"manual_review"});
    await h.send().expect(202); expect(h.publishPost).toHaveBeenCalledTimes(1); expect(h.usage).not.toHaveBeenCalled();
  });
  it("rejects payload rebinding and preserves array order while canonicalizing object key order", async () => {
    const h = await harness(); await h.send().expect(202);
    await h.send({ ...h.body, text: "Changed" }).expect(409);
    await h.send({ ...h.body, mediaUrls: ["https://example.invalid/new.jpg"] }).expect(409);
    const reversed = Object.fromEntries(Object.entries(h.body).reverse()); await h.send(reversed).expect(202);
    await h.send({ ...h.body, scheduledAt: null }).expect(409); // null vs omitted is a distinct v1 body.
    expect(h.publishPost).toHaveBeenCalledTimes(1);
  });
  it("isolates ownership and prevents cross-tenant connection targeting", async () => {
    const h = await harness(); await h.send().expect(202);
    await h.lookup().set("x-owner", "b").expect(404);
    await h.send().set("x-owner", "b").expect(404);
    const c = await h.connectionsStore.create({ apiKeyId: "fingerprint-b", provider: "linkedin", handle: "b", credentials: {} });
    await h.send({ ...h.body, accountId:c.id, connectionId:c.id, connectionVersion:c.updatedAt }).set("x-owner","b").expect(202);
    expect(h.publishPost).toHaveBeenCalledTimes(2);
  });
  it("retains a no-dispatch tombstone after privacy deletion and cannot enter replay or scheduler", async () => {
    const h = await harness(); h.publishPost.mockRejectedValue(new Error("timeout"));
    const initial = await h.send().expect(202); const jobId = initial.body.receipt.jobId;
    await request(h.app).post(`/v1/publish/replay/${jobId}`).expect(409);
    await expect(h.runtimeStore.markPublishScheduled!(jobId)).rejects.toThrow("Strict jobs");
    await h.runtimeStore.markPublishFailed(jobId, new Error("synthetic operator mistake"));
    await request(h.app).post(`/v1/publish/replay/${jobId}`).expect(409);
    const job = (await h.runtimeStore.getJob!(jobId))!;
    h.runtimeStore.listDueScheduled = async () => [{ ...job, status: "scheduled" }];
    await runScheduledPublishTick(h.options); expect(h.publishPost).toHaveBeenCalledTimes(1);
    await h.runtimeStore.deleteByAccountIds!([h.body.connectionId]);
    expect((await h.lookup()).body.receipt).toMatchObject({ state:"manual_review", receiptDeleted:true });
    await h.send().expect(202); expect(h.publishPost).toHaveBeenCalledTimes(1);
  });
  it("rejects unsupported modes, mismatched provider/platform and unconfigured capability without dispatch", async () => {
    const h = await harness();
    for (const extra of [{ targets: [] }, { dryRun:true }, { scheduledAt:"2030-01-01" }, { provider:"linkedin" }, { pageId:"unbound" }]) await h.send({ ...h.body, ...extra }).expect(400);
    await h.send({ ...h.body, platform:"pinterest" }).expect(422);
    h.provider.descriptor.capabilities.strictPublish = undefined;
    await h.send().expect(422); expect(h.publishPost).not.toHaveBeenCalled();
  });
  it("fences strict keys from legacy immediate and partial fanout fallback, even when disabled", async () => {
    const h = await harness();
    const videoLookup=vi.spyOn(h.runtimeStore,"lookupFacebookVideoCommand");
    await request(h.app).post("/v1/publish").set("Idempotency-Key","strict-v1:request-1").send(h.body).expect(409);
    await request(h.app).post("/v1/publish").set("Idempotency-Key","strict-v1:request-1").send({ text:"Synthetic",mediaUrls:[],targets:[{platform:"linkedin",connectionId:h.body.connectionId}] }).expect(409);
    await request(h.app).post("/v1/publish/replay/synthetic-legacy-job").set("Idempotency-Key","strict-v1:request-1").expect(409);
    expect(h.publishPost).not.toHaveBeenCalled(); expect(h.options.adapter.publishPost).not.toHaveBeenCalled();
    expect(videoLookup).not.toHaveBeenCalled();
  });
  it("fails closed without durable store or entitlement approval and remains default-off", async () => {
    const h = await harness(); h.runtimeStore.strictPublishDurable = false; await h.send().expect(503);
    h.runtimeStore.strictPublishDurable = true;
    vi.mocked(h.options.apiKeyStore.checkPublishAttempt).mockResolvedValue({ ok:false,status:402,code:"plan_limit_exceeded",message:"Synthetic quota",entitlements:{ plan:"free",monthlyPublishLimit:0,platformTypeLimit:0,engagement:false } });
    expect((await h.send().expect(402)).body.upgrade_url).toBe("https://socialfanout.com/signup?plan=builder&ref=g1-402");
    expect(await h.runtimeStore.listJobs()).toHaveLength(0);
    expect(h.publishPost).not.toHaveBeenCalled();
    const app = express(); app.use(express.json()); app.use((req,_res,next) => { req.apiKeyRecordId="owner-a"; req.apiKeyFingerprint="fingerprint-a"; next(); });
    app.use(createStrictPublishRouter({ ...h.options, strictPublishEnabled:undefined }));
    await request(app).post("/v1/publish/strict").set("Idempotency-Key","strict-v1:request-1").send(h.body).expect(503);
  });
  it("does not call queued acceptance published and sanitizes unexpected provider receipts", async () => {
    const h = await harness(); h.publishPost.mockResolvedValue({ ...result, status:"queued" });
    expect((await h.send()).body.receipt).toMatchObject({ state:"accepted", publicationConfirmed:false });
    h.publishPost.mockResolvedValue({ ...result, providerPostId:"" });
    expect((await h.send(h.body,"strict-v1:request-2")).body.receipt.state).toBe("manual_review");
  });
  it("preserves publication and a durable manual review marker on accounting failure", async () => {
    const h = await harness(); h.usage.mockRejectedValue(new Error("accounting response lost"));
    expect((await h.send()).body.receipt).toMatchObject({ state:"published",usageAccounting:"manual_review" });
    await h.send().expect(202);
    expect((await h.lookup()).body.receipt).toMatchObject({ state:"published",usageAccounting:"manual_review" });
    expect(h.usage).toHaveBeenCalledTimes(1); expect(h.publishPost).toHaveBeenCalledTimes(1);
  });
  it("durable client propagates read/write failures and never falls back to cache", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const store = createSupabaseRuntimeStore({ url:"https://database.invalid", serviceRoleKey:"unused", fetchImpl });
    await expect(store.getStrictPublish!("owner","a".repeat(64))).rejects.toThrow();
    await expect(store.claimStrictPublish!("owner","a".repeat(64),"b".repeat(64),{ accountId:"c",connectionId:"c",text:"test",platform:"linkedin" }, { ownerFingerprint:"fp",updatedAt:"now",credentials:{} })).rejects.toThrow();
    await expect(store.finishStrictPublish!("job")).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});


describe("strict stored destination discovery", () => {
  async function discoveryHarness() {
    const h = await harness();
    const fetchImpl=vi.fn<typeof fetch>().mockRejectedValue(new Error("Provider HTTP forbidden"));
    const provider=createLinkedInProvider({clientId:"synthetic",clientSecret:"synthetic",redirectUri:"https://example.invalid",fetchImpl});
    h.options.providerRegistry=createProviderRegistry({providers:[provider]});
    return {...h, fetchImpl, native:provider, target:()=>request(h.app).get(`/v1/publish/strict/connections/${h.body.connectionId}/target`)};
  }
  it("returns the exact member/organization author, safe handle and opaque version without provider traffic", async () => {
    const h=await discoveryHarness();
    const version="2026-09-06T12:00:00.123456Z";
    const owned=(await h.connectionsStore.listManyWithCredentials!(["fingerprint-a"]))[0];
    const read=vi.spyOn(h.connectionsStore,"listManyWithCredentials").mockResolvedValue([{...owned,updatedAt:version,credentials:{memberId:"member-original",organizationUrn:"urn:li:organization:123",accessToken:"PRIVATE_TOKEN",user:{email:"private@example.invalid",sub:"fallback"}}}]);
    const projection=await h.target().expect(200);
    expect(projection.body).toEqual({ok:true,contract:"strict-v1",connectionId:h.body.connectionId,connectionVersion:version,provider:"linkedin",platform:"linkedin",target:{kind:"organization",id:"urn:li:organization:123",label:"synthetic"}});
    expect(projection.text).not.toMatch(/PRIVATE_TOKEN|private@example|accessToken|email/);
    expect(projection.headers["cache-control"]).toBe("no-store");
    read.mockResolvedValue([{...owned,updatedAt:version,credentials:{memberId:"member-original",accessToken:"PRIVATE_TOKEN"}}]);
    expect((await h.target()).body.target).toEqual({kind:"member",id:"urn:li:person:member-original",label:"synthetic"});
    expect(h.fetchImpl).not.toHaveBeenCalled(); expect(h.publishPost).not.toHaveBeenCalled();
  });
  it("fails closed for missing, foreign, revoked, unsupported or unresolved destinations", async () => {
    const h=await discoveryHarness();
    await h.target().expect(422); // No native author in the stored credentials.
    await h.connectionsStore.updateCredentials!(h.body.connectionId,{organizationUrn:"private@example.invalid",memberId:"valid-member"});
    const invalid=await h.target().expect(422); expect(invalid.text).not.toContain("private@example.invalid");
    await h.target().set("x-owner","b").expect(404);
    await request(h.app).get("/v1/publish/strict/connections/missing/target").expect(404);
    h.native.resolveStrictPublishTarget=undefined;
    await h.target().expect(422);
    await h.connectionsStore.delete(h.body.connectionId,"fingerprint-a");
    await h.target().expect(404);
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
  it("requires one owner-filtered snapshot and never performs ownerless credential reads", async () => {
    const h=await discoveryHarness();
    const owned=(await h.connectionsStore.listManyWithCredentials!(["fingerprint-a"]))[0];
    const list=vi.spyOn(h.connectionsStore,"list");
    const credentials=vi.spyOn(h.connectionsStore,"getCredentials");
    const read=vi.spyOn(h.connectionsStore,"listManyWithCredentials").mockResolvedValue([{...owned,apiKeyId:"another-owner",credentials:{memberId:"private-new-owner"}}]);
    const foreign=await h.target().expect(404); expect(foreign.text).not.toContain("private-new-owner");
    expect(read).toHaveBeenCalledWith(["fingerprint-a"]); expect(read).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled(); expect(credentials).not.toHaveBeenCalled();
    h.connectionsStore.listManyWithCredentials=undefined;
    await h.target().expect(503);
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
  it("supports discovery while publishing is disabled and reports store failure without fabricated absence", async () => {
    const h=await discoveryHarness(); h.options.strictPublishEnabled=false;
    await h.connectionsStore.updateCredentials!(h.body.connectionId,{memberId:"synthetic"});
    await h.target().expect(200);
    vi.spyOn(h.connectionsStore,"listManyWithCredentials").mockRejectedValue(new Error("PRIVATE_STORAGE_ERROR"));
    const failed=await h.target().expect(503); expect(failed.text).not.toContain("PRIVATE_STORAGE_ERROR");
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("strict reviewed link provider boundary",()=>{it("rejects a destination link for LinkedIn without claim or send",async()=>{const h=await harness();const response=await h.send({...h.body,link:"https://example.com/destination"}).expect(400);expect(response.body.error.code).toBe("strict_link_unsupported");expect(await h.runtimeStore.listJobs()).toHaveLength(0);expect(h.publishPost).not.toHaveBeenCalled();});});
