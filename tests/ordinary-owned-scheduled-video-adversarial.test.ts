import {randomUUID} from 'node:crypto';
import {beforeAll,afterAll,afterEach,describe,expect,it,vi} from 'vitest';
import request from 'supertest';
import {ownedV2Request,ownedV2Binding,ownedV2Canonical,ownedV2Aggregate,ownedV2Public} from '../src/lib/ordinary-owned-v2-command.js';
import {createOrdinaryOwnedStore} from '../src/lib/ordinary-owned-store.js';
import {createOrdinaryOwnedV2Store} from '../src/lib/ordinary-owned-v2-store.js';
import type {OwnedCommand,OwnedChild,OwnedTarget} from '../src/lib/ordinary-owned-v2-types.js';
import {hostedOwnedProof,postgresHarness,fixtureOrigin,literal,ownedProofDiagnostic} from './helpers/ordinary-owned-media-pg.js';
import {readFileSync} from 'node:fs';
import {createApp} from '../src/app.js';
import {createOrdinaryOwnedV2Feature} from '../src/lib/ordinary-owned-v2-feature.js';
import {createOwnedV2Content,inspectOwnedImage} from '../src/lib/ordinary-owned-v2-storage.js';
import {createOwnedTargetResolver} from '../src/providers/ordinary-owned-targets.js';
import {createOwnedV2Sender} from '../src/providers/ordinary-owned-v2-send.js';
import {createProviderRegistry} from '../src/providers/index.js';
import {createMetaProvider} from '../src/providers/meta.js';
import {createInstagramProvider} from '../src/providers/instagram.js';
import {createSupabaseApiKeyStore} from '../src/lib/supabase-api-key-store.js';
import {createSupabaseConnectionsStore} from '../src/lib/supabase-connections-store.js';
import {createSupabaseRuntimeStore} from '../src/lib/supabase-runtime-store.js';
import {fingerprintApiKey} from '../src/lib/api-key-store.js';
import type {MediaAsset} from '../src/lib/media-asset-store.js';
import {createTestAdapter} from './helpers.js';
import {runScheduledPublishTick} from '../src/lib/scheduled-publish.js';
const jpegBytes=readFileSync(new URL('./fixtures/ordinary-owned-shared.jpg',import.meta.url));
// Minimal ISO-BMFF signature fixture only: no claim of codec-valid video or native acceptance.
const mp4Bytes=Buffer.from('000000186674797069736f6d0000000069736f6d6d703432','hex');
const target=(id='123',connectionId:string=randomUUID()):OwnedTarget=>({provider:'meta',platform:'facebook',connectionId,targetKind:'page',targetId:id});
const globalOwner='00000000-0000-0000-0000-000000000000';
const future=()=>new Date(Date.now()+120000).toISOString();
it('owned schedule is canonical identity: changed time conflicts, reordered targets stay identical',()=>{
 const who={ownerId:randomUUID(),keyId:'key',keyFingerprint:'a'.repeat(64)},a=target(),b=target('456'),body={protocol:'ordinary-owned-v2',mediaAssetIds:[randomUUID()],text:'Scheduled',targets:[a,b],scheduledAt:future()};
 const binding=ownedV2Binding(who,'owned-v2:schedule',ownedV2Request(body));expect(ownedV2Binding(who,'owned-v2:schedule',ownedV2Request({...body,targets:[b,a]}))).toEqual(binding);expect(ownedV2Binding(who,'owned-v2:schedule',ownedV2Request({...body,scheduledAt:new Date(Date.parse(body.scheduledAt)+60000).toISOString()}))).not.toEqual(binding);
});
it.each(['2030-01-01T00:00:00Z','2030-01-01T00:00:00.000+00:00','not-a-date'])('owned schedule rejects noncanonical %s before RPC',scheduledAt=>{expect(()=>ownedV2Request({protocol:'ordinary-owned-v2',mediaAssetIds:[randomUUID()],text:'Schedule',targets:[target()],scheduledAt})).toThrow();});
it.each([{schedulingSupported:false,instagramVideoSupported:false,readLifetimeSeconds:300},{schedulingSupported:true,instagramVideoSupported:true,readLifetimeSeconds:209}])('old readiness or inadequate TTL cannot advertise Instagram video %j',async flags=>{
 const feature=createOrdinaryOwnedV2Feature({enabled:true,...flags,store:{durable:true,call:vi.fn()},uploads:{issue:vi.fn()},content:{read:vi.fn(),inspect:vi.fn()},reads:{sign:vi.fn(),validate:()=>false},resolver:{inventory:async()=>[],resolve:async()=>[]},send:vi.fn()});
 const config=await feature.config({ownerId:randomUUID(),keyId:'key',keyFingerprint:'a'.repeat(64)});expect(config.schedulingSupported).toBe(flags.schedulingSupported);expect(config.capabilities.some(c=>c.platform==='instagram'&&(c.mimes as readonly string[]).includes('video/mp4'))).toBe(false);
});
describe.skipIf(!hostedOwnedProof)('owned schedule and shared video actual app / RPC / PG16-17',()=>{
 let pg:ReturnType<typeof postgresHarness>;const testOwners:string[]=[];
 beforeAll(()=>{pg=postgresHarness();pg.sql(`insert into ordinary_owned_private.controls(owner_id,scope,state,policy_version,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified,capabilities) values('${globalOwner}','global','active','ordinary-owned-v2','synthetic-private',524288000,1099511627776,100,300,86400,true,'["meta:facebook:image","meta:facebook:video","instagram:instagram:image","instagram:instagram:video"]')`);});
 afterEach(()=>{pg?.before(undefined);for(const id of testOwners.splice(0))pg.sql(`delete from auth.users where id=${literal(id)}`);});
 afterAll(()=>{pg?.sql(`delete from ordinary_owned_private.controls where owner_id='${globalOwner}'`);});
 async function fixture(mime: "image/jpeg"|"video/mp4"="image/jpeg",igStatus="FINISHED"){
  pg.faults.splice(0);pg.before(undefined);
  const ownerId=randomUUID();testOwners.push(ownerId);pg.sql(`insert into auth.users(id) values(${literal(ownerId)})`);
  const keys=createSupabaseApiKeyStore(pg.options),key=await keys.create('Synthetic shared-upload owner',ownerId,{billing:{plan:'pro',status:'active',source:'stripe'}});
  const who={ownerId,keyId:key.id,keyFingerprint:fingerprintApiKey(key.key)},connections=createSupabaseConnectionsStore(pg.options),runtime=createSupabaseRuntimeStore(pg.options),store=createOrdinaryOwnedV2Store(pg.options);
  const credentials={userId:'synthetic-meta-user',accessToken:'synthetic-user-secret',tokenType:'long_lived',expiresIn:86400,defaultPageId:'123',expiresAt:new Date(Date.now()+86400000).toISOString(),pages:[{id:'123',name:'Synthetic Page',accessToken:'synthetic-page-secret'}]};
  const facebook=await connections.create({apiKeyId:who.keyFingerprint,provider:'meta',handle:'Synthetic-'+ownerId,credentials});
  const threads=await connections.create({apiKeyId:who.keyFingerprint,provider:'instagram',handle:'Synthetic-'+ownerId,credentials:{userId:'456',appScopedUserId:'456',instagramUserId:'789',accessToken:'synthetic-ig-secret',expiresAt:Date.now()+30*86400000,scopes:['instagram_business_basic','instagram_business_content_publish'],publishingGrantedViaOAuth:true,publishingGrantState:'active'}});
  const targets:OwnedTarget[]=[target('123',facebook.id),{provider:'instagram',platform:'instagram',connectionId:threads.id,targetKind:'account',targetId:'789'}];
  const fixtureBytes=mime==='video/mp4'?mp4Bytes:jpegBytes;
  const objects=new Map<string,Buffer>(),native:Array<{url:string;body:string}>=[];
  const storage=vi.fn<typeof fetch>(async(url,init)=>{
   const u=new URL(String(url));expect(u.origin).toBe('https://storage.fixture.invalid');expect(init?.redirect).toBe('error');expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-storage-secret');
   const name=u.pathname.split('/synthetic-private/')[1],bytes=objects.get(name);
   return bytes?new Response(new Uint8Array(bytes),{headers:{'content-type':mime,'content-length':String(bytes.length)}}):new Response(null,{status:404});
  });
  const content=createOwnedV2Content({url:'https://storage.fixture.invalid',bucket:'synthetic-private',serviceRoleKey:'synthetic-storage-secret',fetchImpl:storage});
  const uploads={issue:vi.fn(async(asset:MediaAsset)=>{objects.set(asset.objectPath,Buffer.from(fixtureBytes));return {url:`https://storage.fixture.invalid/storage/v1/object/upload/sign/synthetic-private/${asset.objectPath}?token=synthetic-upload`,token:'synthetic-upload',authorizationExpiresAt:asset.authorizationExpiresAt};})};
  const reads={sign:vi.fn(async(asset:MediaAsset)=>({url:`https://storage.fixture.invalid/${asset.objectPath}?synthetic-read`,expiresAt:Date.now()+300000})),validate:(_asset:MediaAsset,c:{expiresAt:number})=>c.expiresAt>Date.now()};
  const transport=vi.fn<typeof fetch>(async(url,init)=>{
   const u=new URL(String(url));expect(init?.redirect).toBe('error');expect(init?.signal).toBeDefined();expect(['POST','GET']).toContain(init?.method);native.push({url:u.origin+u.pathname,body:String(init?.body??'')});
   if(u.hostname==='graph.facebook.com'&&u.pathname.endsWith('/123/photos'))return Response.json({id:'999',post_id:'123_456'});
   if(u.hostname==='graph.facebook.com'&&u.pathname.endsWith('/123/videos'))return Response.json({id:'987654'});
   if(u.hostname==='graph.instagram.com'&&u.pathname.endsWith('/789/media'))return Response.json({id:'555'});
   if(u.hostname==='graph.instagram.com'&&u.pathname.endsWith('/555'))return Response.json({id:'555',status_code:igStatus==='LOST_PUBLISH'?'FINISHED':igStatus});
   if(u.hostname==='graph.instagram.com'&&u.pathname.endsWith('/789/media_publish')){if(igStatus==='LOST_PUBLISH')throw Error('Synthetic native response lost');return Response.json({id:'777'});}
   throw Error('Unexpected synthetic native transport');
  });
  const send=vi.fn(createOwnedV2Sender({graphApiVersion:'v23.0',fetchImpl:transport}));
  keys.installOwnedUsageAccounting!(store);
  const canPublish=vi.fn(async(keyId:string,platform:string)=>(await keys.checkPublishAttempt(keyId,platform)).ok);
  const options={enabled:true,schedulingSupported:true,instagramVideoSupported:true,readLifetimeSeconds:300,approvedCapabilities:['meta:facebook:image','meta:facebook:video','instagram:instagram:image','instagram:instagram:video'],browserConfiguration:{storageOrigin:'https://storage.fixture.invalid',bucket:'synthetic-private'},store,uploads,content,reads,resolver:createOwnedTargetResolver(connections,[createMetaProvider(),createInstagramProvider()],{fetchImpl:async()=>{throw Error('Unexpected fixture refresh transport');}}),send,canPublish};
  const feature=createOrdinaryOwnedV2Feature(options),fresh=()=>createOrdinaryOwnedV2Feature(options);
  const app=(current=feature)=>createApp({apiKeys:[],apiKeyStore:keys,connectionsStore:connections,runtimeStore:runtime,adapter:createTestAdapter(),ordinaryOwnedMediaV2:current});
  const reserve=async()=>{const r=await request(app()).post('/v1/owned-media').set('x-api-key',key.key).send({mime,bytes:fixtureBytes.length}).expect(201);const id=r.body.asset.id as string;expect(Number.isSafeInteger(r.body.asset.retentionExpiresAt)).toBe(true);await request(app()).post(`/v1/owned-media/${id}/finalize`).set('x-api-key',key.key).expect(200);return id;};
  const body=(id:string,selected=targets,scheduledAt?:string)=>({protocol:'ordinary-owned-v2',mediaAssetIds:[id],text:'Synthetic group caption',targets:selected,...(scheduledAt?{scheduledAt}:{})});
  const publish=(b:object,requestKey='owned-v2:'+randomUUID(),current=feature)=>request(app(current)).post('/v1/publish').set('x-api-key',key.key).set('Idempotency-Key',requestKey).send(b).on('response',r=>{if(r.status>=400)ownedProofDiagnostic('publish',r.status,r.body);});
  const status=(requestKey:string)=>request(app()).get('/v1/owned-media/command-status').set('x-api-key',key.key).set('Idempotency-Key',requestKey);
  const drain=async(current=feature)=>{for(let n=0;n<4;n++)await current.runOnce();};
  return {ownerId,keys,key,who,connections,runtime,store,facebook,threads,credentials,targets,objects,native,content,storage,uploads,reads,transport,send,canPublish,feature,fresh,app,reserve,body,publish,status,drain};
 }

 function moveDue(commandId:string){
  // Move only disposable command timing to avoid a minute-long sleep. This is not natural-time customer evidence.
  pg.sql(`begin;update ordinary_owned_private.commands set not_before=clock_timestamp()-interval '1 second' where id=${literal(commandId)};update publish_jobs j set scheduled_at=c.not_before from ordinary_owned_private.attempts a join ordinary_owned_private.commands c on c.id=a.command_id where j.id=a.job_id and c.id=${literal(commandId)};commit;`);
 }
 it('future admission survives restart and unknown response without signing or native send until due; generic URL queue excludes it',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:future',at=future(),body=f.body(id,[f.targets[0]],at);
  pg.faults.push({action:'admit',stage:'after'});await f.publish(body,key).expect(503);expect(pg.faults).toHaveLength(0);
  const retained=await f.publish(body,key,f.fresh()).expect(202);expect(retained.body.aggregate).toBe('scheduled');expect(retained.body.scheduledAt).toBe(at);
  await f.drain(f.fresh());expect(f.reads.sign).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
  expect((await f.runtime.listDueScheduled!(25,new Date(Date.now()+86400000),{excludeOwnedMedia:true})).filter(j=>j.id.startsWith('oow2_'))).toEqual([]);
  moveDue(retained.body.commandId);const legacy=createTestAdapter(),legacyPublish=vi.spyOn(legacy,'publishPost');expect(await runScheduledPublishTick({runtimeStore:f.runtime,adapter:legacy,apiKeyStore:f.keys,connectionsStore:f.connections})).toEqual({dispatched:0,failed:0});expect(legacyPublish).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();await f.drain(f.fresh());expect(f.send).toHaveBeenCalledOnce();expect((await f.status(key)).body.aggregate).toBe('published');await f.publish(body,key).expect(202);await f.drain(f.fresh());expect(f.send).toHaveBeenCalledOnce();
 });
 it('one scheduled command cannot change time under retained identity',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:time-conflict',at=future();await f.publish(f.body(id,[f.targets[0]],at),key).expect(202);await f.publish(f.body(id,[f.targets[0]],new Date(Date.parse(at)+60000).toISOString()),key).expect(409);expect(f.send).not.toHaveBeenCalled();
 });
 it.each(['too-soon','beyond-retention','over-thirty-days'])('rejects %s whole schedule without spending asset',async kind=>{
  const f=await fixture(),id=await f.reserve(),at=new Date(Date.now()+(kind==='too-soon'?30000:kind==='beyond-retention'?86400000:31*86400000)).toISOString();const r=await f.publish(f.body(id,[f.targets[0]],at));expect(r.status).toBe(422);expect(pg.sql(`select consumed_command is null from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('t');expect(f.send).not.toHaveBeenCalled();
 });
 it('expired scheduled deadline becomes not attempted and never signs after restart',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:expired',r=await f.publish(f.body(id,[f.targets[0]],future()),key).expect(202);moveDue(r.body.commandId);pg.sql(`update ordinary_owned_private.commands set deadline=clock_timestamp()-interval '1 second' where id=${literal(r.body.commandId)}`);await f.drain(f.fresh());expect((await f.status(key)).body.aggregate).toBe('not_sent');expect(f.reads.sign).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it('cancel before due preserves truthful child history and never dispatches',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:cancel',r=await f.publish(f.body(id,[f.targets[0]],future()),key).expect(202);await request(f.app()).delete('/v1/owned-media/'+id).set('x-api-key',f.key.key).expect(202);moveDue(r.body.commandId);await f.drain(f.fresh());expect((await f.status(key)).body.results[0]).toMatchObject({state:'not_attempted',reason:'asset_removed'});expect(f.reads.sign).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it('connection revoke and restore before due cannot resurrect frozen scheduled authority',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:revoke',r=await f.publish(f.body(id,[f.targets[0]],future()),key).expect(202);pg.sql(`update connections set status='revoked' where id=${literal(f.facebook.id)};update connections set status='active' where id=${literal(f.facebook.id)}`);moveDue(r.body.commandId);await f.drain(f.fresh());expect((await f.status(key)).body.aggregate).toBe('not_sent');expect(f.send).not.toHaveBeenCalled();
 });
 it('insufficient full signed URL horizon at due never signs or sends',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:horizon',r=await f.publish(f.body(id,[f.targets[0]],future()),key).expect(202);moveDue(r.body.commandId);pg.sql(`update ordinary_owned_private.assets set retention_at=clock_timestamp()+interval '100 seconds' where id=${literal(id)}`);await f.drain(f.fresh());expect((await f.status(key)).body.aggregate).toBe('not_sent');expect(f.reads.sign).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it('begin independently refuses a lease whose command not-before moved into the future',async()=>{
  const f=await fixture(),id=await f.reserve(),r=await f.publish(f.body(id,[f.targets[0]],future())).expect(202);moveDue(r.body.commandId);const attemptId=pg.sql(`select id from ordinary_owned_private.attempts where command_id=${literal(r.body.commandId)}`);const lease=await f.store.call('claim',{attemptId}) as {leaseToken:string;readExpiresAt:number};pg.sql(`update ordinary_owned_private.commands set not_before=clock_timestamp()+interval '2 minutes' where id=${literal(r.body.commandId)}`);expect(await f.store.call('begin',{attemptId,leaseToken:lease.leaseToken,readExpiresAt:lease.readExpiresAt})).toMatchObject({allowed:false});expect(f.send).not.toHaveBeenCalled();
 });
 it('one shared MP4 has distinct Facebook accepted and Instagram published receipts after actual sender transactions',async()=>{
  const f=await fixture('video/mp4'),id=await f.reserve(),key='owned-v2:video';const admitted=await f.publish(f.body(id, f.targets, future()),key).expect(202);await f.drain(f.fresh());expect(f.send).not.toHaveBeenCalled();moveDue(admitted.body.commandId);await f.drain(f.fresh());const status=await f.status(key);expect(status.body.aggregate).toBe('processing');expect(status.body.results.find((r:{platform:string})=>r.platform==='facebook')).toMatchObject({state:'accepted',providerPostId:'987654'});expect(status.body.results.find((r:{platform:string})=>r.platform==='instagram')).toMatchObject({state:'published',providerPostId:'777'});expect(f.uploads.issue).toHaveBeenCalledOnce();expect(f.send).toHaveBeenCalledTimes(2);expect(new Set(f.send.mock.calls.map(([c])=>c.asset.id))).toEqual(new Set([id]));await f.drain(f.fresh());expect(f.send).toHaveBeenCalledTimes(2);
 });
 it.each(['ERROR','EXPIRED','LOST_PUBLISH'])('Instagram %s remains rejected or unknown, never accepted or retried, while sibling stays accepted',async status=>{
  const f=await fixture('video/mp4',status),id=await f.reserve(),key='owned-v2:video-'+status;await f.publish(f.body(id),key).expect(202);await f.drain();const result=(await f.status(key)).body.results;expect(result.find((r:{platform:string})=>r.platform==='instagram').state).toBe(status==='LOST_PUBLISH'?'unknown':'rejected');expect(result.find((r:{platform:string})=>r.platform==='facebook').state).toBe('accepted');const count=f.native.length;await f.drain(f.fresh());expect(f.native).toHaveLength(count);expect(f.send).toHaveBeenCalledTimes(2);
 });
 it('fixed SQL independently rejects an invalid schedule before any durable group insertion',async()=>{
  const f=await fixture(),id=await f.reserve(),body=ownedV2Request(f.body(id,[f.targets[0]],new Date(Date.now()+30000).toISOString()));const resolvedTargets=await createOwnedTargetResolver(f.connections,[createMetaProvider()]).resolve(f.who,body.targets);
  await expect(f.store.call('admit',{actor:f.who,...ownedV2Binding(f.who,'owned-v2:sql-bound',body),request:ownedV2Canonical(body),resolvedTargets,publishUseReceipt:'sfu_'+'a'.repeat(64)})).rejects.toThrow();expect(pg.sql(`select count(*) from ordinary_owned_private.commands where asset_id=${literal(id)}`)).toBe('0');expect(f.send).not.toHaveBeenCalled();
 });
 it('command cancellation is owner-scoped and preserves canceled history without exposing asset identity',async()=>{
  const f=await fixture(),other=await fixture(),id=await f.reserve(),key='owned-v2:cancel-command',r=await f.publish(f.body(id,[f.targets[0]],future()),key).expect(202);expect(r.body).not.toHaveProperty('assetId');
  await request(other.app()).delete('/v1/owned-media/commands/'+r.body.commandId).set('x-api-key',other.key.key).expect(404);expect((await f.status(key)).body.aggregate).toBe('scheduled');
  await request(f.app()).delete('/v1/owned-media/commands/'+r.body.commandId).set('x-api-key',f.key.key).expect(202);moveDue(r.body.commandId);await f.drain();expect((await f.status(key)).body.aggregate).toBe('not_sent');expect(f.send).not.toHaveBeenCalled();
 });
 it('erased command cancellation is unavailable and cannot restore its old asset',async()=>{
  const f=await fixture(),id=await f.reserve(),r=await f.publish(f.body(id,[f.targets[0]],future())).expect(202);pg.sql(`delete from publish_jobs where id=${literal(r.body.results[0].jobId)}`);
  await request(f.app()).delete('/v1/owned-media/commands/'+r.body.commandId).set('x-api-key',f.key.key).expect(404);expect(pg.sql(`select state from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('erased');expect(f.send).not.toHaveBeenCalled();
 });

});
