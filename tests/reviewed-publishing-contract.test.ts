import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createStrictPublishRouter } from "../src/routes/strict-publish.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import type { Provider } from "../src/providers/types.js";
async function setup() {
 const runtimeStore=createMemoryRuntimeStore(); runtimeStore.strictPublishDurable=true;
 const apiKeyStore=createMemoryApiKeyStore();vi.spyOn(apiKeyStore,"checkPublishAttempt").mockResolvedValue({ok:true});vi.spyOn(apiKeyStore,"recordPublishSuccess").mockResolvedValue({ok:true});
 const connectionsStore=createMemoryConnectionsStore();
 const connection=await connectionsStore.create({apiKeyId:"fingerprint",provider:"pinterest",handle:"Synthetic",credentials:{accessToken:"must-not-leak"}});
 let board="123";
 const publish=vi.fn<Provider["publishPost"]>().mockResolvedValue({ok:true,provider:"pinterest",providerPostId:"native123",status:"published"});
 const provider:Provider={descriptor:{id:"pinterest",name:"Pinterest",kind:"native",configured:true,capabilities:{platforms:["pinterest"],supportsPublishText:true,supportsMedia:true,supportsSchedule:false,strictPublish:{version:"strict-v1",minMedia:1,maxMedia:1,receipt:"provider_reported"}}},listAccounts:async()=>[],publishPost:publish,publishStrictPost:publish,listStrictPublishTargets:async()=>[{platform:"pinterest",kind:"board",id:board,pageId:board,label:"Reviewed board"}]};
 const app=express();app.use(express.json());app.use((r,_s,next)=>{r.apiKeyRecordId="owner";r.apiKeyFingerprint=r.headers["x-other"]?"different":"fingerprint";next()});
 app.use(createStrictPublishRouter({runtimeStore,apiKeyStore,connectionsStore,strictPublishEnabled:true,providerRegistry:createProviderRegistry({providers:[provider]}),adapter:{listAccounts:async()=>[],publishPost:vi.fn()}}));
 const body={accountId:connection.id,connectionId:connection.id,connectionVersion:connection.updatedAt,platform:"pinterest",text:"Exact description",subject:"Exact title",mediaUrls:["https://art.example.com/exact.jpg"],pageId:"123",scheduledAt:null,reviewedTarget:{kind:"board",id:"123"}};
 return{app,connection,body,publish,connectionsStore,runtimeStore,changeBoard(){board="456"},send:(b:object=body,key="strict-v1:reviewed")=>request(app).post("/v1/publish/strict").set("Idempotency-Key",key).send(b)};
}
it("target inventory stays owned and safe; the canonical body binds Board, title, media and native target",async()=>{
 const h=await setup();
 const targets=await request(h.app).get(`/v1/publish/strict/connections/${h.connection.id}/targets`).expect(200);
 expect(targets.body.targets).toEqual([{platform:"pinterest",kind:"board",id:"123",pageId:"123",label:"Reviewed board"}]);expect(targets.text).not.toContain("must-not-leak");
 await request(h.app).get(`/v1/publish/strict/connections/${h.connection.id}/targets`).set("x-other","yes").expect(404);
 await h.send().expect(202);await h.send().expect(202);
 await h.send({...h.body,subject:"Changed"}).expect(409);
 await h.send({...h.body,pageId:"456",reviewedTarget:{kind:"board",id:"456"}}).expect(409);
 expect(h.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({subject:"Exact title",pageId:"123",reviewedTarget:{kind:"board",id:"123"}}),{accessToken:"must-not-leak"});
});
it("changed or missing targets cannot consume a new dispatch; unsupported overrides are not ignored",async()=>{
 const h=await setup();
 await h.send({...h.body,reviewedTarget:undefined}).expect(400);
 await h.send({...h.body,subject:undefined}).expect(400);
 await h.send({...h.body,subject:"x".repeat(101)}).expect(400);
 h.changeBoard();await h.send().expect(409);
 expect(h.publish).not.toHaveBeenCalled();
});

it("known expired credentials cannot consume an attempt or discover targets; reconnect requires fresh review",async()=>{
 const h=await setup();
 const claim=vi.spyOn(h.runtimeStore,"claimStrictPublish");
 await h.connectionsStore.updateCredentials!(h.connection.id,{expiresAt:0});
 const expired=(await h.connectionsStore.listManyWithCredentials!(["fingerprint"])).find(c=>c.id===h.connection.id);
 const discover=await request(h.app).get(`/v1/publish/strict/connections/${h.connection.id}/targets`).expect(409);
 expect(discover.body.error.code).toBe("strict_authorization_expired");
 await h.send({...h.body,connectionVersion:expired!.updatedAt}).expect(409);
 expect(h.publish).not.toHaveBeenCalled();expect(claim).not.toHaveBeenCalled();
 await h.connectionsStore.updateCredentials!(h.connection.id,{accessToken:"reconnected",expiresAt:Date.now()+3600000});
 const fresh=await request(h.app).get(`/v1/publish/strict/connections/${h.connection.id}/targets`).expect(200);
 const second=await request(h.app).get(`/v1/publish/strict/connections/${h.connection.id}/targets`).expect(200);
 expect(second.body.connectionVersion).toBe(fresh.body.connectionVersion);
 await h.send({...h.body,connectionVersion:expired!.updatedAt}).expect(409);
 await h.send({...h.body,connectionVersion:fresh.body.connectionVersion}).expect(202);
 expect(h.publish).toHaveBeenCalledOnce();expect(claim).toHaveBeenCalled();
});

async function setupX() {
 const { createMemoryXUsageStore } = await import("../src/lib/x-usage-store.js");
 const xUsageStore=createMemoryXUsageStore(),runtimeStore=createMemoryRuntimeStore();runtimeStore.strictPublishDurable=true;
 const apiKeyStore=createMemoryApiKeyStore();vi.spyOn(apiKeyStore,"checkPublishAttempt").mockResolvedValue({ok:true});vi.spyOn(apiKeyStore,"recordPublishSuccess").mockResolvedValue({ok:true});
 const connectionsStore=createMemoryConnectionsStore();const c=await connectionsStore.create({apiKeyId:"fp",provider:"twitter",handle:"Synthetic",credentials:{accessToken:"synthetic"}});
 const publish=vi.fn<Provider["publishPost"]>().mockResolvedValue({ok:true,provider:"twitter",providerPostId:"native123",status:"published"});
 const provider:Provider={descriptor:{id:"twitter",name:"X",kind:"native",configured:true,capabilities:{platforms:["twitter"],supportsPublishText:true,supportsMedia:true,supportsSchedule:false,strictPublish:{version:"strict-v1",minMedia:0,maxMedia:4,receipt:"provider_reported"}}},listAccounts:async()=>[],publishPost:publish,publishStrictPost:publish,listStrictPublishTargets:async()=>[{platform:"twitter",kind:"account",id:"123"}]};
 const app=express();app.use(express.json());app.use((r,_s,next)=>{r.apiKeyRecordId="owner";r.apiKeyFingerprint="fp";next()});
 app.use(createStrictPublishRouter({runtimeStore,apiKeyStore,connectionsStore,xUsageStore,strictPublishEnabled:true,providerRegistry:createProviderRegistry({providers:[provider]}),adapter:{listAccounts:async()=>[],publishPost:vi.fn()}}));
 const body={accountId:c.id,connectionId:c.id,connectionVersion:c.updatedAt,platform:"twitter",text:"Reviewed https://bookmusa.com/event/synthetic",mediaUrls:[],reviewedTarget:{kind:"account",id:"123"}};
 const send=(key="strict-v1:x")=>request(app).post("/v1/publish/strict").set("Idempotency-Key",key).send(body);
 const grant=(credits=2)=>xUsageStore.grantLinkPack({apiKeyId:"owner",checkoutSessionId:"synthetic-session",stripeEventId:"synthetic-event",credits});
 return{app,send,grant,publish,xUsageStore,runtimeStore};
}
it("strict X requires allowance before claim; concurrent same-key requests reserve and publish once",async()=>{
 const h=await setupX(),claim=vi.spyOn(h.runtimeStore,"claimStrictPublish"),reserve=vi.spyOn(h.xUsageStore,"reserve");
 await h.send().expect(402);expect(claim).not.toHaveBeenCalled();expect(h.publish).not.toHaveBeenCalled();
 await h.grant();await Promise.all([h.send().expect(202),h.send().expect(202),h.send().expect(202)]);
 expect(h.publish).toHaveBeenCalledOnce();expect(reserve).toHaveBeenCalledOnce();
 expect((await h.xUsageStore.snapshot("owner")).linkCreditsAvailable).toBe(1);
});
it("strict X holds reserved credit on unknown native outcome and cannot dispatch again",async()=>{
 const h=await setupX();await h.grant();h.publish.mockRejectedValue(new Error("lost native response"));
 const release=vi.spyOn(h.xUsageStore,"release"),reserve=vi.spyOn(h.xUsageStore,"reserve");
 await h.send().expect(202);await h.send().expect(202);
 expect(reserve).toHaveBeenCalledOnce();expect(release).not.toHaveBeenCalled();expect(h.publish).toHaveBeenCalledOnce();
 expect((await h.xUsageStore.snapshot("owner")).linkCreditsAvailable).toBe(1);
});
it("strict X reservation outage consumes no provider call; same-key recovery cannot resend",async()=>{
 const h=await setupX();await h.grant();vi.spyOn(h.xUsageStore,"reserve").mockRejectedValue(new Error("lost reservation response"));
 await h.send().expect(503);await h.send().expect(202);expect(h.publish).not.toHaveBeenCalled();
});

it("X finalize failure preserves publication truth and manual accounting without another reservation",async()=>{
 const h=await setupX();await h.grant();vi.spyOn(h.xUsageStore,"commit").mockRejectedValue(new Error("lost finalize response"));
 const reserve=vi.spyOn(h.xUsageStore,"reserve");
 const result=await h.send().expect(202);expect(result.body.receipt).toMatchObject({state:"published",usageAccounting:"manual_review"});
 await h.send().expect(202);expect(h.publish).toHaveBeenCalledOnce();expect(reserve).toHaveBeenCalledOnce();
});

it("one-credit overlapping same-key requests return the winning receipt rather than ask to purchase again",async()=>{
 const h=await setupX();await h.grant(1);
 const check=h.xUsageStore.check.bind(h.xUsageStore);let unblock!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(r=>unblock=r),ready=new Promise<void>(r=>entered=r);let checks=0;
 vi.spyOn(h.xUsageStore,"check").mockImplementation(async(owner,text)=>{if(++checks===1){entered();await gate;}return check(owner,text)});
 const held=h.send().then(r=>r);await ready;
 const winner=await h.send().expect(202);unblock();const recovered=await held;
 expect(recovered.status).toBe(202);expect(recovered.body.receipt.jobId).toBe(winner.body.receipt.jobId);
 expect(recovered.body.replay).toBe(true);expect(h.publish).toHaveBeenCalledOnce();
 expect((await h.xUsageStore.snapshot("owner")).linkCreditsAvailable).toBe(0);
});
