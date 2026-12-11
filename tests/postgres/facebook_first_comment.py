#!/usr/bin/env python3
"""Disposable socket-only model; never application credentials or provider requests."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
N='90000000-0000-4000-8000-000000000001'
def call(fn,*args):
    return "select first_comment_model.%s(%s);"%(fn,','.join('NULL' if v is None else "'"+str(v).replace("'","''")+"'" for v in args))
def ctx(job):
    return json.dumps({'intent':{'jobId':job},'job':{'id':job},'connection':{'version':1}})
def seed(owner='owner',key='key',intent='intent',job='job'):
    h.sql(f"insert into first_comment_model.owners(owner_id) values('{owner}');insert into first_comment_model.keys values('{key}','{owner}','fp-{key}',true,true);insert into first_comment_model.intents values('{intent}','{owner}','{key}','{job}','{ctx(job)}');")
def exercise():
    # Harness created a brand-new socket-only cluster; require actual empty DB before any DDL.
    h.record('fresh_database_admission',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public') and not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role;')
    h.sql((ROOT/'tests/fixtures/facebook-first-comment-durable.sql').read_text())
    seed()
    def claim(i):return h.query(call('claim','owner','key','intent',f'10000000-0000-4000-8000-{i:012d}'))
    with ThreadPoolExecutor(max_workers=8) as pool: results=list(pool.map(claim,range(1,9)))
    h.record('one_permanent_claim_concurrent',results.count('t')==1 and results.count('f')==7)
    nonce=h.query('select nonce from first_comment_model.attempts')
    h.record('foreign_owner_rejected',h.query(call('begin_dispatch','other','key','intent',nonce))=='')
    admitted=json.loads(h.query(call('begin_dispatch','owner','key','intent',nonce)))
    h.record('one_committed_dispatch',admitted['context']['job']['id']=='job')
    h.record('admission_expiry_preserved',isinstance(admitted['expiresAt'],int) and admitted['expiresAt']==int(h.query("select floor(extract(epoch from expires_at)*1000)::bigint from first_comment_model.attempts where owner_id='owner'")))
    h.record('repeated_dispatch_denied',h.query(call('begin_dispatch','owner','key','intent',nonce))=='')
    h.sql("insert into first_comment_model.keys values('rotated','owner','new-fingerprint',true,true);insert into first_comment_model.intents values('changed-intent','owner','rotated','job','"+ctx('job')+"');")
    h.record('key_rotation_new_intent_cannot_duplicate_job',h.query(call('claim','owner','rotated','changed-intent','70000000-0000-4000-8000-000000000001'))=='f')
    h.record('wrong_nonce_cannot_settle',h.query(call('finish','owner','key','intent','80000000-0000-4000-8000-000000000001','a'*64))=='f')
    h.record('cancel_after_dispatch_pending',h.query(call('cancel','owner','key','intent',nonce))=='f')
    h.sql("update first_comment_model.attempts set expires_at=clock_timestamp()-interval '1 day';")
    h.sql(call('fence','owner'))
    h.record('expired_dispatched_blocks_drain',h.query(call('seal','owner'))=='f')
    h.record('unknown_not_terminal',h.query(call('finish','owner','key','intent',nonce,None))=='f' and h.query(call('seal','owner'))=='f')
    h.record('no_reclaim_unknown',claim(9)=='f')
    h.record('late_receipt_cannot_restore',h.query(call('finish','owner','key','intent',nonce,'a'*64))=='f' and h.query('select receipt_hash is null from first_comment_model.attempts')=='t')
    h.record('positive_terminal_settlement_drains',h.query(call('seal','owner'))=='t')
    seed('o2','k2','i2','j2');h.sql(call('claim','o2','k2','i2',N))
    h.sql(call('fence','o2'))
    h.record('pre_dispatch_fence_cancels',h.query(call('begin_dispatch','o2','k2','i2',N))=='' and h.query(call('seal','o2'))=='t')
    seed('race','race-key','race-intent','race-job')
    race_nonce='40000000-0000-4000-8000-000000000001'
    h.sql(call('claim','race','race-key','race-intent',race_nonce))
    with ThreadPoolExecutor(max_workers=2) as pool:
        dispatch=pool.submit(h.query,call('begin_dispatch','race','race-key','race-intent',race_nonce))
        fence=pool.submit(h.query,call('fence','race'))
        dispatch.result();fence.result()
    race_state=h.query("select state from first_comment_model.attempts where owner_id='race'")
    h.record('dispatch_fence_race_serialized',race_state in {'canceled','dispatched'})
    h.record('race_drain_matches_admission',h.query(call('seal','race'))==('t' if race_state=='canceled' else 'f'))
    seed('expiry','expiry-key','expiry-intent','expiry-job')
    expiry_nonce='50000000-0000-4000-8000-000000000001'
    h.sql(call('claim','expiry','expiry-key','expiry-intent',expiry_nonce))
    h.sql("update first_comment_model.attempts set expires_at=clock_timestamp()-interval '1 second' where owner_id='expiry';")
    h.record('expired_acquired_cannot_dispatch',h.query(call('begin_dispatch','expiry','expiry-key','expiry-intent',expiry_nonce))=='')
    h.record('expired_claim_not_reclaimed',h.query(call('claim','expiry','expiry-key','expiry-intent','60000000-0000-4000-8000-000000000001'))=='f')
    seed('o3','k3','i3','j3');h.sql(call('claim','o3','k3','i3','20000000-0000-4000-8000-000000000001'))
    h.sql("update first_comment_model.keys set active=false where id='k3';")
    h.record('key_revocation_blocks_admission',h.query(call('begin_dispatch','o3','k3','i3','20000000-0000-4000-8000-000000000001'))=='')
    h.sql("update first_comment_model.keys set active=true where id='k3';update first_comment_model.intents set context=jsonb_set(context,'{connection,version}','2') where id='i3';")
    h.record('changed_grant_snapshot_blocks',h.query(call('begin_dispatch','o3','k3','i3','20000000-0000-4000-8000-000000000001'))=='')
    for role in ['anon','authenticated']:
        h.record(role+'_rpc_denied',h.sql('set role '+role+';'+call('claim','o3','k3','i3',N),False).returncode!=0)
    h.record('service_direct_write_denied',h.sql("set role service_role;update first_comment_model.attempts set state='acquired';",False).returncode!=0)
    h.record('service_rpc_allowed',h.query('set role service_role;'+call('cancel','o3','k3','i3','20000000-0000-4000-8000-000000000001'))=='t')
    seed('missing','missing-key','missing-intent','missing-job')
    h.sql("update first_comment_model.intents set context=context-'job' where id='missing-intent';")
    h.record('missing_job_id_fails_closed',h.query(call('claim','missing','missing-key','missing-intent','a0000000-0000-4000-8000-000000000001'))=='f')
    h.record('immutable_fence',h.sql('delete from first_comment_model.fences;',False).returncode!=0)
h.run_suite(exercise)
