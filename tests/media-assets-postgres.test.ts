// Opt-in disposable PostgreSQL only. No production connection is ever accepted.
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {assertDisposableMediaDatabase} from './helpers/media-fixture-safety.js';
import {beforeAll,beforeEach,describe,expect,it} from 'vitest';
const url=process.env.MEDIA_ASSETS_TEST_PG_URL, psql=process.env.MEDIA_ASSETS_TEST_PSQL??'psql';
const exec=promisify(execFile);
function sql(s:string){return execFileSync(psql,[url!,'-X','-qAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();}
async function concurrent(s:string){return (await exec(psql,[url!,'-X','-qAt','-v','ON_ERROR_STOP=1','-c',s])).stdout.trim();}
function reserve(id:string,owner='owner-a',ownerCap=104857600,globalCap=104857600){return `select public.reserve_media_asset(jsonb_build_object('id','${id}','ownerKeyId','${owner}','objectPath','assets/${id}.jpg','mime','image/jpeg','bytes',100,'status','reserved','reservedBytes',52428800,'authorizationExpiresAt',floor(extract(epoch from clock_timestamp())*1000)+60000),${ownerCap},${globalCap},10);`;}
function pastAsset(id:string){sql(`insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until) values('${id}','owner-a','assets/${id}.jpg','image/jpeg',100,'verified',1,52428800,now()-interval '1 day')`);}
describe.skipIf(!url)('prepared media schema in disposable PostgreSQL',()=>{
 beforeAll(()=>{
  const u=new URL(url!);if(!['localhost','127.0.0.1'].includes(u.hostname)||u.pathname!='/media_assets_test')throw Error('Only disposable loopback media_assets_test is permitted');
  const identity=JSON.parse(sql(`select json_build_object('database',current_database(),'currentUser',current_user,'sessionUser',session_user,'serverVersion',current_setting('server_version_num')::integer,'recovery',pg_is_in_recovery(),'publicObjects',(select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public'),'publicFunctions',(select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'),'publicTypes',(select count(*) from pg_type t join pg_namespace n on n.oid=t.typnamespace where n.nspname='public'))`));
  assertDisposableMediaDatabase(url!,identity);
  // Never DROP SCHEMA: unknown objects cause admission failure above.
  sql(`
   create table public.api_keys(id text primary key,revoked_at timestamptz);
   create table public.publish_jobs(id text primary key,api_key_id text,status text,updated_at timestamptz);
   do $$begin if not exists(select from pg_roles where rolname='anon')then create role anon;end if;
   if not exists(select from pg_roles where rolname='authenticated')then create role authenticated;end if;
   if not exists(select from pg_roles where rolname='service_role')then create role service_role bypassrls;end if;end$$;
   grant usage on schema public to anon,authenticated,service_role;grant all on public.api_keys,public.publish_jobs to service_role;`);
  sql(readFileSync('tests/fixtures/media-assets-durable-preparation.sql','utf8'));
 });
 beforeEach(()=>sql("truncate public.media_asset_job_refs,public.media_assets,public.media_asset_retired_paths,public.publish_jobs,public.api_keys;insert into public.api_keys values('owner-a',null),('owner-b',null);"));
 it('serializes global and owner quotas across20 independent clients',async()=>{
  const result=await Promise.all(Array.from({length:20},(_,i)=>concurrent(reserve(randomUUID(),i%2?'owner-a':'owner-b',52428800,104857600))));
  expect(result.filter(r=>r==='t')).toHaveLength(2);expect(sql('select sum(reserved_bytes) from public.media_assets')).toBe('104857600');
 });
 it('denies foreign owner/anon and forbids identity mutation/revoked reservation',()=>{
  const id=randomUUID();expect(sql(reserve(id))).toBe('t');expect(sql(`select public.get_media_asset('owner-b','${id}') is null`)).toBe('t');
  expect(()=>sql(`set role anon;select public.get_media_asset('owner-a','${id}')`)).toThrow();
  expect(()=>sql(`update public.media_assets set owner_key_id='owner-b' where id='${id}'`)).toThrow();
  sql("update public.api_keys set revoked_at=now() where id='owner-b'");expect(sql(reserve(randomUUID(),'owner-b'))).toBe('f');
 });
 it('fences stale verification and recovers only expired leases',()=>{
  const id=randomUUID(),first=randomUUID(),second=randomUUID();sql(reserve(id));
  expect(sql(`select public.claim_media_verification('owner-a','${id}','${first}') is not null`)).toBe('t');
  expect(sql(`select public.recover_media_verification('owner-a','${id}') is null`)).toBe('t');
  sql(`update public.media_assets set verification_expires_at=now()-interval '1 second' where id='${id}'`);
  expect(sql(`select public.finish_media_verification('owner-a','${id}','${first}',true) is null`)).toBe('t');
  sql(`select public.recover_media_verification('owner-a','${id}');select public.claim_media_verification('owner-a','${id}','${second}')`);
  expect(sql(`select public.finish_media_verification('owner-a','${id}','${first}',true) is null`)).toBe('t');
  expect(sql(`select public.finish_media_verification('owner-a','${id}','${second}',true)->>'status'`)).toBe('verified');
 });
 it('pins actual jobs and never releases queued, scheduled, unknown processing or action_required',()=>{
  const id=randomUUID(),claim=randomUUID();pastAsset(id);sql("insert into public.publish_jobs values('job','owner-a','queued',now()-interval '8 days')");
  expect(sql(`select public.pin_media_asset_job('owner-b','${id}','job')`)).toBe('f');expect(sql(`select public.pin_media_asset_job('owner-a','${id}','job')`)).toBe('t');
  for(const status of ['queued','scheduled','processing','action_required']){sql(`update public.publish_jobs set status='${status}' where id='job'`);expect(sql(`select public.release_media_asset_job('owner-a','${id}','job')`)).toBe('f');expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${claim}') is null`)).toBe('t');}
  sql("update public.publish_jobs set status='published',updated_at=now() where id='job'");expect(sql(`select public.release_media_asset_job('owner-a','${id}','job')`)).toBe('f');
  sql("update public.publish_jobs set updated_at=now()-interval '8 days' where id='job'");expect(sql(`select public.release_media_asset_job('owner-a','${id}','job')`)).toBe('t');
 });
 it('cleanup blocks new pins and releases capacity only after matching physical-delete receipt',()=>{
  const id=randomUUID(),claim=randomUUID();pastAsset(id);sql("insert into public.publish_jobs values('job','owner-a','queued',now())");
  expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${claim}') is not null`)).toBe('t');
  expect(sql(`select public.pin_media_asset_job('owner-a','${id}','job')`)).toBe('f');
  expect(sql(`select public.finish_media_cleanup('owner-a','${id}','${claim}',false)`)).toBe('f');expect(sql('select sum(reserved_bytes) from public.media_assets')).toBe('52428800');
  expect(sql(`select public.finish_media_cleanup('owner-a','${id}','${randomUUID()}',true)`)).toBe('f');
  expect(sql(`select public.finish_media_cleanup('owner-a','${id}','${claim}',true)`)).toBe('t');expect(sql('select sum(reserved_bytes) from public.media_assets')).toBe('0');
 });
 it('keeps cancellation quota and blocks owner deletion until physical cleanup',()=>{
  const id=randomUUID(),claim=randomUUID();sql(reserve(id));sql(`select public.cancel_media_asset('owner-a','${id}')`);
  expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${claim}') is null`)).toBe('t');expect(sql('select sum(reserved_bytes) from public.media_assets')).toBe('52428800');
  expect(()=>sql("delete from public.api_keys where id='owner-a'")).toThrow();
 });
 it('purges only confirmed cleaned owner rows and keeps opaque no-reuse hash',()=>{
  const id=randomUUID(),claim=randomUUID();pastAsset(id);
  expect(sql(`select public.purge_cleaned_media_asset('owner-a','${id}')`)).toBe('f');
  sql(`select public.claim_media_cleanup('owner-a','${id}','${claim}');select public.finish_media_cleanup('owner-a','${id}','${claim}',true)`);
  expect(sql(`select public.purge_cleaned_media_asset('owner-b','${id}')`)).toBe('f');expect(sql(`select public.purge_cleaned_media_asset('owner-a','${id}')`)).toBe('t');
  expect(sql(reserve(id))).toBe('f');expect(sql('select length(path_hash) from public.media_asset_retired_paths')).toBe('64');
  expect(()=>sql("delete from public.api_keys where id='owner-a'")).not.toThrow();
 });
 it('serializes job pin versus cancellation without dropping a valid reference',async()=>{
  const id=randomUUID();pastAsset(id);sql("insert into public.publish_jobs values('job','owner-a','queued',now())");
  const [pinned]=await Promise.all([concurrent(`select public.pin_media_asset_job('owner-a','${id}','job')`),concurrent(`select public.cancel_media_asset('owner-a','${id}')`)]);
  if(pinned==='t'){expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${randomUUID()}') is null`)).toBe('t');expect(sql('select count(*) from public.media_asset_job_refs')).toBe('1');}
  else {expect(sql('select count(*) from public.media_asset_job_refs')).toBe('0');expect(sql(`select status from public.media_assets where id='${id}'`)).toBe('canceled');}
 });

 it('prevents stale external verification completion after recovery and cleanup claim',()=>{
  const id=randomUUID(),old=randomUUID(),cleanup=randomUUID();pastAsset(id);
  sql(`update public.media_assets set status='verifying',verification_claim='${old}',verification_expires_at=now()-interval '1 minute' where id='${id}'`);
  expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${cleanup}') is null`)).toBe('t');
  sql(`select public.recover_media_verification('owner-a','${id}')`);
  expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${cleanup}') is not null`)).toBe('t');
  expect(sql(`select public.finish_media_verification('owner-a','${id}','${old}',true) is null`)).toBe('t');
  expect(sql(`select status from public.media_assets where id='${id}'`)).toBe('rejected');
 });

 it('serializes active-key checks against a concurrent revoked_at update',async()=>{
  const id=randomUUID();
  const revoking=concurrent("set application_name='media_key_revoke_fixture';begin;update public.api_keys set revoked_at=clock_timestamp() where id='owner-a';select pg_sleep(2);commit;");
  const deadline=Date.now()+5000;
  while(sql("select exists(select 1 from pg_stat_activity where application_name='media_key_revoke_fixture' and wait_event='PgSleep')")!=='t') {if(Date.now()>deadline)throw Error('Revocation session did not reach held row lock');await new Promise(r=>setTimeout(r,20));}
  const pending=concurrent(reserve(id));await revoking;expect(await pending).toBe('f');expect(sql('select count(*) from public.media_assets')).toBe('0');
 },10000);
 it('serializes job-state validation against concurrent terminal status changes',async()=>{
  const id=randomUUID();pastAsset(id);sql("insert into public.publish_jobs values('job','owner-a','queued',now())");
  const changing=concurrent("set application_name='media_job_status_fixture';begin;update public.publish_jobs set status='canceled' where id='job';select pg_sleep(2);commit;");
  const deadline=Date.now()+5000;
  while(sql("select exists(select 1 from pg_stat_activity where application_name='media_job_status_fixture' and wait_event='PgSleep')")!=='t') {if(Date.now()>deadline)throw Error('Status session did not reach held row lock');await new Promise(r=>setTimeout(r,20));}
  const pending=concurrent(`select public.pin_media_asset_job('owner-a','${id}','job')`);await changing;expect(await pending).toBe('f');expect(sql('select count(*) from public.media_asset_job_refs')).toBe('0');
 },10000);

 it('requires the current cleanup lease for a physical-deletion receipt',()=>{
  const id=randomUUID(),first=randomUUID(),second=randomUUID();pastAsset(id);
  sql(`select public.claim_media_cleanup('owner-a','${id}','${first}')`);
  sql(`update public.media_assets set cleanup_expires_at=now()-interval '1 second' where id='${id}'`);
  expect(sql(`select public.finish_media_cleanup('owner-a','${id}','${first}',true)`)).toBe('f');
  expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${second}') is not null`)).toBe('t');
  expect(sql(`select public.finish_media_cleanup('owner-a','${id}','${first}',true)`)).toBe('f');
  expect(sql(`select public.finish_media_cleanup('owner-a','${id}','${second}',true)`)).toBe('t');
 });

 it('accepts only bounded issuance slack and retains resumable-session quarantine',()=>{
  const id=randomUUID();
  expect(sql(reserve(id).replace('+60000','+7260000'))).toBe('t');
  expect(sql(reserve(randomUUID()).replace('+60000','+7320000'))).toBe('f');
  expect(sql(`select retention_until >= to_timestamp(authorization_expires_at/1000.0)+interval '24 hours' from public.media_assets where id='${id}'`)).toBe('t');
 });
 it('cannot clean canceled uploads during the post-token resumable-session horizon',()=>{
  const id=randomUUID(),claim=randomUUID();
  sql(`insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until) values('${id}','owner-a','assets/${id}.jpg','image/jpeg',100,'canceled',1,52428800,clock_timestamp()+interval '23 hours')`);
  expect(sql(`select public.claim_media_cleanup('owner-a','${id}','${claim}') is null`)).toBe('t');
  expect(sql('select sum(reserved_bytes) from public.media_assets')).toBe('52428800');
 });

});

