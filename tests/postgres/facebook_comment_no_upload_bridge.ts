/** Actual startup/adapters/createApp/scheduler -> fresh socket-only PostgreSQL.
 * Full composed SQL, empty inaccessible media metadata, no bucket or media policy.
 * All HTTP is synthetic. Test-only readiness is NOT production adoption proof. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import supertest from 'supertest';
import {createApp} from '../../src/app.js';
import {createMemoryApiKeyStore,fingerprintApiKey} from '../../src/lib/api-key-store.js';
import {createMemoryRuntimeStore,type PublishJob,type RuntimeStore} from '../../src/lib/runtime-store.js';
import {createMemoryConnectionsStore} from '../../src/lib/connections-store.js';
import {createProviderRegistry} from '../../src/providers/registry.js';
import {createMetaProvider} from '../../src/providers/meta.js';
import {initializePublishQuota} from '../../src/lib/publish-quota-startup.js';
import {initializeFacebookFirstCommentRuntime} from '../../src/lib/facebook-first-comment-startup.js';
import {createSupabasePublishingReadinessReader} from '../../src/lib/supabase-publish-command-query.js';
import {createSupabaseFacebookLifecycleRpc} from '../../src/lib/supabase-facebook-lifecycle-store.js';
import {QUOTA_POLICY_HASH} from '../../src/lib/publish-quota-policy.js';
import {readMediaOperationsAdmission} from '../../src/lib/media-operations-readiness.js';
import {createMediaUploadFeature} from '../../src/lib/media-upload-feature.js';
import {runScheduledPublishTick} from '../../src/lib/scheduled-publish.js';
import {createTestAdapter} from '../helpers.js';

let stage='bootstrap';
process.on('uncaughtException',(e:unknown)=>{const code=e&&typeof e==='object'?(e as {code?:unknown}).code:undefined;const category=code==='ERR_ASSERTION'?'assertion':code==='ERR_MODULE_NOT_FOUND'||code==='MODULE_NOT_FOUND'?'module_missing':e&&typeof e==='object'&&'status'in e?'subprocess':'unknown';process.stderr.write(`NO_UPLOAD_COMMENT_BRIDGE_FAILURE stage=${stage} category=${category}\n`);process.exit(1);});
let forbiddenCalls=0,storageCalls=0,ownedMediaCalls=0,ordinaryCalls=0;
globalThis.fetch=async()=>{forbiddenCalls++;throw Error('fixture_external_network_forbidden');};
const psql=JSON.parse(process.env.NO_UPLOAD_COMMENT_PSQL??'null') as string[];
assert(Array.isArray(psql)&&psql.every(v=>typeof v==='string')&&psql[0].endsWith('/psql'));
const socket=psql[psql.indexOf('-h')+1];assert(socket?.startsWith('/tmp/')&&socket.endsWith('/socket'));
function db(sql:string,args:unknown[]=[],service=false):string{return execFileSync(psql[0],[...psql.slice(1),...args.flatMap((v,i)=>['-v',`v${i}=${v!==null&&typeof v==='object'?JSON.stringify(v):String(v)}`])],{input:(service?'set role service_role;\n':'')+sql,encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024,stdio:['pipe','pipe','pipe']}).trim();}
assert.equal(db("select current_database()='postgres' and current_user='postgres' and session_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and current_setting('server_version_num')::int between 160000 and 179999;"),'t');
const mediaTables=['public.media_assets','public.media_asset_job_refs','public.media_asset_retired_paths','public.media_dispatch_claims','public.media_dispatch_retired_jobs','public.media_publish_request_admissions','media_operations_private.policies','media_operations_private.asset_origins','media_operations_private.dispatches','media_operations_private.reads','media_operations_private.cleanups','media_operations_private.signing','media_operations_private.upload_signing'];
function emptyMedia(){assert.equal(db("select to_regnamespace('storage') is null"),'t');for(const table of mediaTables)assert.equal(db('select count(*) from '+table),'0',table);}
const publishingRpcNames=new Set(["fb_comment_admit_intent", "fb_comment_admit_publication", "fb_comment_begin_dispatch", "fb_comment_cancel", "fb_comment_claim", "fb_comment_confirm_publication", "fb_comment_finish", "fb_comment_inspect_claim", "fb_comment_inspect_due", "fb_comment_inspect_intent", "fb_comment_inspect_publication", "fb_comment_request_account", "fb_comment_request_account_due", "fb_comment_request_admit", "fb_comment_request_cancel", "fb_comment_request_capabilities", "fb_comment_request_comment_due", "fb_comment_request_due", "fb_comment_request_hold_due", "fb_comment_request_inspect", "fb_comment_request_lookup", "fb_comment_request_parent_due", "fb_comment_request_recheck", "fb_comment_request_status", "fb_comment_request_status_by_key", "publish_quota_accept", "publish_quota_account", "publish_quota_account_due", "publish_quota_begin", "publish_quota_bind_x", "publish_quota_cancel", "publish_quota_cancel_job", "publish_quota_command_admit", "publish_quota_command_lookup", "publish_quota_command_status", "publish_quota_inspect", "publish_quota_inspect_intake", "publish_quota_inspect_operation", "publish_quota_inspect_scheduled", "publish_quota_intake_due", "publish_quota_reject_undispatched", "publish_quota_reserve", "publish_quota_status", "publish_quota_unknown", "publish_quota_x_due", "fb_publishing_runtime_readiness"]);
const erasureNames=new Set(['fb_erase_readiness','fb_erase_begin','fb_erase_finalize','fb_erase_status']);
const rpcCalls:string[]=[];let loseRpc:string|undefined;let oauthCalls=0;
const response=(value:unknown)=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
async function namedRpc(name:string,args:Record<string,unknown>):Promise<unknown>{
 assert(publishingRpcNames.has(name)||erasureNames.has(name));rpcCalls.push(name);
 const specs=JSON.parse(db("select jsonb_agg(jsonb_build_object('names',p.proargnames,'types',(select jsonb_agg(format_type(t,null) order by ord) from unnest(p.proargtypes::oid[]) with ordinality a(t,ord)))) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=:'v0';",[name])) as Array<{names:string[]|null;types:string[]|null}>;
 assert.equal(specs.length,1);const fields=specs[0].names??[],types=specs[0].types??[];
 assert.deepEqual(Object.keys(args).sort(),[...fields].sort());assert.equal(fields.length,types.length);
 assert(fields.every(x=>/^[a-z_]+$/.test(x)));assert(types.every(x=>['text','uuid','jsonb','integer'].includes(x)));
 const vals=fields.map(x=>args[x]),params=vals.map((v,i)=>fields[i]+' => '+(v===null?'NULL':`:'v${i}'`)+'::'+types[i]).join(',');
 const result=JSON.parse(db(`select coalesce(to_jsonb(public.${name}(${params})),'null'::jsonb);`,vals,true));
 if(name===loseRpc){loseRpc=undefined;throw Error('synthetic_lost_committed_response');}return result;
}
type Case={name:string;owner:string;key:string;fp:string;rawKey:string;pub:string;comments:string;subject:string;request:Record<string,unknown>;parents:number;commentSends:number;image:boolean;unknownParent?:boolean;unknownComment?:boolean};
const cases=new Map<string,Case>(),postCases=new Map<string,Case>();
let textParents=0,httpsImageParents=0,commentsSent=0;
const origin='https://no-upload-fixture.invalid';
const transport:typeof fetch=async(input,init={})=>{
 const u=new URL(String(input));assert.equal(init.redirect,'error');
 if(u.pathname.startsWith('/storage/')){storageCalls++;throw Error('storage_forbidden');}
 if(u.origin===origin&&u.pathname.startsWith('/rest/v1/rpc/')){
  assert.equal(init.method,'POST');assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-no-upload-service');
  const name=u.pathname.split('/').at(-1)!;if(name.startsWith('fb_oauth_'))oauthCalls++;
  if(!publishingRpcNames.has(name)&&!erasureNames.has(name)){ownedMediaCalls++;throw Error('media_rpc_forbidden');}
  return response(await namedRpc(name,JSON.parse(String(init.body))));
 }
 if(u.origin==='https://graph.facebook.com'){
  assert.equal(init.method,'POST');const body=JSON.parse(String(init.body)) as {message:string;url?:string};
  if(u.pathname.endsWith('/comments')){
   const id=u.pathname.split('/').at(-2)!,c=postCases.get(id);assert(c);assert.equal(body.message,'Comment '+c.name);
   assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-comment-page');
   c.commentSends++;commentsSent++;if(c.unknownComment)throw Error('synthetic_comment_response_lost');return response({id:'123_'+(9000+commentsSent)});
  }
  const c=cases.get(body.message);assert(c);assert.equal(u.pathname,'/v22.0/123/'+(c.image?'photos':'feed'));
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-parent-page');
  if(c.image){assert.equal(body.url,'https://static.example.invalid/synthetic.jpg');httpsImageParents++;}else{assert.equal(body.url,undefined);textParents++;}
  // Native publication follows the committed shared authority, never a media operation.
  assert.equal(db("select count(*) from first_comment_authority.publication_operations p join first_comment_authority.requests r using(job_id) where r.key_id=:'v0' and r.request_key=:'v1' and p.state='dispatched';",[c.key,c.name]),'1');
  c.parents++;const id='123_'+(1000+textParents+httpsImageParents);postCases.set(id,c);
  if(c.unknownParent)throw Error('synthetic_parent_response_lost');return response(c.image?{post_id:id}:{id});
 }
 forbiddenCalls++;throw Error('unexpected_fixture_transport');
};
const transportOptions={url:origin,serviceRoleKey:'synthetic-no-upload-service',fetchImpl:transport};
stage='startup';emptyMedia();
const beforeOff=rpcCalls.length;
assert.equal(await readMediaOperationsAdmission({enabled:false,lifecycleReady:true,quotaReady:true,...transportOptions}),undefined);
assert.equal(createMediaUploadFeature({enabled:false,...transportOptions}),undefined);
assert.equal(await initializePublishQuota({...transportOptions,mode:'off'}),undefined);
assert.equal(await initializeFacebookFirstCommentRuntime({...transportOptions,mode:'off'}),undefined);
assert.equal(rpcCalls.length,beforeOff);
const actual=await createSupabasePublishingReadinessReader(transportOptions)() as {quota:{writersCoordinated:boolean};firstComment:{coverageComplete:boolean}};
assert.equal(actual.quota.writersCoordinated,false);assert.equal(actual.firstComment.coverageComplete,false);
const identity={databaseIncarnation:'synthetic-no-upload-db',deploymentGeneration:'synthetic-only-generation'};
const verifyRestore=async()=>({...identity,ledgerHighWatermark:'synthetic-only-not-production'});
await assert.rejects(initializePublishQuota({...transportOptions,mode:'guarded',verifyRestore}),/quota_guarded_startup_unavailable/);
// Isolated stand-in only. Real readiness function is restored before success.
const readinessBefore=db("select pg_get_functiondef('public.fb_publishing_runtime_readiness()'::regprocedure)");
const readiness={protocolVersion:1,quota:{protocolVersion:1,policyHash:QUOTA_POLICY_HASH,usageWriteGuard:true,writersCoordinated:true,...identity},firstComment:{schemaVersion:1,coverageComplete:true,strictGuards:true,usageWritersCoordinated:true,...identity}};
db("create or replace function public.fb_publishing_runtime_readiness() returns jsonb language sql stable security definer set search_path=pg_catalog as $f$select '"+JSON.stringify(readiness).replaceAll("'","''")+"'::jsonb$f$;");
const startup={...transportOptions,verifyRestore},quota=await initializePublishQuota({...startup,mode:'guarded'});assert(quota);
// Deliberately no ownedImage argument and no mediaUploadFeature anywhere below.
const firstComment=await initializeFacebookFirstCommentRuntime({...startup,mode:'guarded',publishQuota:quota,graphApiVersion:'v22.0'});assert(firstComment);
const keys=createMemoryApiKeyStore(),connections=createMemoryConnectionsStore();
keys.recordPublishSuccess=async()=>{throw Error('legacy_counter_forbidden');};
function job(id:string):PublishJob|undefined{const r=JSON.parse(db("select coalesce((select to_jsonb(j) from publish_jobs j where id=:'v0'),'null'::jsonb)",[id]));return r?{id:r.id,accountId:r.account_id,platform:r.platform,text:r.text,mediaUrls:r.media_urls,scheduledAt:r.scheduled_at,status:r.status,provider:r.provider,providerPostId:r.provider_post_id,errorMessage:r.error_message,apiKeyId:r.api_key_id,createdAt:r.created_at,updatedAt:r.updated_at,originalRequest:r.original_request}:undefined;}
const runtime:RuntimeStore={...createMemoryRuntimeStore(),getJob:async id=>job(id),getJobForApiKey:async(id,key)=>{const j=job(id);return j?.apiKeyId===key?j:undefined;},createPendingPublish:async()=>{throw Error('legacy_job_creation_forbidden');},markPublishSucceeded:async()=>{throw Error('legacy_receipt_write_forbidden');},markPublishFailed:async()=>{throw Error('legacy_receipt_write_forbidden');},markPublishOutcomeUnknown:async()=>{throw Error('legacy_receipt_write_forbidden');}};
const registry=createProviderRegistry({providers:[createMetaProvider({appId:'12345',appSecret:'synthetic-only',redirectUri:'https://fixture.invalid/callback',graphApiVersion:'v22.0',fetchImpl:async()=>{ordinaryCalls++;throw Error('mutable_provider_forbidden');},resolveCredentials:async()=>{ordinaryCalls++;throw Error('mutable_credentials_forbidden');}})]});
const app=createApp({apiKeys:[],apiKeyStore:keys,runtimeStore:runtime,connectionsStore:connections,providerRegistry:registry,adapter:createTestAdapter(),publishQuota:quota,firstCommentRuntime:firstComment});
async function scenario(name:string,image=false):Promise<Case>{
 const owner=randomUUID(),created=await keys.create('Synthetic '+name,owner,{billing:{plan:'pro',status:'active',source:'stripe'}}),auth=await keys.lookup(created.key);assert(auth);const fp=fingerprintApiKey(created.key),subject=String(700000+cases.size*10);
 db("insert into auth.users(id)values(:'v0');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing)values(:'v1',:'v0','Synthetic no upload',:'v2','sf_',:'v3',:'v4'::jsonb);insert into fb_lifecycle_private.owners(owner_id)values(:'v0');insert into fb_lifecycle_private.key_authority(key_id,owner_id)values(:'v1',:'v0');",[owner,created.id,'synthetic-'+randomUUID(),fp,auth.billing]);
 const ids:string[]=[];
 for(const lane of ['publishing','comments']){
  const scopes=lane==='publishing'?['pages_manage_posts']:['pages_manage_engagement','pages_manage_metadata','pages_read_engagement','pages_read_user_content','pages_show_list'];
  const provider=lane==='publishing'?'meta':'facebook_comments',credentials={userId:subject+(lane==='publishing'?'1':'2'),userAccessToken:'synthetic-user',expiresAt:new Date(Date.now()+86400000).toISOString(),scopes,pages:[{id:'123',name:'Synthetic',accessToken:lane==='publishing'?'synthetic-parent-page':'synthetic-comment-page'}],...(lane==='comments'?{useCase:'comments',grantState:'active'}:{})};
  const conn=await connections.create({apiKeyId:fp,provider,handle:'Synthetic '+lane,credentials});ids.push(conn.id);
  // Administrator-only disposable authority setup; no production enrollment claim.
  db("begin;select fb_lifecycle_private.ticket('connections',:'v0','credentials_cas','{}'::jsonb,jsonb_build_object('id',:'v0','api_key_id',:'v1','provider',:'v2','status','active','credentials',:'v3'::jsonb));insert into connections(id,api_key_id,provider,handle,credentials)values(:'v0',:'v1',:'v2','Synthetic',:'v3'::jsonb);insert into fb_lifecycle_private.grant_lineages(id,app_id,subject_id)values(:'v4','12345',:'v5');insert into fb_lifecycle_private.connection_authority(connection_id,owner_id,key_id,lineage_id,consent_id,lane,page_ids,scopes)values(:'v0',:'v6',:'v7',:'v4',:'v8',:'v9','[\"123\"]',:'v10'::jsonb);commit;",[conn.id,fp,provider,credentials,randomUUID(),credentials.userId,owner,created.id,randomUUID(),lane,scopes]);
 }
 const c:Case={name,owner,key:created.id,rawKey:created.key,fp,pub:ids[0],comments:ids[1],subject:subject+'1',image,parents:0,commentSends:0,request:{accountId:ids[0],connectionId:ids[0],platform:'facebook',pageId:'123',text:name,mediaUrls:image?['https://static.example.invalid/synthetic.jpg']:[],firstComment:{text:'Comment '+name,commentsConnectionId:ids[1]}}};cases.set(name,c);return c;
}
const post=(c:Case,request=c.request)=>supertest(app).post('/v1/publish').set('x-api-key',c.rawKey).set('Idempotency-Key',c.name).send(request);
const status=async(c:Case)=>{const r=await supertest(app).get('/v1/publish/first-comment-request-status').set('x-api-key',c.rawKey).set('Idempotency-Key',c.name).expect(200);return r.body;};
const tick=()=>runScheduledPublishTick({runtimeStore:runtime,adapter:createTestAdapter(),providerRegistry:registry,connectionsStore:connections,apiKeyStore:keys,publishQuota:quota,firstCommentRuntime:firstComment});
const entries=(c:Case)=>Number(db("select count(*) from publish_quota_private.accounting_entries where key_id=:'v0'",[c.key]));
const requestCount=(c:Case)=>Number(db("select count(*) from first_comment_authority.requests where key_id=:'v0'",[c.key]));
async function drain(){await tick();await tick();}

stage='text_and_https';
const text=await scenario('text'),https=await scenario('https_image',true);
for(const c of [text,https]){
 const cap=await supertest(app).get('/v1/publish/first-comment-capability').set('x-api-key',c.rawKey).expect(200);
 assert.deepEqual(cap.body.media,['text','single_image']);assert(cap.body.targets.length>0);assert(cap.body.targets.every((t:{ownedImage?:boolean})=>t.ownedImage===undefined));
 const results=await Promise.all([post(c),post(c)]);assert(results.every(r=>[200,202,503].includes(r.status)));
 await post(c);await drain();const r=await status(c);
 assert.equal(r.parentOutcome,'confirmed');assert.equal(r.firstComment.status,'confirmed');assert.equal(r.accounting,'confirmed');
 assert.equal(c.parents,1);assert.equal(c.commentSends,1);assert.equal(entries(c),1);assert.equal(requestCount(c),1);
 await post(c,{...c.request,text:'Changed command'}).expect(409);assert.equal(c.parents,1);
}
emptyMedia();console.log('PASS no_upload_text_https_exactly_once_parent_comment_accounting');

stage='owned_rejected';const owned=await scenario('owned_rejected');
const beforeOwned=rpcCalls.length;
const denied=await post(owned,{...owned.request,mediaAssetIds:[randomUUID()]});
assert.equal(denied.status,503);assert.equal(denied.body.error.code,'first_comment_owned_image_unavailable');
assert.equal(requestCount(owned),0);assert.equal(db("select count(*) from publish_jobs where api_key_id=:'v0'",[owned.key]),'0');
assert(!rpcCalls.slice(beforeOwned).includes('fb_comment_request_admit'));assert.equal(owned.parents,0);assert.equal(owned.commentSends,0);
await supertest(app).post('/v1/media-assets').set('x-api-key',owned.rawKey).send({mime:'image/jpeg',bytes:100}).expect(503);
emptyMedia();console.log('PASS no_upload_owned_image_rejected_before_admission');

stage='lost_admit';const admitted=await scenario('lost_admit');loseRpc='fb_comment_request_admit';
await post(admitted);assert.equal(loseRpc,undefined);assert.equal(admitted.parents,0);assert.equal(requestCount(admitted),1);
await post(admitted);assert.equal(admitted.parents,0);await drain();await post(admitted);await drain();
assert.equal(admitted.parents,1);assert.equal(admitted.commentSends,1);assert.equal(entries(admitted),1);
console.log('PASS no_upload_lost_admit_scheduler_recovers_once');

stage='lost_begin';const begun=await scenario('lost_begin');loseRpc='fb_comment_admit_publication';
await post(begun);assert.equal(loseRpc,undefined);assert.equal(begun.parents,0);
await post(begun);await drain();assert.equal(begun.parents,0);assert.equal(begun.commentSends,0);assert.equal(entries(begun),0);
assert.equal((await status(begun)).parentOutcome,'unknown');
console.log('PASS no_upload_lost_begin_never_replays_native_parent');

stage='lost_confirm';const confirmed=await scenario('lost_confirm',true);loseRpc='fb_comment_confirm_publication';
await post(confirmed);assert.equal(loseRpc,undefined);assert.equal(confirmed.parents,1);assert.equal(confirmed.commentSends,0);
await post(confirmed);await drain();await drain();assert.equal(confirmed.parents,1);assert.equal(confirmed.commentSends,1);assert.equal(entries(confirmed),1);
console.log('PASS no_upload_lost_confirmation_scheduler_recovers_comment_only');

stage='lost_comment_finish';const finished=await scenario('lost_comment_finish');loseRpc='fb_comment_finish';
await post(finished);assert.equal(loseRpc,undefined);await post(finished);await drain();
assert.equal(finished.parents,1);assert.equal(finished.commentSends,1);assert.equal((await status(finished)).firstComment.status,'confirmed');assert.equal(entries(finished),1);
console.log('PASS no_upload_lost_comment_finish_never_duplicates_comment');

stage='unknown_parent';const unknownParent=await scenario('unknown_parent');unknownParent.unknownParent=true;
await post(unknownParent);await post(unknownParent);await drain();await drain();
assert.equal(unknownParent.parents,1);assert.equal(unknownParent.commentSends,0);assert.equal(entries(unknownParent),0);assert.equal((await status(unknownParent)).parentOutcome,'unknown');
stage='unknown_comment';const unknownComment=await scenario('unknown_comment',true);unknownComment.unknownComment=true;
await post(unknownComment);await post(unknownComment);await drain();await drain();
assert.equal(unknownComment.parents,1);assert.equal(unknownComment.commentSends,1);assert.equal(entries(unknownComment),1);assert.equal((await status(unknownComment)).firstComment.status,'unknown');
console.log('PASS no_upload_unknown_parent_and_comment_remain_nonreplayable');

function blockAccounting(name:string){db("create function public.fixture_no_upload_accounting_failure() returns trigger language plpgsql set search_path=pg_catalog as $f$begin if exists(select 1 from publish_quota_private.operations o join first_comment_authority.requests r on r.job_id=o.job_id where o.operation_id=new.operation_id and r.request_key=TG_ARGV[0]) then raise exception 'synthetic_accounting_insert_failure';end if;return new;end$f$;create trigger fixture_no_upload_accounting_failure before insert on publish_quota_private.accounting_entries for each row execute function public.fixture_no_upload_accounting_failure(:'v0');",[name]);}
function unblockAccounting(){db('drop trigger fixture_no_upload_accounting_failure on publish_quota_private.accounting_entries;drop function public.fixture_no_upload_accounting_failure();');}
stage='accounting_hold';const accounting=await scenario('accounting_hold');blockAccounting(accounting.name);
try{await post(accounting);assert.equal(accounting.parents,1);assert.equal(accounting.commentSends,1);assert.equal(entries(accounting),0);assert.equal((await status(accounting)).accounting,'pending');}finally{unblockAccounting();}
const heldQuota=await initializePublishQuota({...startup,mode:'hold'});assert(heldQuota);
const heldComments=await initializeFacebookFirstCommentRuntime({...startup,mode:'guarded',publishQuota:heldQuota,graphApiVersion:'v22.0'});assert(heldComments);
const beforeHold={textParents,httpsImageParents,commentsSent};db("update publish_quota_private.control set mode='hold' where singleton");
try{for(let i=0;i<2;i++)await runScheduledPublishTick({runtimeStore:runtime,adapter:createTestAdapter(),providerRegistry:registry,connectionsStore:connections,apiKeyStore:keys,publishQuota:heldQuota,firstCommentRuntime:heldComments});}finally{db("update publish_quota_private.control set mode='guarded' where singleton");}
assert.equal(entries(accounting),1);assert.deepEqual({textParents,httpsImageParents,commentsSent},beforeHold);
console.log('PASS no_upload_hold_accounts_without_new_parent_or_comment');

const eraseRpc=createSupabaseFacebookLifecycleRpc(transportOptions);
// The separately integrated enrollment transport is not used by this no-upload scenario.
await assert.rejects(eraseRpc('fb_oauth_create_transaction_unregistered',{}),/invalid_operation/);
const erasePolicy='synthetic-no-upload-erasure';
const providerScope=(c:Case)=>({kind:'provider_deletion',appId:'12345',providers:['facebook','meta'],providerUserId:c.subject,includePlatformAccountIds:false,requestDigest:'d'.repeat(64),policyVersion:erasePolicy});
async function erase(c:Case,disconnect=false,loseFinalize=false){
 const scope=disconnect?{kind:'disconnect',connectionId:c.pub,keyFingerprint:c.fp,policyVersion:erasePolicy}:providerScope(c);
 const began=await eraseRpc('fb_erase_begin',{p_input:scope}) as {operationId:string;handled:boolean};assert(began.handled);
 if(loseFinalize){loseRpc='fb_erase_finalize';await assert.rejects(eraseRpc('fb_erase_finalize',{p_operation_id:began.operationId,p_input:scope}),/rpc_unavailable/);assert.equal(loseRpc,undefined);}
 const done=await eraseRpc('fb_erase_finalize',{p_operation_id:began.operationId,p_input:scope}) as {localErasureComplete:boolean;state:string};assert(done.localErasureComplete);
 const repeat=await eraseRpc('fb_erase_begin',{p_input:scope}) as {operationId:string};assert.equal(repeat.operationId,began.operationId);
 await eraseRpc('fb_erase_status',{p_operation_id:began.operationId,p_input:scope});return {done,id:began.operationId,scope};
}
stage='disconnect';const beforeErase={textParents,httpsImageParents,commentsSent};
const disconnected=await erase(text,true,true);assert.equal(disconnected.done.state,'completed');
assert.equal(db("select count(*) from connections where id=:'v0'",[text.pub]),'0');
assert.equal(requestCount(text),1);assert.equal((await status(text)).parentOutcome,'confirmed');await post(text);await drain();assert.equal(text.parents,1);assert.equal(text.commentSends,1);
console.log('PASS no_upload_disconnect_preserves_confirmed_parent_and_retry_identity');

stage='provider_erasure';const erased=await erase(https,false,true);assert.equal(erased.done.state,'completed');
assert.equal(requestCount(https),0);assert.equal(db("select count(*) from publish_jobs where api_key_id=:'v0'",[https.key]),'0');
assert.equal(db("select count(*) from fb_erasure_private.erased_first_comments where key_id=:'v0'",[https.key]),'1');
await post(https).expect(409);await drain();assert.equal(entries(https),1);assert.equal(https.parents,1);assert.equal(https.commentSends,1);
console.log('PASS no_upload_provider_erasure_keeps_accounting_and_blocks_replay');

stage='unknown_erasure';const pending=await erase(unknownParent);assert.equal(pending.done.state,'pending');
assert.equal(db("select count(*) from fb_lifecycle_private.operations where owner_id=:'v0' and state in('dispatched','unknown')",[unknownParent.owner]),'1');
await post(unknownParent).expect(409);await drain();assert.equal(unknownParent.parents,1);assert.equal(unknownParent.commentSends,0);assert.equal(entries(unknownParent),0);
assert.deepEqual({textParents,httpsImageParents,commentsSent},beforeErase);
console.log('PASS no_upload_erasure_retains_unknown_operation_fence');

stage='boundary';emptyMedia();
assert.deepEqual({forbiddenCalls,storageCalls,ownedMediaCalls,ordinaryCalls},{forbiddenCalls:0,storageCalls:0,ownedMediaCalls:0,ordinaryCalls:0});
assert.equal(textParents,5);assert.equal(httpsImageParents,3);assert.equal(commentsSent,7);
for(const name of ['fb_comment_request_parent_due','fb_comment_request_comment_due','fb_comment_request_account_due','publish_quota_account_due'])assert(rpcCalls.includes(name));
assert.equal(db('select count(*) from fb_erasure_private.delete_tickets'),'0');assert.equal(db('select count(*) from fb_lifecycle_private.write_tickets'),'0');
db(readinessBefore);
assert.equal(oauthCalls,0);assert(!rpcCalls.some(name=>name.startsWith('fb_oauth_')));
console.log('PASS no_upload_zero_storage_owned_media_and_legacy_transport_calls');
console.log('PASS no_upload_synthetic_readiness_restored_incomplete');
