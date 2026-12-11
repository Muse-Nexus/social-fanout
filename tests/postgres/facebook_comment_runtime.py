#!/usr/bin/env python3
"""Integrated common-barrier protocol2 + shared quota; disposable PG, synthetic only."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
import json,time,uuid,hashlib,subprocess,re
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='10000000-0000-4000-8000-000000000001';OTHER='10000000-0000-4000-8000-000000000002'
CONN='20000000-0000-4000-8000-000000000001';PUB='20000000-0000-4000-8000-000000000002';SIB='20000000-0000-4000-8000-000000000003'
EXTRA={name:f'20000000-0000-4000-8000-{n:012d}' for n,name in enumerate(['late','consent','page','owner'],4)}
SCOPES=['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement']
NOW=int(time.time()*1000);EXP=datetime.fromtimestamp((NOW+86400000)/1000,timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
CRED={'userId':'99','userAccessToken':'synthetic-user','expiresAt':EXP,'scopes':SCOPES,'useCase':'comments','grantState':'active','pages':[{'id':'123','name':'Synthetic','accessToken':'old-page-token'}],'refreshedAt':NOW}
def lit(v):return 'NULL' if v is None else "'"+str(v).replace("'","''")+"'"
def sqlcall(schema,name,*args):return 'set role service_role;select coalesce(to_jsonb('+schema+'.'+name+'('+','.join(map(lit,args))+")),'null'::jsonb);"
def call(name,*args):return json.loads(h.query(sqlcall('first_comment_authority',name,*args)))
def refresh(name,*args):return json.loads(h.query(sqlcall('public','fb_refresh_'+name,*args)))
def parent_request(job='renewed'):
    r={'accountId':PUB,'connectionId':PUB,'platform':'facebook','pageId':'123','text':'Main post.','firstComment':{'text':'Explicit API comment.','commentsConnectionId':EXTRA.get(job,CONN)}}
    if job=='null-schedule':r['scheduledAt']=None
    return r
def intent_args(job):return [OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','intent-'+job,job,PUB,'123',EXTRA.get(job,CONN),'Explicit API comment.',json.dumps(parent_request(job))]
def review(job):
    args=intent_args(job);seen=call('inspect_intent',*args)
    return seen is not None and call('admit_intent',*args,seen['snapshotHash'])
def publish(job):
    seen=call('inspect_publication',OWNER,'key','intent-'+job);nonce=str(uuid.uuid4())
    admitted=call('admit_publication',OWNER,'key','intent-'+job,nonce,seen['snapshotHash'])
    assert admitted is not None
    return nonce,call('confirm_publication',OWNER,'key',job,nonce,'123_'+str(abs(hash(job))))
def inspect(job):return call('inspect_claim',OWNER,'key','intent-'+job)
def claim(job,nonce):
    seen=inspect(job);return seen is not None and call('claim',OWNER,'key','intent-'+job,nonce,seen['snapshotHash'])
def renew():
    a=refresh('capture',CONN,'comments','key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',OWNER);assert a is not None
    output={k:CRED[k] for k in ['userAccessToken','expiresAt','scopes','pages','refreshedAt']};output={**output,'userAccessToken':'renewed-user','pages':[{'id':'123','name':'Synthetic','accessToken':'NEW-PAGE-TOKEN'}]}
    ids=[]
    for ordinal,kind in enumerate(['exchange','identity','permissions_page','accounts_page'],1):
        child=str(uuid.uuid4());digest=f'{ordinal:064x}';ids.append(child)
        assert refresh('begin_child',a['operationId'],child,kind,digest,ordinal)['allowed'];refresh('settle_child',a['operationId'],child,'received')
        e={'kind':kind,'ordinal':ordinal,'requestDigest':digest,'responseDigest':'b'*64,'appId':'synthetic-app','subjectId':'99'}
        if kind=='exchange':e.update(tokenDigest=hashlib.sha256(output['userAccessToken'].encode()).hexdigest(),expiresAt=EXP,refreshedAt=NOW)
        if kind=='permissions_page':e.update(scopes=SCOPES,pageComplete=True)
        if kind=='accounts_page':e.update(pageIds=['123'],pageComplete=True,pageCredentials=[{'pageId':'123','tokenDigest':hashlib.sha256(b'NEW-PAGE-TOKEN').hexdigest(),'nameDigest':hashlib.sha256(b'Synthetic').hexdigest()}])
        assert refresh('record_semantic_child',a['operationId'],child,kind,digest,ordinal,json.dumps(e))['status']=='validated_success'
    assert refresh('seal_children',a['operationId'],'{'+','.join(ids)+'}')['sealed']
    return refresh('finish',a['operationId'],json.dumps(output),'commit')

def request_body(text='Runtime post.',scheduled=None):
    body=parent_request();body['text']=text
    if scheduled is not None:body['scheduledAt']=scheduled
    return body
def inspect_request(key,body):return call('request_inspect',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',key,json.dumps(body))
def canonical_policy():
    # Disposable postgres-only inspection of the real descriptor-backed policy.
    return h.query("select publish_quota_private.policy_for_locked_key('key')")
def seed_usage(attempts,trial=0):
    # Explicit private tx/backend/exact-value ticket; never disable production guards.
    h.sql("""begin;
      insert into publish_quota_private.usage_tickets(transaction_id,backend_pid,key_id,old_usage,new_usage)
      select txid_current(),pg_backend_pid(),id,usage,jsonb_build_object('periodStart',publish_quota_private.iso(publish_quota_private.month_start(clock_timestamp())),'publishAttempts',%d,'trialPublishAttempts',%d,'platformTypes','[]'::jsonb) from api_keys where id='key';
      update api_keys set usage=(select new_usage from publish_quota_private.usage_tickets where transaction_id=txid_current() and backend_pid=pg_backend_pid() and key_id='key') where id='key';
      commit;""" % (attempts,trial))
def shared_entries(job):
    return h.query('select count(*) from publish_quota_private.accounting_entries e join publish_quota_private.operations o using(operation_id) where o.job_id='+lit(job))
def admit_request(key,body):
    seen=inspect_request(key,body)
    if seen is None or seen.get('status') in ['existing','conflict']:return seen
    return call('request_admit',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',key,json.dumps(body),seen['snapshotHash'],canonical_policy())
def prepare_main(receipt):
    seen=call('inspect_due',receipt['jobId']);assert seen and 'snapshotHash' in seen
    ready=call('request_recheck',receipt['jobId'],seen['snapshotHash'],canonical_policy());assert ready['status']=='ready'
    seen=call('inspect_publication',OWNER,'key',receipt['intentId']);assert seen
    nonce=str(uuid.uuid4());admitted=call('admit_publication',OWNER,'key',receipt['intentId'],nonce,seen['snapshotHash']);assert admitted
    return nonce
def exercise():
    h.record('fresh_database',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    for f in ['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql']:h.sql((ROOT/'supabase/migrations'/f).read_text())
    h.sql('create unique index fixture_fingerprint on api_keys(key_fingerprint);')
    for owner,key,fp in [(OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),(OTHER,'other','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')]:
        billing={'plan':'pro','status':'active','source':'stripe','updatedAt':datetime.now(timezone.utc).isoformat(),'trialExpiresAt':EXP}
        h.sql(f"insert into auth.users(id) values('{owner}');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values('{key}','{owner}','Synthetic','hash-{key}','sf_','{fp}',{lit(json.dumps(billing))});")
    for conn,provider,fp,creds in [(CONN,'facebook_comments','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',CRED),(SIB,'facebook_comments','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',CRED),(PUB,'meta','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',{'pages':[{'id':'123','name':'Synthetic','accessToken':'PUBLISH-TOKEN'}]})]:h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{conn}','{fp}','{provider}','Synthetic-{conn}',{lit(json.dumps(creds))});")
    for name,conn in EXTRA.items():
        creds={**CRED,'userId':'subject-'+name}
        h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{conn}','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','facebook_comments','Synthetic-{name}',{lit(json.dumps(creds))});")
    for job in ['renewed','cancel','unknown','race','late','historical','versions','consent','page','owner','request','null-schedule']:
        req=parent_request(job)
        h.sql(f"insert into publish_jobs(id,api_key_id,account_id,platform,text,status,provider,original_request) values('{job}','key','{PUB}','facebook','Main post.','queued','pending',{lit(json.dumps(req))});")
    for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-first-comment-runtime.sql','publish-quota.sql','facebook-first-comment-shared-quota.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
    for owner in [OWNER,OTHER]:h.sql(f"insert into fb_lifecycle_private.owners(owner_id) values('{owner}');")
    for conn,owner,key in [(CONN,OWNER,'key'),(SIB,OTHER,'other')]:
        proof=str(uuid.uuid4());h.sql(f"insert into fb_lifecycle_private.oauth_enrollment_proofs(id,connection_id,owner_id,key_id,app_id,subject_id,consent_id,page_ids,scopes,lane,expected_lineage_generation,validated_at,expires_at,source_hash,source_version) select '{proof}',id,'{owner}','{key}','synthetic-app','99','{uuid.uuid4()}','[\"123\"]',{lit(json.dumps(SCOPES))},'comments',1,clock_timestamp(),clock_timestamp()+interval '1 minute',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),updated_at from connections c where id='{conn}';select fb_lifecycle_private.enroll_fixture_proof('{proof}');")
    for name,conn in EXTRA.items():
        proof=str(uuid.uuid4());h.sql(f"insert into fb_lifecycle_private.oauth_enrollment_proofs(id,connection_id,owner_id,key_id,app_id,subject_id,consent_id,page_ids,scopes,lane,expected_lineage_generation,validated_at,expires_at,source_hash,source_version) select '{proof}',id,'{OWNER}','key','synthetic-app-{name}','subject-{name}','{uuid.uuid4()}','[\"123\"]',{lit(json.dumps(SCOPES))},'comments',1,clock_timestamp(),clock_timestamp()+interval '1 minute',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),updated_at from connections c where id='{conn}';select fb_lifecycle_private.enroll_fixture_proof('{proof}');")
    h.record('runtime_readiness_remains_false',h.query('select coverage_complete from fb_lifecycle_private.config')=='f')
    caps=call('request_capabilities',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    h.record('safe_owned_capabilities_no_tokens',any(x['publishingConnectionId']==PUB and x['commentsConnectionId']==CONN and x['pageId']=='123' for x in caps['targets']) and 'Token' not in json.dumps(caps))
    for field,value in [('mediaAssetIds',['owned-asset']),('dryRun',True),('targets',[{}]),('video',True)]:
        denied=admit_request('unsupported:'+field,{**request_body(),field:value})
        h.record('unsupported_'+field+'_allocates_nothing',denied is None and h.query('select count(*) from first_comment_authority.requests')=='0' and h.query('select count(*) from publish_quota_private.operations')=='0')
    for index,media in enumerate([['https://example.test/movie.mp4'],['https://example.test/a.jpg','https://example.test/b.png'],['http://example.test/a.jpg']]):
        denied=admit_request('unsupported:media:'+str(index),{**request_body(),'mediaUrls':media})
        h.record('unsupported_media_'+str(index)+'_allocates_nothing',denied is None and h.query('select count(*) from first_comment_authority.requests')=='0')
    monthly_limit=json.loads(canonical_policy())['monthlyLimit'];assert isinstance(monthly_limit,int) and monthly_limit>1
    seed_usage(monthly_limit-1)
    command=request_body();seen=inspect_request('stable-request',command)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results=list(pool.map(lambda _:call('request_admit',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','stable-request',json.dumps(command),seen['snapshotHash'],canonical_policy()),range(2)))
    h.record('concurrent_request_one_identity',sorted(x['status'] for x in results)==['admitted','existing'] and len({x['receipt']['jobId'] for x in results})==1)
    receipt=results[0]['receipt'];job=receipt['jobId']
    h.record('one_job_intent_reservation',h.query('select count(*) from first_comment_authority.requests')=='1' and h.query('select count(*) from publish_quota_private.operations')=='1')
    h.record('lost_post_response_readonly_discovery',call('request_status_by_key',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','stable-request')['jobId']==job)
    for owner,key,fp,rkey in [(OTHER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','stable-request'),(OWNER,'other','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','stable-request'),(OWNER,'key','wrong','stable-request'),(OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','missing')]:
        h.record('status_by_key_wrong_binding_'+owner+key+fp+rkey,call('request_status_by_key',owner,key,fp,rkey) is None)

    h.record('intake_crash_parent_queue_same_job',[x['jobId'] for x in call('request_parent_due',25)]==[job])

    h.record('altered_body_conflict',inspect_request('stable-request',request_body('Different text.'))['status']=='conflict')
    h.record('capacity_reserved_before_main',admit_request('over-capacity',request_body('Second.'))['status']=='capacity_denied')
    h.record('unconfirmed_not_accounted',call('request_account',job)['status']=='unconfirmed' and h.query('select count(*) from publish_quota_private.accounting_entries')=='0')
    future=(datetime.now(timezone.utc).replace(day=1,hour=0,minute=0,second=0,microsecond=0)+__import__('datetime').timedelta(days=40)).replace(day=1).isoformat()
    future_body=request_body('Scheduled future.',future);future_seen=inspect_request('future',future_body)
    h.sql("update publish_quota_private.control set mode='hold' where singleton;")
    h.record('durable_hold_blocks_future_first_comment_intake',call('request_admit',OWNER,'key','a'*64,'future',json.dumps(future_body),future_seen['snapshotHash'],canonical_policy())['status']=='unavailable' and h.query("select count(*) from first_comment_authority.requests where request_key='future'")=='0')
    h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
    scheduled=admit_request('future',request_body('Scheduled future.',future))['receipt']
    h.record('future_intake_no_capacity_reservation',scheduled['reservationPeriod'] is None and h.query('select count(*) from publish_quota_private.operations')=='1')
    h.record('future_not_due',call('request_due',scheduled['jobId']) is None and call('inspect_due',scheduled['jobId']) is None)
    h.record('future_cannot_admit_publication',call('inspect_publication',OWNER,'key',scheduled['intentId']) is None)
    h.record('future_job_persisted_scheduled',h.query('select status from publish_jobs where id='+lit(scheduled['jobId']))=='scheduled')
    h.record('prepublication_cancel_releases_no_future_capacity',call('request_cancel',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',scheduled['jobId'])['status']=='canceled' and call('request_due',scheduled['jobId']) is None)

    h.record('owner_bound_status',call('request_status',OTHER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',job) is None and call('request_status',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',job)['jobId']==job)
    seed_usage(0)
    # A scheduled command's known no-send decision is durable, not automatic next-month retry.
    soon=(datetime.now(timezone.utc)+__import__('datetime').timedelta(seconds=3)).isoformat()
    capacity_held=admit_request('due-capacity-held',request_body('Scheduled capacity hold.',soon))['receipt']
    policy_held=admit_request('due-policy-held',request_body('Scheduled policy hold.',soon))['receipt']
    time.sleep(3.05)
    seed_usage(monthly_limit)
    due_seen=call('inspect_due',capacity_held['jobId'])
    h.record('due_capacity_no_send_becomes_durable_hold',call('request_recheck',capacity_held['jobId'],due_seen['snapshotHash'],canonical_policy())['status']=='held' and h.query('select status from publish_jobs where id='+lit(capacity_held['jobId']))=='action_required')
    seed_usage(0)
    due_seen=call('inspect_due',policy_held['jobId'])
    h.record('due_hold_wrong_snapshot_has_no_effect',call('request_hold_due',policy_held['jobId'],'0'*64,'quota_billing_inactive')['status']=='pending' and h.query('select status from publish_jobs where id='+lit(policy_held['jobId']))=='scheduled')
    h.record('due_hold_exact_snapshot_persists_no_send',call('request_hold_due',policy_held['jobId'],due_seen['snapshotHash'],'quota_billing_inactive')['status']=='held' and h.query('select status from publish_jobs where id='+lit(policy_held['jobId']))=='action_required')
    due_jobs=[x['jobId'] for x in call('request_parent_due',25)]
    h.record('due_holds_not_rediscovered_after_eligibility_returns',capacity_held['jobId'] not in due_jobs and policy_held['jobId'] not in due_jobs and h.query('select count(*) from first_comment_authority.publication_operations where job_id in('+lit(capacity_held['jobId'])+','+lit(policy_held['jobId'])+')')=='0')

    # Exact genuine first-comment scope/tokens cannot use generic quota authority.
    probe_body=request_body('Generic quota bypass probe.')
    probe=admit_request('generic-bypass-probe',probe_body)['receipt'];probe_job=probe['jobId']
    scope={'keyId':'key','keyFingerprint':'a'*64,'ownerId':OWNER,'jobId':probe_job,'kind':'first_comment','commandKey':None,'platform':'facebook'}
    h.sql("update publish_quota_private.operations set expires_at=clock_timestamp()-interval '1 second' where job_id="+lit(probe_job)+';')
    op_before=h.query('select to_jsonb(o) from publish_quota_private.operations o where job_id='+lit(probe_job)+';');op=json.loads(op_before)
    private_seen=json.loads(h.query('select publish_quota_private.inspect_scope('+lit(json.dumps(scope))+'::jsonb,'+lit(json.dumps(probe_body))+'::jsonb);'));assert private_seen
    def quota_public(name,*args):
        return json.loads(h.query(sqlcall('public','publish_quota_'+name,*[json.dumps(v) if isinstance(v,(dict,list)) else v for v in args])))
    h.record('generic_first_comment_scope_inspection_denied',quota_public('inspect',scope,probe_body) is None and quota_public('inspect_operation',op['operation_id'],op['admission_token']) is None)
    for kind in ['first_comment','initial','scheduled','replay']:
        relabeled={**scope,'kind':kind,'commandKey':'bypass-test' if kind=='replay' else None}
        denied=quota_public('reserve',relabeled,probe_body,private_seen['snapshotHash'],json.loads(canonical_policy()))
        h.record('generic_first_comment_reservation_relabel_'+kind,denied['status']=='unavailable')
    h.record('generic_first_comment_begin_cancel_denied',quota_public('begin',op['operation_id'],op['admission_token'],private_seen['snapshotHash'],json.loads(canonical_policy()))['status']=='unavailable' and quota_public('cancel',op['operation_id'],op['admission_token']) is None)
    h.record('generic_first_comment_expired_reservation_unchanged',h.query('select to_jsonb(o) from publish_quota_private.operations o where job_id='+lit(probe_job)+';')==op_before and shared_entries(probe_job)=='0')
    assert call('request_cancel',OWNER,'key','a'*64,probe_job)['status']=='canceled'
    before_due=call('inspect_due',job)
    # Reservation snapshots participate in CAS; a new independent request changes the hash.
    another=admit_request('queued-other',request_body('Pending other.'))['receipt']
    h.record('reservation_change_invalidates_quota_snapshot',call('request_recheck',job,before_due['snapshotHash'],canonical_policy())['status']=='stale')
    seed_usage(monthly_limit)
    ordered=sorted([job,another['jobId']]);blocked_seen=call('inspect_due',ordered[0])
    h.record('oldest_candidate_existing_claim_remains_pending',call('request_recheck',ordered[0],blocked_seen['snapshotHash'],canonical_policy())['status']=='pending')
    h.record('parent_cursor_advances_past_blocked_candidate',[x['jobId'] for x in call('request_parent_due',1,ordered[0])]==[ordered[1]])
    h.record('parent_cursor_wrap_no_state_effect',call('request_parent_due',1,ordered[1])==[] and [x['jobId'] for x in call('request_parent_due',1,None)]==[ordered[0]])

    seed_usage(0)
    fresh=call('inspect_due',job);assert call('request_recheck',job,fresh['snapshotHash'],canonical_policy())['status']=='ready'
    h.record('recheck_crash_still_same_parent_job',job in [x['jobId'] for x in call('request_parent_due',25)])
    main_pre=call('inspect_publication',OWNER,'key',receipt['intentId']);nonce=str(uuid.uuid4());other_nonce=str(uuid.uuid4())
    with ThreadPoolExecutor(max_workers=2) as pool:admissions=list(pool.map(lambda n:call('admit_publication',OWNER,'key',receipt['intentId'],n,main_pre['snapshotHash']),[nonce,other_nonce]))
    h.record('drain_and_immediate_one_native_admission',sum(x is not None for x in admissions)==1)
    nonce=nonce if admissions[0] is not None else other_nonce
    h.record('admitted_operation_never_parent_drained',all(x['jobId']!=job for x in call('request_parent_due',25)))
    dispatched_before=h.query('select to_jsonb(o) from publish_quota_private.operations o where job_id='+lit(job)+';');real_dispatch=json.loads(dispatched_before)
    forged={'provider':'meta','providerPostId':'123_forged','status':'published'}
    h.record('generic_first_comment_accept_unknown_denied',quota_public('accept',real_dispatch['operation_id'],real_dispatch['dispatch_token'],forged) is None and quota_public('unknown',real_dispatch['operation_id'],real_dispatch['dispatch_token']) is None)
    h.record('generic_positive_cannot_fabricate_parent_or_account',h.query('select to_jsonb(o) from publish_quota_private.operations o where job_id='+lit(job)+';')==dispatched_before and shared_entries(job)=='0' and call('request_status',OWNER,'key','a'*64,job)['parentState']!='confirmed')
    unknown=call('confirm_publication',OWNER,'key',job,nonce,None)
    h.record('unknown_main_retains_reservation',unknown['publishOutcome']=='unknown' and h.query('select state from publish_quota_private.operations where job_id='+lit(job))=='unknown')
    h.record('unknown_operation_never_parent_drained',all(x['jobId']!=job for x in call('request_parent_due',25)))

    h.record('cancel_after_dispatch_pending_preserves_capacity',call('request_cancel',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',job)['status']=='pending' and h.query('select state from publish_quota_private.operations where job_id='+lit(job))=='unknown')

    h.record('unknown_replay_same_job_no_dispatch',inspect_request('stable-request',command)['receipt']['parentState']=='unknown' and h.query('select count(*) from first_comment_authority.publication_operations where job_id='+lit(job))=='1')
    positive=call('confirm_publication',OWNER,'key',job,nonce,'123_7001')
    h.record('confirmed_parent_obligation_atomic',positive['publishOutcome']=='confirmed' and h.query('select count(*) from first_comment_authority.accounting_obligations where job_id='+lit(job))=='1' and h.query("select count(*) from publish_quota_private.operations where state='accounted' and job_id="+lit(job))=='1')
    comment_nonce=str(uuid.uuid4());pre=call('inspect_claim',OWNER,'key',receipt['intentId'])
    h.sql("update publish_quota_private.control set mode='hold' where singleton;")
    h.record('durable_hold_blocks_new_comment_claim',call('claim',OWNER,'key',receipt['intentId'],comment_nonce,pre['snapshotHash']) is False and h.query('select count(*) from first_comment_authority.attempts where nonce='+lit(comment_nonce))=='0')
    h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
    with ThreadPoolExecutor(max_workers=2) as pool:
        claim_tx=pool.submit(h.sql,"begin;set local application_name='comment_hold_claim';"+sqlcall('first_comment_authority','claim',OWNER,'key',receipt['intentId'],comment_nonce,pre['snapshotHash'])+"select pg_sleep(1);commit;")
        deadline=time.monotonic()+3
        while time.monotonic()<deadline and h.query("select exists(select 1 from pg_stat_activity where application_name='comment_hold_claim' and wait_event_type='Timeout')")!='t':time.sleep(.01)
        hold_tx=pool.submit(h.sql,"set application_name='comment_hold_transition';update publish_quota_private.control set mode='hold' where singleton;")
        blocked=False;deadline=time.monotonic()+2
        while time.monotonic()<deadline and not hold_tx.done():
            if h.query("select exists(select 1 from pg_stat_activity where application_name='comment_hold_transition' and wait_event_type='Lock')")=='t':blocked=True;break
            time.sleep(.01)
        claim_tx.result();hold_tx.result()
    h.record('durable_hold_serializes_with_comment_claim',blocked and h.query('select state from first_comment_authority.attempts where nonce='+lit(comment_nonce))=='acquired')
    h.record('durable_hold_blocks_acquired_comment_begin',call('begin_dispatch',OWNER,'key',receipt['intentId'],comment_nonce) is None and h.query('select state from first_comment_authority.attempts where nonce='+lit(comment_nonce))=='acquired')
    h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
    assert call('begin_dispatch',OWNER,'key',receipt['intentId'],comment_nonce)
    h.sql("update publish_quota_private.control set mode='hold' where singleton;")
    h.record('hold_preserves_admitted_unknown_settlement',call('finish',OWNER,'key',receipt['intentId'],comment_nonce,None) is True)
    h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
    with ThreadPoolExecutor(max_workers=2) as pool:accounted=list(pool.map(lambda _:call('request_account',job),range(2)))
    h.record('account_exactly_once_with_comment_unknown',all(x['status']=='accounted' for x in accounted) and h.query("select usage->>'publishAttempts' from api_keys where id='key'")=='1' and shared_entries(job)=='1')
    h.record('unknown_comment_never_drained',all(x['jobId']!=job for x in call('request_comment_due',25)))
    current=call('request_status',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',job)
    h.record('independent_receipt_states',current['parentState']=='confirmed' and current['commentState']=='unknown' and current['accountingState']=='accounted')
    h.record('replay_does_not_charge_or_repost',inspect_request('stable-request',command)['receipt']['jobId']==job and call('request_account',job)['status']=='accounted' and h.query("select usage->>'publishAttempts' from api_keys where id='key'")=='1')
    call('finish',OWNER,'key',receipt['intentId'],comment_nonce,'a'*64) # Positive synthetic result for SAME attempt, never a retry.
    # The seeded billing carries a genuine active trial; dispatch captures its obligation.
    h.sql("create function public.fixture_accounting_failure() returns trigger language plpgsql as $$begin raise exception 'synthetic_accounting_failure';end$$;create trigger zz_accounting_failure after update on api_keys for each row execute function public.fixture_accounting_failure();")
    nonce2=prepare_main(another);call('confirm_publication',OWNER,'key',another['jobId'],nonce2,'123_7002')
    candidates=call('request_comment_due',25)
    h.record('comment_drain_only_saved_eligible_intent',[x['jobId'] for x in candidates]==[another['jobId']])
    one,two=str(uuid.uuid4()),str(uuid.uuid4());pre=call('inspect_claim',OWNER,'key',another['intentId'])
    with ThreadPoolExecutor(max_workers=2) as pool:claims=list(pool.map(lambda n:call('claim',OWNER,'key',another['intentId'],n,pre['snapshotHash']),[one,two]))
    h.record('concurrent_drain_claim_once',sum(claims)==1)
    winner=one if claims[0] else two;assert call('begin_dispatch',OWNER,'key',another['intentId'],winner);call('finish',OWNER,'key',another['intentId'],winner,'b'*64)
    h.record('attempted_comment_not_drained_again',all(x['jobId']!=another['jobId'] for x in call('request_comment_due',25)))
    h.record('comment_cursor_readonly_wrap',call('request_comment_due',25,another['jobId'])==[])
    h.record('accounting_cursor_readonly_wrap',call('request_account_due',100,another['jobId'])==[])
    h.record('bounded_accounting_queue',another['jobId'] in call('request_account_due',100) and call('request_account_due',101)==[])
    failed=call('request_account',another['jobId'])
    h.record('accounting_failure_rolls_back_ledger_and_counter',failed['status']=='pending' and call('request_status',OWNER,'key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',another['jobId'])['parentState']=='confirmed' and h.query('select state from publish_quota_private.operations where job_id='+lit(another['jobId']))=='accepted' and shared_entries(another['jobId'])=='0' and h.query("select usage->>'publishAttempts' from api_keys where id='key'")=='1')
    h.sql('drop trigger zz_accounting_failure on api_keys;')
    # Simulate an older captured attempt bucket arriving after current-month usage
    # already advanced; no source request/job or unknown operation is rewritten.
    h.sql("update publish_quota_private.operations set period_start=period_start-interval '1 month' where job_id="+lit(another['jobId'])+';')
    seed_usage(37,9)
    h.record('late_accounting_preserves_new_month_counter',call('request_account',another['jobId'])['status']=='accounted' and h.query("select usage->>'publishAttempts' from api_keys where id='key'")=='37' and h.query("select usage->>'trialPublishAttempts' from api_keys where id='key'")=='10')
    h.record('accounting_reconcile_does_not_repost',h.query('select count(*) from first_comment_authority.publication_operations where job_id='+lit(another['jobId']))=='1')
    # Actual ordinary intake competes with explicit first-comment intake on the SAME key.
    other_pub=str(uuid.uuid4());other_fp='b'*64
    pubcreds={'pages':[{'id':'123','name':'Synthetic other','accessToken':'synthetic-other-parent'}]}
    h.sql("begin;select fb_lifecycle_private.ticket('connections',"+lit(other_pub)+",'credentials_cas','{}'::jsonb,jsonb_build_object('id',"+lit(other_pub)+",'api_key_id',"+lit(other_fp)+",'provider','meta','status','active','credentials',"+lit(json.dumps(pubcreds))+"::jsonb));insert into connections(id,api_key_id,provider,handle,status,credentials) values("+','.join(map(lit,[other_pub,other_fp,'meta','Synthetic other','active',json.dumps(pubcreds)]))+ ");commit;")
    h.sql("begin;insert into publish_quota_private.usage_tickets(transaction_id,backend_pid,key_id,old_usage,new_usage) select txid_current(),pg_backend_pid(),id,usage,jsonb_build_object('periodStart',publish_quota_private.iso(publish_quota_private.month_start(clock_timestamp())),'publishAttempts',2999,'trialPublishAttempts',0,'platformTypes','[]'::jsonb) from api_keys where id='other';update api_keys set usage=(select new_usage from publish_quota_private.usage_tickets where transaction_id=txid_current() and backend_pid=pg_backend_pid() and key_id='other') where id='other';commit;")
    actor={'keyId':'other','keyFingerprint':other_fp,'ownerId':OTHER}
    plain={'accountId':other_pub,'connectionId':other_pub,'platform':'facebook','pageId':'123','text':'Ordinary last slot.'}
    mapped=json.loads(h.query(sqlcall('public','publish_quota_command_admit',json.dumps(actor),'cross-ordinary',json.dumps(plain),json.dumps([{'index':0,'request':plain}]))))
    scope={**actor,'jobId':mapped['targets'][0]['jobId'],'kind':'initial','commandKey':None,'platform':'facebook'}
    normal_seen=json.loads(h.query(sqlcall('public','publish_quota_inspect',json.dumps(scope),json.dumps(plain))))
    exact={**plain,'text':'Explicit first comment last slot.','firstComment':{'text':'Exact explicit comment.','commentsConnectionId':SIB}}
    comment_seen=call('request_inspect',OTHER,'other',other_fp,'cross-comment',json.dumps(exact));assert comment_seen and normal_seen
    other_policy=h.query("select publish_quota_private.policy_for_locked_key('other');")
    with ThreadPoolExecutor(max_workers=2) as pool:
        normal=pool.submit(lambda:json.loads(h.query(sqlcall('public','publish_quota_reserve',json.dumps(scope),json.dumps(plain),normal_seen['snapshotHash'],other_policy))))
        comment=pool.submit(call,'request_admit',OTHER,'other',other_fp,'cross-comment',json.dumps(exact),comment_seen['snapshotHash'],other_policy)
        nr,cr=normal.result(),comment.result()
    h.record('actual_ordinary_and_comment_final_slot_one_winner',int(nr['status']=='reserved')+int(cr['status']=='admitted')==1 and h.query("select count(*) from publish_quota_private.operations where key_id='other' and state='reserved'")=='1')
    h.record('cross_path_race_no_provider_dispatch_or_legacy_capacity',h.query("select count(*) from publish_quota_private.operations where key_id='other' and ever_dispatched")=='0' and h.query('select count(*) from first_comment_authority.capacity_reservations')=='0')
    late=admit_request('late-ineligible',request_body('Late confirmed.'))['receipt'];late_nonce=prepare_main(late)
    h.sql('set role service_role;select public.fb_lifecycle_revoke_key('+lit('key')+','+lit(OWNER)+');')
    h.sql("update fb_lifecycle_private.owners set phase='sealed',epoch=epoch+1 where owner_id="+lit(OWNER)+';')
    ineligible=call('confirm_publication',OWNER,'key',late['jobId'],late_nonce,'123_7003')
    h.record('ineligible_positive_still_creates_accounting_obligation',ineligible['publishOutcome']=='confirmed' and ineligible['status']=='provenance_ineligible' and h.query('select count(*) from first_comment_authority.accounting_obligations where job_id='+lit(late['jobId']))=='1')
    h.record('erased_scope_accounting_pending_no_repost',call('request_account',late['jobId'])['status']=='scope_unavailable' and inspect_request('late-ineligible',request_body('Late confirmed.'))['receipt']['parentState']=='confirmed' and h.query('select count(*) from first_comment_authority.publication_operations where job_id='+lit(late['jobId']))=='1')
    h.record('ineligible_parent_comment_blocked_independently',inspect_request('late-ineligible',request_body('Late confirmed.'))['receipt']['commentState']=='blocked')
    for role in ['anon','authenticated']:h.record(role+'_runtime_rpc_denied',h.sql('set role '+role+';select first_comment_authority.request_due('+lit(job)+');',False).returncode!=0)
    h.record('legacy_usage_coverage_not_claimed',h.query('select coverage_complete from fb_lifecycle_private.config')=='f' and h.query('select count(*) from first_comment_authority.capacity_reservations')=='0' and h.query('select count(*) from first_comment_authority.usage_ledger')=='0')
    # Actual app/auth/coordinator against this admitted disposable database; the
    # bridge seeds a separate synthetic owner and intercepts every provider HTTP.
    bridge_env={**h.ENV,'FIRST_COMMENT_PSQL':json.dumps([str(x) for x in h.PSQL])}
    try:
        bridge=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_comment_runtime_bridge.ts')],cwd=ROOT,env=bridge_env,capture_output=True,text=True,timeout=60)
        bridge_ok=bridge.returncode==0
        if not bridge_ok:
            # Only fixed categories/static stages may escape captured output.
            marker=re.search(r'BRIDGE_FAILURE stage=(bootstrap|admission|seed|http|status|replay|ledger) category=(assertion|module_missing|subprocess|unknown)',bridge.stderr)
            if marker:
                print('Bridge diagnostic: stage='+marker.group(1)+' category='+marker.group(2),flush=True)
            elif 'ERR_MODULE_NOT_FOUND' in bridge.stderr or 'MODULE_NOT_FOUND' in bridge.stderr:
                print('Bridge diagnostic: stage=bootstrap category=module_missing',flush=True)
            elif 'ERR_ASSERTION' in bridge.stderr:
                print('Bridge diagnostic: stage=bootstrap category=assertion',flush=True)
            else:
                print('Bridge diagnostic: stage=bootstrap category=unknown',flush=True)
    except subprocess.TimeoutExpired:
        print('Bridge diagnostic: timeout',flush=True)
        bridge_ok=False
    except OSError:
        print('Bridge diagnostic: node_execution_unavailable',flush=True)
        bridge_ok=False
    # Do not echo parameterized subprocess commands, SQL or response bodies.
    h.record('actual_app_pg_bridge',bridge_ok)
h.run_suite(exercise)
