#!/usr/bin/env python3
"""Actual isolated PostgreSQL L2a refresh protocol; synthetic credentials only."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json
import uuid
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='10000000-0000-4000-8000-000000000001'
CONNECTIONS=[f'20000000-0000-4000-8000-{i:012d}' for i in range(1,13)]
CONN=CONNECTIONS[0]
CASE_INDEX=0
def new_case():
    global CONN,CASE_INDEX
    CASE_INDEX+=1
    CONN=CONNECTIONS[CASE_INDEX]
SCOPES=['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement']
CREDS={'userId':'synthetic-user','userAccessToken':'synthetic-token','expiresAt':'2099-01-01T00:00:00Z','scopes':SCOPES,'useCase':'comments','grantState':'active','pages':[{'id':'synthetic-page','name':'Synthetic','accessToken':'synthetic-page-token'}],'refreshedAt':1}
def lit(x):return 'NULL' if x is None else "'"+str(x).replace("'","''")+"'"
def rpc(name,*args,role='service_role'):
    return 'set role '+role+";select coalesce(public.fb_refresh_"+name+'('+','.join(map(lit,args))+"),'null'::jsonb);"
def result(name,*args):return json.loads(h.query(rpc(name,*args)))
def epoch():return h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNER}'")
def capture():return result('capture',CONN,'comments','key','fingerprint',OWNER)
def child(op):
    cid=str(uuid.uuid4());h.record('child_admitted_'+cid,result('begin_child',op,cid)['allowed']);return cid
def new_grant(label):
    payload={'id':CONN,'expected':{'userId':'synthetic-user'},'patch':{'fixtureVersion':label},'scope':{'apiKeyId':'fingerprint','provider':'facebook_comments'}}
    h.sql('set role service_role;select public.fb_lifecycle_compare_credentials('+lit(json.dumps(payload))+');')
def exercise():
    h.record('fresh_actual_database',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    for name in ['20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260612090000_api_key_fingerprint.sql']:
        h.sql((ROOT/'supabase/migrations'/name).read_text())
    h.sql('create unique index api_keys_fingerprint_fixture on api_keys(key_fingerprint);grant select,insert,update,delete on api_keys,connections to service_role;')
    h.sql(f"insert into auth.users(id) values('{OWNER}');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values('key','{OWNER}','Synthetic','hash','sf_','fingerprint','{{\"plan\":\"pro\",\"status\":\"active\",\"source\":\"stripe\"}}');insert into connections(id,api_key_id,provider,handle,credentials) values('{CONN}','fingerprint','facebook_comments','Synthetic',{lit(json.dumps(CREDS))});")
    for i,connection_id in enumerate(CONNECTIONS[1:],2):
        h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{connection_id}','fingerprint','facebook_comments','Synthetic-{i}',{lit(json.dumps(CREDS))});")
    for name in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql']:h.sql((ROOT/'tests/fixtures'/name).read_text())
    h.sql(f"insert into fb_lifecycle_private.owners(owner_id) values('{OWNER}');")
    h.record('coverage_remains_false',h.query('select coverage_complete from fb_lifecycle_private.config')=='f')
    for role in ['anon','authenticated']:
        h.record(role+'_capture_denied',h.sql(rpc('capture',CONN,'comments','key','fingerprint',OWNER,role=role),False).returncode!=0)
    h.record('private_records_denied',h.sql('set role service_role;select * from fb_lifecycle_private.refresh_operations',False).returncode!=0)
    h.record('private_lock_denied',h.sql("set role service_role;select fb_lifecycle_private.refresh_lock('00000000-0000-4000-8000-000000000000')",False).returncode!=0)
    for label,key,fingerprint,owner in [('wrong_key','other','fingerprint',OWNER),('wrong_fingerprint','key','other',OWNER),('wrong_owner','key','fingerprint','10000000-0000-4000-8000-000000000002'),('ownerless','key','fingerprint',None)]:
        h.record(label+'_capture_denied',result('capture',CONN,'comments',key,fingerprint,owner) is None)
    with ThreadPoolExecutor(max_workers=2) as pool:captures=list(pool.map(lambda _:capture(),range(2)))
    h.record('concurrent_capture_single_winner',sum(c is not None for c in captures)==1)
    a=next(c for c in captures if c);op=a['operationId'];cid=str(uuid.uuid4())
    with ThreadPoolExecutor(max_workers=2) as pool:admissions=list(pool.map(lambda _:result('begin_child',op,cid),range(2)))
    h.record('concurrent_child_single_admission',sum(r['allowed'] for r in admissions)==1)
    h.record('captured_owner_key_and_source',a['ownerId']==OWNER and a['keyId']=='key' and a['keyFingerprint']=='fingerprint' and a['credentials']==CREDS)
    h.record('one_use_child',not result('begin_child',op,cid)['allowed'])
    h.record('received_settlement',result('settle_child',op,cid,'received')['status']=='received')
    patch={k:CREDS[k] for k in ['userAccessToken','expiresAt','scopes','pages','refreshedAt']}
    before=epoch();done=result('finish',op,json.dumps(patch),'commit')
    h.record('same_value_commit_terminal',done['status']=='committed' and done['credentials']==CREDS)
    h.record('same_value_no_ticket_epoch',epoch()==before and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('committed_replay_no_credentials',result('finish',op,json.dumps(patch),'commit')=={'status':'blocked'})
    h.record('same_source_never_recaptured',capture() is None)
    h.sql(f"update connections set updated_at=clock_timestamp() where id='{CONN}';")
    h.record('metadata_bump_cannot_reacquire_same_grant',capture() is None)
    h.record('no_credentials_stored_in_operations',h.query("select count(*) from information_schema.columns where table_schema='fb_lifecycle_private' and table_name in('refresh_operations','refresh_children') and column_name ~ 'credential|token'")=='0')

    new_case();a=capture();op=a['operationId'];cid=child(op)
    h.record('unknown_recorded',result('settle_child',op,cid,'unknown')['status']=='unknown')
    h.sql(f"update fb_lifecycle_private.refresh_operations set expires_at=now()-interval '1 day' where id='{op}';update fb_lifecycle_private.operations set expires_at=now()-interval '1 day' where id='{op}';")
    h.record('unknown_not_cleared_by_late_received',result('settle_child',op,cid,'received')['status']=='unknown')
    h.record('unknown_finish_no_retry',result('finish',op,None,'failed')['status']=='unknown' and capture() is None)
    h.record('expired_unknown_pin_retained',h.query(f"select state from fb_lifecycle_private.operations where id='{op}'")=='unknown')
    new_grant('replacement-after-unknown')
    h.record('regrant_does_not_reopen_unknown_refresh',capture() is None)

    new_case();a=capture();op=a['operationId'];cid=child(op)
    result('settle_child',op,cid,'received')
    h.record('received_body_not_proof_of_exchange_outcome',result('finish',op,None,'failed')['status']=='unknown')
    h.record('semantic_failure_pin_retained',h.query(f"select state from fb_lifecycle_private.operations where id='{op}'")=='unknown')
    new_case();a=capture();op=a['operationId'];cid=child(op)
    new_grant('replacement')
    h.record('replacement_does_not_overlap_dispatched_refresh',capture() is None)
    h.record('mutation_preserves_dispatched_pin',h.query(f"select state from fb_lifecycle_private.operations where id='{op}'")=='dispatched')
    h.record('late_response_received_not_authority',result('settle_child',op,cid,'received')['status']=='received')
    h.record('stale_commit_preserves_unknown',result('finish',op,json.dumps(patch),'commit')['status']=='unknown')
    h.record('stale_did_not_replace_grant',h.query(f"select credentials->>'fixtureVersion' from connections where id='{CONN}'")=='replacement')

    new_case();a=capture();op=a['operationId'];cid=child(op)
    h.record('unsettled_child_finish_unknown',result('finish',op,None,'failed')['status']=='unknown')
    h.record('new_child_after_unknown_denied',not result('begin_child',op,str(uuid.uuid4()))['allowed'])
    new_case();a=capture();op=a['operationId']
    h.sql(f"update fb_lifecycle_private.refresh_operations set expires_at=now()-interval '1 second' where id='{op}';")
    h.record('expired_admission_no_dispatch',not result('begin_child',op,str(uuid.uuid4()))['allowed'])
    h.record('expired_undispatched_settles_blocked',result('finish',op,None,'failed')['status']=='blocked')

    new_case();a=capture();op=a['operationId'];cid=child(op);result('settle_child',op,cid,'received')
    bad={**patch,'userId':'different-user'}
    h.record('immutable_identity_patch_rejected',h.sql(rpc('finish',op,json.dumps(bad),'commit'),False).returncode!=0)
    bad={**patch,'pages':[{'id':'unreviewed-page','name':'Unreviewed','accessToken':'synthetic'}]}
    h.record('new_page_patch_rejected',h.sql(rpc('finish',op,json.dumps(bad),'commit'),False).returncode!=0)
    before=epoch();patch={**patch,'userAccessToken':'synthetic-new-token','refreshedAt':2}
    h.sql("create function public.fail_refresh_fixture() returns trigger language plpgsql as $$begin raise exception 'synthetic_failure';end$$;create trigger zz_fail_refresh after update on connections for each row execute function public.fail_refresh_fixture();")
    h.record('write_failure_atomic_rollback',h.sql(rpc('finish',op,json.dumps(patch),'commit'),False).returncode!=0 and epoch()==before and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0' and h.query(f"select state from fb_lifecycle_private.refresh_operations where id='{op}'")=='open')
    h.sql('drop trigger zz_fail_refresh on connections;')
    with ThreadPoolExecutor(max_workers=2) as pool:commits=list(pool.map(lambda _:result('finish',op,json.dumps(patch),'commit'),range(2)))
    h.record('concurrent_finish_single_commit',sorted(r['status'] for r in commits)==['blocked','committed'])
    done=next(r for r in commits if r['status']=='committed')
    h.record('changed_commit_atomic',done['status']=='committed' and int(epoch())==int(before)+1 and h.query(f"select state from fb_lifecycle_private.operations where id='{op}'")=='settled' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    # Lost reply never authorizes another provider exchange: duplicate completion contains no credentials.
    h.record('lost_commit_response_not_replayed',result('finish',op,json.dumps(patch),'commit')=={'status':'blocked'})

    for label,mutate,restore in [
        ('deleted',f"update auth.users set deleted_at=now() where id='{OWNER}'",f"update auth.users set deleted_at=null where id='{OWNER}'"),
        ('banned',f"update auth.users set banned_until=now()+interval '1 hour' where id='{OWNER}'",f"update auth.users set banned_until=null where id='{OWNER}'"),
        ('missing',f"delete from auth.users where id='{OWNER}'",f"insert into auth.users(id) values('{OWNER}')")]:
        h.sql(mutate);h.record(label+'_owner_capture_denied',h.sql(rpc('capture',CONN,'comments','key','fingerprint',OWNER),False).returncode!=0);h.sql(restore)
    new_case();a=capture();op=a['operationId']
    h.sql('set role service_role;select public.fb_lifecycle_revoke_key('+lit('key')+','+lit(OWNER)+');')
    h.record('key_revoke_denies_new_child',not result('begin_child',op,str(uuid.uuid4()))['allowed'])
    h.record('readiness_still_incomplete',h.query('select coverage_complete from fb_lifecycle_private.config')=='f')
h.run_suite(exercise)
