#!/usr/bin/env python3
"""Ordinary-owned proof using the established pinned PostgREST14 / PG16/17 harness.
Authentication, credentials, storage and native responses are synthetic; RPCs and locking are real.
No production URL, credentials, provider calls, schema installation or grants.
All DDL/grants below are confined to the new disposable test database.
"""
from pathlib import Path
import argparse,base64,hashlib,hmac,json,os,re,socket,subprocess,tempfile,time,urllib.request
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
MIGRATIONS=['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260527010000_analytics_and_inbox.sql','20260707120000_engagement_events.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql','20260906010000_strict_publish_claim.sql','20261102071000_ordinary_owned_media_v1.sql','20261102082000_ordinary_owned_media_v2.sql','20261102114000_owned_schedule_instagram_video.sql','20261102123000_owned_marker_cleanup.sql','20261102133500_owned_first_comment.sql','20261102142500_text_url_first_comment.sql','20261102143500_owned_canary_owner.sql']
SUITES={'ordinary-owned-adversarial.test.ts':'v1','ordinary-owned-multitarget-adversarial.test.ts':'v2','ordinary-owned-scheduled-video-adversarial.test.ts':'schedule_video','ordinary-owned-marker-adversarial.test.ts':'marker','ordinary-owned-first-comment.test.ts':'first_comment','ordinary-owned-canary-adversarial.test.ts':'canary','ordinary-text-comment.test.ts':'text_comment'}
MINIMUM_CASES=309
# installed-canary is the activation candidate: the four owned migrations already in
# production plus the owner canary, without either comment schema or comment suite.
COMMENT_MIGRATIONS=('20261102133500_owned_first_comment.sql','20261102142500_text_url_first_comment.sql')
PROFILE=os.environ.get('ORDINARY_OWNED_PROFILE','full')
if PROFILE=='installed-canary':
 MIGRATIONS=[name for name in MIGRATIONS if name not in COMMENT_MIGRATIONS]
 SUITES={name:label for name,label in SUITES.items() if label not in ('first_comment','text_comment')}
 MINIMUM_CASES=197
elif PROFILE=='production-order':
 # Production's ledger order for comment activation: the reviewed strict claim (live since
 # 2026-10-21), the four owned migrations, the canary (installed 2026-11-03), and only then
 # both comment schemas, applied over an already-active canary policy row.
 BASE=MIGRATIONS[:MIGRATIONS.index('20260906010000_strict_publish_claim.sql')+1]+['20261021074532_reviewed_social_targets.sql']
 OWNED=[name for name in MIGRATIONS[len(BASE)-1:] if name not in COMMENT_MIGRATIONS]
 MIGRATIONS=BASE+OWNED+list(COMMENT_MIGRATIONS)
elif PROFILE!='full':raise SystemExit('ORDINARY_OWNED_PROFILE must be full, installed-canary or production-order.')
CANARY_OWNER='00000000-0000-4000-8000-0000000000c1'
LIVE_GLOBAL_POLICY=("insert into ordinary_owned_private.controls(owner_id,scope,state,policy_version,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified,late_write_seconds,capabilities,dispatch_global_limit,dispatch_owner_limit,upload_rate_limit,cleanup_strategy,canary_enabled,canary_owner_id) "
 "values('00000000-0000-0000-0000-000000000000','global','hold','sf01-canary-2026-11-03','socialfanout-media',1073741824,1073741824,3,600,259200,false,null,"
 "'[\"meta:facebook:image\",\"meta:facebook:video\",\"instagram:instagram:image\",\"instagram:instagram:video\",\"threads:threads:image\",\"linkedin:linkedin:image\",\"linkedin-pages:linkedin:image\",\"bluesky:bluesky:image\"]'::jsonb,12,3,10,'delete',true,'"+CANARY_OWNER+"');"
 "update ordinary_owned_private.controls set storage_immutable_verified=true where scope='global';update ordinary_owned_private.controls set state='active' where scope='global';")
LIVE_READINESS="select public.ordinary_owned_media_v2(jsonb_build_object('action','readiness','bucket','socialfanout-media','readLifetimeSeconds',600,'policyVersion','sf01-canary-2026-11-03'))::text"
LIVE_ROW="select concat_ws(':',state,policy_generation,security_generation,epoch,canary_enabled,canary_owner_id,storage_immutable_verified) from ordinary_owned_private.controls where scope='global'"
def prove_comment_migrations_over_live_canary():
 # Mirrors the live global row (approval C values, two-step flip) before the comment DDL.
 h.sql("insert into auth.users(id) values('"+CANARY_OWNER+"');"+LIVE_GLOBAL_POLICY)
 before=h.query(LIVE_ROW)
 h.record('production_order_live_canary_row_active_generation_3',before.startswith('active:3:'))
 for name in COMMENT_MIGRATIONS:h.sql((ROOT/'supabase/migrations'/name).read_text())
 ready=json.loads(h.query(LIVE_READINESS))
 h.record('production_order_comment_ddl_keeps_upload_policy_unchanged',h.query(LIVE_ROW)==before and ready.get('available') is True and ready.get('firstCommentSupported') is False)
 h.record('production_order_comment_switches_default_off',h.query("select not first_comment_enabled and not first_comment_text_enabled and first_comment_generation=0 and first_comment_text_generation=0 from ordinary_owned_private.controls where scope='global'")=='t')
 # The text/URL migration's claim body must land exactly (reviewed targets plus prelocks),
 # with the existing service-only execute boundary.
 claim=re.search(r'create or replace function public\.claim_strict_publish\(.*? as \$\$(.*?)\$\$;',(ROOT/'supabase/migrations'/COMMENT_MIGRATIONS[1]).read_text(),re.S).group(1)
 h.record('production_order_strict_claim_is_reviewed_body_with_prelocks',"'pinterest'" not in claim and claim.count('for share;')==4 and h.query("select md5(prosrc)||':'||has_function_privilege('service_role',p.oid,'execute')||':'||has_function_privilege('anon',p.oid,'execute')||':'||has_function_privilege('authenticated',p.oid,'execute') from pg_proc p where oid=to_regprocedure('public.claim_strict_publish(text,text,text,text,jsonb,text,timestamptz,jsonb)')")==hashlib.md5(claim.encode()).hexdigest()+':true:false:false')
 # Enabling owned-image comments is comment-only: no upload HOLD, no upload policy generation.
 h.sql("update ordinary_owned_private.controls set first_comment_enabled=true where scope='global';")
 enabled=json.loads(h.query(LIVE_READINESS))
 h.record('production_order_comment_enable_is_comment_only',h.query(LIVE_ROW)==before and enabled.get('available') is True and enabled.get('firstCommentSupported') is True and h.query("select first_comment_generation=1 and not first_comment_text_enabled from ordinary_owned_private.controls where scope='global'")=='t')
 h.sql("delete from ordinary_owned_private.controls where scope='global';delete from auth.users where id='"+CANARY_OWNER+"';")
def safe_failure_diagnostics(report):
 # Emit only ordinal, numeric source coordinates and a fixed category. Never titles,
 # assertion values, SQL, exception text, credentials or provider response bodies.
 for suite in report.get('testResults',[]):
  if not isinstance(suite,dict):continue
  name=next((name for name in SUITES if str(suite.get('name','')).endswith('/tests/'+name)),None)
  if name is None:continue
  for index,case in enumerate(suite.get('assertionResults',[]),1):
   if not isinstance(case,dict) or case.get('status')!='failed':continue
   messages=case.get('failureMessages',[])
   text='\n'.join(value for value in messages if isinstance(value,str)) if isinstance(messages,list) else ''
   category='assertion' if 'AssertionError' in text else 'timeout' if 'timed out' in text else 'error'
   locations=sorted(set(re.findall(r'(?<![A-Za-z0-9_-])tests/'+re.escape(name)+r':(\d{1,6}):(\d{1,6})(?!\d)',text)))
   coords=','.join(line+':'+column for line,column in locations) or 'unavailable'
   print('FAIL ordinary_owned_case suite='+SUITES[name]+' index='+str(index)+' category='+category+' source='+coords,flush=True)
def safe_summary(report):
 fields={'total':'numTotalTests','passed':'numPassedTests','failed':'numFailedTests','pending':'numPendingTests'}
 values={label:report.get(key) for label,key in fields.items()}
 if any(type(value) is not int or value<0 or value>10000 for value in values.values()):
  print('FAIL ordinary_owned_summary_unavailable',flush=True);return
 print('ordinary_owned_summary '+('' if PROFILE=='full' else 'profile='+PROFILE+' ')+' '.join(label+'='+str(value) for label,value in values.items()),flush=True)
def safe_transport_diagnostics(path):
 # Parse a disposable sidecar, never captured stdout/stderr. Revalidate every token.
 actions={'lookup','get','admit','status','claim','begin','settle','accounted','account_due','publish'}
 states={'P0001','23502','23503','23505','23514','42702','42883','42501','40001','40P01','other'}
 reasons={'owned_v2_shape','owned_v2_target','owned_v2_asset','owned_v2_authority','owned_v2_hold','owned_v2_entitlement','owned_v2_credentials_expired','owned_v2_job_immutable','owned_v2_projection_only','owned_v2_identity','owned_v2_geometry','owned_v2_caption_required','owned_v2_duplicate_destination','owned_v2_media_unsupported','owned_media_unavailable','owned_command_unavailable','other'}
 seen=set()
 if not path.is_file() or path.stat().st_size>262144:return
 for line in path.read_text().splitlines()[:1000]:
  try:
   item=json.loads(line)
   if not isinstance(item,dict):continue
   action,status,state,reason=(item.get(k) for k in ('action','status','state','reason'))
   if not all(isinstance(v,str) for v in (action,state,reason)) or type(status) is not int:continue
   if action not in actions or status not in {0,400,401,403,404,409,422,429,500,503} or state not in states or reason not in reasons:continue
   fixed=(action,status,state,reason)
   if fixed in seen:continue
   seen.add(fixed)
   print('ordinary_owned_transport action='+action+' status='+str(status)+' state='+state+' reason='+reason,flush=True)
  except (ValueError,TypeError):continue
def exercise():
 h.record('ordinary_owned_fresh_socket_database',h.query("select inet_server_addr() is null and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
 h.sql('create role anon;create role authenticated;create role service_role bypassrls;create role ordinary_owned_test_authenticator login noinherit;grant service_role to ordinary_owned_test_authenticator;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
 for name in MIGRATIONS:
  if PROFILE=='production-order' and name in COMMENT_MIGRATIONS:continue
  h.sql((ROOT/'supabase/migrations'/name).read_text())
 if PROFILE=='production-order':prove_comment_migrations_over_live_canary()
 if PROFILE=='installed-canary':h.record('ordinary_owned_installed_canary_schema_without_comments',h.query("select to_regclass('ordinary_owned_private.first_comments') is null and to_regclass('ordinary_owned_private.strict_comments') is null and to_regprocedure('public.ordinary_first_comment_v1(jsonb)') is null and exists(select 1 from pg_attribute where attrelid='ordinary_owned_private.controls'::regclass and attname='canary_owner_id' and attnum>0 and not attisdropped)")=='t')
 h.sql('grant usage on schema public to service_role;grant select,insert,update,delete on public.publish_jobs,public.published_posts,public.api_keys,public.connections to service_role;')
 binary=Path(os.environ.get('POSTGREST_BIN',''))
 if not binary.is_file():raise AssertionError('pinned_postgrest_binary_missing')
 version=subprocess.run([str(binary),'--version'],capture_output=True,text=True,check=True).stdout.strip()
 h.record('actual_postgrest_v14_baseline',version.startswith('PostgREST 14.0'))
 with tempfile.TemporaryDirectory(prefix='ordinary-owned-postgrest-') as temp:
  temp=Path(temp);secret='synthetic-disposable-postgrest-secret-'+os.urandom(16).hex()
  enc=lambda b:base64.urlsafe_b64encode(b).rstrip(b'=')
  unsigned=enc(b'{"alg":"HS256","typ":"JWT"}')+b'.'+enc(json.dumps({'role':'service_role','exp':int(time.time())+600}).encode())
  token=(unsigned+b'.'+enc(hmac.new(secret.encode(),unsigned,hashlib.sha256).digest())).decode()
  sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
  dbsock=str(h.PSQL[h.PSQL.index('-h')+1])
  config=temp/'postgrest.conf';config.write_text('db-uri = "postgresql://ordinary_owned_test_authenticator@/postgres?host='+dbsock+'&port=55439"\ndb-schemas = "public"\nserver-host = "127.0.0.1"\nserver-port = '+str(port)+'\njwt-secret = "'+secret+'"\nlog-level = "crit"\n')
  log=open(temp/'postgrest.log','w');process=subprocess.Popen([str(binary),str(config)],stdout=log,stderr=log,env=h.ENV)
  try:
   base='http://127.0.0.1:'+str(port)
   for _ in range(100):
    if process.poll() is not None:raise AssertionError('postgrest_start_failed')
    try:
     req=urllib.request.Request(base+'/publish_jobs?select=id&limit=0',headers={'Authorization':'Bearer '+token})
     with urllib.request.urlopen(req,timeout=1) as response:
      if response.status==200:break
    except Exception:time.sleep(.1)
   else:raise AssertionError('postgrest_start_timeout')
   h.record('real_http_authenticated_service_role',True)
   env={**h.ENV,'ORDINARY_OWNED_PSQL':json.dumps([str(v) for v in h.PSQL]),'ORDINARY_OWNED_POSTGREST_URL':base,'ORDINARY_OWNED_POSTGREST_TOKEN':token,'ORDINARY_OWNED_DIAGNOSTICS':str(temp/'diagnostics.jsonl')}
   result=subprocess.run(['node','node_modules/vitest/vitest.mjs','run',*['tests/'+name for name in SUITES],'--retry=0','--maxWorkers=1','--reporter=verbose','--reporter=json','--outputFile.json='+str(temp/'vitest.json')],cwd=ROOT,env=env,capture_output=True,text=True,timeout=240)
   report=None
   try:
    report=json.loads((temp/'vitest.json').read_text())
    safe_summary(report)
    if result.returncode:
     safe_failure_diagnostics(report)
     safe_transport_diagnostics(temp/'diagnostics.jsonl')
   except Exception:print('FAIL ordinary_owned_diagnostics_unavailable',flush=True)
   if result.returncode or not isinstance(report,dict) or report.get('numPendingTests')!=0 or report.get('numTotalTests',0)<MINIMUM_CASES:
    # A green hosted receipt cannot omit either suite or silently skip cases.
    # Never forward raw stdout/stderr or arbitrary JSON titles/messages.
    print('FAIL ordinary_owned_real_postgrest_bridge',flush=True)
    raise AssertionError('ordinary_owned_real_postgrest_bridge_failed')
   h.record('ordinary_owned_real_postgrest_app_and_store_bridge',True)
   refresh=subprocess.run(['node','--import','tsx','scripts/check-owned-credential-refresh.mjs'],cwd=ROOT,env=h.ENV,capture_output=True,text=True,timeout=120)
   h.record('ordinary_owned_verified_refresh_43_source_checks',refresh.returncode==0 and re.search(r'^43 source checks passed; native acceptance and PostgreSQL trigger execution not run\.$',refresh.stdout,re.MULTILINE) is not None)
  finally:
   process.terminate()
   try:process.wait(timeout=5)
   except subprocess.TimeoutExpired:process.kill();process.wait(timeout=5)
   log.close()
def main(argv=None):
 parser=argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
 parser.add_argument('--local-disposable',action='store_true',help='Run the same isolated database proof locally; requires authorization to run local checks.')
 args=parser.parse_args(argv)
 # An opt-in alone is not permission; publisher starts this only after authorization.
 if os.environ.get('GITHUB_ACTIONS') != 'true' and not args.local_disposable:
  print('REFUSED: use the authorized hosted workflow or explicitly authorized --local-disposable mode.', flush=True)
  return 2
 try:h.run_suite(exercise)
 except Exception:
  print('FAIL ordinary_owned_disposable_postgrest_proof',flush=True)
  return 1
 return 0
if __name__=='__main__':
 raise SystemExit(main())
