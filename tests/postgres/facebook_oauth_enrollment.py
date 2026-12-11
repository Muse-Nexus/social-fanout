#!/usr/bin/env python3
"""Actual disposable PostgreSQL proof preparation; no external provider/network."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
import hashlib,json,time,uuid,subprocess
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNERS=['71000000-0000-4000-8000-00000000000'+str(i) for i in range(1,5)]
FPS=[str(i)*64 for i in range(1,5)]
SCOPES=sorted(['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement'])
BROWSER='b'*64
APPS={'facebook_comments':'11223344','facebook_messages':'11223344'}
def lit(x):return 'NULL' if x is None else "'"+str(x).replace("'","''")+"'"
def invoke(name,*args):return 'set role service_role;select coalesce(to_jsonb(public.'+name+'('+','.join(lit(x) for x in args)+")),'null'::jsonb);"
def rpc(name,*args):return json.loads(h.query(invoke('fb_oauth_'+name,*args)))
def sha(x):return hashlib.sha256(x.encode()).hexdigest()
def start(index=0,lane='comments',replace=None,bind=True):
    state=sha(str(uuid.uuid4()));payload={'apiKeyFingerprint':FPS[index],'apiKeyRecordId':'oauth-key-'+str(index),'ownerUserId':OWNERS[index],'authorizationUrl':'https://www.facebook.com/dialog/oauth','provider':'facebook_'+lane,'nonce':uuid.uuid4().hex,'issuedAt':datetime.now(timezone.utc).isoformat(),'useCase':lane}
    if replace:payload['replaceConnectionId']=replace
    assert rpc('create_transaction',state,json.dumps(payload),'11223344',replace)
    if bind:
        bound=json.loads(h.query(invoke('bind_provider_oauth_transaction',state,OWNERS[index],BROWSER)));assert bound is not None
    return state

def consume(state,browser=BROWSER,code=None):return rpc('consume_admit',state,browser,None,json.dumps(APPS),sha(code or 'code-'+state))
def newop(index=0):
    state=start(index);a=consume(state);assert a['status']=='admitted';return state,a

def child(a,kind,fields):
    op=a['operationId'];ordinal=int(h.query('select count(*)+1 from fb_lifecycle_private.oauth_children where operation_id='+lit(op)))
    cid=str(uuid.uuid4());digest=sha(kind+str(ordinal));assert rpc('begin_child',op,cid,kind,digest,ordinal)['allowed']
    e={**fields,'kind':kind,'ordinal':ordinal,'requestDigest':digest,'responseDigest':sha('response'+kind)}
    assert rpc('record_child',op,cid,'received',json.dumps(e))['status']=='received'
    return cid

def identity(a,subject):
    now=int(time.time()*1000);exp=datetime.fromtimestamp((now+86400000)/1000,timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
    ids=[child(a,'code_exchange',{'tokenDigest':sha('short'),'expiresAt':exp,'refreshedAt':now})]
    ids.append(child(a,'inspect_short',{'tokenDigest':sha('short'),'appId':'11223344','subjectId':subject,'isValid':True,'expiresAt':exp,'scopes':SCOPES}))
    ids.append(child(a,'identity',{'tokenDigest':sha('short'),'subjectId':subject}))
    return ids,now,exp

def finishproof(a,subject,ids,now,exp,token='long',name='Fixture Page'):
    assert rpc('attach_identity',a['operationId'])['status']=='attached'
    ids.append(child(a,'long_exchange',{'tokenDigest':sha(token),'sourceTokenDigest':sha('short'),'expiresAt':exp,'refreshedAt':now}))
    ids.append(child(a,'inspect_long',{'tokenDigest':sha(token),'appId':'11223344','subjectId':subject,'isValid':True,'expiresAt':exp,'scopes':SCOPES}))
    ids.append(child(a,'permissions_page',{'tokenDigest':sha(token),'scopes':SCOPES,'pageComplete':True}))
    ids.append(child(a,'accounts_page',{'tokenDigest':sha(token),'pageIds':['123'],'pageCredentials':[{'pageId':'123','tokenDigest':sha('page-'+token),'nameDigest':sha(name)}],'pageComplete':True}))
    ids.append(child(a,'subscription',{'pageId':'123','tokenDigest':sha('page-'+token),'fields':['feed'],'success':True}))
    assert rpc('seal',a['operationId'],'{'+','.join(ids)+'}')['sealed']
    return {'userId':subject,'userAccessToken':token,'expiresAt':exp,'scopes':SCOPES,'useCase':'comments','grantState':'active','pages':[{'id':'123','name':name,'accessToken':'page-'+token}],'refreshedAt':now}

def exercise():
    h.record('admitted_empty_disposable_database',h.query("select current_database()='postgres' and current_user='postgres' and session_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    for f in ['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261023120822_musa_managed_workspaces.sql','20261101121556_linkedin_review_oauth_transaction.sql']:
        h.sql((ROOT/'supabase/migrations'/f).read_text())
    for n,owner in enumerate(OWNERS):
        h.sql('insert into auth.users(id) values('+lit(owner)+');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint) values('+','.join(map(lit,['oauth-key-'+str(n),owner,'Synthetic OAuth','hash-'+str(n),'sf_',FPS[n]]))+');')
    for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-oauth-enrollment.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
    for owner in OWNERS:h.sql('insert into fb_lifecycle_private.owners(owner_id) values('+lit(owner)+');')
    # A pre-existing/default-OFF Facebook transaction is not enrolled by the wrapper.
    legacy_state=sha('legacy-off-state');legacy_payload={'apiKeyFingerprint':FPS[0],'apiKeyRecordId':'oauth-key-0','ownerUserId':OWNERS[0],'authorizationUrl':'https://www.facebook.com/dialog/oauth','provider':'facebook_comments','nonce':'a'*32,'issuedAt':datetime.now(timezone.utc).isoformat(),'useCase':'comments'}
    assert h.query(invoke('create_provider_oauth_transaction',legacy_state,json.dumps(legacy_payload)))=='true'
    legacy_bound=json.loads(h.query(invoke('bind_provider_oauth_transaction',legacy_state,OWNERS[0],BROWSER)))
    h.record('legacy_off_facebook_bind_unchanged',legacy_bound['provider']=='facebook_comments' and h.query('select count(*) from fb_lifecycle_private.oauth_starts where state_hash='+lit(legacy_state))=='0')
    h.record('legacy_off_consume_unchanged',json.loads(h.query(invoke('consume_provider_oauth_transaction',legacy_state,'facebook_comments',BROWSER)))['provider']=='facebook_comments' and h.query('select count(*) from fb_lifecycle_private.oauth_operations where state_hash='+lit(legacy_state))=='0')
    unbound=start(bind=False)
    h.record('foreign_owner_cannot_bind',json.loads(h.query(invoke('bind_provider_oauth_transaction',unbound,OWNERS[1],BROWSER))) is None)
    h.record('malformed_browser_cannot_bind',json.loads(h.query(invoke('bind_provider_oauth_transaction',unbound,OWNERS[0],'bad'))) is None)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures=[pool.submit(lambda:json.loads(h.query(invoke('bind_provider_oauth_transaction',unbound,OWNERS[0],BROWSER)))),pool.submit(lambda:consume(unbound))]
        race=[f.result() for f in futures]
    recovered=consume(unbound)
    h.record('bind_consume_same_order_no_deadlock',recovered['status'] in ['admitted','pending'] and h.query('select count(*) from fb_lifecycle_private.oauth_operations where state_hash='+lit(unbound))=='1')
    expired=start(bind=False);h.sql("update provider_oauth_transactions set expires_at=clock_timestamp()-interval '1 second' where state_hash="+lit(expired)+';')
    h.record('expired_handoff_cannot_bind',json.loads(h.query(invoke('bind_provider_oauth_transaction',expired,OWNERS[0],BROWSER))) is None)
    h.record('private_old_bind_not_bypass',h.sql('set role service_role;select fb_lifecycle_private.bind_provider_oauth_transaction_before_fb('+lit(unbound)+','+lit(OWNERS[0])+','+lit(BROWSER)+');',False).returncode!=0)
    code_states=[start(0),start(1)]
    with ThreadPoolExecutor(max_workers=2) as pool:code_results=list(pool.map(lambda state:consume(state,code='same-single-use-code'),code_states))
    h.record('same_code_two_states_only_one_acquisition',sum(x['status']=='admitted' for x in code_results)==1 and sum(x['status']=='blocked' for x in code_results)==1 and h.query('select count(*) from fb_lifecycle_private.oauth_operations where code_digest='+lit(sha('same-single-use-code')))=='1')
    no_code=start();denial=rpc('consume_admit',no_code,BROWSER,None,json.dumps(APPS),None)
    h.record('provider_denial_no_code_cannot_dispatch',denial['status']=='admitted' and not rpc('begin_child',denial['operationId'],str(uuid.uuid4()),'code_exchange','a'*64,1)['allowed'])
    state=start();h.record('wrong_browser_denied',consume(state,'c'*64)['status']=='blocked')
    with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(lambda _:consume(state),range(2)))
    a=next(x for x in results if x['status']=='admitted')
    h.record('consume_atomic_one_operation',sum(x['status']=='admitted' for x in results)==1 and h.query('select count(*) from fb_lifecycle_private.oauth_operations where state_hash='+lit(state))=='1')
    h.record('duplicate_no_payload_or_token',consume(state)['status']=='pending' and 'transaction' not in consume(state))
    h.record('no_long_exchange_before_identity',not rpc('begin_child',a['operationId'],str(uuid.uuid4()),'long_exchange','a'*64,1)['allowed'])
    ids,now,exp=identity(a,'9911');creds=finishproof(a,'9911',ids,now,exp)
    h.record('tampered_token_rejected',rpc('finish',a['operationId'],json.dumps({**creds,'userAccessToken':'tampered'}),'Fixture','commit')['status']=='blocked')
    h.sql("create function public.fixture_oauth_failure() returns trigger language plpgsql as $$begin raise exception 'fixture_atomic_failure';end$$;create trigger zz_oauth_failure after insert on public.connections for each row execute function public.fixture_oauth_failure();")
    failure=h.sql(invoke('fb_oauth_finish',a['operationId'],json.dumps(creds),'Fixture','commit'),False)
    h.record('atomic_failure_rolls_back_credentials_semantics_ticket',failure.returncode!=0 and h.query('select count(*) from connections where id='+lit(a['connectionId']))=='0' and h.query('select count(*) from fb_lifecycle_private.connection_authority where connection_id='+lit(a['connectionId']))=='0' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.sql('drop trigger zz_oauth_failure on public.connections;')
    h.record('atomic_enrollment_commit',rpc('finish',a['operationId'],json.dumps(creds),'Fixture','commit')['status']=='committed')
    h.record('connection_and_consent_one_transaction',h.query('select count(*) from connections c join fb_lifecycle_private.connection_authority ca on ca.connection_id=c.id where c.id='+lit(a['connectionId']))=='1' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('terminal_lookup_no_secrets','long' not in json.dumps(rpc('lookup',state,BROWSER)) and rpc('lookup',state,BROWSER)['status']=='committed')
    h.record('lost_commit_response_safe_replay',rpc('finish',a['operationId'],json.dumps(creds),'Fixture','commit')['status']=='committed' and not rpc('begin_child',a['operationId'],str(uuid.uuid4()),'code_exchange','a'*64,9)['allowed'])
    # Regrant is explicit and must acquire fresh consent; never scan for a matching user.
    re_state=start(replace=a['connectionId']);re=consume(re_state);ids,now,exp=identity(re,'9911');old_consent=h.query('select consent_id from fb_lifecycle_private.connection_authority where connection_id='+lit(a['connectionId']))
    replacement=finishproof(re,'9911',ids,now,exp,token='renewed')
    h.record('explicit_regrant_atomic',rpc('finish',re['operationId'],json.dumps(replacement),'Fixture','commit')['status']=='committed' and h.query('select consent_id from fb_lifecycle_private.connection_authority where connection_id='+lit(a['connectionId']))!=old_consent)
    no_op=consume(start(replace=a['connectionId']));no_ids,_,_=identity(no_op,'9911')
    no_creds=finishproof(no_op,'9911',no_ids,now,exp,token='renewed')
    h.record('same_credentials_new_consent_no_leftover_ticket',rpc('finish',no_op['operationId'],json.dumps(no_creds),'Fixture','commit')['status']=='committed' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    changed=start(replace=a['connectionId']);changed=consume(changed);identity(changed,'9922');h.record('different_subject_regrant_denied',rpc('attach_identity',changed['operationId'])['status']=='blocked')
    # Unknown pre-identity acquisition stays pinned; another customer/lineage is unaffected.
    unknown_state,u=newop(1);uid=str(uuid.uuid4());assert rpc('begin_child',u['operationId'],uid,'code_exchange','d'*64,1)['allowed']
    invalid_evidence={'kind':'code_exchange','ordinal':1,'requestDigest':'d'*64,'responseDigest':'e'*64,'tokenDigest':sha('short'),'expiresAt':exp,'refreshedAt':int(time.time()*1000)}
    for field,value in [('subjectId','unvalidated'),('scopes',['raw']),('pageCredentials',[]),('sourceTokenDigest','f'*64),('rawBody','secret-placeholder')]:
        result=rpc('record_child',u['operationId'],uid,'received',json.dumps({**invalid_evidence,field:value}))
        h.record('cross_kind_'+field+'_denied_without_mutation',result['status']=='blocked' and h.query('select state from fb_lifecycle_private.oauth_children where child_id='+lit(uid))=='dispatched' and h.query('select evidence is null from fb_lifecycle_private.oauth_children where child_id='+lit(uid))=='t')
    h.record('unsupported_rejected_input_leaves_dispatched',rpc('record_child',u['operationId'],uid,'rejected',None)['status']=='blocked' and h.query('select state from fb_lifecycle_private.oauth_children where child_id='+lit(uid))=='dispatched' and h.query('select state from fb_lifecycle_private.operations where id='+lit(u['operationId']))=='dispatched')
    rpc('record_child',u['operationId'],uid,'unknown',None)
    h.sql('update fb_lifecycle_private.operations set expires_at=clock_timestamp()-interval \'1 day\' where id='+lit(u['operationId'])+';')
    h.record('unknown_never_ttl_retried',consume(unknown_state)['status']=='unknown' and not rpc('begin_child',u['operationId'],str(uuid.uuid4()),'code_exchange','d'*64,2)['allowed'] and h.query('select count(*) from connections where id='+lit(u['connectionId']))=='0')
    _,independent=newop(2);ids,now,exp=identity(independent,'9933');other=finishproof(independent,'9933',ids,now,exp,token='independent');h.record('unrelated_classified_lineage_not_blocked',rpc('finish',independent['operationId'],json.dumps(other),'Independent','commit')['status']=='committed')
    # Same verified subject across owners contends on one shared lineage, not an app lock.
    _,left=newop(0);_,right=newop(3);identity(left,'9944');identity(right,'9944')
    with ThreadPoolExecutor(max_workers=2) as pool:attached=list(pool.map(lambda x:rpc('attach_identity',x['operationId']),[left,right]))
    h.record('cross_owner_lineage_admission_one_winner',sum(x['status']=='attached' for x in attached)==1)
    winner=left if attached[0]['status']=='attached' else right
    cid=str(uuid.uuid4());assert rpc('begin_child',winner['operationId'],cid,'long_exchange','e'*64,4)['allowed'];rpc('record_child',winner['operationId'],cid,'unknown',None)
    h.record('classified_unknown_common_registry_pin',h.query('select count(*) from fb_lifecycle_private.operation_resources a join fb_lifecycle_private.operations o on o.id=a.operation_id where a.operation_id='+lit(winner['operationId'])+" and a.kind='oauth' and o.state='unknown'")=='1')
    # Actual attach commits while a receipt helper waits on its initial owner lock.
    _,racing=newop(0);race_ids,race_now,race_exp=identity(racing,'9966')
    duplicate_evidence={'kind':'identity','ordinal':3,'requestDigest':sha('identity3'),'responseDigest':sha('responseidentity'),'subjectId':'9966','tokenDigest':sha('short')}
    attach_sql='begin;select owner_id from fb_lifecycle_private.owners where owner_id='+lit(OWNERS[0])+" for update;select pg_sleep(1.5);select public.fb_oauth_attach_identity("+lit(racing['operationId'])+');commit;'
    with ThreadPoolExecutor(max_workers=2) as pool:
        attaching=pool.submit(lambda:h.sql(attach_sql,False))
        deadline=time.time()+5
        while time.time()<deadline:
            if h.query("select exists(select 1 from pg_stat_activity where pid<>pg_backend_pid() and query like '%pg_sleep(1.5)%' and wait_event='PgSleep')")=='t':break
            time.sleep(.01)
        else:raise AssertionError('attach_owner_lock_not_observed')
        recording=pool.submit(lambda:h.sql(invoke('fb_oauth_record_child',racing['operationId'],race_ids[-1],'received',json.dumps(duplicate_evidence)),False))
        deadline=time.time()+1
        while time.time()<deadline:
            if h.query("select exists(select 1 from pg_stat_activity where pid<>pg_backend_pid() and query like '%fb_oauth_record_child%' and wait_event_type='Lock')")=='t':break
            time.sleep(.01)
        else:raise AssertionError('receipt_owner_lock_wait_not_observed')
        attached_result=attaching.result();record_result=recording.result()
    h.record('concurrent_attach_receipt_scope_change_rejected',attached_result.returncode==0 and record_result.returncode!=0 and 'facebook_oauth_scope_changed' in record_result.stderr)
    # Revocation after capture forbids dispatch without treating a received native outcome as retry.
    _,revoked=newop(2);h.sql(invoke('fb_lifecycle_revoke_key','oauth-key-2',OWNERS[2]));h.record('revocation_blocks_new_child',not rpc('begin_child',revoked['operationId'],str(uuid.uuid4()),'code_exchange','f'*64,1)['allowed'])
    # Rich late-response evidence must not resurrect a fenced/deleted scope.
    _,late_owner=newop(0);late_ids,late_now,late_exp=identity(late_owner,'9955');assert rpc('attach_identity',late_owner['operationId'])['status']=='attached'
    owner_child=str(uuid.uuid4());assert rpc('begin_child',late_owner['operationId'],owner_child,'long_exchange','a'*64,4)['allowed']
    _,late_affected=newop(3);affected_ids,affected_now,affected_exp=identity(late_affected,'9933');assert rpc('attach_identity',late_affected['operationId'])['status']=='attached'
    affected_child=str(uuid.uuid4());assert rpc('begin_child',late_affected['operationId'],affected_child,'long_exchange','b'*64,4)['allowed']
    h.sql("update fb_lifecycle_private.owners set phase='sealed',epoch=epoch+1 where owner_id="+lit(OWNERS[0])+';')
    h.sql('update auth.users set deleted_at=clock_timestamp() where id='+lit(OWNERS[2])+';')
    for label,admission,cid,digest,stamp,expiry in [('owner_fence',late_owner,owner_child,'a'*64,late_now,late_exp),('affected_auth_deleted',late_affected,affected_child,'b'*64,affected_now,affected_exp)]:
        evidence={'kind':'long_exchange','ordinal':4,'requestDigest':digest,'responseDigest':'c'*64,'tokenDigest':sha('late-token'),'sourceTokenDigest':sha('short'),'expiresAt':expiry,'refreshedAt':stamp}
        denied=rpc('record_child',admission['operationId'],cid,'received',json.dumps(evidence))
        h.record(label+'_late_rich_evidence_not_persisted',denied['status']=='blocked' and h.query('select evidence is null from fb_lifecycle_private.oauth_children where child_id='+lit(cid))=='t' and h.query('select state from fb_lifecycle_private.operations where id='+lit(admission['operationId']))=='dispatched')
        if label=='affected_auth_deleted':
            # Synthetic attempted reopen cannot revive the captured owner epoch.
            h.sql('update auth.users set deleted_at=null where id='+lit(OWNERS[2])+';update fb_lifecycle_private.owners set epoch=epoch+1 where owner_id='+lit(OWNERS[2])+';')
            h.record('affected_epoch_change_still_denies_rich_receipt',rpc('record_child',admission['operationId'],cid,'received',json.dumps(evidence))['status']=='blocked' and h.query('select evidence is null from fb_lifecycle_private.oauth_children where child_id='+lit(cid))=='t')
        h.record(label+'_minimal_unknown_still_recorded',rpc('record_child',admission['operationId'],cid,'unknown',None)['status']=='unknown')
    for role in ['anon','authenticated']:h.record(role+'_no_enrollment_access',h.sql('set role '+role+';select public.fb_oauth_lookup('+lit(state)+','+lit(BROWSER)+');',False).returncode!=0)
    h.record('private_proofs_not_service_mintable',h.sql('set role service_role;select fb_lifecycle_private.enroll_fixture_proof(gen_random_uuid());',False).returncode!=0)
    h.record('coverage_still_false',h.query('select coverage_complete from fb_lifecycle_private.config')=='f')
    env={**h.ENV,'OAUTH_ENROLLMENT_PSQL':json.dumps([str(x) for x in h.PSQL])}
    try:
        bridge=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_oauth_enrollment_bridge.ts')],cwd=ROOT,env=env,capture_output=True,text=True,timeout=60)
        passed=bridge.returncode==0
        if not passed:
            import re
            diagnostic=re.search(r'OAUTH_BRIDGE_FAILURE stage=[a-z_-]+ category=[a-z_]+',bridge.stderr)
            if diagnostic:print(diagnostic.group(0),flush=True)
    except subprocess.TimeoutExpired:passed=False
    h.record('actual_oauth_route_pg_bridge',passed)
h.run_suite(exercise)
