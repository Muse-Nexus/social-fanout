#!/usr/bin/env python3
"""Integrated common-barrier protocol2; actual disposable PG, synthetic data only."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
import json,time,uuid,hashlib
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
def intent_args(job):return [OWNER,'key','fingerprint','intent-'+job,job,PUB,'123',EXTRA.get(job,CONN),'Explicit API comment.',json.dumps(parent_request(job))]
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
    a=refresh('capture',CONN,'comments','key','fingerprint',OWNER);assert a is not None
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
def exercise():
    h.record('fresh_database',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    for f in ['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql']:h.sql((ROOT/'supabase/migrations'/f).read_text())
    h.sql('create unique index fixture_fingerprint on api_keys(key_fingerprint);')
    for owner,key,fp in [(OWNER,'key','fingerprint'),(OTHER,'other','other-fingerprint')]:
        billing={'plan':'pro','status':'active','source':'stripe','updatedAt':datetime.now(timezone.utc).isoformat()}
        h.sql(f"insert into auth.users(id) values('{owner}');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values('{key}','{owner}','Synthetic','hash-{key}','sf_','{fp}',{lit(json.dumps(billing))});")
    for conn,provider,fp,creds in [(CONN,'facebook_comments','fingerprint',CRED),(SIB,'facebook_comments','other-fingerprint',CRED),(PUB,'meta','fingerprint',{'pages':[{'id':'123','name':'Synthetic','accessToken':'PUBLISH-TOKEN'}]})]:h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{conn}','{fp}','{provider}','Synthetic-{conn}',{lit(json.dumps(creds))});")
    for name,conn in EXTRA.items():
        creds={**CRED,'userId':'subject-'+name}
        h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{conn}','fingerprint','facebook_comments','Synthetic-{name}',{lit(json.dumps(creds))});")
    for job in ['renewed','cancel','unknown','race','late','historical','versions','consent','page','owner','request','null-schedule']:
        req=parent_request(job)
        h.sql(f"insert into publish_jobs(id,api_key_id,account_id,platform,text,status,provider,original_request) values('{job}','key','{PUB}','facebook','Main post.','queued','pending',{lit(json.dumps(req))});")
    for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
    for owner in [OWNER,OTHER]:h.sql(f"insert into fb_lifecycle_private.owners(owner_id) values('{owner}');")
    for conn,owner,key in [(CONN,OWNER,'key'),(SIB,OTHER,'other')]:
        proof=str(uuid.uuid4());h.sql(f"insert into fb_lifecycle_private.oauth_enrollment_proofs(id,connection_id,owner_id,key_id,app_id,subject_id,consent_id,page_ids,scopes,lane,expected_lineage_generation,validated_at,expires_at,source_hash,source_version) select '{proof}',id,'{owner}','{key}','synthetic-app','99','{uuid.uuid4()}','[\"123\"]',{lit(json.dumps(SCOPES))},'comments',1,clock_timestamp(),clock_timestamp()+interval '1 minute',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),updated_at from connections c where id='{conn}';select fb_lifecycle_private.enroll_fixture_proof('{proof}');")
    for name,conn in EXTRA.items():
        proof=str(uuid.uuid4());h.sql(f"insert into fb_lifecycle_private.oauth_enrollment_proofs(id,connection_id,owner_id,key_id,app_id,subject_id,consent_id,page_ids,scopes,lane,expected_lineage_generation,validated_at,expires_at,source_hash,source_version) select '{proof}',id,'{OWNER}','key','synthetic-app-{name}','subject-{name}','{uuid.uuid4()}','[\"123\"]',{lit(json.dumps(SCOPES))},'comments',1,clock_timestamp(),clock_timestamp()+interval '1 minute',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),updated_at from connections c where id='{conn}';select fb_lifecycle_private.enroll_fixture_proof('{proof}');")
    h.record('no_mirrored_owner_or_fence',h.query("select to_regclass('first_comment_authority.owners') is null and to_regclass('first_comment_authority.fences') is null")=='t')
    h.record('old_review_bypass_absent',h.query("select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='first_comment_authority' and p.proname in('review_intent','fence','seal')")=='0')
    wrong_args=intent_args('renewed');wrong_args[-1]=json.dumps({**parent_request(),'text':'Not authorized in this command.'})
    h.record('full_command_request_mismatch_denied',call('inspect_intent',*wrong_args) is None)
    first=call('inspect_intent',*intent_args('renewed'))
    h.sql("update publish_jobs set original_request=jsonb_set(original_request,'{text}','\"Changed after preflight\"') where id='renewed';")
    h.record('job_overwrite_after_preflight_not_adopted',not call('admit_intent',*intent_args('renewed'),first['snapshotHash']))
    h.sql("update publish_jobs set original_request="+lit(json.dumps(parent_request()))+" where id='renewed';")
    for case in ['consent','page','owner','request']:h.record(case+'_queued_review',review(case))
    h.sql(f"update fb_lifecycle_private.connection_authority set consent_id='{uuid.uuid4()}',semantic_revision=semantic_revision+1 where connection_id='{EXTRA['consent']}';")
    h.record('changed_consent_invalidates_queued_review',call('inspect_publication',OWNER,'key','intent-consent') is None)
    h.sql(f"update fb_lifecycle_private.connection_authority set page_ids='[\"456\"]',semantic_revision=semantic_revision+1 where connection_id='{EXTRA['page']}';")
    h.record('changed_page_invalidates_queued_review',call('inspect_publication',OWNER,'key','intent-page') is None)
    h.sql(f"update fb_lifecycle_private.connection_authority set owner_id='{OTHER}',key_id='other' where connection_id='{EXTRA['owner']}';")
    h.record('changed_owner_invalidates_queued_review',call('inspect_publication',OWNER,'key','intent-owner') is None)
    h.sql("update publish_jobs set original_request=jsonb_set(original_request,'{text}','\"Changed queued request\"') where id='request';")
    h.record('changed_request_invalidates_queued_review',call('inspect_publication',OWNER,'key','intent-request') is None)
    h.record('explicit_null_unscheduled_review_supported',review('null-schedule'))
    h.record('queued_explicit_command_review',review('renewed'))
    _,receipt=publish('renewed');h.record('new_publication_origin',receipt['status']=='provenance_eligible')
    before=h.query(f"select semantic_binding::text from first_comment_authority.intents where id='intent-renewed'")
    nonce=str(uuid.uuid4());h.record('claim_before_credential_renewal',claim('renewed',nonce))
    h.record('same_enrolled_connection_renewed_between_claim_and_begin',renew()['status']=='committed')
    h.record('review_identity_unchanged',h.query("select semantic_binding::text from first_comment_authority.intents where id='intent-renewed'")==before)
    with ThreadPoolExecutor(max_workers=2) as pool:
        sibling_revoke=pool.submit(h.sql,'set role service_role;select public.fb_lifecycle_revoke_key('+lit('other')+','+lit(OTHER)+');')
        own_dispatch=pool.submit(call,'begin_dispatch',OWNER,'key','intent-renewed',nonce)
        sibling_revoke.result();admitted=own_dispatch.result()
    h.record('cross_owner_shared_lineage_revoke_no_deadlock',admitted is not None and h.query("select revoked_at is not null from api_keys where id='other'")=='t')
    h.record('dispatch_uses_new_frozen_token',admitted['protocolVersion']==2 and admitted['context']['connection']['credentials']['pages'][0]['accessToken']=='NEW-PAGE-TOKEN' and admitted['authority']['credentialRevision']==2)
    h.record('shared_pin_blocks_refresh',refresh('capture',CONN,'comments','key','fingerprint',OWNER) is None)
    h.record('one_dispatch',call('begin_dispatch',OWNER,'key','intent-renewed',nonce) is None)
    h.record('duplicate_begin_never_fails_parent',h.query("select status from publish_jobs where id='renewed'")=='published')
    h.record('invalid_comment_finish_never_fails_parent',not call('finish',OWNER,'key','intent-renewed',nonce,'invalid-receipt') and h.query("select status from publish_jobs where id='renewed'")=='published')
    h.record('comment_receipt_separate',call('finish',OWNER,'key','intent-renewed',nonce,'a'*64) and h.query("select status from publish_jobs where id='renewed'")=='published')
    h.record('global_original_job_once',not claim('renewed',str(uuid.uuid4())))
    h.sql("update publish_jobs set status='published',provider='meta',provider_post_id='123_999' where id='historical';")
    h.record('historical_job_denied',not review('historical'))
    h.record('cancel_job_review',review('cancel'));publish('cancel');nonce=str(uuid.uuid4());assert claim('cancel',nonce)
    with ThreadPoolExecutor(max_workers=2) as pool:
        canceled=pool.submit(call,'cancel',OWNER,'key','intent-cancel',nonce);begun=pool.submit(call,'begin_dispatch',OWNER,'key','intent-cancel',nonce)
        c,b=canceled.result(),begun.result()
    h.record('cancel_admission_linearized',(c and b is None) or (not c and b is not None))
    if b is not None:call('finish',OWNER,'key','intent-cancel',nonce,'c'*64)
    h.record('first_review_version',review('versions'))
    second_args=intent_args('versions');second_args[3]='intent-versions-v2';seen=call('inspect_intent',*second_args)
    h.record('second_explicit_review_version',call('admit_intent',*second_args,seen['snapshotHash']))
    publish('versions');n1,n2=str(uuid.uuid4()),str(uuid.uuid4())
    inspections=[call('inspect_claim',OWNER,'key',name) for name in ['intent-versions','intent-versions-v2']]
    with ThreadPoolExecutor(max_workers=2) as pool:
        claims=list(pool.map(lambda x:call('claim',OWNER,'key',x[0],x[1],x[2]['snapshotHash']),[('intent-versions',n1,inspections[0]),('intent-versions-v2',n2,inspections[1])]))
    h.record('global_job_once_across_review_versions',sum(claims)==1)
    winner_name,winner_nonce=('intent-versions',n1) if claims[0] else ('intent-versions-v2',n2)
    assert call('begin_dispatch',OWNER,'key',winner_name,winner_nonce);call('finish',OWNER,'key',winner_name,winner_nonce,'f'*64)
    h.record('unknown_job_review',review('unknown'));publish('unknown');nonce=str(uuid.uuid4());assert claim('unknown',nonce);assert call('begin_dispatch',OWNER,'key','intent-unknown',nonce)
    call('finish',OWNER,'key','intent-unknown',nonce,None)
    h.sql(f"update fb_lifecycle_private.operations set expires_at=now()-interval '1 day' where id='{nonce}';")
    h.record('unknown_no_ttl_or_retry',not call('cancel',OWNER,'key','intent-unknown',nonce) and call('begin_dispatch',OWNER,'key','intent-unknown',nonce) is None and refresh('capture',CONN,'comments','key','fingerprint',OWNER) is None)
    h.record('single_shared_unknown_pin',h.query(f"select state from fb_lifecycle_private.operations where id='{nonce}'")=='unknown')
    # A separately supplied positive result settles the SAME operation, never retries it.
    h.record('positive_late_receipt_settles_same_unknown',call('finish',OWNER,'key','intent-unknown',nonce,'d'*64))
    h.record('revocation_race_review',review('race'));publish('race');race_nonce=str(uuid.uuid4());assert claim('race',race_nonce)
    h.record('late_publication_review',review('late'))
    late_seen=call('inspect_publication',OWNER,'key','intent-late');late_nonce=str(uuid.uuid4())
    h.record('late_publication_admitted_before_fence',call('admit_publication',OWNER,'key','intent-late',late_nonce,late_seen['snapshotHash']) is not None)
    with ThreadPoolExecutor(max_workers=2) as pool:
        revoked=pool.submit(h.sql,'set role service_role;select public.fb_lifecycle_revoke_key('+lit('key')+','+lit(OWNER)+');')
        dispatch=pool.submit(call,'begin_dispatch',OWNER,'key','intent-race',race_nonce)
        revoked.result();admitted=dispatch.result()
    state=h.query(f"select state from fb_lifecycle_private.operations where id='{race_nonce}'")
    h.record('shared_barrier_revoke_admission_race',(admitted is None and state=='settled') or (admitted is not None and state=='dispatched'))
    h.record('revocation_cannot_replay',call('begin_dispatch',OWNER,'key','intent-race',race_nonce) is None)
    if admitted is not None:call('finish',OWNER,'key','intent-race',race_nonce,'e'*64)
    h.record('revocation_does_not_fail_successful_parent',h.query("select status from publish_jobs where id='race'")=='published')
    # Simulated owner erasure after captured native dispatch. Remove source payload
    # under explicit fixture-administrator control; never clear unknown operation pins.
    h.sql(f"update fb_lifecycle_private.owners set phase='sealed',epoch=epoch+1 where owner_id='{OWNER}';delete from publish_jobs where id='late';")
    # Existing strict row guard intentionally rejects uncoordinated connection deletion.
    # Fixture deletion issues the exact private transaction ticket, never a service bypass.
    h.sql(f"begin;select fb_lifecycle_private.ticket('connections','{PUB}','credentials_cas',to_jsonb(c),'{{}}'::jsonb) from connections c where id='{PUB}';delete from connections where id='{PUB}';commit;")
    late=call('confirm_publication',OWNER,'key','late',late_nonce,'123_987654')
    h.record('late_positive_parent_confirmed_not_retryable',late['status']=='provenance_ineligible' and late['publishOutcome']=='confirmed' and late['retryAllowed'] is False)
    repeated=call('confirm_publication',OWNER,'key','late',late_nonce,'123_987654')
    h.record('ineligible_positive_terminal_idempotent_without_hash',repeated['status']=='already_settled' and repeated['publishOutcome']=='confirmed' and repeated['retryAllowed'] is False)
    no_receipt=call('confirm_publication',OWNER,'key','late',late_nonce,None)
    h.record('ineligible_null_terminal_idempotent_without_hash',no_receipt['status']=='already_settled' and no_receipt['publishOutcome']=='confirmed' and no_receipt['retryAllowed'] is False)

    h.record('late_positive_does_not_resurrect_payload',h.query("select count(*) from publish_jobs where id='late'")=='0' and h.query("select count(*) from first_comment_authority.publication_origins where job_id='late'")=='0' and h.query(f"select count(*) from connections where id='{PUB}'")=='0')
    h.record('late_positive_settles_common_pin_without_receipt_hash',h.query(f"select state from fb_lifecycle_private.operations where id='{late_nonce}'")=='settled' and h.query("select receipt_hash is null from first_comment_authority.publication_operations where job_id='late'")=='t')
    for role in ['anon','authenticated']:h.record(role+'_cannot_admit',h.sql('set role '+role+';select first_comment_authority.inspect_claim('+lit(OWNER)+",'key','intent-renewed');",False).returncode!=0)
    h.record('coverage_still_false',h.query('select coverage_complete from fb_lifecycle_private.config')=='f')
h.run_suite(exercise)
