import {randomUUID} from 'node:crypto';
import {beforeAll,afterAll,afterEach,describe,expect,it,vi} from 'vitest';
import request from 'supertest';
import {ownedV2Request,ownedV2Binding,ownedV2Aggregate,ownedV2Public} from '../src/lib/ordinary-owned-v2-command.js';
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
import {createThreadsProvider} from '../src/providers/threads.js';
import {createSupabaseApiKeyStore} from '../src/lib/supabase-api-key-store.js';
import {createSupabaseConnectionsStore} from '../src/lib/supabase-connections-store.js';
import {createSupabaseRuntimeStore} from '../src/lib/supabase-runtime-store.js';
import {fingerprintApiKey} from '../src/lib/api-key-store.js';
import type {MediaAsset} from '../src/lib/media-asset-store.js';
import {createTestAdapter} from './helpers.js';
const actor={ownerId:randomUUID(),keyId:'synthetic-key',keyFingerprint:'a'.repeat(64)};
const target=(id='123',connectionId:string=randomUUID()):OwnedTarget=>({provider:'meta',platform:'facebook',connectionId,targetKind:'page',targetId:id});
const input=(targets=[target()]):Record<string,unknown>=>({protocol:'ordinary-owned-v2',mediaAssetIds:[randomUUID()],text:'Synthetic caption',targets});
const projection=(states:string[],historyPartial=false):OwnedCommand=>({id:randomUUID(),assetId:randomUUID(),deadline:Date.now()+600000,historyPartial,children:states.map((state,i)=>({id:randomUUID(),jobId:'oow2_'+randomUUID(),commandId:'synthetic',assetId:'synthetic',ownerId:actor.ownerId,keyId:actor.keyId,keyFingerprint:actor.keyFingerprint,provider:'meta',platform:'facebook',connectionId:randomUUID(),targetKind:'page',nativeTargetId:String(123+i),state,mediaKind:'image'} as OwnedChild))});

it.each([
 [[], 'erased'],[['erased'],'erased'],[['unknown'],'unconfirmed'],[['published','begun'],'unconfirmed'],
 [['rejected','unknown'],'unconfirmed'],[['rejected','ready'],'partial'],[['not_attempted','accepted'],'partial'],
 [['rejected','not_attempted'],'not_published'],[['rejected'],'not_published'],[['not_attempted'],'not_sent'],
 [['published','published'],'published'],[['published','accepted'],'processing'],[['ready','preparing'],'processing'],
 [['published','erased'],'published'],
] as Array<[string[],string]>)('ordinary-owned v2 aggregate %j is exactly %s',(states,expected)=>{
 const command=projection(states,states.includes('erased'));expect(ownedV2Aggregate(command)).toBe(expected);
 const result=ownedV2Public(command);expect(result.retryAllowed).toBe(false);expect(result.history_partial).toBe(command.historyPartial);
 expect(result.results).toHaveLength(states.filter(state=>state!=='erased').length);
 expect(JSON.stringify(result)).not.toMatch(/keyFingerprint|ownerId|assetId|synthetic-key/);
});
it('ordinary-owned v2 reordered native target set shares command digest but changed body conflicts',()=>{
 const a=target('123'),b=target('456'),body=input([a,b]),key='owned-v2:canonical';
 const first=ownedV2Binding(actor,key,ownedV2Request(body));
 expect(ownedV2Binding(actor,key,ownedV2Request({...body,targets:[b,a]}))).toEqual(first);
 for(const changed of [{...body,text:'Changed'},{...body,targets:[a]},{...body,mediaAssetIds:[randomUUID()]}]){
  const next=ownedV2Binding(actor,key,ownedV2Request(changed));expect(next.identityDigest).toBe(first.identityDigest);expect(next.commandDigest).not.toBe(first.commandDigest);
 }
});
it('ordinary-owned v2 duplicate native aliases reject the whole selection across connection IDs',()=>{
 expect(()=>ownedV2Request(input([target('123'),target('123')]))).toThrow();
 const author='urn:li:organization:123';expect(()=>ownedV2Request(input([
  {...target(author),provider:'linkedin',platform:'linkedin',targetKind:'organization'},
  {...target(author),provider:'linkedin-pages',platform:'linkedin',targetKind:'organization'},
 ]))).toThrow();
});
it.each([{targets:[]},{targets:Array.from({length:13},(_,i)=>target(String(i+1)))},{scheduledAt:'2030-01-01T00:00:00Z'},{firstComment:'No'},{mediaUrls:['https://fixture.invalid/x.jpg']},{dryRun:true},{mediaAssetIds:[randomUUID(),randomUUID()]}])('ordinary-owned v2 unsupported group shape rejects before admission %j',patch=>{
 expect(()=>ownedV2Request({...input(),...patch})).toThrow();
});
it('ordinary-owned v2 cannot use a legacy namespace or an arbitrary RPC action',async()=>{
 for(const key of ['owned-v1:legacy','strict-v1:legacy','generic','owned-v2:bad\nkey'])expect(()=>ownedV2Binding(actor,key)).toThrow();
 const fetchImpl=vi.fn<typeof fetch>(async()=>new Response(null,{status:204})),store=createOrdinaryOwnedV2Store({url:fixtureOrigin,serviceRoleKey:'synthetic-secret',fetchImpl});
 await expect(store.call('arbitrary_rpc')).rejects.toThrow();expect(fetchImpl).not.toHaveBeenCalled();
 await expect(store.call('claim')).rejects.toThrow();expect(fetchImpl).toHaveBeenCalledOnce();
 expect(String(fetchImpl.mock.calls[0][0])).toBe(fixtureOrigin+'/rest/v1/rpc/ordinary_owned_media_v2');
 expect(fetchImpl.mock.calls[0][1]?.redirect).toBe('error');
});

const jpegBytes=readFileSync(new URL('./fixtures/ordinary-owned-shared.jpg',import.meta.url));

it('ordinary-owned v2 bounded image metadata verifies dimensions and rejects truncated/mislabeled/corrupted headers',()=>{
 expect(inspectOwnedImage(jpegBytes,'image/jpeg')).toMatchObject({width:640,height:640});
 expect(()=>inspectOwnedImage(jpegBytes.subarray(0,200),'image/jpeg')).toThrow();
 expect(()=>inspectOwnedImage(jpegBytes,'image/png')).toThrow();
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
 const bomb=Buffer.from(png);bomb.writeUInt32BE(100000,16);bomb.writeUInt32BE(100000,20);expect(()=>inspectOwnedImage(bomb,'image/png')).toThrow('owned_png_crc');
 const crc=Buffer.from(png);crc[29]^=255;expect(()=>inspectOwnedImage(crc,'image/png')).toThrow();
});
it.each(['redirect','wrong-type','truncated','oversize','encoded'])('ordinary-owned v2 fixed private content stream rejects %s without leaking credentials',async failure=>{
 const id=randomUUID(),asset={id,ownerKeyId:'synthetic',objectPath:`assets/${id}.jpg`,mime:'image/jpeg',bytes:jpegBytes.length,status:'verified',reservedBytes:52428800,authorizationExpiresAt:Date.now()+1000} as MediaAsset;
 const bytes=failure==='truncated'?jpegBytes.subarray(0,-1):failure==='oversize'?Buffer.concat([jpegBytes,Buffer.from([1])]):jpegBytes;
 const transport=vi.fn<typeof fetch>(async()=>new Response(bytes,{status:failure==='redirect'?302:200,headers:{'content-type':failure==='wrong-type'?'text/html':'image/jpeg','content-length':String(jpegBytes.length),...(failure==='encoded'?{'content-encoding':'gzip'}:{})}}));
 const content=createOwnedV2Content({url:'https://storage.fixture.invalid',bucket:'synthetic-private',serviceRoleKey:'synthetic-secret',fetchImpl:transport});
 await expect(content.read(asset,Date.now()+1000)).rejects.toThrow();expect(transport).toHaveBeenCalledOnce();expect(String(transport.mock.calls[0][0])).toBe(`https://storage.fixture.invalid/storage/v1/object/authenticated/synthetic-private/${asset.objectPath}`);expect(transport.mock.calls[0][1]?.redirect).toBe('error');
});
it.each(['wrong-page','upload-only','oversized'])('ordinary-owned v2 actual Facebook sender refuses %s as a published receipt',async failure=>{
 const id=randomUUID(),command=projection(['begun']),child={...command.children[0],assetId:id,nativeTargetId:'123'},asset={id,ownerKeyId:actor.keyId,objectPath:`assets/${id}.jpg`,mime:'image/jpeg',bytes:jpegBytes.length,status:'verified',reservedBytes:52428800,authorizationExpiresAt:Date.now()+1000} as MediaAsset;
 const transport=vi.fn<typeof fetch>(async()=>failure==='oversized'?new Response('x'.repeat(65537)):Response.json(failure==='upload-only'?{id:'999'}:{post_id:'999_456'}));
 const sender=createOwnedV2Sender({graphApiVersion:'v23.0',fetchImpl:transport});
 await expect(sender({attempt:child,asset,request:{text:'Synthetic',mediaAssetIds:[id]},credentials:{pages:[{id:'123',accessToken:'synthetic'}]},expiresAt:Date.now()+15000,url:'https://storage.fixture.invalid/read'})).rejects.toThrow();expect(transport).toHaveBeenCalledOnce();
});

it('ordinary-owned v2 concurrent worker ticks share one pending accounting sweep and recover after completion',async()=>{
 let release!:(v:unknown)=>void;let first=true;
 const call=vi.fn(async(action:string)=>{if(action==='account_due'){if(first){first=false;return new Promise(resolve=>{release=resolve;});}return {items:[]};}if(action==='claim')return null;throw Error('Unexpected worker action');});
 const unused=async()=>{throw Error('No native/storage work expected');};
 const f=createOrdinaryOwnedV2Feature({enabled:true,store:{durable:true,call},uploads:{issue:unused},content:{inspect:unused,read:unused},reads:{sign:unused,validate:()=>false},resolver:{inventory:async()=>[],resolve:async()=>[]},send:unused});
 const pending=f.runOnce();await Promise.resolve();await Promise.all([f.runOnce(),f.runOnce()]);expect(call.mock.calls.filter(([action])=>action==='account_due')).toHaveLength(1);expect(call.mock.calls.filter(([action])=>action==='claim')).toHaveLength(0);
 release({items:[]});await pending;await f.runOnce();expect(call.mock.calls.filter(([action])=>action==='account_due')).toHaveLength(2);
});
const globalOwner='00000000-0000-0000-0000-000000000000';
describe.skipIf(!hostedOwnedProof)('ordinary-owned v2 actual initialized app / fixed RPC / PostgREST / PG16-17',()=>{
 let pg:ReturnType<typeof postgresHarness>;
 const testOwners:string[]=[];
 afterAll(()=>{pg?.sql(`delete from ordinary_owned_private.controls where owner_id='${globalOwner}'`);});
 afterEach(()=>{pg?.before(undefined);for(const id of testOwners.splice(0))pg.sql(`delete from auth.users where id=${literal(id)}`);});
 beforeAll(()=>{
  pg=postgresHarness();expect(pg.sql("select to_regprocedure('public.ordinary_owned_media_v2(jsonb)') is not null")).toBe('t');
  // Synthetic approved operator policy, NOT production activation/storage proof.
  pg.sql(`insert into ordinary_owned_private.controls(owner_id,scope,state,policy_version,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified,capabilities) values('${globalOwner}','global','active','ordinary-owned-v2','synthetic-private',524288000,1099511627776,100,300,86400,true,'["meta:facebook:image","meta:facebook:video","threads:threads:image","instagram:instagram:image","linkedin:linkedin:image","linkedin-pages:linkedin:image","bluesky:bluesky:image"]')`);
 });
 async function fixture(trial=false){
  pg.faults.splice(0);pg.before(undefined);
  const ownerId=randomUUID();testOwners.push(ownerId);pg.sql(`insert into auth.users(id) values(${literal(ownerId)})`);
  const keys=createSupabaseApiKeyStore(pg.options),key=await keys.create('Synthetic shared-upload owner',ownerId,{billing:trial?{plan:'free',status:'active',source:'dashboard',trialStartedAt:new Date().toISOString(),trialExpiresAt:new Date(Date.now()+86400000).toISOString()}:{plan:'pro',status:'active',source:'stripe'}});
  const who={ownerId,keyId:key.id,keyFingerprint:fingerprintApiKey(key.key)},connections=createSupabaseConnectionsStore(pg.options),runtime=createSupabaseRuntimeStore(pg.options),store=createOrdinaryOwnedV2Store(pg.options);
  const credentials={userId:'synthetic-meta-user',accessToken:'synthetic-user-secret',tokenType:'long_lived',expiresIn:86400,defaultPageId:'123',expiresAt:new Date(Date.now()+86400000).toISOString(),pages:[{id:'123',name:'Synthetic Page',accessToken:'synthetic-page-secret'}]};
  const facebook=await connections.create({apiKeyId:who.keyFingerprint,provider:'meta',handle:'Synthetic-'+ownerId,credentials});
  const threads=await connections.create({apiKeyId:who.keyFingerprint,provider:'threads',handle:'Synthetic-'+ownerId,credentials:{userId:'789',accessToken:'synthetic-threads-secret',expiresAt:Date.now()+30*86400000}});
  const targets:OwnedTarget[]=[target('123',facebook.id),{provider:'threads',platform:'threads',connectionId:threads.id,targetKind:'account',targetId:'789'}];
  const objects=new Map<string,Buffer>(),native:Array<{url:string;body:string}>=[];
  const storage=vi.fn<typeof fetch>(async(url,init)=>{
   const u=new URL(String(url));expect(u.origin).toBe('https://storage.fixture.invalid');expect(init?.redirect).toBe('error');expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-storage-secret');
   const name=u.pathname.split('/synthetic-private/')[1],bytes=objects.get(name);
   return bytes?new Response(new Uint8Array(bytes),{headers:{'content-type':'image/jpeg','content-length':String(bytes.length)}}):new Response(null,{status:404});
  });
  const content=createOwnedV2Content({url:'https://storage.fixture.invalid',bucket:'synthetic-private',serviceRoleKey:'synthetic-storage-secret',fetchImpl:storage});
  const uploads={issue:vi.fn(async(asset:MediaAsset)=>{objects.set(asset.objectPath,Buffer.from(jpegBytes));return {url:`https://storage.fixture.invalid/storage/v1/object/upload/sign/synthetic-private/${asset.objectPath}?token=synthetic-upload`,token:'synthetic-upload',authorizationExpiresAt:asset.authorizationExpiresAt};})};
  const reads={sign:vi.fn(async(asset:MediaAsset)=>({url:`https://storage.fixture.invalid/${asset.objectPath}?synthetic-read`,expiresAt:Date.now()+180000})),validate:(_asset:MediaAsset,c:{expiresAt:number})=>c.expiresAt>Date.now()};
  const transport=vi.fn<typeof fetch>(async(url,init)=>{
   const u=new URL(String(url));expect(init?.redirect).toBe('error');expect(init?.signal).toBeDefined();expect(init?.method).toBe('POST');native.push({url:u.origin+u.pathname,body:String(init?.body??'')});
   if(u.hostname==='graph.facebook.com'&&u.pathname.endsWith('/123/photos'))return Response.json({id:'999',post_id:'123_456'});
   if(u.hostname==='graph.threads.net'&&u.pathname.endsWith('/789/threads'))return Response.json({id:'555'});
   if(u.hostname==='graph.threads.net'&&u.pathname.endsWith('/789/threads_publish'))return Response.json({id:'777'});
   throw Error('Unexpected synthetic native transport');
  });
  const send=vi.fn(createOwnedV2Sender({graphApiVersion:'v23.0',fetchImpl:transport}));
  keys.installOwnedUsageAccounting!(store);
  const canPublish=vi.fn(async(keyId:string,platform:string)=>(await keys.checkPublishAttempt(keyId,platform)).ok);
  const options={enabled:true,approvedCapabilities:['meta:facebook:image','meta:facebook:video','threads:threads:image'],browserConfiguration:{storageOrigin:'https://storage.fixture.invalid',bucket:'synthetic-private'},store,uploads,content,reads,resolver:createOwnedTargetResolver(connections,[createMetaProvider(),createThreadsProvider()],{fetchImpl:async()=>{throw Error('Unexpected fixture refresh transport');}}),send,canPublish};
  const feature=createOrdinaryOwnedV2Feature(options),fresh=()=>createOrdinaryOwnedV2Feature(options);
  const app=(current=feature)=>createApp({apiKeys:[],apiKeyStore:keys,connectionsStore:connections,runtimeStore:runtime,adapter:createTestAdapter(),ordinaryOwnedMediaV2:current});
  const reserve=async()=>{const r=await request(app()).post('/v1/owned-media').set('x-api-key',key.key).send({mime:'image/jpeg',bytes:jpegBytes.length}).expect(201);const id=r.body.asset.id as string;await request(app()).post(`/v1/owned-media/${id}/finalize`).set('x-api-key',key.key).expect(200);return id;};
  const body=(id:string,selected=targets)=>({protocol:'ordinary-owned-v2',mediaAssetIds:[id],text:'Synthetic group caption',targets:selected});
  const publish=(b:object,requestKey='owned-v2:'+randomUUID(),current=feature)=>request(app(current)).post('/v1/publish').set('x-api-key',key.key).set('Idempotency-Key',requestKey).send(b).on('response',r=>{if(r.status>=400)ownedProofDiagnostic('publish',r.status,r.body);});
  const status=(requestKey:string)=>request(app()).get('/v1/owned-media/command-status').set('x-api-key',key.key).set('Idempotency-Key',requestKey);
  const drain=async(current=feature)=>{for(let n=0;n<4;n++)await current.runOnce();};
  return {ownerId,keys,key,who,connections,runtime,store,facebook,threads,credentials,targets,objects,native,content,storage,uploads,reads,transport,send,canPublish,feature,fresh,app,reserve,body,publish,status,drain};
 }

 it('ordinary-owned v2 new eligible trial owner auto-enrolls once and one upload publishes two destinations with stable distinct valid child receipts',async()=>{
  const f=await fixture(true);expect(pg.sql(`select count(*) from ordinary_owned_private.controls where owner_id=${literal(f.ownerId)}`)).toBe('0');
  const id=await f.reserve(),key='owned-v2:trial';expect(pg.sql(`select count(*) from ordinary_owned_private.controls where owner_id=${literal(f.ownerId)}`)).toBe('1');
  await f.publish(f.body(id),key).expect(202);expect(f.native).toHaveLength(0);await f.drain();
  const result=await f.status(key).expect(200);expect(result.body.aggregate).toBe('published');expect(result.body.results).toHaveLength(2);
  expect(f.uploads.issue).toHaveBeenCalledOnce();expect(f.send).toHaveBeenCalledTimes(2);expect(f.native).toHaveLength(3);expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where owner_id=${literal(f.ownerId)} and accounting_recorded`)).toBe('2');
  expect((await f.keys.lookup(f.key.key))?.usage.publishAttempts).toBe(2);
  expect(pg.sql(`select count(*) from ordinary_owned_private.assets where owner_id=${literal(f.ownerId)}`)).toBe('1');
  expect(pg.sql(`select count(*) from ordinary_owned_private.commands where owner_id=${literal(f.ownerId)}`)).toBe('1');
  const receipts=pg.sql(`select publish_use_receipt from publish_jobs where api_key_id=${literal(f.key.id)} order by id`).split('\n');expect(receipts).toHaveLength(2);expect(new Set(receipts).size).toBe(2);for(const receipt of receipts)expect(receipt).toMatch(/^sfu_[a-f0-9]{64}$/u);
  await f.publish(f.body(id),key).expect(202);await f.drain();expect(f.send).toHaveBeenCalledTimes(2);expect(pg.sql(`select publish_use_receipt from publish_jobs where api_key_id=${literal(f.key.id)} order by id`).split('\n')).toEqual(receipts);
  for(const child of result.body.results){const job=await f.runtime.getJob!(child.jobId);expect(job?.mediaUrls).toEqual([]);expect(JSON.stringify(job)).not.toMatch(/https?:|synthetic-.*secret|targets/);}
 });
 it('ordinary-owned v2 concurrent same-key and reordered commands retain one atomic group; changed body and asset reuse never send',async()=>{
  const f=await fixture(),id=await f.reserve(),body=f.body(id),key='owned-v2:parallel';
  const responses=await Promise.all(Array.from({length:5},(_,i)=>f.publish(i%2?{...body,targets:[...body.targets].reverse()}:body,key)));
  expect(responses.every(r=>r.status===202)).toBe(true);expect(new Set(responses.map(r=>r.body.commandId)).size).toBe(1);
  await f.publish({...body,text:'Changed'},key).expect(409);const reuse=await f.publish(body,'owned-v2:other');expect(reuse.status).not.toBe(202);expect(f.native).toHaveLength(0);
  await f.drain();expect(f.send).toHaveBeenCalledTimes(2);await f.publish(body,key).expect(202);await f.drain(f.fresh());expect(f.send).toHaveBeenCalledTimes(2);
 });
 it('ordinary-owned v2 invalid member and duplicate native aliases leave zero children and unspent asset',async()=>{
  const f=await fixture(),id=await f.reserve();
  const alias=await f.connections.create({apiKeyId:f.who.keyFingerprint,provider:'meta',handle:'alias-'+f.ownerId,credentials:f.credentials});
  for(const selected of [[f.targets[0],target('123',alias.id)],[f.targets[0],{...f.targets[1],targetId:'999'}]]){const r=await f.publish(f.body(id,selected));expect(r.status).not.toBe(202);}
  expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where owner_id=${literal(f.ownerId)}`)).toBe('0');expect(pg.sql(`select consumed_command is null from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('t');expect(f.native).toHaveLength(0);
  await f.publish(f.body(id)).expect(202);
 });
 it('ordinary-owned v2 exact bounded authenticated preview returns retained bytes but never foreign or expired content',async()=>{
  const f=await fixture(),other=await fixture(),id=await f.reserve();
  const preview=await request(f.app()).get(`/v1/owned-media/assets/${id}/content`).set('x-api-key',f.key.key).expect(200);
  expect(preview.headers['content-type']).toMatch(/^image\/jpeg/);expect(preview.headers['cache-control']).toContain('no-store');expect(preview.headers['x-content-type-options']).toBe('nosniff');expect(Buffer.from(preview.body)).toEqual(jpegBytes);
  await request(other.app()).get(`/v1/owned-media/assets/${id}/content`).set('x-api-key',other.key.key).expect(404);
  pg.sql(`update ordinary_owned_private.assets set retention_at=clock_timestamp()-interval '1 second' where id=${literal(id)}`);
  const expired=await request(f.app()).get(`/v1/owned-media/assets/${id}/content`).set('x-api-key',f.key.key).expect(410);expect(JSON.stringify(expired.body)).toContain('media_expired');
 });
 it.each(['connection-delete','job-delete'])('ordinary-owned v2 %s scrubs only affected child, retains sibling purpose and never unspends asset',async kind=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:erase';const admitted=await f.publish(f.body(id),key).expect(202);
  const job=pg.sql(`select job_id from ordinary_owned_private.attempts where asset_id=${literal(id)} and connection_id=${literal(f.facebook.id)}`);
  if(kind==='connection-delete')pg.sql(`delete from connections where id=${literal(f.facebook.id)}`);else pg.sql(`delete from publish_jobs where id=${literal(job)}`);
  expect(pg.sql(`select state from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('verified');
  expect(pg.sql(`select identity_digest is null and command_digest is null and history_partial from ordinary_owned_private.commands where asset_id=${literal(id)}`)).toBe('t');
  expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where asset_id=${literal(id)} and state='erased' and connection_id is null and native_target_id is null and job_id is null`)).toBe('1');
  expect(pg.sql(`select count(*) from publish_jobs where original_request::text like ${literal('%'+f.facebook.id+'%')} and api_key_id=${literal(f.key.id)}`)).toBe('0');
  const partial=await f.store.call('status',{actor:f.who,commandId:admitted.body.commandId}) as {command:OwnedCommand};expect(partial.command.historyPartial).toBe(true);expect(partial.command.children).toHaveLength(1);expect(JSON.stringify(partial.command)).not.toContain(f.facebook.id);
  await f.drain(f.fresh());expect(f.send).toHaveBeenCalledOnce();expect(f.send.mock.calls[0][0].attempt.connectionId).toBe(f.threads.id);
  expect((await f.publish(f.body(id,[f.targets[1]]),key)).status).not.toBe(202);expect(f.send).toHaveBeenCalledOnce();
  pg.sql(`delete from connections where id=${literal(f.threads.id)}`);expect(pg.sql(`select state='erased' and owner_id is null and consumed_command is not null from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('t');
 });
 it.each(['revoke-reverse','token-reverse','native-reverse'])('ordinary-owned v2 scoped %s permanently fences A while B remains dispatchable',async kind=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:scoped';await f.publish(f.body(id),key).expect(202);
  const before=Number(pg.sql(`select ordinary_owned_security_generation from connections where id=${literal(f.facebook.id)}`));
  if(kind==='revoke-reverse')pg.sql(`update connections set status='revoked' where id=${literal(f.facebook.id)};update connections set status='active' where id=${literal(f.facebook.id)}`);
  else{const changed=structuredClone(f.credentials);if(kind==='token-reverse')changed.pages[0].accessToken='synthetic-replacement';else changed.pages[0].id='456';pg.sql(`update connections set credentials=${literal(changed)} where id=${literal(f.facebook.id)};update connections set credentials=${literal(f.credentials)} where id=${literal(f.facebook.id)}`);}
  expect(Number(pg.sql(`select ordinary_owned_security_generation from connections where id=${literal(f.facebook.id)}`))).toBeGreaterThan(before);
  await f.drain();expect(f.send).toHaveBeenCalledOnce();expect(f.send.mock.calls[0][0].attempt.connectionId).toBe(f.threads.id);
  const state=await f.status(key).expect(200);expect(state.body.aggregate).toBe('partial');expect(state.body.results.map((r:{state:string})=>r.state).sort()).toEqual(['not_attempted','published']);
 });
 it('ordinary-owned v2 legitimate trial-to-paid billing upgrade preserves issuing identity and ready child authority',async()=>{
  const f=await fixture(true),id=await f.reserve(),key='owned-v2:upgrade';await f.publish(f.body(id),key).expect(202);
  const generation=pg.sql(`select ordinary_owned_security_generation from api_keys where id=${literal(f.key.id)}`);
  pg.sql(`update api_keys set billing=billing||'{"plan":"pro","status":"active","source":"stripe"}'::jsonb where id=${literal(f.key.id)}`);
  expect(pg.sql(`select ordinary_owned_security_generation from api_keys where id=${literal(f.key.id)}`)).toBe(generation);
  await f.drain();expect((await f.status(key)).body.aggregate).toBe('published');expect(f.send).toHaveBeenCalledTimes(2);
 });
 it('ordinary-owned v2 expired preparation lease recovers, stale lease never begins, committed begin never recovers',async()=>{
  const f=await fixture(),id=await f.reserve();await f.publish(f.body(id,[f.targets[0]])).expect(202);
  const attemptId=pg.sql(`select id from ordinary_owned_private.attempts where asset_id=${literal(id)}`);
  const first=await f.store.call('claim',{attemptId}) as {leaseToken:string;readExpiresAt:number};expect(first.leaseToken).toBeTruthy();
  pg.sql(`update ordinary_owned_private.attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=${literal(attemptId)}`);
  const next=await f.store.call('claim',{attemptId}) as {leaseToken:string;readExpiresAt:number};expect(next.leaseToken).not.toBe(first.leaseToken);
  expect(await f.store.call('begin',{attemptId,leaseToken:first.leaseToken,readExpiresAt:first.readExpiresAt})).toMatchObject({allowed:false});
  const begun=await f.store.call('begin',{attemptId,leaseToken:next.leaseToken,readExpiresAt:next.readExpiresAt}) as {allowed:boolean;credentials:unknown};expect(begun.allowed).toBe(true);expect(begun.credentials).toEqual(f.credentials);
  expect(await f.store.call('begin',{attemptId,leaseToken:next.leaseToken,readExpiresAt:next.readExpiresAt})).toMatchObject({allowed:false});
  expect(await f.store.call('claim',{attemptId})).toBeNull();pg.sql(`update ordinary_owned_private.attempts set begin_expires_at=clock_timestamp()-interval '1 second' where id=${literal(attemptId)}`);
  expect(await f.store.call('claim',{attemptId})).toBeNull();expect(pg.sql(`select state from ordinary_owned_private.attempts where id=${literal(attemptId)}`)).toBe('unknown');expect(f.native).toHaveLength(0);
 });
 it.each(['begin','settle'])('ordinary-owned v2 committed %s response loss never duplicates any native transaction after restart',async action=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:lost-'+action;await f.publish(f.body(id,[f.targets[0]]),key).expect(202);
  pg.faults.push({action,stage:'after'});await f.feature.runOnce();expect(pg.faults).toHaveLength(0);
  const calls=action==='begin'?0:1;expect(f.send).toHaveBeenCalledTimes(calls);await f.drain(f.fresh());await f.publish(f.body(id,[f.targets[0]]),key).expect(202);await f.drain(f.fresh());expect(f.send).toHaveBeenCalledTimes(calls);
 });
 it('ordinary-owned v2 lost admission response is retained; restarted worker completes ready children without another admission',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:lost-admit';pg.faults.push({action:'admit',stage:'after'});await f.publish(f.body(id),key);expect(pg.faults).toHaveLength(0);expect(f.send).not.toHaveBeenCalled();
  await f.drain(f.fresh());await f.publish(f.body(id),key).expect(202);expect(f.send).toHaveBeenCalledTimes(2);expect(pg.sql(`select count(*) from ordinary_owned_private.commands where asset_id=${literal(id)}`)).toBe('1');
 });
 it('ordinary-owned v2 owner erasure purges all rich group identity and late worker cannot resurrect bytes or receipts',async()=>{
  const f=await fixture(),id=await f.reserve();await f.publish(f.body(id)).expect(202);pg.sql(`delete from auth.users where id=${literal(f.ownerId)}`);
  expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where asset_id=${literal(id)} and state='erased' and connection_id is null and native_target_id is null`)).toBe('2');
  expect(pg.sql(`select owner_id is null and key_id is null and identity_digest is null from ordinary_owned_private.commands where asset_id=${literal(id)}`)).toBe('t');
  await f.drain(f.fresh());expect(f.native).toHaveLength(0);expect(pg.sql(`select state='erased' and owner_id is null and consumed_command is not null from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('t');
 });

 it('ordinary-owned v2 concurrent keys share a finite owner upload cap without manual enrollment',async()=>{
  pg.sql(`update ordinary_owned_private.controls set owner_bytes=52428800 where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);
  try{
   const f=await fixture(),other=await f.keys.create('Synthetic second owner key',f.ownerId,{billing:{plan:'pro',status:'active',source:'stripe'}}),who={ownerId:f.ownerId,keyId:other.id,keyFingerprint:fingerprintApiKey(other.key)};
   const results=await Promise.allSettled([f.feature.reserve(f.who,{mime:'image/jpeg',bytes:jpegBytes.length}),f.feature.reserve(who,{mime:'image/jpeg',bytes:jpegBytes.length})]);
   expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(pg.sql(`select count(*) from ordinary_owned_private.assets where owner_id=${literal(f.ownerId)}`)).toBe('1');expect(pg.sql(`select count(*) from ordinary_owned_private.controls where owner_id=${literal(f.ownerId)}`)).toBe('1');
  }finally{pg.sql(`update ordinary_owned_private.controls set owner_bytes=524288000 where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);}
 });
 it('ordinary-owned v2 global HOLD refuses new eligible owner upload without issuing a capability',async()=>{
  const f=await fixture(true);pg.sql(`update ordinary_owned_private.controls set state='hold' where scope='global'`);
  try{await expect(f.feature.reserve(f.who,{mime:'image/jpeg',bytes:jpegBytes.length})).rejects.toThrow();expect(f.uploads.issue).not.toHaveBeenCalled();expect(pg.sql(`select count(*) from ordinary_owned_private.controls where owner_id=${literal(f.ownerId)}`)).toBe('0');}
  finally{pg.sql(`update ordinary_owned_private.controls set state='active' where scope='global'`);}
 });
 it('ordinary-owned v2 group dispatch cap is atomic and a fourth concurrent child cannot claim',async()=>{
  const f=await fixture();const pages=Array.from({length:4},(_,i)=>({id:String(123+i),name:'Synthetic '+i,accessToken:'synthetic-page-secret'}));
  pg.sql(`update connections set credentials=jsonb_set(credentials,'{pages}',${literal(pages)}) where id=${literal(f.facebook.id)}`);
  const id=await f.reserve();await f.publish(f.body(id,pages.map(p=>target(p.id,f.facebook.id)))).expect(202);
  const ids=pg.sql(`select id from ordinary_owned_private.attempts where asset_id=${literal(id)} order by id`).split('\n');
  const claims=await Promise.all(ids.map(attemptId=>f.store.call('claim',{attemptId})));expect(claims.filter(Boolean)).toHaveLength(3);expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where asset_id=${literal(id)} and state='preparing'`)).toBe('3');expect(f.send).not.toHaveBeenCalled();
 });
 it('ordinary-owned v2 fixed trusted refresh CAS preserves security generation but direct forged transitions cannot',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:refresh';await f.publish(f.body(id,[f.targets[0]]),key).expect(202);
  const generation=Number(pg.sql(`select ordinary_owned_security_generation from connections where id=${literal(f.facebook.id)}`)),revision=Number(pg.sql(`select ordinary_owned_credential_revision from connections where id=${literal(f.facebook.id)}`));
  const patch={pages:[{...f.credentials.pages[0],accessToken:'synthetic-fresh-page-token'}],expiresAt:new Date(Date.now()+172800000).toISOString()};
  // This is the privileged SQL CAS boundary; provider HTTPS verification has its
  // own captured transport tests. No browser 'verified:true' flag is invented.
  const captured=await f.store.call('refresh_capture',{connectionId:f.facebook.id,keyFingerprint:f.who.keyFingerprint}) as Record<string,unknown>;expect(captured.state).toBe('captured');
  const refreshed=await f.store.call('refresh',{...captured,patch});
  expect(refreshed).toMatchObject({changed:true,securityGeneration:generation,credentialRevision:revision+1});
  expect(await f.store.call('refresh',{...captured,patch})).toMatchObject({changed:false});
  expect(()=>pg.sql(`set role service_role;update ordinary_owned_private.controls set refresh_transition='{}' where owner_id=${literal(f.ownerId)}`)).toThrow();
  expect(()=>pg.sql(`set role authenticated;select public.ordinary_owned_media_v2('{"action":"claim"}')`)).toThrow();
  await f.drain();expect(f.send).toHaveBeenCalledOnce();expect(f.send.mock.calls[0][0].credentials.pages).toEqual(patch.pages);expect((await f.status(key)).body.aggregate).toBe('published');
 });
 it('ordinary-owned v2 unknown read signing exposure is retained; expired unbegun lease recovers without claiming a native retry',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:read-unknown';await f.publish(f.body(id,[f.targets[0]]),key).expect(202);
  f.reads.sign.mockRejectedValueOnce(Error('Synthetic read issuance unknown'));await f.feature.runOnce();expect(f.send).not.toHaveBeenCalled();
  expect(pg.sql(`select read_horizon is not null from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('t');
  pg.sql(`update ordinary_owned_private.attempts set lease_expires_at=clock_timestamp()-interval '1 second' where asset_id=${literal(id)} and state='preparing'`);
  await f.drain(f.fresh());expect(f.send).toHaveBeenCalledOnce();expect((await f.status(key)).body.aggregate).toBe('published');
 });
 it('ordinary-owned v2 shared preview exposure is capped by original retention and closing cleanup never reopens',async()=>{
  const f=await fixture(),id=await f.reserve();await f.publish(f.body(id)).expect(202);
  pg.sql(`update ordinary_owned_private.assets set retention_at=clock_timestamp()+interval '20 seconds',read_horizon=null where id=${literal(id)}`);
  const preview=await f.store.call('preview',{actor:f.who,assetId:id}) as {status:string;expiresAt:number};expect(preview.status).toBe('available');
  expect(pg.sql(`select read_horizon<=retention_at from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('t');
  await f.feature.cancel(f.who,id);expect(await f.store.call('preview',{actor:f.who,assetId:id})).toMatchObject({status:'expired'});
  await f.drain();expect(f.send).not.toHaveBeenCalled();expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where asset_id=${literal(id)} and state='not_attempted'`)).toBe('2');
 });

 it('ordinary-owned v2 current URL alternative is unchanged while owned provenance cannot downgrade',async()=>{
  const f=await fixture();const before=pg.commands.length;
  const response=await request(f.app()).post('/v1/publish').set('x-api-key',f.key.key).send({accountId:'acct_test',platform:'instagram',text:'Synthetic URL alternative',mediaUrls:['https://example.invalid/image.jpg'],scheduledAt:null}).expect(202);
  expect(response.body.provider).toBe('mock');expect(response.body.jobId).toMatch(/^job_/);expect(f.send).not.toHaveBeenCalled();expect(f.uploads.issue).not.toHaveBeenCalled();expect(pg.commands.slice(before)).not.toContain('admit');
  const id=await f.reserve(),key='owned-v2:provenance';const group=await f.publish(f.body(id),key).expect(202);
  await request(f.app()).post('/v1/publish').set('x-api-key',f.key.key).set('Idempotency-Key','generic').send(f.body(id)).expect(400);
  for(const child of group.body.results){await request(f.app()).post('/v1/publish/replay/'+child.jobId).set('x-api-key',f.key.key).expect(409);expect(()=>pg.sql(`set role service_role;update publish_jobs set status='scheduled',scheduled_at=now(),original_request='{}' where id=${literal(child.jobId)}`)).toThrow();}
  expect(f.send).not.toHaveBeenCalled();
 });
 it('ordinary-owned v2 global upload cap is atomic across otherwise eligible owners',async()=>{
  const one=await fixture(),two=await fixture();const occupied=Number(pg.sql("select coalesce(sum(reserved_bytes),0) from ordinary_owned_private.assets where cleanup_state<>'removed'"));
  pg.sql(`update ordinary_owned_private.controls set owner_bytes=52428800,global_bytes=${occupied+52428800} where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);
  try{const results=await Promise.allSettled([one.feature.reserve(one.who,{mime:'image/jpeg',bytes:jpegBytes.length}),two.feature.reserve(two.who,{mime:'image/jpeg',bytes:jpegBytes.length})]);expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);}
  finally{pg.sql(`update ordinary_owned_private.controls set owner_bytes=524288000,global_bytes=1099511627776 where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);}
 });

 it('ordinary-owned v2 real lock-cycle retry rechecks committed scoped revocation before native effects',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:deadlock';await f.publish(f.body(id,[f.targets[0]]),key).expect(202);
  const before=Number(pg.sql("select deadlocks from pg_stat_database where datname=current_database()"));let writer:Promise<string>|undefined;
  pg.before(async action=>{if(action!=='begin')return;pg.before(undefined);
   writer=pg.concurrentSql(`begin;set local deadlock_timeout='10s';set local application_name='ordinary_owned_v2_deadlock';select id from api_keys where id=${literal(f.key.id)} for update;
    do $barrier$ declare deadline timestamptz:=clock_timestamp()+interval '5 seconds';begin loop perform pg_stat_clear_snapshot();exit when exists(select 1 from pg_stat_activity where usename='ordinary_owned_test_authenticator' and query like '%ordinary_owned_media_v2%' and pg_backend_pid()=any(pg_blocking_pids(pid)));if clock_timestamp()>deadline then raise exception 'synthetic_blocker_not_observed';end if;perform pg_sleep(0.02);end loop;end $barrier$;
    select id from auth.users where id=${literal(f.ownerId)} for update;update connections set status='revoked' where id=${literal(f.facebook.id)};commit;`);
   await pg.awaitLock('ordinary_owned_v2_deadlock');
  });
  await f.feature.runOnce();await writer;await pg.awaitDeadlockCount(before+1);expect(f.native).toHaveLength(0);expect(pg.sql(`select status from connections where id=${literal(f.facebook.id)}`)).toBe('revoked');
  pg.sql(`update ordinary_owned_private.attempts set lease_expires_at=clock_timestamp()-interval '1 second' where asset_id=${literal(id)} and state='preparing'`);await f.drain(f.fresh());
  expect((await f.status(key)).body.aggregate).toBe('not_sent');await f.publish(f.body(id,[f.targets[0]]),key).expect(202);await f.drain(f.fresh());expect(f.native).toHaveLength(0);
 },20000);
 it.each(['lookup','admit','settle','cancel'])('ordinary-owned v2 cannot be addressed through v1 %s even with alternate UUID spelling',async action=>{
  const f=await fixture(),id=await f.reserve();await f.publish(f.body(id,[f.targets[0]])).expect(202);
  const aid=pg.sql(`select id from ordinary_owned_private.attempts where asset_id=${literal(id)}`),legacy=createOrdinaryOwnedStore(pg.options);
  const subject=action==='settle'?aid:id;for(const ref of [subject,subject.toUpperCase(),subject.replaceAll('-',''),'{'+subject+'}']){const refs=action==='settle'?{attemptId:ref}:action==='cancel'?{assetId:ref}:{request:{mediaAssetIds:[ref]}};await expect(legacy.call(action,{actor:f.who,...refs,identityDigest:'a'.repeat(64),commandDigest:'b'.repeat(64),outcome:'published',nativeReceiptId:'123_456'})).rejects.toThrow();}
  expect(pg.sql(`select state from ordinary_owned_private.assets where id=${literal(id)}`)).toBe('verified');expect(pg.sql(`select state from ordinary_owned_private.attempts where id=${literal(aid)}`)).toBe('ready');expect(f.native).toHaveLength(0);
 });
 it('ordinary-owned v2 owner HOLD then active cannot resurrect old command or asset generation',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:owner-hold';await f.publish(f.body(id),key).expect(202);
  const before=Number(pg.sql(`select security_generation from ordinary_owned_private.controls where owner_id=${literal(f.ownerId)}`));pg.sql(`update ordinary_owned_private.controls set state='hold' where owner_id=${literal(f.ownerId)};update ordinary_owned_private.controls set state='active' where owner_id=${literal(f.ownerId)}`);
  expect(Number(pg.sql(`select security_generation from ordinary_owned_private.controls where owner_id=${literal(f.ownerId)}`))).toBeGreaterThan(before);await f.drain();expect(f.native).toHaveLength(0);expect((await f.status(key)).body.aggregate).toBe('not_sent');
  const fresh=await f.reserve();await f.publish(f.body(fresh),'owned-v2:after-hold').expect(202);await f.drain();expect(f.send).toHaveBeenCalledTimes(2);
 });
 it.each(['', ' \n\t '])('ordinary-owned v2 LinkedIn caption %j rejects the entire group with422 before admission',async text=>{
  const f=await fixture(),id=await f.reserve(),selected=[f.targets[0],{provider:'linkedin',platform:'linkedin',connectionId:randomUUID(),targetKind:'member',targetId:'urn:li:person:synthetic'}];
  await f.publish({...f.body(id,selected),text}).expect(422);expect(pg.sql(`select count(*) from ordinary_owned_private.commands where asset_id=${literal(id)}`)).toBe('0');expect(f.native).toHaveLength(0);
 });
 it.each(['denied','unknown'])('ordinary-owned v2 ordinary entitlement %s immediately before begin cannot send',async mode=>{
  const f=await fixture(),id=await f.reserve();await f.publish(f.body(id,[f.targets[0]])).expect(202);if(mode==='denied')f.canPublish.mockResolvedValue(false);else f.canPublish.mockRejectedValue(Error('Synthetic entitlement unavailable'));
  const start=pg.commands.length;await f.feature.runOnce();expect(pg.commands.slice(start)).not.toContain('begin');expect(f.native).toHaveLength(0);expect(pg.sql(`select state from ordinary_owned_private.attempts where asset_id=${literal(id)}`)).toBe('preparing');
 });
 it('ordinary-owned v2 full signer TTL must fit retention before any read capability is issued',async()=>{
  const f=await fixture(),id=await f.reserve(),key='owned-v2:ttl-cutoff';await f.publish(f.body(id,[f.targets[0]]),key).expect(202);pg.sql(`update ordinary_owned_private.assets set retention_at=clock_timestamp()+interval '120 seconds' where id=${literal(id)}`);
  await f.drain();expect(f.reads.sign).not.toHaveBeenCalled();expect(f.native).toHaveLength(0);expect((await f.status(key)).body.aggregate).toBe('not_sent');
 });
 it('ordinary-owned v2 existing active internal free entitlement remains eligible without a trial',async()=>{
  const f=await fixture();pg.sql(`update api_keys set billing='{"plan":"free","status":"active","source":"internal"}' where id=${literal(f.key.id)}`);expect((await f.keys.checkPublishAttempt(f.key.id,'facebook')).ok).toBe(true);
  const id=await f.reserve();await f.publish(f.body(id,[f.targets[0]])).expect(202);await f.drain();expect(f.send).toHaveBeenCalledOnce();
 });
 it.each([true,false])('ordinary-owned v2 expired reservation releases pending slot but capacity remains charged: spare=%s',async spare=>{
  pg.sql(`update ordinary_owned_private.controls set pending_limit=1,owner_bytes=${spare?104857600:52428800} where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);
  try{const f=await fixture(),old=await f.feature.reserve(f.who,{mime:'image/jpeg',bytes:jpegBytes.length}),claim=randomUUID();await f.store.call('claim_verify',{actor:f.who,assetId:old.asset.id,claim});pg.sql(`update ordinary_owned_private.assets set authorization_expires_at=clock_timestamp()-interval '1 second',issuance_deadline=clock_timestamp()-interval '1 second' where id=${literal(old.asset.id)}`);
   if(spare)expect((await f.feature.reserve(f.who,{mime:'image/jpeg',bytes:jpegBytes.length})).asset.id).not.toBe(old.asset.id);else await expect(f.feature.reserve(f.who,{mime:'image/jpeg',bytes:jpegBytes.length})).rejects.toThrow();
   const late=await f.store.call('finish_verify',{actor:f.who,assetId:old.asset.id,claim,verified:true,sha256:'a'.repeat(64),width:640,height:640}) as {asset?:{status:string}};expect(late.asset?.status).not.toBe('verified');
   expect(await f.store.call('sign_upload',{actor:f.who,assetId:old.asset.id})).toMatchObject({asset:null});expect(pg.sql(`select reserved_bytes=52428800 and cleanup_state<>'removed' from ordinary_owned_private.assets where id=${literal(old.asset.id)}`)).toBe('t');
  }finally{pg.sql(`update ordinary_owned_private.controls set pending_limit=100,owner_bytes=524288000 where scope='global';update ordinary_owned_private.controls set state='active' where scope='global'`);}
 });
 it('ordinary-owned v2 verified bytes survive upload capability expiry before retention',async()=>{
  const f=await fixture(),id=await f.reserve();pg.sql(`update ordinary_owned_private.assets set authorization_expires_at=clock_timestamp()-interval '1 second' where id=${literal(id)}`);await f.publish(f.body(id,[f.targets[0]])).expect(202);await f.drain();expect(f.send).toHaveBeenCalledOnce();
 });
 it('ordinary-owned v2 shared ordinary URL and child accounting is atomic under concurrency and response loss',async()=>{
  const f=await fixture(),id=await f.reserve();pg.sql(`update api_keys set usage=usage||'{"customPreserved":"fixture"}' where id=${literal(f.key.id)}`);await f.publish(f.body(id)).expect(202);
  pg.faults.push({action:'accounted',stage:'after'});const [url]=await Promise.all([request(f.app()).post('/v1/publish').set('x-api-key',f.key.key).send({accountId:'acct_test',platform:'instagram',text:'Synthetic URL job',mediaUrls:['https://example.invalid/image.jpg']}),f.drain()]);expect(url.status).toBe(202);await f.drain(f.fresh());expect(f.send).toHaveBeenCalledTimes(2);
  const ids=pg.sql(`select id from ordinary_owned_private.attempts where asset_id=${literal(id)}`).split('\n');await Promise.all([...ids.map(attemptId=>f.store.call('accounted',{attemptId})),f.keys.recordPublishJobSuccess!(f.key.id,'instagram',url.body.jobId)]);
  expect((await f.keys.lookup(f.key.key))?.usage.publishAttempts).toBe(3);expect(pg.sql(`select usage->>'customPreserved' from api_keys where id=${literal(f.key.id)}`)).toBe('fixture');
  expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where asset_id=${literal(id)} and accounting_recorded`)).toBe('2');expect(pg.sql(`select ordinary_usage_recorded from publish_jobs where id=${literal(url.body.jobId)}`)).toBe('t');
 });
 it('ordinary-owned v2 accounting loss before commit is recovered by sweep without another native attempt',async()=>{
  const f=await fixture(),id=await f.reserve();await f.publish(f.body(id,[f.targets[0]])).expect(202);pg.faults.push({action:'accounted',stage:'before'});await f.feature.runOnce();expect(f.send).toHaveBeenCalledOnce();expect((await f.keys.lookup(f.key.key))?.usage.publishAttempts).toBe(0);
  await f.drain(f.fresh());expect(f.send).toHaveBeenCalledOnce();expect((await f.keys.lookup(f.key.key))?.usage.publishAttempts).toBe(1);
 });
 it.each(['erase','revoke'])('ordinary-owned v2 pending accounting after %s cannot create usage or resurrect history',async kind=>{
  const f=await fixture(),id=await f.reserve();await f.publish(f.body(id,[f.targets[0]])).expect(202);pg.faults.push({action:'accounted',stage:'before'});await f.feature.runOnce();const aid=pg.sql(`select id from ordinary_owned_private.attempts where asset_id=${literal(id)}`);
  if(kind==='erase')pg.sql(`delete from publish_jobs where id=(select job_id from ordinary_owned_private.attempts where id=${literal(aid)})`);else pg.sql(`update api_keys set revoked_at=clock_timestamp() where id=${literal(f.key.id)}`);
  await f.store.call('accounted',{attemptId:aid});await f.drain(f.fresh());expect(pg.sql(`select usage->>'publishAttempts' from api_keys where id=${literal(f.key.id)}`)).toBe('0');expect(f.send).toHaveBeenCalledOnce();
 });
 it('ordinary-owned v2 refresh capture ignores upload HOLD but enforces owner/key generations and exact CAS',async()=>{
  const f=await fixture();await f.reserve();pg.sql(`update ordinary_owned_private.controls set state='hold' where owner_id=${literal(f.ownerId)};update ordinary_owned_private.controls set state='hold' where scope='global';update api_keys set billing=billing||'{"status":"canceled"}' where id=${literal(f.key.id)}`);
  try{const capture=await f.store.call('refresh_capture',{connectionId:f.facebook.id,keyFingerprint:f.who.keyFingerprint}) as Record<string,unknown>;expect(capture.state).toBe('captured');const patch={accessToken:'synthetic-fresh-user-token'};
   for(const changed of [{expectedOwnerSecurityGeneration:Number(capture.expectedOwnerSecurityGeneration)+1},{expectedKeySecurityGeneration:Number(capture.expectedKeySecurityGeneration)+1},{expectedCredentialRevision:Number(capture.expectedCredentialRevision)+1},{actor:{...f.who,ownerId:randomUUID()}}]){const result=await f.store.call('refresh',{...capture,...changed,patch}).catch(()=>({changed:false}));expect(result).toMatchObject({changed:false});}
   expect(await f.store.call('refresh',{...capture,patch})).toMatchObject({changed:true});expect(await f.store.call('refresh',{...capture,patch})).toMatchObject({changed:false});
   const next=await f.store.call('refresh_capture',{connectionId:f.facebook.id,keyFingerprint:f.who.keyFingerprint}) as Record<string,unknown>;pg.sql(`update api_keys set revoked_at=clock_timestamp() where id=${literal(f.key.id)}`);await expect(f.store.call('refresh',{...next,patch:{accessToken:'another-synthetic-token'}})).rejects.toThrow();
  }finally{pg.sql(`update ordinary_owned_private.controls set state='active' where scope='global'`);}
 });
 it('ordinary-owned v2 upload HOLD preserves actual mounted Threads URL refresh and native publish through shared stores',async()=>{
  const f=await fixture();await f.reserve();f.connections.installOwnedCredentialRefresh!(f.store);
  pg.sql(`update connections set credentials=jsonb_set(credentials,'{expiresAt}',to_jsonb((extract(epoch from clock_timestamp())*1000+1000)::bigint)) where id=${literal(f.threads.id)};update ordinary_owned_private.controls set state='hold' where owner_id=${literal(f.ownerId)};update ordinary_owned_private.controls set state='hold' where scope='global'`);
  const security=pg.sql(`select ordinary_owned_security_generation from connections where id=${literal(f.threads.id)}`),revision=Number(pg.sql(`select ordinary_owned_credential_revision from connections where id=${literal(f.threads.id)}`));const calls:Array<{path:string;method:string;body:string}>=[];
  const transport:typeof fetch=async(url,init)=>{const u=new URL(String(url));expect(u.origin).toBe('https://graph.threads.net');calls.push({path:u.pathname,method:init?.method??'GET',body:String(init?.body??'')});
   if(u.pathname.endsWith('/debug_token'))return Response.json({data:{is_valid:true,user_id:'789',app_id:'synthetic-app',scopes:['threads_basic','threads_content_publish']}});
   if(u.pathname.endsWith('/refresh_access_token'))return Response.json({access_token:'synthetic-fresh-threads-token',expires_in:5184000});
   if(u.pathname.endsWith('/789/threads'))return Response.json({id:'800'});if(u.pathname.endsWith('/789/threads_publish'))return Response.json({id:'801'});throw Error('Unexpected synthetic refresh/native path');};
  const provider=createThreadsProvider({appId:'synthetic-app',appSecret:'synthetic-app-secret',redirectUri:'https://fixture.invalid/callback',connectionsStore:f.connections,resolveCredentials:id=>f.connections.getCredentials(id),fetchImpl:transport});
  const app=createApp({apiKeys:[],apiKeyStore:f.keys,connectionsStore:f.connections,runtimeStore:f.runtime,adapter:createTestAdapter(),providerRegistry:createProviderRegistry({providers:[provider]}),ordinaryOwnedMediaV2:f.feature});
  try{const result=await request(app).post('/v1/publish').set('x-api-key',f.key.key).send({provider:'threads',platform:'threads',accountId:f.threads.id,connectionId:f.threads.id,text:'Synthetic URL publish during upload HOLD',mediaUrls:['https://example.invalid/photo.jpg']}).expect(202);expect(result.body.providerPostId).toBe('801');
   expect(calls.filter(c=>c.path.endsWith('/debug_token'))).toHaveLength(2);expect(calls.filter(c=>c.path.endsWith('/refresh_access_token'))).toHaveLength(1);expect(calls.filter(c=>c.method==='POST')).toHaveLength(2);expect(calls.filter(c=>c.method==='POST').every(c=>c.body.includes('synthetic-fresh-threads-token'))).toBe(true);
   expect(pg.sql(`select ordinary_owned_security_generation from connections where id=${literal(f.threads.id)}`)).toBe(security);expect(Number(pg.sql(`select ordinary_owned_credential_revision from connections where id=${literal(f.threads.id)}`))).toBe(revision+1);expect((await f.connections.getCredentials(f.threads.id))?.accessToken).toBe('synthetic-fresh-threads-token');expect((await f.keys.lookup(f.key.key))?.usage.publishAttempts).toBe(1);expect(f.send).not.toHaveBeenCalled();
  }finally{pg.sql(`update ordinary_owned_private.controls set state='active' where scope='global'`);}
 });
 it.each(['owner-ban-reverse','key-revoke-reverse'])('ordinary-owned v2 real %s after refresh capture defeats commit despite restored current values',async kind=>{
  const f=await fixture();await f.reserve();f.connections.installOwnedCredentialRefresh!(f.store);const original=(await f.connections.getCredentials(f.threads.id))!;const capture=await f.connections.captureCredentialRefresh!(f.threads.id,original);expect(capture).toBeTruthy();
  if(kind==='owner-ban-reverse')pg.sql(`update auth.users set banned_until=clock_timestamp()+interval '1 hour' where id=${literal(f.ownerId)};update auth.users set banned_until=null where id=${literal(f.ownerId)}`);else pg.sql(`update api_keys set revoked_at=clock_timestamp() where id=${literal(f.key.id)};update api_keys set revoked_at=null where id=${literal(f.key.id)}`);
  expect(await f.connections.commitCredentialRefresh!(capture!,{accessToken:'synthetic-should-not-persist'})).toBe(false);expect(await f.connections.getCredentials(f.threads.id)).toEqual(original);expect(f.native).toHaveLength(0);
 });

});
