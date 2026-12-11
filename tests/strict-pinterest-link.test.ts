import express from 'express';
import request from 'supertest';
import {describe,it,expect,vi} from 'vitest';
import {createPublishRouter} from '../src/routes/publish.js';
import {createMemoryRuntimeStore} from '../src/lib/runtime-store.js';
import {createMemoryApiKeyStore} from '../src/lib/api-key-store.js';
import {createMemoryConnectionsStore} from '../src/lib/connections-store.js';
import {createProviderRegistry} from '../src/providers/registry.js';
import {createPinterestProvider} from '../src/providers/pinterest.js';

async function fixture(lost=false) {
 const runtimeStore=createMemoryRuntimeStore();runtimeStore.strictPublishDurable=true; // reference fixture only
 const apiKeyStore=createMemoryApiKeyStore();vi.spyOn(apiKeyStore,'checkPublishAttempt').mockResolvedValue({ok:true});vi.spyOn(apiKeyStore,'recordPublishSuccess').mockResolvedValue({ok:true});
 const connectionsStore=createMemoryConnectionsStore();
 const connection=await connectionsStore.create({apiKeyId:'fingerprint-a',provider:'pinterest',handle:'synthetic',credentials:{accessToken:'synthetic-token'}});
 const sent:Record<string,unknown>[]=[];
 const fetchImpl:typeof fetch=async(input,init)=>{
  const url=String(input);
  if(url.startsWith('https://api.pinterest.com/v5/boards')&&(!init?.method||init.method==='GET'))return Response.json({items:[{id:'123',name:'Synthetic board',privacy:'PUBLIC'}]});
  if(url==='https://api.pinterest.com/v5/pins'&&init?.method==='POST'){sent.push(JSON.parse(String(init.body)));if(lost)throw Error('synthetic response loss');return Response.json({id:'456'});}
  throw Error('Unexpected native request');
 };
 const provider=createPinterestProvider({appId:'synthetic',appSecret:'synthetic',redirectUri:'https://example.invalid/callback',apiBaseUrl:'https://api.pinterest.com',fetchImpl});
 const fallback=vi.fn().mockRejectedValue(Error('Fallback forbidden'));
 const options={runtimeStore,apiKeyStore,connectionsStore,providerRegistry:createProviderRegistry({providers:[provider]}),adapter:{publishPost:fallback,async listAccounts(){return[];}},strictPublishEnabled:true};
 const app=express();app.use(express.json());app.use((req,_res,next)=>{req.apiKeyRecordId='owner-a';req.apiKeyFingerprint='fingerprint-a';next();});app.use(createPublishRouter(options));
 const body={accountId:connection.id,connectionId:connection.id,connectionVersion:connection.updatedAt,platform:'pinterest',text:'Reviewed description',subject:'Reviewed title',pageId:'123',reviewedTarget:{kind:'board',id:'123'},mediaUrls:['https://example.invalid/image.jpg'],link:'https://example.com/landing?campaign=reviewed'};
 return {body,sent,runtimeStore,fallback,send:(payload:object=body)=>request(app).post('/v1/publish/strict').set('Idempotency-Key','strict-v1:pinterest-link').send(payload)};
}
describe('strict Pinterest reviewed link',()=>{
 it('binds and sends the destination once through the actual captured Pinterest provider',async()=>{
  const h=await fixture();await h.send().expect(202);
  expect(h.sent).toEqual([{board_id:'123',title:'Reviewed title',description:'Reviewed description',link:h.body.link,media_source:{source_type:'image_url',url:h.body.mediaUrls[0]}}]);
  await h.send().expect(202);await h.send({...h.body,link:'https://example.com/changed'}).expect(409);expect(h.sent).toHaveLength(1);expect(h.fallback).not.toHaveBeenCalled();
  const jobs=await h.runtimeStore.listJobs();expect(jobs).toHaveLength(1);expect(jobs[0].originalRequest).toBeUndefined();
 });
 it.each(['','javascript:alert(1)','/relative',null,7,'https://example.com/'+ 'x'.repeat(2048)])('rejects invalid link before admission: %s',async(link)=>{
  const h=await fixture();await h.send({...h.body,link}).expect(400);expect(h.sent).toHaveLength(0);expect(await h.runtimeStore.listJobs()).toHaveLength(0);
 });
 it('accepts the existing trimmed HTTP boundary and binds raw reviewed bytes',async()=>{const h=await fixture();const link='http://example.com/'+ 'x'.repeat(2048-'http://example.com/'.length);await h.send({...h.body,link:' '+link+' '}).expect(202);expect(h.sent[0].link).toBe(link);await h.send({...h.body,link}).expect(409);expect(h.sent).toHaveLength(1);});
 it('preserves link omission compatibility',async()=>{const h=await fixture();const {link:_,...body}=h.body;await h.send(body).expect(202);expect(h.sent).toHaveLength(1);expect(h.sent[0]).not.toHaveProperty('link');});
 it('retains an uncertain attempt without resend or fallback',async()=>{const h=await fixture(true);const first=await h.send().expect(202);expect(first.body.receipt.state).toBe('manual_review');expect(first.body.receipt.automaticRetryAllowed).toBe(false);expect(first.body.receipt.publicationConfirmed).toBe(false);await h.send().expect(202);expect(h.sent).toHaveLength(1);expect(h.fallback).not.toHaveBeenCalled();});
});
