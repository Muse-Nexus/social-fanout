#!/usr/bin/env python3
"""L1 private-ticket enforcement on an actual fresh socket-only PostgreSQL cluster."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json
import time
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='10000000-0000-4000-8000-000000000001'
CONN='20000000-0000-4000-8000-000000000001'
def lit(x):return 'NULL' if x is None else "'"+str(x).replace("'","''")+"'"
def rpc(name,*args,role='service_role'):
    return 'set role '+role+';select public.fb_lifecycle_'+name+'('+','.join(map(lit,args))+');'
def result(name,*args):return json.loads(h.query(rpc(name,*args)))
def exercise():
    h.record('fresh_actual_database',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    for f in ['20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260612090000_api_key_fingerprint.sql']:
        h.sql((ROOT/'supabase/migrations'/f).read_text())
    h.sql('create unique index api_keys_fingerprint_fixture on api_keys(key_fingerprint);grant select,insert,update,delete on api_keys,connections to service_role;')
    h.sql(f"insert into auth.users(id) values('{OWNER}');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values('key','{OWNER}','Synthetic','hash','sf_','fingerprint','{{\"plan\":\"pro\",\"status\":\"active\",\"source\":\"stripe\"}}');insert into connections(id,api_key_id,provider,handle,credentials) values('{CONN}','fingerprint','facebook_comments','Synthetic','{{\"token\":\"old\"}}');")
    h.sql((ROOT/'tests/fixtures/facebook-lifecycle-l1.sql').read_text())
    h.sql(f"insert into fb_lifecycle_private.owners(owner_id) values('{OWNER}');insert into fb_lifecycle_private.operations values('30000000-0000-4000-8000-000000000001','{OWNER}',0,'acquired',now()+interval '1 minute'),('30000000-0000-4000-8000-000000000002','{OWNER}',0,'dispatched',now()-interval '1 day'),('30000000-0000-4000-8000-000000000003','{OWNER}',0,'unknown',now()-interval '1 day');")
    readiness=result('readiness');h.record('partial_coverage_cannot_start',readiness['strictGuards'] and not readiness['coverageComplete'])
    h.record('direct_patch_rejected_even_comments_off',h.sql(f"set role service_role;set app.first_comment_enabled='false';update connections set credentials='{{\"token\":\"forged\"}}' where id='{CONN}';",False).returncode!=0)
    h.record('guc_cannot_issue_ticket',h.sql(f"set role service_role;set app.fb_ticket='approved';update api_keys set revoked_at=now() where id='key';",False).returncode!=0)
    h.record('private_ticket_insert_denied',h.sql("set role service_role;insert into fb_lifecycle_private.write_tickets values(pg_backend_pid(),txid_current(),'connections','x','credentials_cas',null,null,'x','x');",False).returncode!=0)
    h.record('private_ticket_function_denied',h.sql("set role service_role;select fb_lifecycle_private.ticket('connections','x','credentials_cas','{}','{}');",False).returncode!=0)
    args={'id':CONN,'expected':{'token':'old'},'patch':{'token':'new'},'scope':{'apiKeyId':'fingerprint','provider':'facebook_comments'}}
    for label,mutate,restore in [
        ('deleted_auth_user',f"update auth.users set deleted_at=now() where id='{OWNER}'",f"update auth.users set deleted_at=null where id='{OWNER}'"),
        ('banned_auth_user',f"update auth.users set banned_until=now()+interval '1 hour' where id='{OWNER}'",f"update auth.users set banned_until=null where id='{OWNER}'"),
        ('missing_auth_user',f"delete from auth.users where id='{OWNER}'",f"insert into auth.users(id) values('{OWNER}')")]:
        h.sql(mutate);h.record(label+'_blocks_authority',h.sql(rpc('compare_credentials',json.dumps(args)),False).returncode!=0 and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0');h.sql(restore)
    # Valid same-value CAS must not mint a ticket, advance epoch, or cancel acquired work.
    before=h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNER}'")
    noop={**args,'patch':{'token':'old'}}
    h.record('same_credentials_noop',result('compare_credentials',json.dumps(noop))['changed']==0)
    h.record('same_credentials_epoch_unchanged',h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNER}'")==before)
    h.record('same_credentials_no_ticket',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('same_credentials_preserves_acquired',h.query("select state from fb_lifecycle_private.operations where id='30000000-0000-4000-8000-000000000001'")=='acquired')
    with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(lambda _:result('compare_credentials',json.dumps(args)),range(2)))
    h.record('concurrent_cas_single_winner',sorted(r['changed'] for r in results)==[0,1])
    # A writer already holding the key row never tries to acquire owner in the guard.
    # It rejects/rolls back, allowing the approved owner->key RPC to finish without a cycle.
    with ThreadPoolExecutor(max_workers=2) as pool:
        prelocked=pool.submit(h.sql,"set application_name='fixture_prelocked_fb';begin;select id from api_keys where id='key' for update;select pg_sleep(0.5);update api_keys set billing='{}' where id='key';commit;",False)
        deadline=time.monotonic()+2
        observed=False
        while time.monotonic()<deadline:
            if h.query("select count(*) from pg_stat_activity where application_name='fixture_prelocked_fb' and wait_event='PgSleep'")=='1':observed=True;break
            time.sleep(0.01)
        h.record('prelocked_writer_observed',observed)
        raced={**args,'expected':{'token':'new'},'patch':{'counter':'race'}}
        approved=pool.submit(result,'compare_credentials',json.dumps(raced))
        h.record('prelocked_unguarded_writer_rejected_no_deadlock',prelocked.result().returncode!=0 and approved.result()['changed']==1)
    h.record('tickets_consumed_in_transaction',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('only_acquired_canceled_not_ttl_drain',h.query("select string_agg(state,',' order by id) from fb_lifecycle_private.operations")=='settled,dispatched,unknown')
    h.record('unsupported_oauth_never_raw_fallback',h.sql(rpc('replace_oauth',json.dumps({'id':CONN,'expectedApiKeyId':'fingerprint','expectedProvider':'facebook_comments','credentials':{'token':'oauth'}})),False).returncode!=0)
    old={'plan':'pro','status':'active','source':'stripe'};new={**old,'status':'past_due','graceUntil':'2099-01-01T00:00:00Z'}
    before=h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNER}'")
    h.record('same_billing_noop',result('compare_billing','key',OWNER,json.dumps(old),json.dumps(old))['changed']==0)
    h.record('same_billing_epoch_unchanged',h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNER}'")==before)
    h.record('same_billing_no_ticket',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('billing_cas_authoritative_owner',result('compare_billing','key',OWNER,json.dumps(old),json.dumps(new))['changed']==1)
    h.record('stale_billing_not_retried_unguarded',result('compare_billing','key',OWNER,json.dumps(old),json.dumps(new))['changed']==0)
    # A nested/previously privileged SQL writer is still rejected if not integrated.
    h.sql("create function public.uncovered_key_writer() returns void language sql security definer set search_path=pg_catalog as $$update public.api_keys set billing='{}' where id='key'$$;grant execute on function public.uncovered_key_writer() to service_role;")
    h.record('security_definer_writer_cannot_bypass_guard',h.sql('set role service_role;select public.uncovered_key_writer();',False).returncode!=0)
    # Inject a failure AFTER the guard consumes the capability; entire change/generation rolls back.
    h.sql("create function public.fixture_fail_after_write() returns trigger language plpgsql as $$begin raise exception 'synthetic_failure';end$$;create trigger z_fixture_fail after update on connections for each row execute function public.fixture_fail_after_write();")
    before=h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNER}'")
    args['expected']={'token':'new'};args['patch']={'token':'failed'}
    h.record('failed_rpc_rolls_back',h.sql(rpc('compare_credentials',json.dumps(args)),False).returncode!=0 and h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNER}'")==before and h.query(f"select credentials->>'token' from connections where id='{CONN}'")=='new' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.sql('drop trigger z_fixture_fail on connections;')
    h.record('revoke_uses_owner_before_key',result('revoke_key','key',OWNER)['changed']==1)
    h.record('revoked_key_blocks_credential_commit',h.sql(rpc('compare_credentials',json.dumps(args)),False).returncode!=0)
    for role in ['anon','authenticated']:
        h.record(role+'_rpc_denied',h.sql(rpc('readiness',role=role),False).returncode!=0)
    # No claim of full-family erasure: unresolved external operations remain present.
    h.record('unknown_preserved',h.query("select count(*) from fb_lifecycle_private.operations where state in('dispatched','unknown')")=='2')
h.run_suite(exercise)
