import express from "express";
import request from "supertest";
import { describe,it,expect,vi } from "vitest";
import { musaAccountInventory } from "../src/lib/musa-account-inventory.js";
import { createMusaAccountInventoryRouter } from "../src/routes/musa-account-inventory.js";
const clientId="11111111-1111-4111-8111-111111111111";
const grant={id:"grant",approvalAttemptId:"attempt",apiKeyId:"selected"};
function setup(){
 const keys={list:vi.fn(async(userId:string)=>{expect(userId).toBe("owner");return [{id:"selected"},{id:"other"},{id:"foreign"}];}),
  getOwnedRecord:vi.fn(async(userId:string,id:string)=>id==="foreign"?undefined:({id,userId,name:id,keyFingerprint:"fp-"+id}))};
 const connections={list:vi.fn(async(fp:string)=>[{id:fp,provider:fp==="fp-selected"?"linkedin":"tiktok",handle:"Brand",status:"active",apiKeyId:fp,brandMetadata:{private:"do not return"},credentials:{token:"never"}}])};
 const approvals={allowed:vi.fn(async()=>false),approve:vi.fn(async()=>true)};
 const app=express();app.use(express.json());app.use(createMusaAccountInventoryRouter({
  resolveBrowserUserId:async t=>t==="browser"?"owner":undefined,resolveClientTenant:async id=>id===clientId?"tenant":undefined,
  grants:{getActive:vi.fn(async()=>grant as never)},approvals,keys:keys as never,connections:connections as never,publicOrigin:"https://socialfanout.com"
 }));return{app,keys,connections,approvals};
}
describe("Musa all-workspace account labels",()=>{
 it("default discovery stays in selected key; explicit inventory projects safe owned metadata",async()=>{
  const {keys,connections}=setup();
  const one=await musaAccountInventory("owner","selected",keys as never,connections as never,false);expect(one).toHaveLength(1);
  const all=await musaAccountInventory("owner","selected",keys as never,connections as never,true);expect(all).toHaveLength(2);
  expect(all[1]).toMatchObject({provider:"tiktok",workspaceName:"other",selectedWorkspace:false});
  expect(JSON.stringify(all)).not.toMatch(/do not return|credentials|apiKeyId|keyFingerprint/);
 });
 it("requires normal browser session, registered client, explicit version, same grant attempt and origin",async()=>{
  const {app,approvals}=setup();
  await request(app).get(`/integrations/musa/accounts/details?client_id=${clientId}`).expect(401);
  await request(app).get(`/integrations/musa/accounts/details?client_id=${clientId}`).auth('expired-browser',{type:'bearer'}).expect(401);
  await request(app).get('/integrations/musa/accounts/details?client_id=22222222-2222-4222-8222-222222222222').auth('browser',{type:'bearer'}).expect(403);
  const body={clientId,grantId:grant.id,attemptId:grant.approvalAttemptId,scopeVersion:"accounts-v1"};
  for(const wrong of [{...body,scopeVersion:undefined},{...body,attemptId:"old"},{...body,grantId:"other"},{...body,unexpected:true}]){
   const r=await request(app).post('/integrations/musa/accounts/approve').auth('browser',{type:'bearer'}).set('origin','https://socialfanout.com').send(wrong);expect([400,409]).toContain(r.status);
  }
  await request(app).post('/integrations/musa/accounts/approve').auth('browser',{type:'bearer'}).set('origin','https://evil.test').send(body).expect(400);
  expect(approvals.approve).not.toHaveBeenCalled();
  await request(app).post('/integrations/musa/accounts/approve').auth('browser',{type:'bearer'}).set('origin','https://socialfanout.com').send(body).expect(200);
  expect(approvals.approve).toHaveBeenCalledExactlyOnceWith('owner',clientId,'grant','attempt');
 });
});
