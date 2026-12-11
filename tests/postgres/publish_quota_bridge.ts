/** Disposable SQL integration, not a production transport. SQL invocations are serialized;
 * publish_quota.py supplies the independent simultaneous-transaction race proofs. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import supertest from 'supertest';
import {createApp} from '../../src/app.js';
import {createMemoryApiKeyStore,fingerprintApiKey} from '../../src/lib/api-key-store.js';
import {createMemoryRuntimeStore,type PublishJob,type RuntimeStore} from '../../src/lib/runtime-store.js';
import {createMemoryConnectionsStore} from '../../src/lib/connections-store.js';
import {createProviderRegistry} from '../../src/providers/registry.js';
import type {Provider} from '../../src/providers/types.js';
import {createPublishQuota,type PublishQuotaQuery} from '../../src/lib/publish-quota.js';
import {QUOTA_POLICY_HASH} from '../../src/lib/publish-quota-policy.js';
import {runScheduledPublishTick} from '../../src/lib/scheduled-publish.js';
import {createTestAdapter} from '../helpers.js';
let stage='bootstrap';
process.on('uncaughtException',(error:unknown)=>{
 const code=error&&typeof error==='object'?(error as {code?:unknown}).code:undefined;
 const category=code==='ERR_ASSERTION'?'assertion':code==='ERR_MODULE_NOT_FOUND'||code==='MODULE_NOT_FOUND'?'module_missing':error&&typeof error==='object'&&'status' in error?'subprocess':'unknown';
 process.stderr.write(`QUOTA_BRIDGE_FAILURE stage=${stage} category=${category}\n`);
 const safeCount=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=1000000?String(value):'unknown';
 const assertion=error&&typeof error==='object'?error as {actual?:unknown;expected?:unknown}:{};
 process.stderr.write(`QUOTA_BRIDGE_COUNTS actual=${safeCount(assertion.actual)} expected=${safeCount(assertion.expected)}\n`);process.exit(1);
});
// No external transport is permitted, including accidental provider fallbacks.
globalThis.fetch=async()=>{throw Error('fixture_external_network_forbidden');};
const psql=JSON.parse(process.env.PUBLISH_QUOTA_PSQL??'null') as string[];
assert(Array.isArray(psql)&&psql.every(v=>typeof v==='string')&&psql[0].endsWith('/psql'));
const host=psql[psql.indexOf('-h')+1];assert(host?.startsWith('/tmp/')&&host.endsWith('/socket'));
function db(sql:string,args:unknown[]=[],service=false):string{
 const params=args.flatMap((v,i)=>['-v',`v${i}=${v!==null&&typeof v==='object'?JSON.stringify(v):String(v)}`]);
 return execFileSync(psql[0],[...psql.slice(1),...params],{input:(service?'set role service_role;\n':'')+sql,encoding:'utf8',maxBuffer:4*1024*1024,timeout:15000,stdio:['pipe','pipe','pipe']}).trim();
}
stage='admission';
assert.equal(db("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and current_setting('server_version_num')::int between 160000 and 179999;"),'t');
assert.equal(db('select policy_hash from publish_quota_private.policy_descriptor where version=1;'),QUOTA_POLICY_HASH);
const allowed=new Set(['command_lookup','command_status','command_admit','intake_due','inspect_intake','inspect','reserve','inspect_operation','begin','accept','unknown','cancel','status','inspect_scheduled','cancel_job','reject_undispatched','account_due','account','bind_x','x_due']);
let loseAdmission=false;let denyAfterAdmission=false;
const query:PublishQuotaQuery=async(sql,args)=>{
 const m=/^select public\.publish_quota_([a-z_]+)\(([^;]*)\) as result$/u.exec(sql);assert(m&&allowed.has(m[1]));assert.equal(m[2],args.map((_,i)=>'$'+(i+1)).join(','));
 process.stderr.write(`QUOTA_BRIDGE_RPC name=${m[1]} state=started\n`);
 const bind=args.map((v,i)=>v===null?'NULL':`:'v${i}'`).join(',');
 const result=JSON.parse(db(`select coalesce(to_jsonb(public.publish_quota_${m[1]}(${bind})),'null'::jsonb);`,args,true));
 const resultState=result&&typeof result==='object'?result.status??result.state:undefined;
 const safeState=new Set(['reserved','dispatched','unknown','accepted','accounted','released','pending','conflict','rejected','held','admitted','existing','published']);
 process.stderr.write(`QUOTA_BRIDGE_RPC name=${m[1]} state=${typeof resultState==='string'&&safeState.has(resultState)?resultState:'other'}\n`);
 if(m[1]==='command_admit'&&denyAfterAdmission){denyAfterAdmission=false;db("update api_keys set billing=' {\"plan\":\"free\",\"status\":\"active\",\"source\":\"legacy\"}'::jsonb where id=:'v0';",[(args[0] as {keyId:string}).keyId]);}
 if(m[1]==='command_admit'&&loseAdmission){loseAdmission=false;throw Error('synthetic_lost_committed_admission_response');}
 return {rows:[{result}]};
};
const quota=createPublishQuota({query});
stage='seed';
const owner=randomUUID(),keys=createMemoryApiKeyStore(),created=await keys.create('Synthetic quota bridge',owner,{billing:{plan:'pro',status:'active',source:'stripe'}}),auth=await keys.lookup(created.key);assert(auth);const fp=fingerprintApiKey(created.key);
const period=new Date();period.setUTCDate(1);period.setUTCHours(0,0,0,0);
db("insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing,usage) values(:'v0',:'v1','Synthetic quota bridge',:'v2','sf_',:'v3',:'v4'::jsonb,:'v5'::jsonb);",[created.id,owner,'synthetic-'+randomUUID(),fp,auth.billing,{periodStart:period.toISOString(),publishAttempts:0,platformTypes:[],trialPublishAttempts:0}]);
let legacyCounts=0,legacyClaims=0,parents=0,pins=0;
keys.recordPublishSuccess=async()=>{legacyCounts++;throw Error('legacy_counter_forbidden');};
// Real SQL job projection; no memory command map or memory-created job stands in for admission.
function job(id:string):PublishJob|undefined{
 const raw=db("select coalesce((select to_jsonb(j) from publish_jobs j where id=:'v0' and api_key_id=:'v1'),'null'::jsonb);",[id,created.id]);
 const r=JSON.parse(raw) as Record<string,any>|null;if(!r)return undefined;
 return {id:r.id,accountId:r.account_id,platform:r.platform,text:r.text,mediaUrls:r.media_urls??[],scheduledAt:r.scheduled_at,status:r.status,provider:r.provider,providerPostId:r.provider_post_id,errorMessage:r.error_message,apiKeyId:r.api_key_id,createdAt:r.created_at,updatedAt:r.updated_at,originalRequest:r.original_request??undefined,strictPublish:r.strict_publish,strictUsageState:r.strict_usage_state??undefined};
}
const memory=createMemoryRuntimeStore();
const runtime:RuntimeStore={...memory,strictPublishDurable:true,
 createPendingPublish:async()=>{throw Error('legacy_job_creation_forbidden');},
 getJob:async id=>job(id),getJobForApiKey:async(id,key)=>key===created.id?job(id):undefined,
 markPublishSucceeded:async(id,result)=>{db("update publish_jobs set status=:'v1',provider=:'v2',provider_post_id=:'v3',error_message=null where id=:'v0' and api_key_id=:'v4';",[id,result.status,result.provider,result.providerPostId,created.id]);return job(id)!;},
 markPublishFailed:async id=>{db("update publish_jobs set status='failed',error_message='synthetic failure' where id=:'v0' and api_key_id=:'v1';",[id,created.id]);return job(id)!;},
 markPublishOutcomeUnknown:async id=>{db("update publish_jobs set status='action_required' where id=:'v0' and api_key_id=:'v1';",[id,created.id]);},
 listDueScheduled:async()=>JSON.parse(db("select coalesce(jsonb_agg(id),'[]'::jsonb) from publish_jobs where api_key_id=:'v0' and status='scheduled' and scheduled_at<=clock_timestamp();",[created.id])).map((id:string)=>job(id)!),
 claimScheduledPublish:async()=>{legacyClaims++;throw Error('legacy_claim_forbidden');},
 getStrictPublish:async(key,hash)=>{const r=JSON.parse(db("select coalesce((select jsonb_build_object('jobId',job_id,'bodyHash',body_hash) from strict_publish_keys where owner_id=:'v0' and key_hash=:'v1'),'null'::jsonb);",[key,hash]));return r?{...r,job:job(r.jobId)}:undefined;},
 claimStrictPublish:async(key,hash,bodyHash,request,capture)=>{const r=JSON.parse(db("select public.claim_strict_publish(:'v0',:'v1',:'v2',:'v3',:'v4'::jsonb,:'v5',:'v6'::timestamptz,:'v7'::jsonb);",[key,hash,bodyHash,'job_'+randomUUID(),request,capture.ownerFingerprint,capture.updatedAt,capture.credentials],true));return {claimed:r.claimed,jobId:r.job_id,bodyHash:r.body_hash,job:job(r.job_id)};},
 finishStrictPublish:async(id,result)=>{db("update publish_jobs set status=:'v1',provider_post_id=nullif(:'v2',''),error_message=null where id=:'v0' and api_key_id=:'v3';",[id,result?.status??'action_required',result?.providerPostId??'',created.id]);return job(id)!;},
 markStrictUsageRecorded:async()=>{throw Error('legacy_strict_accounting_forbidden');},
};
const adapter=createTestAdapter();adapter.publishPost=async()=>{parents++;await new Promise(r=>setTimeout(r,10));return {ok:true,provider:'mock',providerPostId:'synthetic-'+parents,status:'published'};};
const app=createApp({apiKeys:[],apiKeyStore:keys,runtimeStore:runtime,adapter,publishQuota:quota});
const post={accountId:'acct_test',platform:'instagram',text:'Synthetic quota bridge.',mediaUrls:['https://fixture.invalid/image.jpg']};
const send=(key:string,body:object=post,target=app)=>supertest(target).post('/v1/publish').set('x-api-key',created.key).set('Idempotency-Key',key).send(body).on('response',(response:{status:number})=>{if(Number.isInteger(response.status)&&response.status>=100&&response.status<=599)process.stderr.write(`QUOTA_BRIDGE_HTTP status=${response.status}\n`);});
const countJobs=()=>Number(db("select count(*) from publish_jobs where api_key_id=:'v0';",[created.id]));
stage='concurrent_http';
const results=await Promise.all([send('bridge-one'),send('bridge-one')]);assert(results.every(r=>r.status===202));assert.equal(parents,1);assert.equal(countJobs(),1);
// Discard the first HTTP body as a lost response; the same command recovers its durable mapping.
await send('bridge-one').expect(202);assert.equal(parents,1);assert.equal(countJobs(),1);
const recovered=await supertest(app).get('/v1/publish/command-status').set('x-api-key',created.key).set('Idempotency-Key','bridge-one').expect(200);assert.equal(recovered.body.targets.length,1);assert.equal(recovered.body.targets[0].platform,'instagram');assert(!JSON.stringify(recovered.body).includes(post.text));assert.equal(parents,1);
await send('bridge-one',{...post,ignoredOption:'changed'}).expect(409);assert.equal(parents,1);
stage='lost_admission';loseAdmission=true;
await send('bridge-lost').expect(503);await send('bridge-lost').expect(202);assert.equal(countJobs(),2);assert.equal(parents,1);
stage='recover_never_admitted';await runScheduledPublishTick({runtimeStore:runtime,adapter,apiKeyStore:keys,publishQuota:quota});assert.equal(countJobs(),2);assert.equal(parents,2);await Promise.all([send('bridge-lost'),runScheduledPublishTick({runtimeStore:runtime,adapter,apiKeyStore:keys,publishQuota:quota})]);assert.equal(countJobs(),2);assert.equal(parents,2);
stage='fanout';
const fanout={text:'Synthetic ordered targets',mediaUrls:post.mediaUrls,targets:[{accountId:'acct_test',platform:'instagram'},{accountId:'fb_test',platform:'facebook'}]};
await send('bridge-batch',fanout).expect(200);assert.equal(parents,4);assert.equal(countJobs(),4);
await send('bridge-batch',{...fanout,targets:[...fanout.targets].reverse()}).expect(409);assert.equal(parents,4);assert.equal(countJobs(),4);
stage='scheduled';
const scheduledId='scheduled_bridge_'+randomUUID(),scheduled={...post,text:'Authoritative scheduled body',scheduledAt:new Date(Date.now()-5000).toISOString()};
db("insert into publish_jobs(id,api_key_id,account_id,platform,text,media_urls,status,provider,original_request,scheduled_at) values(:'v0',:'v1',:'v2','instagram',:'v3',array(select jsonb_array_elements_text(:'v4'::jsonb)),'scheduled','pending',:'v5'::jsonb,:'v6'::timestamptz);",[scheduledId,created.id,scheduled.accountId,scheduled.text,scheduled.mediaUrls,scheduled,scheduled.scheduledAt]);
const beforeScheduled=parents;await runScheduledPublishTick({runtimeStore:runtime,adapter,apiKeyStore:keys,publishQuota:quota});assert.equal(parents,beforeScheduled+1);assert.equal(job(scheduledId)?.status,'published');await runScheduledPublishTick({runtimeStore:runtime,adapter,apiKeyStore:keys,publishQuota:quota});assert.equal(parents,beforeScheduled+1);assert.equal(legacyClaims,0);
stage='owned_media';
const connections=createMemoryConnectionsStore(),conn=await connections.create({apiKeyId:fp,provider:'linkedin',handle:'Synthetic bridge',credentials:{}});
db("insert into connections(id,api_key_id,provider,handle,credentials,updated_at) values(:'v0',:'v1','linkedin','Synthetic bridge','{}',:'v2'::timestamptz);",[conn.id,fp,conn.updatedAt]);
const native:NonNullable<Provider['publishStrictPost']>=async(_request,credentials)=>{assert.deepEqual(credentials,{accessToken:'synthetic-frozen'});parents++;return {ok:true,provider:'linkedin',providerPostId:'synthetic-owned-'+parents,status:'published'};};
const provider:Provider={descriptor:{id:'linkedin',name:'Synthetic bridge',kind:'native',configured:true,capabilities:{platforms:['linkedin'],supportsPublishText:true,supportsMedia:true,supportsSchedule:true,strictPublish:{version:'strict-v1',minMedia:0,maxMedia:9,receipt:'provider_reported'}}},publishPost:async()=>{throw Error('mutable_provider_forbidden');},publishStrictPost:native,listAccounts:async()=>[]};
const base={apiKeys:[],apiKeyStore:keys,runtimeStore:runtime,adapter,publishQuota:quota,connectionsStore:connections,providerRegistry:createProviderRegistry({providers:[provider]})};
const mediaApp=createApp({...base,mediaUploadFeature:{route:{enabled:false},publishing:{admitRequest:async()=>{throw Error('legacy_media_intake_forbidden');},validate:async()=>{},pin:async()=>{pins++;},publish:async(_owner,_job,r,dispatch)=>dispatch({...r,mediaAssetIds:undefined,mediaUrls:['https://fixture.invalid/frozen.png']},{accessToken:'synthetic-frozen'})}}});
const media={accountId:conn.id,connectionId:conn.id,platform:'linkedin',text:'Synthetic owned asset',mediaUrls:[],mediaAssetIds:[randomUUID()]},beforeMedia=parents;
const ownedResponses=await Promise.all([send('bridge-owned',media,mediaApp),send('bridge-owned',media,mediaApp)]);assert(ownedResponses.every(r=>r.status===202));assert.equal(parents,beforeMedia+1);assert.equal(pins,1);
await send('bridge-owned',{...media,mediaAssetIds:[randomUUID()]},mediaApp).expect(409);assert.equal(parents,beforeMedia+1);assert.equal(pins,1);
await send('bridge-owned',media,createApp(base)).expect(202);assert.equal(parents,beforeMedia+1);assert.equal(pins,1);
stage='strict';
// Actual durable strict claim and exact raw HTTP body; no retained original_request.
provider.publishStrictPost=async()=>{parents++;return {ok:true,provider:'linkedin',providerPostId:'synthetic-strict-'+parents,status:'published'};};
const strictApp=createApp({...base,strictPublishEnabled:true});
const strictBody={accountId:conn.id,connectionId:conn.id,connectionVersion:conn.updatedAt,platform:'linkedin',text:'Synthetic exact strict body',mediaUrls:[]};
const strictResult=await supertest(strictApp).post('/v1/publish/strict').set('x-api-key',created.key).set('Idempotency-Key','strict-v1:quota-bridge').send(strictBody).expect(202);assert.equal(strictResult.body.status,'published');
assert.equal(db("select count(*) from publish_jobs where api_key_id=:'v0' and strict_publish and original_request is null and strict_usage_state='recorded';",[created.id]),'1');
stage='hold';
const holdCalls:string[]=[],hold=createPublishQuota({allowDispatch:false,query:async(sql,args)=>{holdCalls.push(sql);return query(sql,args);}});
const holdApp=createApp({apiKeys:[],apiKeyStore:keys,runtimeStore:runtime,adapter,publishQuota:hold});
const heldJob='hold_bridge_'+randomUUID();
db("insert into publish_jobs(id,api_key_id,account_id,platform,text,media_urls,status,provider,original_request,scheduled_at) select :'v0',api_key_id,account_id,platform,text,media_urls,'scheduled','pending',original_request,scheduled_at from publish_jobs where id=:'v1';",[heldJob,scheduledId]);
const beforeHold=parents,beforeHoldJobs=countJobs();
await send('bridge-one',post,holdApp).expect(202);
const held=await send('bridge-new-held',post,holdApp).expect(503);assert.equal(held.body.error.code,'publish_guard_held');
await runScheduledPublishTick({runtimeStore:runtime,adapter,apiKeyStore:keys,publishQuota:hold});
assert.equal(parents,beforeHold);assert.equal(countJobs(),beforeHoldJobs);assert.equal(job(heldJob)?.status,'scheduled');
assert(holdCalls.some(sql=>sql.startsWith('select public.publish_quota_command_lookup(')));
assert(holdCalls.some(sql=>sql.startsWith('select public.publish_quota_account_due(')));
assert(!holdCalls.some(sql=>/^select public\.publish_quota_(command_admit|reserve|begin)\(/u.test(sql)));
await supertest(holdApp).delete('/v1/jobs/'+heldJob).set('x-api-key',created.key).expect(200);assert.equal(job(heldJob)?.status,'canceled');
stage='definitive_no_send';
const beforeDenial=parents;denyAfterAdmission=true;
const denied=await send('bridge-definitive-denial');assert.equal(denied.body.ok,false);
const deniedStatus=await supertest(app).get('/v1/publish/command-status').set('x-api-key',created.key).set('Idempotency-Key','bridge-definitive-denial').expect(200);
assert.equal(deniedStatus.body.targets[0].status,'action_required');assert.equal(parents,beforeDenial);
db("update api_keys set billing=:'v0'::jsonb where id=:'v1';",[auth.billing,created.id]);
await runScheduledPublishTick({runtimeStore:runtime,adapter,apiKeyStore:keys,publishQuota:quota});assert.equal(parents,beforeDenial);
stage='ledger';
assert.equal(legacyCounts,0);assert.equal(Number(db("select usage->>'publishAttempts' from api_keys where id=:'v0';",[created.id])),parents);
assert.equal(Number(db("select count(*) from publish_quota_private.accounting_entries where key_id=:'v0';",[created.id])),parents);
assert.equal(db("select count(*) from publish_quota_private.usage_tickets where key_id=:'v0';",[created.id]),'0');
console.log('PASS actual_createApp_and_worker_SQL_mapping_lost_response_targets_media_strict_one_accounting');
