import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {assertDisposableMediaDatabase} from './helpers/media-fixture-safety.js';
import {beforeAll,beforeEach,describe,it,expect} from 'vitest';
const url=process.env.MEDIA_DISPATCH_TEST_PG_URL,exec=promisify(execFile);
function sql(s:string){return execFileSync('psql',[url!,'-X','-qAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();}
async function concurrent(s:string){return(await exec('psql',[url!,'-X','-qAt','-v','ON_ERROR_STOP=1','-c',s])).stdout.trim();}
let id:string;
function seed(){id=randomUUID();sql(`insert into public.api_keys values('owner',null,'owner-fingerprint'),('other',null,'other-fingerprint');insert into public.connections values('00000000-0000-4000-8000-000000000099','owner-fingerprint','linkedin','active','{"accessToken":"synthetic-original"}');insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until) values('${id}','owner','assets/${id}.jpg','image/jpeg',100,'verified',1,52428800,now()-interval '8 days');insert into public.publish_jobs values('job','owner','queued',now(),'00000000-0000-4000-8000-000000000099','linkedin','linkedin',array[]::text[],jsonb_build_object('mediaAssetIds',jsonb_build_array('${id}')));select public.pin_media_asset_job('owner','${id}','job');`);}
const claim=(nonce:string)=>`select public.claim_media_dispatch('owner','job','${nonce}') is not null`;
const begin=(nonce:string)=>`select public.begin_media_dispatch('owner','job','${nonce}') is not null`;
describe.skipIf(!url)('owned media dispatch PostgreSQL17 proof',()=>{
 beforeAll(()=>{
  const target=new URL(url!);if(!['localhost','127.0.0.1'].includes(target.hostname)||target.pathname!='/media_assets_test')throw Error('Only disposable loopback fixture is permitted');
  const identity=JSON.parse(sql(`select json_build_object('database',current_database(),'currentUser',current_user,'sessionUser',session_user,'serverVersion',current_setting('server_version_num')::integer,'recovery',pg_is_in_recovery(),'publicObjects',(select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public'),'publicFunctions',(select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'),'publicTypes',(select count(*) from pg_type t join pg_namespace n on n.oid=t.typnamespace where n.nspname='public'))`));
  assertDisposableMediaDatabase(url!,identity);
  sql(`create table public.api_keys(id text primary key,revoked_at timestamptz,key_fingerprint text);create table public.connections(id uuid primary key,api_key_id text,provider text,status text,credentials jsonb);create table public.publish_jobs(id text primary key,api_key_id text,status text,updated_at timestamptz,account_id text,platform text,provider text,media_urls text[],original_request jsonb);create role anon;create role authenticated;create role service_role bypassrls;grant usage on schema public to anon,authenticated,service_role;grant all on public.api_keys,public.publish_jobs,public.connections to service_role;`);
  sql(readFileSync('tests/fixtures/media-assets-durable-preparation.sql','utf8'));sql(readFileSync('tests/fixtures/media-assets-dispatch-preparation.sql','utf8'));
 });
 beforeEach(()=>{sql('truncate public.media_publish_request_admissions,public.media_dispatch_retired_jobs,public.media_dispatch_claims,public.media_asset_job_refs,public.media_assets,public.media_asset_retired_paths,public.publish_jobs,public.connections,public.api_keys');seed();});
 it('has only one admission across20 concurrent workers',async()=>{const results=await Promise.all(Array.from({length:20},()=>concurrent(claim(randomUUID()))));expect(results.filter(v=>v==='t')).toHaveLength(1);});
 it('cancellation before admission prevents claim and before send aborts admission',()=>{sql(`select public.cancel_media_asset('owner','${id}')`);expect(sql(claim(randomUUID()))).toBe('f');sql(`update public.media_assets set status='verified' where id='${id}'`);const nonce=randomUUID();expect(sql(claim(nonce))).toBe('t');sql(`select public.cancel_media_asset('owner','${id}')`);expect(sql(begin(nonce))).toBe('f');expect(sql('select state from public.media_dispatch_claims')).toBe('aborted');});
 it('serializes begin-send against cancellation and never falsely reports canceled send',async()=>{const nonce=randomUUID();sql(claim(nonce));const [sent,canceled]=await Promise.all([concurrent(begin(nonce)),concurrent(`select public.cancel_media_asset('owner','${id}') is not null`)]);if(sent==='t'){expect(canceled).toBe('f');expect(sql('select state from public.media_dispatch_claims')).toBe('sending');}else{expect(canceled).toBe('t');expect(sql('select state from public.media_dispatch_claims')).toBe('aborted');}});
 it('blocks send after revoked key and preserves admitted claim for cleanup',async()=>{const nonce=randomUUID();sql(claim(nonce));const revoke=concurrent("set application_name='media_dispatch_revoke';begin;update public.api_keys set revoked_at=now() where id='owner';select pg_sleep(2);commit");const deadline=Date.now()+5000;while(sql("select exists(select 1 from pg_stat_activity where application_name='media_dispatch_revoke' and wait_event='PgSleep')")!=='t'){if(Date.now()>deadline)throw Error('Lock not reached');await new Promise(r=>setTimeout(r,20));}const sending=concurrent(begin(nonce));await revoke;expect(await sending).toBe('f');},10000);
 it('rejects expired admissions and never reclaims the same job',()=>{const nonce=randomUUID();sql(claim(nonce));sql("update public.media_dispatch_claims set expires_at=now()-interval '1 second'");expect(sql(begin(nonce))).toBe('f');expect(sql(claim(randomUUID()))).toBe('f');});
 it('uncertain provider outcome prevents reference release or cleanup',()=>{const nonce=randomUUID();sql(claim(nonce));sql(begin(nonce));sql(`select public.finish_media_dispatch('owner','job','${nonce}',false);update public.publish_jobs set status='failed',updated_at=now()-interval '8 days'`);expect(()=>sql(`select public.release_media_asset_job('owner','${id}','job')`)).toThrow();expect(sql(`select public.claim_media_cleanup('owner','${id}','${randomUUID()}') is null`)).toBe('t');expect(sql("select public.purge_terminal_media_dispatch('owner','job')")).toBe('f');});
 it('rejects foreign owner, forged asset IDs and persisted URLs',()=>{expect(sql(`select public.claim_media_dispatch('other','job','${randomUUID()}') is null`)).toBe('t');sql(`update public.publish_jobs set original_request=jsonb_build_object('mediaAssetIds',jsonb_build_array('${randomUUID()}'))`);expect(sql(claim(randomUUID()))).toBe('f');sql(`update public.publish_jobs set original_request=jsonb_build_object('mediaAssetIds',jsonb_build_array('${id}'),'mediaUrls',jsonb_build_array('https://example.invalid/token'))`);expect(sql(claim(randomUUID()))).toBe('f');});
 it('denies anonymous dispatch functions',()=>{expect(()=>sql(`set role anon;${claim(randomUUID())}`)).toThrow();});
 it('freezes asset refs after any one-use admission',()=>{sql(claim(randomUUID()));const other=randomUUID();sql(`insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until) values('${other}','owner','assets/${other}.jpg','image/jpeg',100,'verified',1,52428800,now()+interval '7 days')`);expect(()=>sql(`select public.pin_media_asset_job('owner','${other}','job')`)).toThrow();});
 it('purges only terminal confirmed claims after references release',()=>{const nonce=randomUUID();sql(claim(nonce));sql(begin(nonce));sql(`select public.finish_media_dispatch('owner','job','${nonce}',true);update public.publish_jobs set status='published',updated_at=now()-interval '8 days'`);expect(sql("select public.purge_terminal_media_dispatch('owner','job')")).toBe('f');sql(`select public.release_media_asset_job('owner','${id}','job')`);expect(sql("select public.purge_terminal_media_dispatch('owner','job')")).toBe('t');sql(`update public.publish_jobs set status='queued';select public.pin_media_asset_job('owner','${id}','job')`);expect(sql(claim(randomUUID()))).toBe('f');});
 it('permits only one begin-send across concurrent workers',async()=>{const nonce=randomUUID();sql(claim(nonce));const results=await Promise.all(Array.from({length:20},()=>concurrent(begin(nonce))));expect(results.filter(v=>v==='t')).toHaveLength(1);});
 it('returns authoritative job context and stores no signed URL',()=>{const nonce=randomUUID();const result=JSON.parse(sql(`select public.claim_media_dispatch('owner','job','${nonce}')`));expect(result.accountId).toBe('00000000-0000-4000-8000-000000000099');expect(result.provider).toBe('linkedin');expect(result.assets[0].id).toBe(id);expect(sql('select row_to_json(c) from public.media_dispatch_claims c')).not.toContain('http');});
 it('runtime role cannot directly write or delete claims but can use constrained RPCs',()=>{
  const nonce=randomUUID();expect(sql(`set role service_role;${claim(nonce)}`)).toBe('t');
  for(const mutation of ["update public.media_dispatch_claims set state='complete'","delete from public.media_dispatch_claims",`insert into public.media_dispatch_claims values('other-job','owner','${randomUUID()}','sending',now(),now())`,"insert into public.media_dispatch_retired_jobs values(repeat('a',64))"]){expect(()=>sql(`set role service_role;${mutation}`)).toThrow();}
  expect(sql(`set role service_role;${begin(nonce)}`)).toBe('t');
 });
 it('reference identity cannot be updated around the claim freeze',()=>{
  sql(claim(randomUUID()));expect(()=>sql(`set role service_role;update public.media_asset_job_refs set job_id='forged' where asset_id='${id}'`)).toThrow();
 });

 it('claim holding job lock prevents a concurrent new pin after commitment',async()=>{
  const other=randomUUID(),nonce=randomUUID();sql(`insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until) values('${other}','owner','assets/${other}.jpg','image/jpeg',100,'verified',1,52428800,now()+interval '7 days')`);
  const held=concurrent(`set application_name='media_claim_pin_race';begin;${claim(nonce)};select pg_sleep(2);commit`);
  const deadline=Date.now()+5000;while(sql("select exists(select 1 from pg_stat_activity where application_name='media_claim_pin_race' and wait_event='PgSleep')")!=='t'){if(Date.now()>deadline)throw Error('Claim lock not reached');await new Promise(r=>setTimeout(r,20));}
  const pin=concurrent(`select public.pin_media_asset_job('owner','${other}','job')`).then(()=>false,()=>true);await held;expect(await pin).toBe(true);expect(sql('select count(*) from public.media_asset_job_refs')).toBe('1');
 },10000);
 it('concurrent insertion completing before job lock invalidates the resolved ref snapshot',async()=>{
  const other=randomUUID();sql(`insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until) values('${other}','owner','assets/${other}.jpg','image/jpeg',100,'verified',1,52428800,now()+interval '7 days')`);
  const held=concurrent(`set application_name='media_pin_claim_race';begin;select public.pin_media_asset_job('owner','${other}','job');select pg_sleep(2);commit`);
  const deadline=Date.now()+5000;while(sql("select exists(select 1 from pg_stat_activity where application_name='media_pin_claim_race' and wait_event='PgSleep')")!=='t'){if(Date.now()>deadline)throw Error('Pin lock not reached');await new Promise(r=>setTimeout(r,20));}
  const admission=concurrent(claim(randomUUID()));await held;expect(await admission).toBe('f');expect(sql('select count(*) from public.media_dispatch_claims')).toBe('0');
 },10000);

 it('runtime cannot mutate assets/refs directly but scoped cancellation still works',()=>{
  for(const mutation of ["update public.media_assets set status='canceled'","delete from public.media_asset_job_refs","update public.media_asset_job_refs set job_id='forged'","truncate public.media_assets cascade"]){expect(()=>sql(`set role service_role;${mutation}`)).toThrow();}
  expect(sql(`set role service_role;select public.cancel_media_asset('owner','${id}') is not null`)).toBe('t');
 });
 it('trusted owner RPC signatures have fixed search path and no anonymous execution',()=>{
  expect(sql("select bool_and(p.prosecdef and pg_get_userbyid(p.proowner)='postgres' and p.proconfig @> array['search_path=pg_catalog, public']) from pg_proc p join pg_namespace n on p.pronamespace=n.oid where n.nspname='public' and p.proname in ('claim_media_dispatch','begin_media_dispatch','cancel_media_asset','pin_media_asset_job','release_media_asset_job')")).toBe('t');
  expect(sql("select has_function_privilege('anon','public.begin_media_dispatch(text,text,uuid)','EXECUTE')")).toBe('f');
 });

 it('preserves the requested media ordering while locking asset rows in UUID order',()=>{
  const other=randomUUID();sql(`insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until) values('${other}','owner','assets/${other}.jpg','image/jpeg',100,'verified',1,52428800,now()+interval '7 days');select public.pin_media_asset_job('owner','${other}','job');update public.publish_jobs set original_request=jsonb_build_object('mediaAssetIds',jsonb_build_array('${other}','${id}'))`);
  const result=JSON.parse(sql(`select public.claim_media_dispatch('owner','job','${randomUUID()}')`));expect(result.assets.map((a:{id:string})=>a.id)).toEqual([other,id]);
 });

 it('connection move or revoke between claim and begin prevents dispatch',()=>{
  const nonce=randomUUID();expect(sql(claim(nonce))).toBe('t');sql("update public.connections set api_key_id='other-fingerprint'");expect(sql(begin(nonce))).toBe('f');
  sql("update public.connections set api_key_id='owner-fingerprint',status='revoked'");expect(sql(begin(nonce))).toBe('f');
 });
 it('connection ownership change serializes with the durable begin boundary',async()=>{
  const nonce=randomUUID();expect(sql(claim(nonce))).toBe('t');
  const held=concurrent(`begin;set application_name='media_connection_race';update public.connections set api_key_id='other-fingerprint';select pg_sleep(0.4);commit;`);
  const deadline=Date.now()+5000;while(sql("select exists(select 1 from pg_stat_activity where application_name='media_connection_race' and wait_event='PgSleep')")!=='t'){if(Date.now()>deadline)throw Error('Connection lock not reached');await new Promise(r=>setTimeout(r,20));}
  const attempt=concurrent(begin(nonce));await held;expect(await attempt).toBe('f');
 },10000);

 it('serializes concurrent durable HTTP request admission and never re-admits a changed body',async()=>{
  const key='a'.repeat(64),body='b'.repeat(64);const admit=`select public.admit_media_publish_request('owner','${key}','${body}')`;
  const results=await Promise.all(Array.from({length:12},()=>concurrent(admit)));expect(results.filter(x=>x==='t')).toHaveLength(1);
  expect(sql(`select public.admit_media_publish_request('owner','${key}','${'c'.repeat(64)}')`)).toBe('f');
  expect(()=>sql('set role service_role;delete from public.media_publish_request_admissions')).toThrow();
 });

 it('begin returns owner-bound frozen credentials and never stores them in the claim',()=>{
  const nonce=randomUUID();expect(sql(claim(nonce))).toBe('t');const frozen=JSON.parse(sql(`select public.begin_media_dispatch('owner','job','${nonce}')`));
  sql(`update public.connections set api_key_id='other-fingerprint',credentials='{"accessToken":"synthetic-replacement"}'`);
  expect(frozen).toEqual({credentials:{accessToken:'synthetic-original'}});expect(sql('select row_to_json(c) from public.media_dispatch_claims c')).not.toMatch(/synthetic-original|synthetic-replacement/);
 });

});
