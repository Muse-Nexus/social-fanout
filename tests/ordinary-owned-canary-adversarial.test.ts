import {callOwnedMcpTool} from '../src/mcp/ordinary-owned.js';
import {createMcpPreflightReceiptManager} from '../src/mcp/preflight-receipt.js';
import {createMemoryMcpPublishClaimStore} from '../src/lib/mcp-publish-claim-store.js';
import type {VerifiedMcpPrincipal} from '../src/mcp/remote.js';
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
describe.skipIf(!hostedOwnedProof)('canary owner actual app / fixed RPC / PostgreSQL',()=>{
 let pg:ReturnType<typeof postgresHarness>;const testOwners:string[]=[];
 beforeAll(()=>{pg=postgresHarness();pg.sql(`insert into ordinary_owned_private.controls(owner_id,scope,state,policy_version,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified,capabilities) values('${globalOwner}','global','active','ordinary-owned-v2','synthetic-private',524288000,1099511627776,100,300,86400,true,'["meta:facebook:image","meta:facebook:video","instagram:instagram:image","instagram:instagram:video"]')`);});
 beforeEach(()=>{pg.sql(`update ordinary_owned_private.controls set canary_enabled=false,canary_owner_id=null,cleanup_strategy='delete' where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);});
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
 function enable(owner:string|null){pg.sql(`update ordinary_owned_private.controls set canary_enabled=true,canary_owner_id=${literal(owner)} where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);}
 const reserveResponse=(f:Awaited<ReturnType<typeof fixture>>)=>request(f.app()).post('/v1/owned-media').set('x-api-key',f.key.key).send({mime:'image/jpeg',bytes:jpegBytes.length});
 it('default disabled canary preserves ordinary eligible owner enrollment',async()=>{const f=await fixture();expect(pg.sql(`select canary_enabled from ordinary_owned_private.controls where scope='global'`)).toBe('f');expect(await f.reserve()).toMatch(/^[a-f0-9-]{36}$/);});
 it('selected owner alone reserves through the actual dashboard/API endpoint; outsiders do not enroll or receive owner identity',async()=>{
  const selected=await fixture(),other=await fixture();enable(selected.ownerId);await selected.reserve();const rejected=await reserveResponse(other);expect(rejected.status).toBeGreaterThanOrEqual(400);expect(JSON.stringify(rejected.body)).not.toContain(selected.ownerId);expect(pg.sql(`select count(*) from ordinary_owned_private.controls where owner_id=${literal(other.ownerId)}`)).toBe('0');expect(pg.sql(`select count(*) from ordinary_owned_private.assets where owner_id=${literal(other.ownerId)}`)).toBe('0');expect(other.uploads.issue).not.toHaveBeenCalled();
 });
 it('enabled but missing owner fails readiness and admission closed without leaking a selector',async()=>{
  const f=await fixture();enable(null);const readiness=await f.store.call('readiness',{bucket:'synthetic-private',policyVersion:'ordinary-owned-v2',readLifetimeSeconds:300}) as {available:boolean};expect(readiness.available).toBe(false);expect((await reserveResponse(f)).status).toBeGreaterThanOrEqual(400);expect(f.uploads.issue).not.toHaveBeenCalled();
 });
 it('owner-scoped controls cannot install a canary selector',async()=>{const f=await fixture();await f.reserve();expect(()=>pg.sql(`update ordinary_owned_private.controls set canary_enabled=true,canary_owner_id=${literal(f.ownerId)} where owner_id=${literal(f.ownerId)}`)).toThrow();});
 it('changing selector forces HOLD and advances generation before any explicit synthetic activation',async()=>{
  const a=await fixture(),b=await fixture();enable(a.ownerId);const generation=Number(pg.sql(`select policy_generation from ordinary_owned_private.controls where scope='global'`));pg.sql(`update ordinary_owned_private.controls set canary_owner_id=${literal(b.ownerId)},state='active' where scope='global'`);expect(pg.sql(`select state from ordinary_owned_private.controls where scope='global'`)).toBe('hold');expect(Number(pg.sql(`select policy_generation from ordinary_owned_private.controls where scope='global'`))).toBeGreaterThan(generation);expect((await reserveResponse(b)).status).toBeGreaterThanOrEqual(400);
 });
 it('pre-canary verified asset cannot be admitted by a now-excluded owner',async()=>{const f=await fixture(),other=await fixture(),id=await f.reserve();enable(other.ownerId);const r=await f.publish(f.body(id,[f.targets[0]]));expect(r.status).toBeGreaterThanOrEqual(400);expect(pg.sql(`select count(*) from ordinary_owned_private.commands where asset_id=${literal(id)}`)).toBe('0');expect(f.send).not.toHaveBeenCalled();});
 it.each(['immediate','scheduled'])('pre-canary %s unbegun command stays readable but cannot dispatch after owner exclusion',async timing=>{
  const f=await fixture(),other=await fixture(),id=await f.reserve(),key='owned-v2:'+randomUUID();const admitted=await f.publish(f.body(id,[f.targets[0]],timing==='scheduled'?future():undefined),key).expect(202);enable(other.ownerId);if(timing==='scheduled')moveDue(admitted.body.commandId);await f.drain(f.fresh());expect(f.reads.sign).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();expect((await f.status(key)).status).toBe(200);expect(pg.sql(`select state from ordinary_owned_private.attempts where command_id=${literal(admitted.body.commandId)}`)).toBe('not_attempted');
 });
 it('selected owner A to B to A never resurrects an old admitted command',async()=>{
  const a=await fixture(),b=await fixture();enable(a.ownerId);const id=await a.reserve();await a.publish(a.body(id,[a.targets[0]])).expect(202);enable(b.ownerId);enable(a.ownerId);await a.drain(a.fresh());expect(a.send).not.toHaveBeenCalled();expect(a.reads.sign).not.toHaveBeenCalled();
 });
 it('preparing lease cannot begin after selector exclusion',async()=>{
  const f=await fixture(),other=await fixture(),id=await f.reserve(),admitted=await f.publish(f.body(id,[f.targets[0]])).expect(202),attemptId=pg.sql(`select id from ordinary_owned_private.attempts where command_id=${literal(admitted.body.commandId)}`);const lease=await f.store.call('claim',{attemptId}) as {leaseToken:string;readExpiresAt:number};expect(lease).toBeTruthy();enable(other.ownerId);await expect(f.store.call('begin',{attemptId,leaseToken:lease.leaseToken,readExpiresAt:lease.readExpiresAt})).rejects.toThrow('ordinary_owned_store_unavailable');expect(pg.sql(`select state from ordinary_owned_private.attempts where id=${literal(attemptId)}`)).toBe('preparing');expect(f.send).not.toHaveBeenCalled();
 });
 it.each(['begun','unknown'])('%s exposure survives selector change and cancellation; cleanup cannot run before recorded read horizon',async state=>{
  pg.sql(`update ordinary_owned_private.controls set cleanup_strategy='marker',marker_contract_verified=true,marker_count_limit=10000,marker_hourly_limit=10000 where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);
  const f=await fixture(),other=await fixture(),id=await f.reserve(),admitted=await f.publish(f.body(id,[f.targets[0]])).expect(202),attemptId=pg.sql(`select id from ordinary_owned_private.attempts where command_id=${literal(admitted.body.commandId)}`);const lease=await f.store.call('claim',{attemptId}) as {leaseToken:string;readExpiresAt:number};expect(await f.store.call('begin',{attemptId,leaseToken:lease.leaseToken,readExpiresAt:lease.readExpiresAt})).toMatchObject({allowed:true});if(state==='unknown')await f.store.call('settle',{attemptId,leaseToken:lease.leaseToken,outcome:'unknown'});const horizon=pg.sql(`select read_expires_at from ordinary_owned_private.attempts where id=${literal(attemptId)}`);enable(other.ownerId);await request(f.app()).delete('/v1/owned-media/'+id).set('x-api-key',f.key.key).expect(202);expect(pg.sql(`select read_expires_at from ordinary_owned_private.attempts where id=${literal(attemptId)}`)).toBe(horizon);expect(pg.sql(`select state from ordinary_owned_private.attempts where id=${literal(attemptId)}`)).toBe(state);expect(await createOrdinaryOwnedMarkerStore(pg.options).call('begin',{assetId:id,claim:randomUUID(),policyVersion:'ordinary-owned-v2',projectRef:'abcdefghijklmnopqrst'})).toBeNull();expect(f.send).not.toHaveBeenCalled();
 });
 it('ordinary credential refresh capture is independent of upload canary exclusion',async()=>{
  const f=await fixture(),other=await fixture();await f.reserve();enable(other.ownerId);const capture=await f.store.call('refresh_capture',{connectionId:f.facebook.id,keyFingerprint:f.who.keyFingerprint}) as {expectedCredentials:unknown};expect(capture.expectedCredentials).toEqual(f.credentials);
 });
 it('erasing the selected owner scrubs selector and keeps enabled policy unavailable',async()=>{
  const f=await fixture();enable(f.ownerId);await f.reserve();pg.sql(`delete from auth.users where id=${literal(f.ownerId)}`);testOwners.splice(testOwners.indexOf(f.ownerId),1);expect(pg.sql(`select canary_owner_id is null and canary_enabled from ordinary_owned_private.controls where scope='global'`)).toBe('t');const readiness=await f.store.call('readiness',{bucket:'synthetic-private',policyVersion:'ordinary-owned-v2',readLifetimeSeconds:300}) as {available:boolean};expect(readiness.available).toBe(false);
 });

 it.each(['selected','excluded'])('actual hosted MCP adapter confirmation obeys %s owner canary at final API admission',async mode=>{
  const f=await fixture(),other=await fixture();enable(f.ownerId);const id=await f.reserve();const principal:VerifiedMcpPrincipal={userId:f.ownerId,clientId:'synthetic-canary-client',apiKeyId:f.key.id,apiKeyFingerprint:f.who.keyFingerprint,source:'openai',productSurface:'chatgpt',expiresAt:Math.floor(Date.now()/1000)+3600,scopes:['openid']};
  const bridge=vi.fn(async(path:string,init?:RequestInit)=>{const headers=Object.fromEntries(new Headers(init?.headers));const r=init?.method==='POST'?await request(f.app()).post(path).set('x-api-key',f.key.key).set(headers).send(JSON.parse(String(init.body))):await request(f.app()).get(path).set('x-api-key',f.key.key).set(headers);return Response.json(r.body,{status:r.status});});
  const options={request:bridge,principal,receipts:createMcpPreflightReceiptManager({secret:'synthetic-canary-confirmation-secret'}),claims:createMemoryMcpPublishClaimStore()},args={assetId:id,targets:[f.targets[0]],text:'Synthetic canary MCP',dryRun:true};const preview=await callOwnedMcpTool('fanout_publish_owned_media',args,options);expect(preview.isError).not.toBe(true);const block=preview.content.find(c=>c.type==='text');expect(block?.type).toBe('text');if(block?.type!=='text')throw Error('Missing synthetic preview');const token=JSON.parse(block.text).confirmationToken as string;expect(typeof token).toBe('string');if(mode==='excluded')enable(other.ownerId);const result=await callOwnedMcpTool('fanout_publish_owned_media',{...args,dryRun:false,confirmationToken:token},options);expect(result.isError===true).toBe(mode==='excluded');expect(pg.sql(`select count(*) from ordinary_owned_private.commands where asset_id=${literal(id)}`)).toBe(mode==='selected'?'1':'0');expect(f.send).not.toHaveBeenCalled();expect(JSON.stringify(result)).not.toContain(other.ownerId);
 });

 it('selected owner can admit and dispatch exactly once through real authority checks',async()=>{const f=await fixture();enable(f.ownerId);const id=await f.reserve(),key='owned-v2:'+randomUUID(),body=f.body(id,[f.targets[0]]);await f.publish(body,key).expect(202);await f.drain();expect(f.send).toHaveBeenCalledOnce();expect((await f.status(key)).body.aggregate).toBe('published');await f.publish(body,key).expect(202);await f.drain(f.fresh());expect(f.send).toHaveBeenCalledOnce();});
 it.each(['missing','banned','soft-deleted'])('readiness refuses %s selected owner without exposing identity',async mode=>{const f=await fixture();enable(mode==='missing'?randomUUID():f.ownerId);if(mode==='banned')pg.sql(`update auth.users set banned_until=clock_timestamp()+interval '1 day' where id=${literal(f.ownerId)}`);if(mode==='soft-deleted')pg.sql(`update auth.users set deleted_at=clock_timestamp() where id=${literal(f.ownerId)}`);const readiness=await f.store.call('readiness',{bucket:'synthetic-private',policyVersion:'ordinary-owned-v2',readLifetimeSeconds:300}) as {available:boolean};expect(readiness.available).toBe(false);expect(JSON.stringify(readiness)).not.toContain(f.ownerId);if(mode==='soft-deleted')expect(pg.sql(`select canary_owner_id is null from ordinary_owned_private.controls where scope='global'`)).toBe('t');});

 it.each(['owner-swap','auth-delete'])('observed %s lock race against claim completes without deadlock or unauthorized native effects',async mutation=>{
  const f=await fixture(),other=await fixture();enable(f.ownerId);const id=await f.reserve(),admitted=await f.publish(f.body(id,[f.targets[0]])).expect(202),attemptId=pg.sql(`select id from ordinary_owned_private.attempts where command_id=${literal(admitted.body.commandId)}`);
  const readerId=await f.reserve(),readerCommand=await f.publish(f.body(readerId,[f.targets[0]])).expect(202),readerAttempt=pg.sql(`select id from ordinary_owned_private.attempts where command_id=${literal(readerCommand.body.commandId)}`),lease=await f.store.call('claim',{attemptId:readerAttempt}) as {leaseToken:string;readExpiresAt:number};expect(await f.store.call('begin',{attemptId:readerAttempt,leaseToken:lease.leaseToken,readExpiresAt:lease.readExpiresAt})).toMatchObject({allowed:true});const horizon=pg.sql(`select read_expires_at from ordinary_owned_private.attempts where id=${literal(readerAttempt)}`);
  const deadlocks=Number(pg.sql(`select deadlocks from pg_stat_database where datname=current_database()`)),application='owned_canary_'+mutation.replace('-','_');
  const lock=mutation==='owner-swap'?`select 1 from ordinary_owned_private.controls where scope='global' for update`:`select 1 from auth.users where id=${literal(f.ownerId)} for update`;
  const write=mutation==='owner-swap'?`update ordinary_owned_private.controls set canary_owner_id=${literal(other.ownerId)} where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`:`delete from auth.users where id=${literal(f.ownerId)}`;
  const writer=pg.concurrentSql(`begin;set local application_name='${application}';set local lock_timeout='5s';${lock};do $barrier$ declare until_at timestamptz:=clock_timestamp()+interval '5 seconds';begin loop perform pg_stat_clear_snapshot();exit when exists(select 1 from pg_stat_activity a where a.pid<>pg_backend_pid() and a.query like '%ordinary_owned_media_v2%' and pg_backend_pid()=any(pg_blocking_pids(a.pid)));if clock_timestamp()>until_at then raise exception 'canary_blocker_not_observed';end if;perform pg_sleep(0.02);end loop;end $barrier$;${write};commit;select 'observed';`);
  await pg.awaitLock(application);const [observed,claimed]=await Promise.all([writer,f.store.call('claim',{attemptId})]);expect(observed.split('\n').at(-1)).toBe('observed');expect(claimed).toBeNull();if(mutation==='auth-delete')testOwners.splice(testOwners.indexOf(f.ownerId),1);expect(pg.sql(`select read_expires_at from ordinary_owned_private.attempts where id=${literal(readerAttempt)}`)).toBe(horizon);expect(Number(pg.sql(`select deadlocks from pg_stat_database where datname=current_database()`))).toBe(deadlocks);expect(f.send).not.toHaveBeenCalled();expect(f.reads.sign).not.toHaveBeenCalled();
 });

});
