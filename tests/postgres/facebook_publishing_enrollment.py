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
SCOPES=sorted(['pages_show_list','pages_read_engagement','pages_manage_posts'])
BROWSER='b'*64
APPS={'meta':'11223344','facebook_comments':'11223344','facebook_messages':'11223344'}
def lit(x):return 'NULL' if x is None else "'"+str(x).replace("'","''")+"'"
def invoke(name,*args):return 'set role service_role;select coalesce(to_jsonb(public.'+name+'('+','.join(lit(x) for x in args)+")),'null'::jsonb);"
def rpc(name,*args):return json.loads(h.query(invoke('fb_oauth_'+name,*args)))
def sha(x):return hashlib.sha256(x.encode()).hexdigest()
def start(index=0,lane='publishing',replace=None,bind=True,expect=True):
    state=sha(str(uuid.uuid4()));payload={'apiKeyFingerprint':FPS[index],'apiKeyRecordId':'oauth-key-'+str(index),'ownerUserId':OWNERS[index],'authorizationUrl':'https://www.facebook.com/dialog/oauth','provider':'meta' if lane=='publishing' else 'facebook_'+lane,'nonce':uuid.uuid4().hex,'issuedAt':datetime.now(timezone.utc).isoformat(),'useCase':lane}
    if replace:payload['replaceConnectionId']=replace
    result=rpc('create_transaction',state,json.dumps(payload),'11223344',replace)
    if not expect:return result
    assert result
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
    if kind=='granular_targets':
        for label,bad in [('scopes',{**e,'scopes':['wrong_scope']}),('target_type',{**e,'granularTargets':[{**row,'targetIds':[123]} for row in e['granularTargets']]}),('missing_manage_posts',{**e,'granularTargets':[row for row in e['granularTargets'] if row['scope']!='pages_manage_posts']}),('duplicate_scope',{**e,'granularTargets':[e['granularTargets'][0],e['granularTargets'][0],e['granularTargets'][2]]})]:
            h.record('granular_malformed_'+label+'_rejected',rpc('record_child',op,cid,'received',json.dumps(bad))['status']=='blocked' and h.query('select state from fb_lifecycle_private.oauth_children where child_id='+lit(cid))=='dispatched')
    if kind=='granular_page':
        wrong={**e,'pageId':'901','pageCredentials':[{'pageId':'901','tokenDigest':sha('forged'),'nameDigest':sha('forged')}]}
        h.record('granular_show_read_only_target_rejected',rpc('record_child',op,cid,'received',json.dumps(wrong))['status']=='blocked' and h.query('select state from fb_lifecycle_private.oauth_children where child_id='+lit(cid))=='dispatched')
    assert rpc('record_child',op,cid,'received',json.dumps(e))['status']=='received'
    return cid

def identity(a,subject):
    now=int(time.time()*1000);exp=datetime.fromtimestamp((now+86400000)/1000,timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
    ids=[child(a,'code_exchange',{'tokenDigest':sha('short'),'expiresAt':exp,'refreshedAt':now})]
    ids.append(child(a,'inspect_short',{'tokenDigest':sha('short'),'appId':'11223344','subjectId':subject,'isValid':True,'expiresAt':exp,'scopes':SCOPES}))
    ids.append(child(a,'identity',{'tokenDigest':sha('short'),'subjectId':subject}))
    return ids,now,exp

def finishproof(a,subject,ids,now,exp,token='long',name='Fixture Page',fallback=False):
    assert rpc('attach_identity',a['operationId'])['status']=='attached'
    ids.append(child(a,'long_exchange',{'tokenDigest':sha(token),'sourceTokenDigest':sha('short'),'expiresAt':exp,'refreshedAt':now}))
    ids.append(child(a,'inspect_long',{'tokenDigest':sha(token),'appId':'11223344','subjectId':subject,'isValid':True,'expiresAt':exp,'scopes':SCOPES}))
    ids.append(child(a,'permissions_page',{'tokenDigest':sha(token),'scopes':SCOPES,'pageComplete':True}))
    proof={'pageId':'123','tokenDigest':sha('page-'+token),'nameDigest':sha(name)}
    ids.append(child(a,'accounts_page',{'tokenDigest':sha(token),'pageIds':[] if fallback else ['123'],'pageCredentials':[] if fallback else [proof],'pageComplete':True}))
    if fallback:
        ids.append(child(a,'granular_targets',{'tokenDigest':sha(token),'appId':'11223344','subjectId':subject,'isValid':True,'expiresAt':exp,'scopes':SCOPES,'granularTargets':[{'scope':s,'targetIds':['123'] if s=='pages_manage_posts' else ['123','901']} for s in SCOPES]}))
        ids.append(child(a,'granular_page',{'tokenDigest':sha(token),'pageId':'123','pageCredentials':[proof]}))
    assert rpc('begin_child',a['operationId'],str(uuid.uuid4()),'subscription',sha('forbidden-subscription'),len(ids)+1)['allowed'] is False
    assert rpc('seal',a['operationId'],'{'+','.join(ids)+'}')['sealed']
    return {'userId':subject,'accessToken':token,'expiresAt':exp,'expiresIn':(round(datetime.fromisoformat(exp.replace('Z','+00:00')).timestamp()*1000)-now)//1000,'tokenType':'long_lived','defaultPageId':'123','scopes':SCOPES,'useCase':'publishing','pages':[{'id':'123','name':name,'accessToken':'page-'+token}],'refreshedAt':now}

def exercise():
    h.record('admitted_empty_disposable_database',h.query("select current_database()='postgres' and current_user='postgres' and session_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    migrations=['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql','20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261023120822_musa_managed_workspaces.sql','20261101121556_linkedin_review_oauth_transaction.sql']
    for f in migrations:h.sql((ROOT/'supabase/migrations'/f).read_text())
    for n,owner in enumerate(OWNERS):
        h.sql('insert into auth.users(id) values('+lit(owner)+');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint) values('+','.join(map(lit,['oauth-key-'+str(n),owner,'Synthetic OAuth','hash-'+str(n),'sf_',FPS[n]]))+');')
    legacy='72000000-0000-4000-8000-000000000001';linked='72000000-0000-4000-8000-000000000002';missing='72000000-0000-4000-8000-000000000003'
    base={'userId':'88009','accessToken':'legacy-no-provenance','expiresAt':datetime.fromtimestamp(time.time()+86400,timezone.utc).isoformat(),'scopes':SCOPES,'pages':[{'id':'123','name':'Legacy','accessToken':'legacy-page'}]}
    for cid,creds in [(legacy,base),(linked,{**base,'igAccountId':'8877'}),(missing,{k:v for k,v in base.items() if k!='userId'})]:
        h.sql('insert into connections(id,api_key_id,provider,handle,credentials)values('+','.join(map(lit,[cid,FPS[0],'meta','Legacy-'+cid,json.dumps(creds)]))+');')
    for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-oauth-enrollment.sql','facebook-first-comment-runtime.sql','publish-quota.sql','facebook-first-comment-shared-quota.sql','media-assets-durable-preparation.sql','media-assets-dispatch-preparation.sql','media-operations-integration.sql','facebook-owned-image-comment.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
    for owner in OWNERS:h.sql('insert into fb_lifecycle_private.owners(owner_id) values('+lit(owner)+');')
    # Two genuinely NEW grants of the same identity cannot overwrite or adopt one another.
    states=[start(),start()]
    with ThreadPoolExecutor(max_workers=2) as pool: admissions=list(pool.map(consume,states))
    h.record('new_same_subject_preallocated_distinct_ids',all(a['status']=='admitted' for a in admissions) and len({a['connectionId'] for a in admissions})==2)
    committed=[]
    for a in admissions:
        ids,now,exp=identity(a,'88001');creds=finishproof(a,'88001',ids,now,exp)
        assert rpc('finish',a['operationId'],json.dumps(creds),'Synthetic display','commit')['status']=='committed';committed.append(a['connectionId'])
    h.record('new_connects_never_replace_same_subject',h.query('select count(*) from connections where id in('+','.join(map(lit,committed))+')')=='2' and h.query('select count(distinct handle) from connections where id in('+','.join(map(lit,committed))+')')=='2')
    h.record('publishing_uses_actual_semantic_enrollment',h.query("select count(*) from fb_lifecycle_private.connection_authority a join connections c on c.id=a.connection_id where a.lane='publishing' and c.provider='meta'")=='2')
    h.record('same_lineage_new_grant_stales_sibling_without_propagation',h.query('select (a.credential_lineage_revision<l.credential_generation)::text from fb_lifecycle_private.connection_authority a join fb_lifecycle_private.grant_lineages l on l.id=a.lineage_id where a.connection_id='+lit(committed[0]))=='true')
    h.record('publishing_zero_subscriptions',h.query("select count(*) from fb_lifecycle_private.oauth_children where kind='subscription'")=='0')
    h.record('no_partial_authority_tickets',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    first=committed[0];oldconsent=h.query('select consent_id from fb_lifecycle_private.connection_authority where connection_id='+lit(first));oldhandle=h.query('select handle from connections where id='+lit(first))
    stale_regrant=start(replace=first)
    h.record('stale_enrolled_source_snapshot_retained',h.query('select source_semantic is not null from fb_lifecycle_private.oauth_starts where state_hash='+lit(stale_regrant))=='t')
    a=consume(stale_regrant);ids,now,exp=identity(a,'88001');creds=finishproof(a,'88001',ids,now,exp,token='explicit-new-grant')
    h.record('explicit_regrant_same_row_new_consent',rpc('finish',a['operationId'],json.dumps(creds),'Ignored display','commit')['status']=='committed' and h.query('select consent_id from fb_lifecycle_private.connection_authority where connection_id='+lit(first))!=oldconsent and h.query('select handle from connections where id='+lit(first))==oldhandle)
    h.record('linked_legacy_reconnect_denied_before_exchange',start(replace=linked,expect=False) is False)
    h.record('identityless_legacy_reconnect_denied',start(replace=missing,expect=False) is False)
    legacy_before=h.query('select credentials::text from connections where id='+lit(linked))
    a=consume(start());ids,now,exp=identity(a,'88009');creds=finishproof(a,'88009',ids,now,exp)
    h.record('new_connect_split_preserves_linked_instagram',rpc('finish',a['operationId'],json.dumps(creds),'Legacy display','commit')['status']=='committed' and a['connectionId']!=linked and h.query('select credentials::text from connections where id='+lit(linked))==legacy_before)
    legacy_regrant=start(replace=legacy)
    h.record('never_enrolled_source_snapshot_null',h.query('select source_semantic is null from fb_lifecycle_private.oauth_starts where state_hash='+lit(legacy_regrant))=='t')
    a=consume(legacy_regrant);ids,now,exp=identity(a,'88009');creds=finishproof(a,'88009',ids,now,exp,token='verified-legacy-regrant')
    h.record('legacy_facebook_only_requires_fresh_verified_regrant',rpc('finish',a['operationId'],json.dumps(creds),'Ignored','commit')['status']=='committed' and h.query('select count(*) from fb_lifecycle_private.connection_authority where connection_id='+lit(legacy))=='1')
    # Full empty accounts + typed granular proof, not a synthetic subscription.
    a=consume(start(1));ids,now,exp=identity(a,'88002');creds=finishproof(a,'88002',ids,now,exp,fallback=True)
    h.record('granular_fallback_commits_same_authority',rpc('finish',a['operationId'],json.dumps(creds),'Granular','commit')['status']=='committed')
    # Same app+code is single-use across concurrent owners/states; no external call needed.
    twins=[start(2),start(3)]
    with ThreadPoolExecutor(max_workers=2) as pool: result=list(pool.map(lambda s:consume(s,code='one-native-code'),twins))
    h.record('cross_owner_same_code_single_acquisition',sum(x['status']=='admitted' for x in result)==1)
    a=next(x for x in result if x['status']=='admitted');cid=str(uuid.uuid4());assert rpc('begin_child',a['operationId'],cid,'code_exchange','a'*64,1)['allowed']
    assert rpc('record_child',a['operationId'],cid,'unknown',None)['status']=='unknown'
    h.record('unknown_never_reacquires',all(consume(s,code='one-native-code')['status']!='admitted' for s in twins))
    # Different subject cannot authorize captured replacement even though display can match.
    a=consume(start(replace=first));identity(a,'89999')
    h.record('different_subject_regrant_rejected',rpc('attach_identity',a['operationId'])['status']=='blocked')
    h.record('existing_connection_unchanged_after_rejected_regrant',h.query("select credentials->>'userId' from connections where id="+lit(first))=='88001')
    # Captured replacement cannot adopt a changed source or scan another matching row.
    selected=start(replace=first)
    raw=json.loads(h.query('select credentials from connections where id='+lit(first)))
    changed=json.loads(h.query(invoke('fb_lifecycle_compare_credentials',json.dumps({'id':first,'expected':{'accessToken':raw['accessToken']},'patch':{'accessToken':'changed-after-start'},'scope':{'apiKeyId':FPS[0],'provider':'meta'}}))))
    assert changed['changed']==1
    h.record('changed_selected_target_rejected_without_substitution',consume(selected)['status']=='blocked' and h.query('select count(*) from fb_lifecycle_private.oauth_operations where state_hash='+lit(selected))=='0')
    h.record('changed_target_zero_orphan_tickets',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    # Establish a shared lineage through two verified grants, never manual membership.
    shared=[]
    for owner_index in [0,1]:
        a=consume(start(owner_index));ids,now,exp=identity(a,'88111');creds=finishproof(a,'88111',ids,now,exp)
        assert rpc('finish',a['operationId'],json.dumps(creds),'Shared','commit')['status']=='committed';shared.append(a['connectionId'])
    attempts=[]
    for owner_index in [0,1]:
        a=consume(start(owner_index));identity(a,'88111');attempts.append(a)
    with ThreadPoolExecutor(max_workers=2) as pool:attached=list(pool.map(lambda a:rpc('attach_identity',a['operationId']),attempts))
    h.record('cross_owner_shared_lineage_concurrent_attach_one_admission',sum(x['status']=='attached' for x in attached)==1)
    h.record('shared_lineage_derives_both_owners',h.query('select cardinality(affected_owner_ids) from fb_lifecycle_private.oauth_operations where id='+lit(attempts[next(i for i,x in enumerate(attached) if x['status']=='attached')]['operationId']))=='2')
    # Revocation wins admission in an actual second session: no code acquisition.
    revoked=start(3)
    h.query(invoke('fb_lifecycle_revoke_key','oauth-key-3',OWNERS[3]))
    h.record('revoked_key_blocks_consumption',consume(revoked)['status']=='blocked' and h.query('select count(*) from fb_lifecycle_private.oauth_operations where state_hash='+lit(revoked))=='0')
    # Privileged disposable semantic-change simulation, following owner->lineage->connection order.
    # This tests capture CAS, not a newly authorized production membership writer.
    changed_state=start(replace=first)
    with ThreadPoolExecutor(max_workers=2) as pool:
        mutation=pool.submit(lambda:h.sql("begin;set local application_name='publishing_membership_change';select owner_id from fb_lifecycle_private.owners order by owner_id for update;select id from fb_lifecycle_private.grant_lineages order by id for update;select id from connections where id="+lit(first)+" for update;select pg_sleep(1);update fb_lifecycle_private.connection_authority set semantic_revision=semantic_revision+1 where connection_id="+lit(first)+";commit;"))
        end=time.time()+5
        while h.query("select exists(select 1 from pg_stat_activity where application_name='publishing_membership_change' and wait_event='PgSleep')")!='t':
            if time.time()>end:raise AssertionError('membership_lock_not_observed')
            time.sleep(.01)
        waiting=pool.submit(lambda:consume(changed_state));mutation.result();denied=waiting.result()
    h.record('changed_membership_after_start_consume_denied',denied['status']=='blocked' and h.query('select count(*) from fb_lifecycle_private.oauth_operations where state_hash='+lit(changed_state))=='0')
    # Runtime bridge uses independent fresh actors; no manual publishing enrollment.
    env={**h.ENV,'PUBLISHING_ENROLLMENT_PSQL':json.dumps([str(x) for x in h.PSQL])}
    result=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_publishing_enrollment_bridge.ts')],cwd=ROOT,env=env,text=True,capture_output=True,timeout=120)
    if result.returncode:
        import re
        marker=re.search(r'PUBLISHING_BRIDGE_FAILURE stage=[a-z_-]+ category=[a-z_]+',result.stderr)
        if marker:print(marker.group(),flush=True)
    h.record('actual_meta_route_injected_rpc_dependency_explicit',result.returncode==0)
h.run_suite(exercise)
