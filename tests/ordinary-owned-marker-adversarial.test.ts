import {createOrdinaryOwnedMarkerCleanup} from '../src/lib/ordinary-owned-marker-cleanup.js';
import {createOrdinaryOwnedMarkerStore} from '../src/lib/ordinary-owned-marker-store.js';
import {randomUUID} from 'node:crypto';
import {beforeAll,beforeEach,afterAll,afterEach,describe,expect,it,vi} from 'vitest';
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
describe.skipIf(!hostedOwnedProof)('marker cleanup actual app / fixed RPC / PostgreSQL',()=>{
 let pg:ReturnType<typeof postgresHarness>;const testOwners:string[]=[];
 beforeAll(()=>{pg=postgresHarness();pg.sql(`create schema if not exists storage;create table if not exists storage.buckets(id text primary key,public boolean not null,versioning_status text);create table if not exists storage.objects(id uuid primary key,bucket_id text,name text,version text,owner uuid,owner_id text,metadata jsonb,user_metadata jsonb,unique(bucket_id,name));`);});
 beforeEach(()=>{pg.sql(`update ordinary_owned_private.assets set cleanup_due_at='infinity' where cleanup_strategy='marker';insert into ordinary_owned_private.controls(owner_id,scope,state,policy_version,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified,capabilities,cleanup_strategy,marker_count_limit,marker_hourly_limit,marker_contract_verified) values('${globalOwner}','global','active','ordinary-owned-v2','synthetic-private',524288000,1099511627776,100,300,86400,true,'["meta:facebook:image","meta:facebook:video","instagram:instagram:image","instagram:instagram:video"]','marker',10000,10000,true) on conflict(owner_id) do update set state='active',policy_version='ordinary-owned-v2',marker_count_limit=10000,marker_hourly_limit=10000;update ordinary_owned_private.controls set state='active' where scope='global';insert into storage.buckets values('synthetic-private',false,'DISABLED') on conflict(id) do update set public=false,versioning_status='DISABLED';`);});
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
 type MarkerLease={assetId:string;bucket:string;objectPath:string;markerId:string;claim:string;policyVersion:string};
 const marker=()=>createOrdinaryOwnedMarkerStore(pg.options);
 async function cancel(f:Awaited<ReturnType<typeof fixture>>,id:string){await request(f.app()).delete('/v1/owned-media/'+id).set('x-api-key',f.key.key).expect(202);}
 async function begin(id:string){return await marker().call('begin',{assetId:id,claim:randomUUID(),policyVersion:'ordinary-owned-v2',projectRef:'abcdefghijklmnopqrst'}) as MarkerLease|null;}
 function proof(lease:MarkerLease){const objectId=randomUUID(),objectVersion=randomUUID();pg.sql(`insert into storage.objects(id,bucket_id,name,version,owner,owner_id,metadata,user_metadata) values(${literal(objectId)},${literal(lease.bucket)},${literal(lease.objectPath)},${literal(objectVersion)},null,null,'{"size":0}',${literal({ordinaryOwnedMarker:lease.markerId})}) on conflict(bucket_id,name) do update set id=excluded.id,version=excluded.version,owner=null,owner_id=null,metadata=excluded.metadata,user_metadata=excluded.user_metadata`);return {protocolVersion:1,outcome:'content_replaced',bucket:lease.bucket,objectPath:lease.objectPath,markerId:lease.markerId,cleanupClaim:lease.claim,policyVersion:lease.policyVersion,objectId,objectVersion,bytes:0,metadata:{ordinaryOwnedMarker:lease.markerId},privateBucketVerified:true,currentOriginVerified:true,accessScopeVerified:true,versioningMode:'metadata_disabled'};}
 const charge=(id:string)=>Number(pg.sql(`select reserved_bytes from ordinary_owned_private.assets where id=${literal(id)}`));
 it('initialized app reserves immutable marker identity; exact authoritative zero marker releases payload but retains slot',async()=>{
  const f=await fixture(),id=await f.reserve();await cancel(f,id);const lease=(await begin(id))!;expect(lease.assetId).toBe(id);expect(lease.markerId).toMatch(/^[a-f0-9-]{36}$/);const evidence=proof(lease);expect(await marker().call('finish',{assetId:id,claim:lease.claim,evidence})).toEqual({state:'content_replaced'});expect(charge(id)).toBe(0);expect(await begin(id)).toBeNull();expect(()=>pg.sql(`delete from ordinary_owned_private.assets where id=${literal(id)}`)).toThrow();expect(()=>pg.sql(`update ordinary_owned_private.assets set state='verified' where id=${literal(id)}`)).toThrow();
 });
 it.each(['owner','owner_id','version','size','metadata','public','versioning','missing-object','missing-bucket'])('authoritative %s mismatch refuses payload release despite positive adapter evidence',async kind=>{
  const f=await fixture(),id=await f.reserve();await cancel(f,id);const lease=(await begin(id))!,evidence=proof(lease),before=charge(id);
  const where=`where bucket_id=${literal(lease.bucket)} and name=${literal(lease.objectPath)}`;
  if(kind==='owner')pg.sql(`update storage.objects set owner=${literal(randomUUID())} ${where}`);
  if(kind==='owner_id')pg.sql(`update storage.objects set owner_id='retained-owner' ${where}`);
  if(kind==='version')pg.sql(`update storage.objects set version='new-version' ${where}`);
  if(kind==='size')pg.sql(`update storage.objects set metadata='{"size":1}' ${where}`);
  if(kind==='metadata')pg.sql(`update storage.objects set user_metadata=user_metadata||'{"extra":"forbidden"}' ${where}`);
  if(kind==='public')pg.sql("update storage.buckets set public=true where id='synthetic-private'");
  if(kind==='versioning')pg.sql("update storage.buckets set versioning_status='ENABLED' where id='synthetic-private'");
  if(kind==='missing-object')pg.sql(`delete from storage.objects ${where}`);
  if(kind==='missing-bucket')pg.sql("delete from storage.buckets where id='synthetic-private'");
  expect(await marker().call('finish',{assetId:id,claim:lease.claim,evidence})).toEqual({state:'pending'});expect(charge(id)).toBe(before);
 });
 it('unknown replacement retains the full 50 MiB charge and reclaims the same marker identity',async()=>{
  const f=await fixture('video/mp4');const r=await request(f.app()).post('/v1/owned-media').set('x-api-key',f.key.key).send({mime:'video/mp4',bytes:52428800}).expect(201),id=r.body.asset.id;await cancel(f,id);const first=(await begin(id))!;expect(charge(id)).toBe(52428800);expect(await begin(id)).toBeNull();pg.sql(`update ordinary_owned_private.assets set cleanup_due_at=clock_timestamp()-interval '1 second' where id=${literal(id)}`);const second=(await begin(id))!;expect(second.markerId).toBe(first.markerId);expect(second.claim).not.toBe(first.claim);expect(charge(id)).toBe(52428800);expect(await marker().call('finish',{assetId:id,claim:first.claim,evidence:proof(first)})).toEqual({state:'pending'});expect(charge(id)).toBe(52428800);
 });
 it.each(['read_horizon','preparing','begun','scheduled'])('cancellation respects %s consumers and never creates a new send',async kind=>{
  const f=await fixture(),id=await f.reserve();let attemptId:string|undefined;
  if(kind!=='read_horizon'){const admitted=await f.publish(f.body(id,[f.targets[0]],kind==='scheduled'?future():undefined)).expect(202);attemptId=pg.sql(`select id from ordinary_owned_private.attempts where command_id=${literal(admitted.body.commandId)}`);if(kind!=='scheduled'){const lease=await f.store.call('claim',{attemptId}) as {leaseToken:string;readExpiresAt:number};expect(lease).toBeTruthy();if(kind==='begun')expect(await f.store.call('begin',{attemptId,leaseToken:lease.leaseToken,readExpiresAt:lease.readExpiresAt})).toMatchObject({allowed:true});}}
  else pg.sql(`update ordinary_owned_private.assets set read_horizon=clock_timestamp()+interval '5 minutes' where id=${literal(id)}`);
  await cancel(f,id);if(kind==='scheduled'){expect(await begin(id)).not.toBeNull();}else{expect(await begin(id)).toBeNull();expect(pg.sql(`select cleanup_due_at>clock_timestamp() from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('t');}
  await f.drain(f.fresh());expect(f.send).not.toHaveBeenCalled();
 });
 it.each(['v1','v2'])('legacy %s delete due/begin/finish cannot touch marker rows',async protocol=>{
  const f=await fixture(),id=await f.reserve();await cancel(f,id);const legacy=protocol==='v1'?createOrdinaryOwnedStore(pg.options):f.store;const due=await legacy.call('cleanup_due',{}) as {items:Array<{id:string}>};expect(due.items.some(a=>a.id===id)).toBe(false);expect(await legacy.call('cleanup_begin',{assetId:id,claim:randomUUID()})).toBeNull();expect(await legacy.call('cleanup_finish',{assetId:id,claim:randomUUID(),evidence:{}})).toBeNull();expect(charge(id)).toBe(52428800);
 });
 it.each(['hold','delete'])('cleanup survives global policy %s and uses immutable per-asset policy after owner erase',async change=>{
  const f=await fixture(),id=await f.reserve();await cancel(f,id);pg.sql(`delete from auth.users where id=${literal(f.ownerId)}`);testOwners.splice(testOwners.indexOf(f.ownerId),1);if(change==='hold')pg.sql(`update ordinary_owned_private.controls set state='hold',policy_version='new-policy' where scope='global'`);else pg.sql("delete from ordinary_owned_private.controls where scope='global'");const row=JSON.parse(pg.sql(`select json_build_object('owner',owner_id,'key',key_id,'fingerprint',key_fingerprint,'state',state) from ordinary_owned_private.assets where id=${literal(id)}`));expect(row).toEqual({owner:null,key:null,fingerprint:null,state:'erased'});const due=await marker().call('due') as {items:Array<{id:string;policyVersion:string}>};expect(due.items.find(a=>a.id===id)?.policyVersion).toBe('ordinary-owned-v2');const lease=(await begin(id))!;expect(lease).not.toBeNull();expect(await marker().call('finish',{assetId:id,claim:lease.claim,evidence:proof(lease)})).toEqual({state:'content_replaced'});expect(charge(id)).toBe(0);
 });
 it.each(['count','rate'])('concurrent reserve enforces retained marker %s cap atomically',async kind=>{
  const f=await fixture();const count=Number(pg.sql(`select count(*) from ordinary_owned_private.assets where cleanup_strategy='marker'${kind==='rate'?" and marker_reserved_at>clock_timestamp()-interval '1 hour'":''}`));pg.sql(`update ordinary_owned_private.controls set ${kind==='count'?'marker_count_limit':'marker_hourly_limit'}=${count+1} where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);const responses=await Promise.all(Array.from({length:4},()=>request(f.app()).post('/v1/owned-media').set('x-api-key',f.key.key).send({mime:'image/jpeg',bytes:jpegBytes.length})));expect(responses.filter(r=>r.status===201)).toHaveLength(1);expect(responses.filter(r=>r.status>=400)).toHaveLength(3);expect(Number(pg.sql(`select count(*) from ordinary_owned_private.assets where owner_id=${literal(f.ownerId)}`))).toBe(1);
 });

 it('actual cleanup worker defers Storage while admitted reader horizon is live',async()=>{
  const f=await fixture(),id=await f.reserve();pg.sql(`update ordinary_owned_private.assets set read_horizon=clock_timestamp()+interval '5 minutes' where id=${literal(id)}`);await cancel(f,id);const replaceAndObserveMarker=vi.fn(async()=>({protocolVersion:1 as const,outcome:'unknown' as const}));const worker=createOrdinaryOwnedMarkerCleanup({enabled:true,store:marker(),bucket:'synthetic-private',projectRef:'abcdefghijklmnopqrst',storageForPolicy:()=>({replaceAndObserveMarker})});await worker.runOnce();expect(replaceAndObserveMarker).not.toHaveBeenCalled();expect(charge(id)).toBe(52428800);
 });
 it('actual worker retains capacity on unknown Storage evidence and never loops a leased replacement',async()=>{
  const f=await fixture('video/mp4'),r=await request(f.app()).post('/v1/owned-media').set('x-api-key',f.key.key).send({mime:'video/mp4',bytes:52428800}).expect(201),id=r.body.asset.id;await cancel(f,id);const replaceAndObserveMarker=vi.fn(async()=>({protocolVersion:1 as const,outcome:'unknown' as const}));const factory=vi.fn(()=>({replaceAndObserveMarker}));const worker=createOrdinaryOwnedMarkerCleanup({enabled:true,store:marker(),bucket:'synthetic-private',projectRef:'abcdefghijklmnopqrst',storageForPolicy:factory});await worker.runOnce();expect(replaceAndObserveMarker).toHaveBeenCalledOnce();expect(factory).toHaveBeenCalledWith('ordinary-owned-v2');expect(charge(id)).toBe(52428800);await worker.runOnce();expect(replaceAndObserveMarker).toHaveBeenCalledOnce();
 });

});
