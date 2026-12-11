/** Disposable harness only: actual createApp/auth → coordinator → parameter-bound PostgreSQL.
 * Native HTTP is synthetic and rejects every origin except the fixed Graph fixture. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import supertest from 'supertest';
import {createApp} from '../../src/app.js';
import {createMemoryApiKeyStore,fingerprintApiKey} from '../../src/lib/api-key-store.js';
import {createMemoryRuntimeStore} from '../../src/lib/runtime-store.js';
import {createFacebookFirstCommentRuntime} from '../../src/lib/facebook-first-comment-runtime.js';
import {createCapturedFacebookPublisher} from '../../src/providers/facebook-captured-publication.js';
import {createFacebookFirstCommentSender} from '../../src/providers/facebook-first-comment.js';
import {createTestAdapter} from '../helpers.js';
let stage:'bootstrap'|'admission'|'seed'|'http'|'status'|'replay'|'ledger'='bootstrap';
process.on('uncaughtException',(error:unknown)=>{
 const code=error&&typeof error==='object'?(error as {code?:unknown}).code:undefined;
 const category=code==='ERR_ASSERTION'?'assertion':code==='ERR_MODULE_NOT_FOUND'||code==='MODULE_NOT_FOUND'?'module_missing':error&&typeof error==='object'&&'status' in error?'subprocess':'unknown';
 process.stderr.write(`BRIDGE_FAILURE stage=${stage} category=${category}\n`);process.exit(1);
});
const psql=JSON.parse(process.env.FIRST_COMMENT_PSQL??'null') as string[];
assert(Array.isArray(psql)&&psql.every(v=>typeof v==='string')&&psql[0].endsWith('/psql'));
const host=psql[psql.indexOf('-h')+1];assert(host?.startsWith('/tmp/')&&host.endsWith('/socket'));
function db(sql:string,values:unknown[]=[],service=false):string{
 const params=values.flatMap((v,i)=>['-v',`v${i}=${typeof v==='object'&&v!==null?JSON.stringify(v):String(v)}`]);
 // psql quoted variables perform SQL literal escaping; no value becomes SQL source.
 return execFileSync(psql[0],[...psql.slice(1),...params],{input:(service?'set role service_role;\n':'')+sql,encoding:'utf8',maxBuffer:4*1024*1024,timeout:15000,stdio:['pipe','pipe','pipe']}).trim();
}
stage='admission';
assert.equal(db("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and current_setting('server_version_num')::int between 160000 and 179999;"),'t');
assert.equal(db("select exists(select 1 from fb_lifecycle_private.config where coverage_complete=false);"),'t');
const query=async(sql:string,args:unknown[])=>{
 const match=/^select first_comment_authority\.([a-z_]+)\(([^;]*)\) as result$/u.exec(sql);assert(match);assert.equal(match[2],args.map((_,i)=>'$'+(i+1)).join(','));
 const bind=args.map((v,i)=>v===null?'NULL':`:'v${i}'`).join(',');
 const result=db(`select coalesce(to_jsonb(first_comment_authority.${match[1]}(${bind})),'null'::jsonb);`,args,true);return {rows:[{result:JSON.parse(result)}]};
};
stage='seed';
const owner=randomUUID(),pub=randomUUID(),comments=randomUUID(),proof=randomUUID(),consent=randomUUID();
const keys=createMemoryApiKeyStore(),created=await keys.create('Synthetic SQL bridge',owner,{billing:{plan:'pro',status:'active',source:'stripe'}}),auth=await keys.lookup(created.key);assert(auth);const fp=fingerprintApiKey(created.key);
const scopes=['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement'];
const creds={userId:'bridge-subject',userAccessToken:'bridge-user-token',expiresAt:new Date(Date.now()+86400000).toISOString(),scopes,useCase:'comments',grantState:'active',pages:[{id:'741',name:'Synthetic bridge Page',accessToken:'bridge-comments-token'}],refreshedAt:Date.now()};
db("insert into auth.users(id) values(:'v0');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values(:'v1',:'v0','Synthetic bridge','synthetic-hash','sf_',:'v2',:'v3'::jsonb);insert into fb_lifecycle_private.owners(owner_id) values(:'v0');",[owner,created.id,fp,auth.billing]);
for(const [id,provider,credentials] of [[pub,'meta',{pages:[{id:'741',name:'Synthetic bridge Page',accessToken:'bridge-parent-token'}]}],[comments,'facebook_comments',creds]] as const){
 db("begin;select fb_lifecycle_private.ticket('connections',:'v0','credentials_cas','{}'::jsonb,jsonb_build_object('id',:'v0','api_key_id',:'v1','provider',:'v2','status','active','credentials',:'v3'::jsonb));insert into connections(id,api_key_id,provider,handle,status,credentials) values(:'v0',:'v1',:'v2','Synthetic bridge','active',:'v3'::jsonb);commit;",[id,fp,provider,credentials]);
}
db("insert into fb_lifecycle_private.oauth_enrollment_proofs(id,connection_id,owner_id,key_id,app_id,subject_id,consent_id,page_ids,scopes,lane,expected_lineage_generation,validated_at,expires_at,source_hash,source_version) select :'v0',id,:'v1',:'v2','bridge-app','bridge-subject',:'v3','[\"741\"]',:'v4'::jsonb,'comments',1,clock_timestamp(),clock_timestamp()+interval '1 minute',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),updated_at from connections c where id=:'v5';select fb_lifecycle_private.enroll_fixture_proof(:'v0');",[proof,owner,created.id,consent,scopes,comments]);
let parents=0,commentCalls=0;
const fakeFetch:typeof fetch=async(url,init)=>{const target=String(url);assert(target.startsWith('https://graph.facebook.com/v23.0/'));assert.equal(init?.redirect,'error');if(target.endsWith('/741/feed')){parents++;assert.equal(new Headers(init?.headers).get('authorization'),'Bearer bridge-parent-token');await new Promise(r=>setTimeout(r,20));return new Response(JSON.stringify({id:'741_852'}));}if(target.endsWith('/741_852/comments')){commentCalls++;assert.equal(new Headers(init?.headers).get('authorization'),'Bearer bridge-comments-token');return new Response(JSON.stringify({id:'852_963'}));}throw Error('unexpected_fixture_network');};
const feature=createFacebookFirstCommentRuntime({query,publish:createCapturedFacebookPublisher({graphApiVersion:'v23.0',fetchImpl:fakeFetch}),sendComment:createFacebookFirstCommentSender({graphApiVersion:'v23.0',fetchImpl:fakeFetch})});
const app=createApp({apiKeys:[],apiKeyStore:keys,runtimeStore:createMemoryRuntimeStore(),adapter:createTestAdapter(),firstCommentRuntime:feature});
const request={accountId:pub,connectionId:pub,platform:'facebook',pageId:'741',text:'Actual coordinator synthetic command.',firstComment:{text:'Explicit synthetic first comment.',commentsConnectionId:comments}};
const send=()=>supertest(app).post('/v1/publish').set('x-api-key',created.key).set('Idempotency-Key','bridge-command-one').send(request);
stage='http';
const responses=await Promise.all([send(),send()]);assert(responses.every(r=>[200,202,503].includes(r.status)));assert.equal(parents,1);assert.equal(commentCalls,1);
stage='status';
const status=await supertest(app).get('/v1/publish/first-comment-request-status').set('x-api-key',created.key).set('Idempotency-Key','bridge-command-one').expect(200);assert.equal(status.body.parentOutcome,'confirmed');assert.equal(status.body.firstComment.status,'confirmed');assert.equal(status.body.accounting,'confirmed');
stage='replay';
await send();assert.equal(parents,1);assert.equal(commentCalls,1);
await supertest(app).post('/v1/publish').set('x-api-key',created.key).set('Idempotency-Key','bridge-command-one').send({...request,text:'Altered command'}).expect(409);assert.equal(parents,1);
stage='ledger';
assert.equal(db("select count(*) from publish_quota_private.operations where owner_id=:'v0' and kind='first_comment' and state='accounted';",[owner]),'1');
assert.equal(db("select count(*) from first_comment_authority.requests where owner_id=:'v0';",[owner]),'1');assert.equal(db("select count(*) from publish_quota_private.accounting_entries e join publish_quota_private.operations o using(operation_id) where o.owner_id=:'v0';",[owner]),'1');assert.equal(db("select usage->>'publishAttempts' from api_keys where id=:'v0';",[created.id]),'1');
console.log('PASS actual_createApp_to_disposable_SQL_one_command_one_parent_one_comment_one_usage');
