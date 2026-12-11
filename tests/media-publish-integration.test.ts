import express from 'express';
import type {ProviderRegistry} from '../src/providers/types.js';
import request from 'supertest';
import {it,expect,vi} from 'vitest';
import {createPublishRouter,parsePublishRequest} from '../src/routes/publish.js';
import {createMemoryRuntimeStore} from '../src/lib/runtime-store.js';
import {runScheduledPublishTick} from '../src/lib/scheduled-publish.js';
import {OwnedMediaPublishError,type MediaPublishingFeature} from '../src/lib/media-publishing-feature.js';
import type {PublishRequest,PublishResult} from '../src/adapters/types.js';
const id='00000000-0000-4000-8000-000000000001';
const body={accountId:'connection',platform:'linkedin',text:'test',mediaUrls:[],mediaAssetIds:[id],scheduledAt:null};
function fixture(enabled=true){
 const runtimeStore=createMemoryRuntimeStore();
 const publishPost=vi.fn(async(_r:PublishRequest):Promise<PublishResult>=>({ok:true,provider:'linkedin',providerPostId:'native',status:'published'}));
 const adapter={async listAccounts(){return [];},publishPost};
 const admissions=new Set<string>();
 const publishing:MediaPublishingFeature={admitRequest:vi.fn(async(owner,key)=>{const scope=owner+":"+key;if(admissions.has(scope))return false;admissions.add(scope);return true;}),validate:vi.fn(async()=>{}),pin:vi.fn(async()=>{}),publish:vi.fn(async(_o,_j,r,send)=>send({...r,mediaAssetIds:undefined,mediaUrls:['https://fixture.example/media?token=secret']},{accessToken:'synthetic-frozen'}))};
 const app=express();app.use(express.json());app.use((req,_res,next)=>{req.apiKeyRecordId='owner';req.apiKeyFingerprint='a'.repeat(64);next();});
 const providerRegistry={get:()=>({publishStrictPost:publishPost})} as unknown as ProviderRegistry;
 const connectionsStore={list:async()=>[{id:"connection",provider:"linkedin",platform:"linkedin",apiKeyId:"a".repeat(64),status:"active"}]} as any;
 app.use(createPublishRouter({runtimeStore,adapter,providerRegistry,connectionsStore,...(enabled?{mediaPublishing:publishing}:{})}));
 app.use((err:Error,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(500).json({ok:false,error:{message:err.message}}));
 return {app,runtimeStore,publishing,adapter,publishPost,providerRegistry};
}
it('disabled upload IDs fail closed and mixed URL/asset input is rejected',async()=>{
 const f=fixture(false);await request(f.app).post('/v1/publish').set('Idempotency-Key','test-owned-request').send(body).expect(503);expect(f.publishPost).not.toHaveBeenCalled();expect(await f.runtimeStore.listJobs()).toHaveLength(0);
 expect(parsePublishRequest({...body,mediaUrls:['https://example.com/a.jpg']}).ok).toBe(false);
});
it('pins before send and stores only asset IDs, not signed URLs',async()=>{
 const f=fixture();await request(f.app).post('/v1/publish').set('Idempotency-Key','test-owned-request').send(body).expect(202);expect(f.publishing.pin).toHaveBeenCalledOnce();expect(f.publishPost).toHaveBeenCalledOnce();
 const [job]=await f.runtimeStore.listJobs();expect(job.originalRequest?.mediaAssetIds).toEqual([id]);expect(job.originalRequest?.mediaUrls).toEqual([]);expect(JSON.stringify(job)).not.toContain('token=secret');expect(f.publishPost.mock.calls[0][0]).not.toHaveProperty('mediaAssetIds');
});
it('pin failure never sends; uncertain result is action-required and cannot replay',async()=>{
 const f=fixture();vi.mocked(f.publishing.pin).mockRejectedValueOnce(new OwnedMediaPublishError(false));await request(f.app).post('/v1/publish').set('Idempotency-Key','test-owned-request').send(body).expect(409);expect(f.publishPost).not.toHaveBeenCalled();
 const g=fixture();vi.mocked(g.publishing.publish).mockRejectedValueOnce(new OwnedMediaPublishError(true));const response=await request(g.app).post('/v1/publish').set('Idempotency-Key','test-owned-request').send(body).expect(202);expect(response.body.status).toBe('action_required');const [job]=await g.runtimeStore.listJobs();expect(job.status).toBe('action_required');expect(g.publishPost).not.toHaveBeenCalled();
});
it('scheduled media persists IDs and resolves only at due dispatch, never retries an ambiguous outcome',async()=>{
 const f=fixture();const scheduledAt=new Date(Date.now()+3600000).toISOString();await request(f.app).post('/v1/publish').set('Idempotency-Key','test-owned-request').send({...body,scheduledAt}).expect(202);expect(f.publishing.pin).toHaveBeenCalledOnce();expect(f.publishing.publish).not.toHaveBeenCalled();
 vi.mocked(f.publishing.publish).mockRejectedValueOnce(new OwnedMediaPublishError(true));const options={runtimeStore:f.runtimeStore,adapter:f.adapter,mediaPublishing:f.publishing,providerRegistry:f.providerRegistry};
 vi.useFakeTimers();vi.setSystemTime(new Date(Date.now()+7200000));try{await runScheduledPublishTick(options);await runScheduledPublishTick(options);}finally{vi.useRealTimers();}expect(f.publishing.publish).toHaveBeenCalledOnce();expect(f.publishPost).not.toHaveBeenCalled();const[job]=await f.runtimeStore.listJobs();expect(job.status).toBe('action_required');expect(job.originalRequest?.mediaUrls).toEqual([]);
});
it('unknown outcome never overwrites a terminal receipt',async()=>{
 const f=fixture();await request(f.app).post('/v1/publish').set('Idempotency-Key','test-owned-request').send(body).expect(202);const[job]=await f.runtimeStore.listJobs();await f.runtimeStore.markPublishOutcomeUnknown?.(job.id);expect((await f.runtimeStore.getJob?.(job.id))?.status).toBe('published');
});
it('same owned request key cannot create a second job concurrently or after unknown outcome',async()=>{
 const f=fixture();let finish!:()=>void;let entered!:()=>void;const started=new Promise<void>(r=>entered=r);const release=new Promise<void>(r=>finish=r);
 vi.mocked(f.publishing.publish).mockImplementationOnce(async()=>{entered();await release;throw new OwnedMediaPublishError(true);});
 const first=request(f.app).post('/v1/publish').set('Idempotency-Key','stable').send(body).then(r=>r);await started;
 await request(f.app).post('/v1/publish').set('Idempotency-Key','stable').send(body).expect(409);finish();expect((await first).body.status).toBe('action_required');
 await request(f.app).post('/v1/publish').set('Idempotency-Key','stable').send(body).expect(409);await request(f.app).post('/v1/publish').set('Idempotency-Key','stable').send({...body,text:'changed'}).expect(409);
 expect(await f.runtimeStore.listJobs()).toHaveLength(1);expect(f.publishing.publish).toHaveBeenCalledOnce();
});
it('owned requests require a stable request key and uncertain admission creates no job',async()=>{
 const f=fixture();await request(f.app).post('/v1/publish').send(body).expect(400);vi.mocked(f.publishing.admitRequest).mockRejectedValueOnce(Error('lost admission response'));await request(f.app).post('/v1/publish').set('Idempotency-Key','stable').send(body).expect(503);expect(await f.runtimeStore.listJobs()).toHaveLength(0);expect(f.publishPost).not.toHaveBeenCalled();
});
it('owned route dispatch uses the frozen provider method, never the mutable legacy adapter',async()=>{
 const f=fixture();const mutable=vi.fn(async()=>{throw Error('mutable credentials must not be resolved');});f.adapter.publishPost=mutable;
 await request(f.app).post('/v1/publish').set('Idempotency-Key','frozen').send(body).expect(202);expect(mutable).not.toHaveBeenCalled();expect((f.publishPost.mock.calls as unknown[][])[0][1]).toEqual({accessToken:'synthetic-frozen'});
});
it('OFF holds owned schedules without consuming bounded URL slots and permits later resume',async()=>{
 const f=fixture();const scheduledAt=new Date(Date.now()+3600000).toISOString();
 await request(f.app).post('/v1/publish').set('Idempotency-Key','held').send({...body,scheduledAt}).expect(202);
 await request(f.app).post('/v1/publish').send({...body,mediaAssetIds:undefined,mediaUrls:['https://example.com/image.jpg'],scheduledAt}).expect(202);
 const held=(await f.runtimeStore.listJobs()).find(j=>j.originalRequest?.mediaAssetIds?.length)!;const heldBefore=structuredClone(held);const claim=vi.spyOn(f.runtimeStore,'claimScheduledPublish');
 vi.useFakeTimers();vi.setSystemTime(new Date(Date.now()+7200000));
 try {
  await runScheduledPublishTick({runtimeStore:f.runtimeStore,adapter:f.adapter,batchSize:1});
  expect(claim).toHaveBeenCalledOnce();expect(claim.mock.calls[0][0]).not.toBe(held.id);
  expect(await f.runtimeStore.getJob?.(held.id)).toEqual(heldBefore);expect(f.publishing.pin).toHaveBeenCalledOnce();expect(f.publishing.publish).not.toHaveBeenCalled();
  await runScheduledPublishTick({runtimeStore:f.runtimeStore,adapter:f.adapter,providerRegistry:f.providerRegistry,mediaPublishing:f.publishing,batchSize:1});
  expect((await f.runtimeStore.getJob?.(held.id))?.status).toBe('published');expect(f.publishing.publish).toHaveBeenCalledOnce();
 } finally {vi.useRealTimers();}
});
it('feature disappearing during candidate selection leaves owned job wholly unclaimed',async()=>{
 const f=fixture();await request(f.app).post('/v1/publish').set('Idempotency-Key','race-hold').send({...body,scheduledAt:new Date(Date.now()+3600000).toISOString()}).expect(202);
 const [held]=await f.runtimeStore.listJobs();const claim=vi.spyOn(f.runtimeStore,'claimScheduledPublish');
 const options:{runtimeStore:typeof f.runtimeStore;adapter:typeof f.adapter;mediaPublishing?:MediaPublishingFeature}={runtimeStore:f.runtimeStore,adapter:f.adapter,mediaPublishing:f.publishing};
 const list=f.runtimeStore.listDueScheduled!;
 f.runtimeStore.listDueScheduled=async(...args)=>{const rows=await list(...args);options.mediaPublishing=undefined;return rows;};
 vi.useFakeTimers();vi.setSystemTime(new Date(Date.now()+7200000));try{expect(await runScheduledPublishTick(options)).toEqual({dispatched:0,failed:0});}finally{vi.useRealTimers();}
 expect(claim).not.toHaveBeenCalled();expect(await f.runtimeStore.getJob?.(held.id)).toEqual(held);expect(f.publishing.publish).not.toHaveBeenCalled();
});
