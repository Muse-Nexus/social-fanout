from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import sys
sys.dont_write_bytecode=True
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
T='10000000-0000-4000-8000-000000000001'
U='20000000-0000-4000-8000-000000000001'
def ensure(owner=U,key='0123456789abcdef01234567'):
 return f"select public.musa_managed_scope_ensure('{T}','Harbor','{owner}','{key}',repeat('a',64),repeat('b',64));"
def exercise():
 h.sql("create role anon;create role authenticated;create role service_role bypassrls;")
 for name in ['20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql']:
  h.sql((ROOT/'supabase/migrations'/name).read_text())
 h.sql('alter table public.api_keys add column key_fingerprint text;')
 for name in ['20260906230000_provider_oauth_transactions.sql','20261023120822_musa_managed_workspaces.sql']:
  h.sql((ROOT/'supabase/migrations'/name).read_text())
 with ThreadPoolExecutor(max_workers=2) as pool:
  results=list(pool.map(lambda values:h.query(ensure(*values)),[(U,'0123456789abcdef01234567'),('20000000-0000-4000-8000-000000000002','abcdef0123456789abcdef01')]))
 h.record('concurrent_setup_returns_same_scope',results[0]==results[1])
 h.record('one_scope_one_key',h.query('select (select count(*) from musa_managed_workspaces)=1 and (select count(*) from api_keys)=1;')=='t')
 h.record('no_trial_or_paid_entitlement',h.query("select billing->>'plan'='free' and billing->>'source'='internal' and not(billing ? 'trialExpiresAt') and not(billing ? 'stripeSubscriptionId') from api_keys;")=='t')
 h.record('no_plaintext_key_stored',h.query("select key_hash ~ '^[a-f0-9]{64}$' and key_prefix='musa_managed' from api_keys;")=='t')
 h.record('browser_cannot_provision',h.query("select not has_function_privilege('authenticated','musa_managed_scope_ensure(uuid,text,uuid,text,text,text)','execute')")=='t')
 h.record('mapping_private',h.query("select not has_table_privilege('authenticated','musa_managed_workspaces','select') and not has_table_privilege('anon','musa_managed_workspaces','select')")=='t')
 h.sql(f"select create_provider_oauth_transaction(repeat('c',64),jsonb_build_object('apiKeyFingerprint',k.key_fingerprint,'apiKeyRecordId',k.id,'ownerUserId',k.user_id::text,'provider','linkedin','nonce',repeat('a',32),'issuedAt',clock_timestamp()::text,'authorizationUrl','https://network.example/authorize','returnTo','/integrations/musa/return')) from api_keys k;")
 h.record('unmarked_transaction_cannot_skip_login',h.query("select musa_bind_oauth_transaction(repeat('c',64),repeat('d',64)) is null;")=='t')
 h.record('only_bound_owner_key_can_mark',h.query(f"select not musa_mark_oauth_transaction(repeat('c',64),'{U}','wrong-key','{T}','{U}',repeat('z',43));")=='t')
 h.record('managed_transaction_marked',h.query(f"select musa_mark_oauth_transaction(repeat('c',64),w.owner_id,w.key_id,w.tenant_id,'{U}',repeat('z',43)) from musa_managed_workspaces w;")=='t')
 h.record('managed_browser_binding_retains_private_context',h.query(f"select musa_bind_oauth_transaction(repeat('c',64),repeat('d',64))->>'musaTenantId'='{T}';")=='t')
 h.record('browser_binding_cannot_replay',h.query("select musa_bind_oauth_transaction(repeat('c',64),repeat('d',64)) is null;")=='t')
 h.record('wrong_browser_cannot_consume',h.query("select consume_provider_oauth_transaction(repeat('c',64),'linkedin',repeat('e',64)) is null;")=='t')
 h.record('correct_browser_consumes_marked_transaction',h.query(f"select consume_provider_oauth_transaction(repeat('c',64),'linkedin',repeat('d',64))->>'musaActorId'='{U}';")=='t')
 h.record('consumed_context_cleared',h.query("select payload is null and consumed_at is not null from provider_oauth_transactions;")=='t')
 h.sql("update api_keys set revoked_at=clock_timestamp();")
 h.record('revoked_scope_cannot_be_recreated',h.sql(ensure(),False).returncode!=0)
if __name__=='__main__':h.run_suite(exercise)
