#!/usr/bin/env python3
"""Full composed SQL + initialized SF02 app, with owned-upload capabilities denied.

Disposable socket-only database, synthetic identities/HTTP/policy only. This is
NOT production installation, writer coverage, enrollment, or restore evidence.
No Storage schema/bucket or media policy is created. Existing erasure SQL is
loaded verbatim; its media metadata relations remain empty.
"""
from pathlib import Path
import hashlib,json,re,subprocess
import isolated_postgres as h

ROOT=Path(__file__).resolve().parents[2]
MIGRATIONS=['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260707120000_engagement_events.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql','20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261023120822_musa_managed_workspaces.sql','20261101121556_linkedin_review_oauth_transaction.sql']
FIXTURES=['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-oauth-enrollment.sql','facebook-first-comment-runtime.sql','publish-quota.sql','facebook-first-comment-shared-quota.sql','media-assets-durable-preparation.sql','media-assets-dispatch-preparation.sql','media-operations-integration.sql','facebook-owned-image-comment.sql','facebook-early-erasure.sql','facebook-comment-transport-wrappers.sql','facebook-publishing-transport-readiness.sql']
MEDIA_TABLES=['public.media_assets','public.media_asset_job_refs','public.media_asset_retired_paths','public.media_dispatch_claims','public.media_dispatch_retired_jobs','public.media_publish_request_admissions','media_operations_private.policies','media_operations_private.asset_origins','media_operations_private.dispatches','media_operations_private.reads','media_operations_private.cleanups','media_operations_private.signing','media_operations_private.upload_signing']
# Includes every overload and relocated alias; only this fresh disposable DB is scanned.
MEDIA_FUNCTIONS="""select p.oid,p.oid::regprocedure::text signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in('media_operations_private','owned_image_comment_private') or (n.nspname='public' and (p.proname like '%media%' or p.proname in('inspect_owned_image_comment','begin_owned_image_comment')))"""
ERASURE_DEFS="""select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='fb_erasure_private' or (n.nspname='public' and p.proname like 'fb_erase_%')"""

def exercise():
 h.record('no_upload_fresh_socket_only_database',h.query("select current_database()='postgres' and current_user='postgres' and session_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
 h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
 for name in MIGRATIONS:h.sql((ROOT/'supabase/migrations'/name).read_text())
 for name in FIXTURES:h.sql((ROOT/'tests/fixtures'/name).read_text())
 erasure_before=h.query(ERASURE_DEFS)
 erasure_source_before=hashlib.sha256((ROOT/'tests/fixtures/facebook-early-erasure.sql').read_bytes()).hexdigest()
 media_functions=json.loads(h.query('select jsonb_agg(signature order by signature) from ('+MEDIA_FUNCTIONS+') f'))
 h.record('no_upload_media_alias_inventory_nonempty',len(media_functions)>=30 and any('begin_media_dispatch_base' in s for s in media_functions) and any('settle_media_receipt_read_base' in s for s in media_functions))
 for relation in MEDIA_TABLES:h.sql('revoke all on table '+relation+' from public,anon,authenticated,service_role;')
 h.sql('revoke all on schema media_operations_private,owned_image_comment_private from public,anon,authenticated,service_role;')
 for signature in media_functions:
  # Catalog identifiers originate exclusively in the just-loaded reviewed fixture.
  assert re.fullmatch(r'[a-z_]+(?:\.[a-z_]+)?\([a-z_., ]*\)',signature),signature
  h.sql('revoke all on function '+signature+' from public,anon,authenticated,service_role;')
 def assert_denied():
  for role in ['anon','authenticated','service_role']:
   h.record('no_upload_'+role+'_all_media_functions_denied',h.query("select not exists(select 1 from ("+MEDIA_FUNCTIONS+") f where has_function_privilege('"+role+"',oid,'EXECUTE'))")=='t')
   for relation in MEDIA_TABLES:
    assert h.query("select not has_table_privilege('"+role+"','"+relation+"','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')")=='t'
   denied=h.sql('set role '+role+";select public.reserve_media_asset('{}'::jsonb,52428800,52428800,1,'{}'::jsonb);",False)
   h.record('no_upload_'+role+'_actual_rpc_denied',denied.returncode!=0 and 'permission denied' in denied.stderr)
   denied=h.sql('set role '+role+';select * from public.media_assets;',False)
   h.record('no_upload_'+role+'_actual_table_denied',denied.returncode!=0 and 'permission denied' in denied.stderr)
 def assert_empty():
  h.record('no_upload_no_storage_schema_or_bucket',h.query("select to_regnamespace('storage') is null")=='t')
  h.record('no_upload_all_media_tables_and_policy_empty',all(h.query('select count(*) from '+relation)=='0' for relation in MEDIA_TABLES))
 assert_denied();assert_empty()
 # Explicit disposable privacy-policy stand-in only; NOT a media/storage policy.
 h.sql("insert into fb_erasure_private.policies values('synthetic-no-upload-erasure',true,3600,fb_erasure_private.fields(),'synthetic-disposable-only','approved-access-review','approved-manual-resolution');")
 env={**h.ENV,'NO_UPLOAD_COMMENT_PSQL':json.dumps([str(x) for x in h.PSQL])}
 result=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_comment_no_upload_bridge.ts')],cwd=ROOT,env=env,text=True,capture_output=True,timeout=180)
 if result.returncode:
  marker=re.search(r'NO_UPLOAD_COMMENT_BRIDGE_FAILURE stage=[a-z_]+ category=[a-z_]+',result.stderr)
  if marker:print(marker.group(),flush=True)
 for line in result.stdout.splitlines():
  if re.fullmatch(r'PASS no_upload_[a-z_]+',line):print(line,flush=True)
 h.record('no_upload_actual_initialized_app_scheduler_transport_pg',result.returncode==0)
 assert_denied();assert_empty()
 h.record('no_upload_existing_erasure_definitions_unchanged',h.query(ERASURE_DEFS)==erasure_before and hashlib.sha256((ROOT/'tests/fixtures/facebook-early-erasure.sql').read_bytes()).hexdigest()==erasure_source_before)
 h.record('no_upload_actual_readiness_still_incomplete',h.query("select not (public.fb_publishing_runtime_readiness()#>>'{firstComment,coverageComplete}')::boolean and not (public.fb_publishing_runtime_readiness()#>>'{quota,writersCoordinated}')::boolean")=='t')

if __name__=='__main__':h.run_suite(exercise)
