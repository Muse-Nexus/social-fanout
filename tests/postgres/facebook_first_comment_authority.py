#!/usr/bin/env python3
"""Fresh disposable PG only: real checked-in authority schemas, synthetic data."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='10000000-0000-4000-8000-000000000001'
OTHER='10000000-0000-4000-8000-000000000002'
CONN='20000000-0000-4000-8000-000000000001'
NONCE='30000000-0000-4000-8000-000000000001'
PUB='20000000-0000-4000-8000-000000000002'
PUBOP='f0000000-0000-4000-8000-000000000001'
def literal(v):return 'NULL' if v is None else "'"+str(v).replace("'","''")+"'"
def call(fn,*args):return 'select first_comment_authority.'+fn+'('+','.join(map(literal,args))+');'
def credentials():return {'userId':'99','userAccessToken':'synthetic-user','expiresAt':'2099-01-01T00:00:00Z','useCase':'comments','grantState':'active','scopes':['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement'],'pages':[{'id':'123','name':'Synthetic Page','accessToken':'synthetic-page'}]}
def review(i='intent'):return h.query(call('review_intent',OWNER,'key',i,'job',CONN,'Explicitly reviewed text.'))
def inspection(i='intent'):
    value=h.query(call('inspect_claim',OWNER,'key',i));return json.loads(value) if value else None
def claim(n=NONCE,i='intent'):
    data=inspection(i)
    return h.query(call('claim',OWNER,'key',i,n,data['snapshotHash'] if data else None))
def begin(n=NONCE,i='intent'):return h.query(call('begin_dispatch',OWNER,'key',i,n))
def exercise():
    h.record('fresh_server_admission',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public') and not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role;')
    for f in ['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql']:
        h.sql((ROOT/'supabase/migrations'/f).read_text())
    # Catalog-confirmed unique identity constraint, without unrelated analytics fixture dependencies.
    h.sql('create unique index api_keys_key_fingerprint_unique_idx on api_keys(key_fingerprint);')
    h.sql((ROOT/'tests/fixtures/facebook-first-comment-authority-historical.sql').read_text())
    h.sql(f"insert into first_comment_authority.owners(owner_id) values('{OWNER}'),('{OTHER}');")
    billing=json.dumps({'plan':'pro','status':'active','source':'stripe','updatedAt':'2026-11-01T00:00:00Z'})
    h.sql(f"insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values('key','{OWNER}','Not authority','synthetic-hash','sf_','fingerprint',{literal(billing)});")
    h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{CONN}','fingerprint','facebook_comments','Synthetic',{literal(json.dumps(credentials()))});")
    h.sql("insert into publish_jobs(id,api_key_id,account_id,platform,text,status,provider,provider_post_id,original_request) values('job','key','publish-connection','facebook','Successful main post','published','meta','123_456','{\"pageId\":\"123\"}');")
    # Existing published history is never adopted or backfilled.
    h.record('historical_published_job_ineligible',review()=='f')
    h.record('no_historical_backfill_admission',h.query(call('admit_publication',OWNER,'key','job',PUB,PUBOP))=='')
    h.sql("insert into connections(id,api_key_id,provider,handle,credentials) values('"+PUB+"','fingerprint','meta','Publishing',"+literal(json.dumps({'pages':[{'id':'123','accessToken':'synthetic-publishing'}]}))+");")
    # A separate NEW synthetic job models the future admitted publication path; old history stays unchanged.
    h.sql("update publish_jobs set id='historical-job' where id='job';")
    request=json.dumps({'pageId':'123','connectionId':PUB,'accountId':PUB,'platform':'facebook','text':'New post'})
    h.sql("insert into publish_jobs(id,api_key_id,account_id,platform,text,status,provider,original_request) values('job','key','"+PUB+"','facebook','New post','queued','pending',"+literal(request)+");")
    publication=json.loads(h.query(call('admit_publication',OWNER,'key','job',PUB,PUBOP)))
    h.record('new_publish_admission_captures_owner',publication['authority']['customerOwnerId']==OWNER and publication['pageId']=='123' and publication['pageAccessToken']=='synthetic-publishing' and publication['request']['connectionId']==PUB)
    h.record('atomic_new_receipt_and_origin',json.loads(h.query(call('confirm_publication',OWNER,'key','job',PUBOP,'123_456')))['status']=='provenance_eligible' and h.query("select count(*) from first_comment_authority.publication_origins where job_id='job'")=='1')
    h.record('provenance_cannot_be_rewritten',h.sql("update first_comment_authority.publication_origins set owner_id='"+OTHER+"';",False).returncode!=0)
    h.record('wrong_stable_owner_denied',h.query(call('review_intent',OTHER,'key','wrong','job',CONN,'text'))=='f')
    h.record('explicit_review_joins_authority',review()=='t')
    data=inspection();h.record('preflight_no_credentials',data is not None and 'synthetic' not in json.dumps(data) and set(data)=={'billing','observedAt','snapshotHash'})
    h.record('unreviewed_intent_denied',inspection('absent') is None)
    h.record('review_is_immutable',h.sql("update first_comment_authority.intents set comment_text='changed';",False).returncode!=0)
    # Any authoritative mutation after review invalidates that review; restoring exact values enables testing the next independent change.
    checks=[('revocation',"update api_keys set revoked_at=now()","update api_keys set revoked_at=null"),('owner_change',f"update api_keys set user_id='{OTHER}'",f"update api_keys set user_id='{OWNER}'"),('null_owner',"update api_keys set user_id=null",f"update api_keys set user_id='{OWNER}'"),('key_vs_fingerprint',"update connections set api_key_id='key'","update connections set api_key_id='fingerprint'"),('wrong_page',"update publish_jobs set provider_post_id='999_456'","update publish_jobs set provider_post_id='123_456'"),('not_published',"update publish_jobs set status='queued'","update publish_jobs set status='published'"),('wrong_lane',"update connections set provider='facebook_messages'","update connections set provider='facebook_comments'"),('expired_grant',"update connections set credentials=jsonb_set(credentials,'{expiresAt}','\"2000-01-01T00:00:00Z\"')","update connections set credentials="+literal(json.dumps(credentials()))),('billing_change',"update api_keys set billing=jsonb_set(billing,'{plan}','\"starter\"')","update api_keys set billing="+literal(billing)),('scope_loss',"update connections set credentials=jsonb_set(credentials,'{scopes}','[]')","update connections set credentials="+literal(json.dumps(credentials())))]
    for name,mutation,restore in checks:
        if mutation.startswith('update connections '):mutation+=" where id='"+CONN+"'"
        if restore.startswith('update connections '):restore+=" where id='"+CONN+"'"
        h.sql(mutation);h.record(name+'_blocks_existing_review',inspection() is None);h.sql(restore)
    h.record('forged_preflight_hash_denied',h.query(call('claim',OWNER,'key','intent',NONCE,'0'*64))=='f')
    snapshot=inspection()['snapshotHash']
    def concurrent(i):return h.query(call('claim',OWNER,'key','intent',f'30000000-0000-4000-8000-{i:012d}',snapshot))
    with ThreadPoolExecutor(max_workers=8) as pool:results=list(pool.map(concurrent,range(1,9)))
    h.record('concurrent_claim_once',results.count('t')==1 and results.count('f')==7)
    n=h.query('select nonce from first_comment_authority.attempts')
    admitted=json.loads(begin(n));a=admitted['authority']
    h.record('admission_binds_real_rows',a['customerOwnerId']==OWNER and a['keyRecordId']=='key' and a['keyFingerprint']=='fingerprint' and a['connectionId']==CONN and a['operationId']==n and admitted['context']['job']['providerPostId']=='123_456')
    h.record('one_use_dispatch',begin(n)=='')
    # A different in-flight publication has a real positive response AFTER the fence.
    late_request=json.dumps({'pageId':'123','connectionId':PUB,'accountId':PUB,'platform':'facebook','text':'Late post'})
    late_nonce='f0000000-0000-4000-8000-000000000002'
    h.sql("insert into publish_jobs(id,api_key_id,account_id,platform,text,status,provider,original_request) values('late-job','key','"+PUB+"','facebook','Late post','queued','pending',"+literal(late_request)+");")
    h.record('publishing_grant_untouched_by_comment_mutations',h.query("select provider||':'||(credentials#>>'{pages,0,accessToken}') from connections where id='"+PUB+"'")== 'meta:synthetic-publishing')
    late_admission=json.loads(h.query(call('admit_publication',OWNER,'key','late-job',PUB,late_nonce)))
    h.record('late_job_captures_pre_call_owner',late_admission['authority']['customerOwnerId']==OWNER)
    h.sql("update connections set credentials=jsonb_set(credentials,'{pages,0,accessToken}','\"new-token\"') where id='"+PUB+"';")
    h.record('admission_snapshot_not_mutable_lookup',late_admission['pageAccessToken']=='synthetic-publishing')
    h.sql(call('fence',OWNER));h.record('dispatched_fence_not_drained',h.query(call('seal',OWNER))=='f')
    h.sql("update first_comment_authority.attempts set expires_at=now()-interval '1 day';")
    h.record('expired_unknown_still_blocks',h.query(call('finish',OWNER,'key','intent',n,None))=='f' and h.query(call('seal',OWNER))=='f')
    h.record('late_receipt_does_not_restore',h.query(call('finish',OWNER,'key','intent',n,'a'*64))=='f' and h.query('select receipt_hash is null from first_comment_authority.attempts')=='t')
    h.record('pending_main_publication_still_blocks_drain',h.query(call('seal',OWNER))=='f')
    late=json.loads(h.query(call('confirm_publication',OWNER,'key','late-job',late_nonce,'123_789')))
    h.record('late_positive_is_not_retry_permission',late=={'status':'provenance_ineligible','publishOutcome':'confirmed','retryAllowed':False,'receiptPersistence':'separate_historical_path_required'})
    h.record('late_positive_no_payload_recreation',h.query("select count(*) from first_comment_authority.publication_origins where job_id='late-job'")=='0' and h.query("select provider_post_id is null from publish_jobs where id='late-job'")=='t')
    h.record('settled_positive_does_not_reopen',json.loads(h.query(call('confirm_publication',OWNER,'key','late-job',late_nonce,'123_789')))['status']=='already_settled')
    h.record('conflicting_late_receipt_denied',json.loads(h.query(call('confirm_publication',OWNER,'key','late-job',late_nonce,'123_999')))['status']=='receipt_conflict')
    h.record('positive_terminal_can_drain',h.query(call('seal',OWNER))=='t')
    for role in ['anon','authenticated']:
        h.record(role+'_cannot_inspect',h.sql('set role '+role+';'+call('inspect_claim',OWNER,'key','intent'),False).returncode!=0)
    h.record('service_no_direct_attempt_write',h.sql("set role service_role;delete from first_comment_authority.attempts;",False).returncode!=0)
    h.record('service_no_private_source_access',h.sql('set role service_role;'+call('read_source',OWNER,'key','job',CONN),False).returncode!=0)
    h.record('main_post_unchanged',h.query("select status||':'||provider_post_id from publish_jobs where id='job'")=='published:123_456')
h.run_suite(exercise)
