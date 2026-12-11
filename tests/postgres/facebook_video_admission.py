#!/usr/bin/env python3
"""Real pinned PostgREST HTTP against a fresh socket-only PG16/17 cluster.
No production URL, credentials, provider call, schema installation or grants.
"""
from pathlib import Path
import base64,hashlib,hmac,json,os,socket,subprocess,tempfile,time,urllib.request
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
MIGRATIONS=['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260527010000_analytics_and_inbox.sql','20260707120000_engagement_events.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql']
def exercise():
 h.record('video_fresh_socket_database',h.query("select inet_server_addr() is null and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
 h.sql('create role anon;create role authenticated;create role service_role bypassrls;create role video_test_authenticator login noinherit;grant service_role to video_test_authenticator;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
 for name in MIGRATIONS:h.sql((ROOT/'supabase/migrations'/name).read_text())
 h.sql('grant usage on schema public to service_role;grant select,insert,update,delete on public.publish_jobs,public.published_posts to service_role;')
 binary=Path(os.environ.get('POSTGREST_BIN',''))
 if not binary.is_file():raise AssertionError('pinned_postgrest_binary_missing')
 version=subprocess.run([str(binary),'--version'],capture_output=True,text=True,check=True).stdout.strip()
 h.record('actual_postgrest_v14_baseline',version.startswith('PostgREST 14.0'))
 with tempfile.TemporaryDirectory(prefix='video-postgrest-') as temp:
  temp=Path(temp);secret='synthetic-disposable-postgrest-secret-'+os.urandom(16).hex()
  enc=lambda b:base64.urlsafe_b64encode(b).rstrip(b'=')
  unsigned=enc(b'{"alg":"HS256","typ":"JWT"}')+b'.'+enc(json.dumps({'role':'service_role','exp':int(time.time())+600}).encode())
  token=(unsigned+b'.'+enc(hmac.new(secret.encode(),unsigned,hashlib.sha256).digest())).decode()
  sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
  dbsock=str(h.PSQL[h.PSQL.index('-h')+1])
  config=temp/'postgrest.conf';config.write_text('db-uri = "postgresql://video_test_authenticator@/postgres?host='+dbsock+'&port=55439"\ndb-schemas = "public"\nserver-host = "127.0.0.1"\nserver-port = '+str(port)+'\njwt-secret = "'+secret+'"\nlog-level = "crit"\n')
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
   env={**h.ENV,'VIDEO_ADMISSION_PSQL':json.dumps([str(v) for v in h.PSQL]),'VIDEO_POSTGREST_URL':base,'VIDEO_POSTGREST_TOKEN':token}
   result=subprocess.run(['node','--import','tsx','tests/postgres/facebook_video_admission_bridge.ts'],cwd=ROOT,env=env,capture_output=True,text=True,timeout=150)
   if result.returncode:
    # Never emit SQL arguments, JWT, provider bodies or arbitrary exception messages.
    print('FAIL video_real_postgrest_bridge',flush=True)
    for line in result.stdout.splitlines():
     if line.startswith('PASS video_') and len(line)<120:print(line,flush=True)
    raise AssertionError('video_real_postgrest_bridge_failed')
   for line in result.stdout.splitlines():
    if line.startswith('PASS video_') and len(line)<120:print(line,flush=True)
   h.record('video_real_postgrest_app_and_store_bridge',True)
  finally:
   process.terminate()
   try:process.wait(timeout=5)
   except subprocess.TimeoutExpired:process.kill();process.wait(timeout=5)
   log.close()
if __name__=='__main__':
 try:h.run_suite(exercise)
 except Exception:
  print('FAIL video_disposable_postgrest_proof',flush=True)
  raise SystemExit(1)
