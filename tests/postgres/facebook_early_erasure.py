#!/usr/bin/env python3
"""Early local Facebook erasure disposable PG proof. No live storage/provider calls or enrollment."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
import json,uuid,time,hashlib,subprocess,re
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='91000000-0000-4000-8000-000000000001';KEY='media-fixture';FP=hashlib.sha256(KEY.encode()).hexdigest()
ACCOUNT_KEY='erase-accounting';ACCOUNT_FP=hashlib.sha256(ACCOUNT_KEY.encode()).hexdigest()
CONNS=[f'92000000-0000-4000-8000-{n:012d}' for n in range(1,24)]
COMMENT_SCOPES=sorted(['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement'])
POLICY={'policyVersion':'synthetic-v1','bucket':'synthetic-private-media'}
def lit(v):return 'NULL' if v is None else "'"+str(v).replace("'","''")+"'"
def js(v):return json.dumps(v,separators=(',',':'))
def statement(name,*args):return 'set role service_role;select coalesce(to_jsonb(public.'+name+'('+','.join((lit(js(v))+'::jsonb') if isinstance(v,(dict,list)) else lit(v) for v in args)+")),'null'::jsonb);"
def call(name,*args):return json.loads(h.query(statement(name,*args)))
def q(name,*args):return call('publish_quota_'+name,*args)
def make_asset(mime='image/jpeg',sign=True):
 aid=str(uuid.uuid4());expiry=int(time.time()*1000)+1200
 asset={'id':aid,'ownerKeyId':KEY,'objectPath':'assets/'+aid+('.jpg' if mime=='image/jpeg' else '.mp4'),'mime':mime,'bytes':100,'status':'reserved','reservedBytes':52428800,'authorizationExpiresAt':expiry}
 assert call('reserve_media_asset',asset,52428800*50,52428800*100,50,POLICY)
 if not sign:return aid,expiry
 assert call('record_media_upload_sign',KEY,aid,{'outcome':'issued','assetId':aid,'bucket':POLICY['bucket'],'objectPath':asset['objectPath'],'expiresAt':expiry})['state']=='issued'
 nonce=str(uuid.uuid4());assert call('claim_media_verification',KEY,aid,nonce);assert call('finish_media_verification',KEY,aid,nonce,True)
 return aid,expiry
COUNTER=0
def job(conn,aid,pin=True):
 global COUNTER
 COUNTER+=1
 request={'accountId':conn,'connectionId':conn,'provider':'meta','platform':'facebook','pageId':'123','text':'Synthetic unsent media proof.','mediaAssetIds':[aid]}
 actor={'keyId':KEY,'keyFingerprint':FP,'ownerId':OWNER}
 mapped=q('command_admit',actor,'media-command-'+str(COUNTER),request,[{'index':0,'request':request}]);assert mapped['status']=='admitted'
 jid=mapped['targets'][0]['jobId']
 if pin:assert call('pin_media_asset_job',KEY,aid,jid)
 scope={**actor,'jobId':jid,'platform':'facebook','kind':'initial','commandKey':None}
 seen=q('inspect',scope,request);policy=json.loads(h.query('select publish_quota_private.policy_for_locked_key('+lit(KEY)+');'))
 reserved=q('reserve',scope,request,seen['snapshotHash'],policy);seen=q('inspect_operation',reserved['operationId'],reserved['admissionToken'])
 dispatch=q('begin',reserved['operationId'],reserved['admissionToken'],seen['snapshotHash'],policy);assert dispatch['status']=='dispatch'
 return jid,dispatch

def media_begin(conn):
 aid,expiry=make_asset();jid,quota=job(conn,aid);nonce=str(uuid.uuid4());admitted=call('claim_media_dispatch',KEY,jid,nonce);assert admitted and admitted['protocolVersion']==2
 assert call('record_media_read_sign',KEY,jid,nonce,{'outcome':'issued','assetId':aid,'expiresAt':int(time.time()*1000)+300000})['state']=='issued'
 started=call('begin_media_dispatch',KEY,jid,nonce);assert started and started['request']['mediaAssetIds']==[aid] and set(started['credentials'])=={'pageAccessToken'}
 return aid,expiry,jid,nonce,quota

def accepted(jid,nonce):return call('finish_media_dispatch',KEY,jid,nonce,{'outcome':'accepted','provider':'meta','nativeTargetId':'123','nativeReceiptId':'123_456'})
def read(jid,outcome='published'):
 nonce=str(uuid.uuid4());r=call('claim_media_receipt_read',KEY,jid,nonce);assert r
 return call('settle_media_receipt_read',KEY,jid,nonce,r['receiptRevision'],{'outcome':outcome,'provider':'meta','nativeReceiptId':r['nativeReceiptId'],'nativeTargetId':'123'})
def elapsed(expiry):time.sleep(max(0,(expiry-int(time.time()*1000))/1000)+0.03)
def quiesce_upload(aid):
 # Explicit disposable time advance after observing actual authorization expiry.
 # This is NOT a production capability to shorten provider authorization lifetime.
 h.sql('begin;alter table media_assets disable trigger media_asset_immutable;update media_assets set authorization_expires_at=floor(extract(epoch from clock_timestamp()-interval \'24 hours 1 second\')*1000) where id='+lit(aid)+';alter table media_assets enable trigger media_asset_immutable;update media_operations_private.upload_signing set issued_expiry=clock_timestamp()-interval \'24 hours 1 second\' where asset_id='+lit(aid)+';commit;')
 assert h.query("select tgenabled from pg_trigger where tgrelid='media_assets'::regclass and tgname='media_asset_immutable'")=='O'
def evidence(aid,nonce):return {'protocolVersion':2,'bucket':POLICY['bucket'],'objectPath':'assets/'+aid+'.jpg','cleanupClaim':nonce,'outcome':'deleted_absent','objectId':str(uuid.uuid4()),'deleteAcknowledged':True,'absenceConfirmed':True,'privateBucketVerified':True,'accessScopeVerified':True}
def hold_wins(action):
 with ThreadPoolExecutor(max_workers=2) as pool:
  holding=pool.submit(lambda:h.sql("begin;set local application_name='media_hold_proof';update publish_quota_private.control set mode='hold' where singleton;select pg_sleep(1);commit;"))
  deadline=time.time()+5
  while h.query("select exists(select 1 from pg_stat_activity where application_name='media_hold_proof' and wait_event='PgSleep')")!='t':
   if time.time()>deadline:raise AssertionError('hold lock not observed')
   time.sleep(.01)
  candidate=pool.submit(action);holding.result();result=candidate.result()
 h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
 return result
ERASE_POLICY='synthetic-erasure-v1'
def disconnect(cid):return {'kind':'disconnect','connectionId':cid,'keyFingerprint':FP,'policyVersion':ERASE_POLICY}
def deletion(subject,digest='d'*64,include=True):return {'kind':'provider_deletion','appId':'12345','providers':['facebook','meta'],'providerUserId':subject,'includePlatformAccountIds':include,'requestDigest':digest,'policyVersion':ERASE_POLICY}
def erase(scope):
 b=call('fb_erase_begin',scope);assert b['handled'];return call('fb_erase_finalize',b['operationId'],scope)
def event(cid,provider='meta',page='123'):
 eid=str(uuid.uuid4());h.sql('insert into engagement_events(id,connection_id,api_key_fingerprint,provider,platform,event_type,external_id,page_id,text)values('+','.join(map(lit,[eid,cid,FP,provider,'facebook','comment',eid,page,'Synthetic sensitive comment']))+');');return eid
def new_oauth():
 state=hashlib.sha256(uuid.uuid4().bytes).hexdigest();browser='b'*64
 payload={'apiKeyFingerprint':FP,'apiKeyRecordId':KEY,'ownerUserId':OWNER,'authorizationUrl':'https://www.facebook.com/dialog/oauth','provider':'meta','nonce':uuid.uuid4().hex,'issuedAt':datetime.now(timezone.utc).isoformat(),'useCase':'publishing'}
 assert call('fb_oauth_create_transaction',state,payload,'12345',None)
 assert call('bind_provider_oauth_transaction',state,OWNER,browser)
 op=call('fb_oauth_consume_admit',state,browser,'meta',{'meta':'12345'},hashlib.sha256(state.encode()).hexdigest());assert op['status']=='admitted'
 return op['operationId']
def identify_oauth(op,subject):
 now=int(time.time()*1000);expiry=datetime.fromtimestamp((now+3600000)/1000,timezone.utc).isoformat();token=hashlib.sha256(b'synthetic-short').hexdigest()
 rows=[('code_exchange',{'tokenDigest':token,'expiresAt':expiry,'refreshedAt':now}),('inspect_short',{'tokenDigest':token,'appId':'12345','subjectId':subject,'isValid':True,'expiresAt':expiry,'scopes':sorted(['pages_manage_posts','pages_read_engagement','pages_show_list'])}),('identity',{'tokenDigest':token,'subjectId':subject})]
 for ordinal,(kind,fields) in enumerate(rows,1):
  cid=str(uuid.uuid4());digest=hashlib.sha256((kind+op).encode()).hexdigest();assert call('fb_oauth_begin_child',op,cid,kind,digest,ordinal)['allowed']
  result=call('fb_oauth_record_child',op,cid,'received',{**fields,'kind':kind,'ordinal':ordinal,'requestDigest':digest,'responseDigest':'e'*64})
  if result['status']!='received':return result
 return call('fb_oauth_attach_identity',op)
def exercise():
 h.record('fresh_private_socket_database',h.query("select current_database()='postgres' and current_user='postgres' and session_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
 h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
 migrations=['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260707120000_engagement_events.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql','20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261023120822_musa_managed_workspaces.sql','20261101121556_linkedin_review_oauth_transaction.sql']
 for f in migrations:h.sql((ROOT/'supabase/migrations'/f).read_text())
 h.sql('insert into auth.users(id) values('+lit(OWNER)+');')
 billing={'plan':'pro','source':'stripe','status':'active','updatedAt':datetime.now(timezone.utc).isoformat()}
 h.sql('insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing)values('+','.join(map(lit,[KEY,OWNER,'Synthetic','synthetic-hash','sf_',FP,js(billing)]))+');')
 h.sql('insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing)values('+','.join(map(lit,[ACCOUNT_KEY,OWNER,'Synthetic accounting','synthetic-accounting-hash','sf_',ACCOUNT_FP,js(billing)]))+');')
 expiry=datetime.fromtimestamp(time.time()+86400,timezone.utc).isoformat()
 for i,c in enumerate(CONNS):
  creds={'userId':str(9000+i),'userAccessToken':'synthetic-user','expiresAt':expiry,'scopes':['pages_manage_posts'],'pages':[{'id':'123','name':'Synthetic','accessToken':'synthetic-page'}]}
  if i==15 or i>=20:creds.update(scopes=COMMENT_SCOPES,useCase='comments',grantState='active',refreshedAt=int(time.time()*1000))
  h.sql('insert into connections(id,api_key_id,provider,handle,credentials)values('+','.join(map(lit,[c,ACCOUNT_FP if i==16 else FP,'facebook_comments' if i==15 or i>=20 else 'meta','Synthetic-'+str(i),js(creds)]))+');')
 for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-oauth-enrollment.sql','facebook-first-comment-runtime.sql','publish-quota.sql','facebook-first-comment-shared-quota.sql','media-assets-durable-preparation.sql','media-assets-dispatch-preparation.sql','media-operations-integration.sql','facebook-owned-image-comment.sql','facebook-early-erasure.sql','facebook-comment-transport-wrappers.sql','facebook-publishing-transport-readiness.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
 h.sql('insert into fb_lifecycle_private.owners(owner_id) values('+lit(OWNER)+');insert into fb_lifecycle_private.key_authority(key_id,owner_id)values('+lit(KEY)+','+lit(OWNER)+');')
 h.sql('insert into fb_lifecycle_private.key_authority(key_id,owner_id)values('+lit(ACCOUNT_KEY)+','+lit(OWNER)+');')
 # Explicit synthetic publishing-authority setup only. No service enrollment RPC,
 # token inference or historical media backfill; publishing enrollment remains OFF.
 for i,c in enumerate(CONNS):
  lineage=str(uuid.uuid4());consent=str(uuid.uuid4())
  h.sql('insert into fb_lifecycle_private.grant_lineages(id,app_id,subject_id)values('+','.join(map(lit,[lineage,'12345',str(9000+i)]))+');insert into fb_lifecycle_private.connection_authority(connection_id,owner_id,key_id,lineage_id,consent_id,lane,page_ids,scopes)values('+','.join(map(lit,[c,OWNER,ACCOUNT_KEY if i==16 else KEY,lineage,consent,'comments' if i==15 or i>=20 else 'publishing',js(['123']),js(COMMENT_SCOPES if i==15 or i>=20 else ['pages_manage_posts'])]))+');')
 h.record('absent_policy_readiness_false',call('fb_erase_readiness',ERASE_POLICY)['ready'] is False)
 h.record('absent_policy_no_erase',h.sql(statement('fb_erase_begin',disconnect(CONNS[0])),False).returncode!=0 and h.query('select count(*) from connections where id='+lit(CONNS[0]))=='1')
 # Explicit disposable approved-policy stand-in; no production policy/default.
 h.sql("insert into fb_erasure_private.policies values("+lit(ERASE_POLICY)+",true,3600,fb_erasure_private.fields(),'synthetic-disposable-approval','approved-access-review','approved-manual-resolution');")
 h.sql('insert into media_operations_private.policies values('+lit(POLICY['policyVersion'])+','+lit(POLICY['bucket'])+',0,true,300);')
 h.record('explicit_synthetic_policy_only',call('fb_erase_readiness',ERASE_POLICY)['ready'] is True and call('fb_lifecycle_readiness')['coverageComplete'] is False)
 # Disconnect retains main jobs/history while erasing attached and exact legacy engagement.
 h.sql("insert into publish_jobs(id,account_id,api_key_id,platform,text,status,provider)values('disconnect-history',"+lit(CONNS[0])+','+lit(KEY)+",'facebook','Sensitive authored text','published','meta');insert into published_posts(job_id,account_id,platform,text,status,provider)values('disconnect-history',"+lit(CONNS[0])+",'facebook','Sensitive history','published','meta');")
 h.sql("insert into publish_jobs(id,account_id,api_key_id,platform,text,status,provider)values('disconnect-native-history','123',"+lit(KEY)+",'facebook','Legacy native retained','published','meta'),('disconnect-unrelated-history','999999',"+lit(KEY)+",'facebook','Unrelated retained','published','meta');")
 attached=event(CONNS[0]);legacy=event(None);unrelated=event(None,'instagram')
 scope=disconnect(CONNS[0]);first=call('fb_erase_begin',scope)
 h.record('begin_fences_before_purge',first['state']=='pending' and h.query('select count(*) from connections where id='+lit(CONNS[0]))=='1')
 result=call('fb_erase_finalize',first['operationId'],scope)
 h.record('disconnect_exact_scope',result['state']=='completed' and result['counts']['jobs']==0 and h.query("select count(*) from publish_jobs where id='disconnect-history'")=='1' and h.query("select count(*) from published_posts where job_id='disconnect-history'")=='1' and h.query('select count(*) from engagement_events where id in('+lit(attached)+','+lit(legacy)+')')=='0' and h.query('select count(*) from engagement_events where id='+lit(unrelated))=='1')
 h.record('lost_finalize_reuses_same_scope',call('fb_erase_begin',scope)['operationId']==first['operationId'] and call('fb_erase_finalize',first['operationId'],scope)['state']=='completed')
 h.record('foreign_status_no_uuid_authority',h.sql(statement('fb_erase_status',first['operationId'],{**scope,'keyFingerprint':'f'*64}),False).returncode!=0)
 # Historical binding changes/reused identifiers must HOLD rather than adopt a fresh body or key.
 escalation=deletion('9000','0'*64)
 erased_authority=h.query('select to_jsonb(a)::text from fb_lifecycle_private.connection_authority a where connection_id='+lit(CONNS[0]));erased_lineage=h.query('select to_jsonb(l)::text from fb_lifecycle_private.grant_lineages l join fb_lifecycle_private.connection_authority a on a.lineage_id=l.id where a.connection_id='+lit(CONNS[0]));original_fence=h.query('select subject_digest from fb_erasure_private.subject_fences where erasure_id='+lit(first['operationId']))
 for label,mutation in [('body',"update publish_jobs set text='Changed historical body' where id='disconnect-history';"),('key',"update publish_jobs set api_key_id="+lit(ACCOUNT_KEY)+" where id='disconnect-history';"),('reused',"delete from published_posts where job_id='disconnect-history';delete from publish_jobs where id='disconnect-history';insert into publish_jobs(id,account_id,api_key_id,platform,text,status,provider)values('disconnect-history',"+lit(CONNS[0])+','+lit(KEY)+",'facebook','Replacement identity','published','meta');")]:
  denied=h.sql('begin;'+mutation+statement('fb_erase_begin',escalation),False)
  h.record('historical_'+label+'_change_holds_scope',denied.returncode!=0 and 'facebook_erasure_historical_scope_changed' in denied.stderr and h.query("select text from publish_jobs where id='disconnect-history'")=='Sensitive authored text')
 with ThreadPoolExecutor(max_workers=2) as pool:broader=list(pool.map(lambda _:call('fb_erase_begin',escalation),range(2)))
 assert broader[0]['operationId']==broader[1]['operationId']
 # Finalize must recheck captured historical bindings after its own locks, not only at begin.
 for label,mutation in [('body',"update publish_jobs set text='Changed after broader begin' where id='disconnect-history';"),('key',"update publish_jobs set api_key_id="+lit(ACCOUNT_KEY)+" where id='disconnect-history';")]:
  denied=h.sql('begin;'+mutation+statement('fb_erase_finalize',broader[0]['operationId'],escalation),False)
  h.record('historical_finalize_'+label+'_cas_rejects_atomic_purge',denied.returncode!=0 and 'facebook_erasure_historical_scope_changed' in denied.stderr and h.query("select text from publish_jobs where id='disconnect-history'")=='Sensitive authored text' and h.query("select count(*) from publish_jobs where id='disconnect-native-history'")=='1' and h.query("select count(*) from published_posts where job_id='disconnect-history'")=='1' and h.query('select local_complete from fb_erasure_private.erasures where id='+lit(broader[0]['operationId']))=='f' and h.query('select count(*) from fb_erasure_private.delete_tickets')=='0')
 expanded=call('fb_erase_finalize',broader[0]['operationId'],escalation)
 h.record('completed_disconnect_to_provider_erases_bound_direct_and_legacy_history',expanded['localErasureComplete'] and expanded['counts']['connections']==0 and expanded['counts']['jobs']==2 and h.query("select count(*) from publish_jobs where id in('disconnect-history','disconnect-native-history')")=='0' and h.query("select count(*) from published_posts where job_id='disconnect-history'")=='0' and h.query("select count(*) from publish_jobs where id='disconnect-unrelated-history'")=='1')
 h.record('concurrent_broader_scope_retries_one_identity',call('fb_erase_begin',escalation)['operationId']==broader[0]['operationId'])
 h.record('escalation_does_not_restore_or_rehash_erased_authority',erased_authority==h.query('select to_jsonb(a)::text from fb_lifecycle_private.connection_authority a where connection_id='+lit(CONNS[0])) and erased_lineage==h.query('select to_jsonb(l)::text from fb_lifecycle_private.grant_lineages l join fb_lifecycle_private.connection_authority a on a.lineage_id=l.id where a.connection_id='+lit(CONNS[0])) and original_fence==h.query('select subject_digest from fb_erasure_private.subject_fences where erasure_id='+lit(first['operationId'])))
 # Existing real command target restrictive FK plus legacy media claim FK.
 aid,_=make_asset();jid,_=job(CONNS[1],aid)
 erased_command_key='media-command-'+str(COUNTER);erased_command_body=json.loads(h.query('select original_request from publish_jobs where id='+lit(jid)))
 h.sql("insert into media_dispatch_claims(job_id,owner_key_id,claim,state,expires_at)values("+lit(jid)+','+lit(KEY)+",gen_random_uuid(),'aborted',clock_timestamp()+interval '1 minute');")
 event(CONNS[1]);provider_scope=deletion('9001');provider_begin=call('fb_erase_begin',provider_scope)
 # Inject failure inside the actual atomic purge; no partial deletes and exact operation remains retryable.
 h.sql("create function public.fail_erase_fixture()returns trigger language plpgsql as $$begin raise exception 'synthetic_purge_failure';end$$;create trigger fail_erase_fixture before delete on public.connections for each row execute function public.fail_erase_fixture();")
 failure=h.sql(statement('fb_erase_finalize',provider_begin['operationId'],provider_scope),False)
 h.record('purge_failure_atomic_rollback',failure.returncode!=0 and h.query('select count(*) from fb_erasure_private.delete_tickets')=='0' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0' and h.query('select count(*) from connections where id='+lit(CONNS[1]))=='1' and h.query('select count(*) from publish_jobs where id='+lit(jid))=='1')
 h.sql('drop trigger fail_erase_fixture on public.connections;drop function public.fail_erase_fixture();')
 final=call('fb_erase_finalize',provider_begin['operationId'],provider_scope)
 h.record('provider_purge_handles_restrictive_job_fks',final['localErasureComplete'] and h.query('select count(*) from publish_jobs where id='+lit(jid))=='0' and h.query('select count(*) from publish_quota_private.command_targets where job_id='+lit(jid))=='0' and h.query('select count(*) from media_dispatch_claims where job_id='+lit(jid))=='0')
 actor={'keyId':KEY,'keyFingerprint':FP,'ownerId':OWNER};count_before=h.query('select count(*) from publish_jobs')
 for changed in [erased_command_body,{**erased_command_body,'text':'Different erased command body'}]:
  h.record('fully_erased_command_cannot_reallocate_'+('changed' if changed!=erased_command_body else 'same'),q('command_lookup',actor,erased_command_key,changed)['status']=='conflict' and q('command_admit',actor,erased_command_key,changed,[{'index':0,'request':changed}])['status']=='conflict' and h.query('select count(*) from publish_jobs')==count_before)
 h.record('fully_erased_command_raw_request_key_removed',h.query('select count(*) from publish_quota_private.commands where request_key='+lit(erased_command_key))=='0')
 # Namespace expansion with the same platform flag is a distinct scope, not a false narrow receipt.
 pending_scope=deletion('9011','1'*64,False);pending=call('fb_erase_begin',pending_scope)
 broader_scope={**pending_scope,'providers':['facebook','facebook_comments','meta'],'requestDigest':'2'*64}
 with ThreadPoolExecutor(max_workers=2) as pool:widened=list(pool.map(lambda _:call('fb_erase_begin',broader_scope),range(2)))
 h.record('namespace_widen_concurrent_same_input_one_scope',widened[0]['operationId']==widened[1]['operationId'] and widened[0]['operationId']!=pending['operationId'])
 for label,changed in [('narrower',{**broader_scope,'providers':['meta']}),('partial_overlap',{**broader_scope,'providers':['facebook','facebook_messages']})]:
  changed['requestDigest']=hashlib.sha256(label.encode()).hexdigest();rejected=h.sql(statement('fb_erase_begin',changed),False)
  h.record('pending_'+label+'_scope_conflict',rejected.returncode!=0 and 'facebook_erasure_pending_scope_conflict' in rejected.stderr)
 unsupported={**broader_scope,'includePlatformAccountIds':True,'requestDigest':'3'*64}
 h.record('false_to_true_platform_expansion_holds',h.sql(statement('fb_erase_begin',unsupported),False).returncode!=0)
 widened_done=call('fb_erase_finalize',widened[0]['operationId'],broader_scope)
 h.record('widened_scope_exact_current_connection_count',widened_done['localErasureComplete'] and widened_done['counts']['connections']==1)
 # Actual signing admission is committed before any signer; unknown survives native abort and erasure.
 aid2,_=make_asset();j2,_=job(CONNS[2],aid2);claim=str(uuid.uuid4());assert call('claim_media_dispatch',KEY,j2,claim)
 assert call('record_media_read_sign',KEY,j2,claim,{'outcome':'unknown','assetId':aid2})['state']=='unknown'
 call('abort_media_dispatch',KEY,j2,claim)
 unknown_scope=deletion('9002','e'*64);unknown=erase(unknown_scope)
 h.record('unknown_signer_local_erasure_pending_not_quiescent',unknown['state']=='pending' and unknown['localErasureComplete'] and unknown['externalOutcomeUnknown'] and h.query('select count(*) from connections where id='+lit(CONNS[2]))=='0')
 h.sql("update fb_lifecycle_private.operations set expires_at=clock_timestamp()-interval '1 day' where id in(select shared_operation_id from media_operations_private.signing where asset_id="+lit(aid2)+');')
 h.record('unknown_signer_not_drained_by_ttl',call('fb_erase_status',unknown['operationId'],unknown_scope)['state']=='pending' and call('claim_media_cleanup',KEY,aid2,str(uuid.uuid4())) is None)
 h.record('late_signing_does_not_restore_credentials',call('record_media_read_sign',KEY,j2,claim,{'outcome':'issued','assetId':aid2,'expiresAt':int(time.time()*1000)+300000})['state']!='issued' and h.query('select count(*) from connections where id='+lit(CONNS[2]))=='0')
 # Late native success after an early provider fence never recreates a job or receipt payload.
 aid3,_,j3,n3,q3=media_begin(CONNS[3]);late_scope=deletion('9003','a'*64);late=erase(late_scope)
 h.record('dispatched_native_erasure_pending',late['localErasureComplete'] and late['state']=='pending')
 # Erasure removes target authority, so a late receipt is rejected, not adopted.
 # Compare all retained dispatch/shared/quota/usage state before and after retries.
 def late_snapshot():return h.query('select fb_erasure_private.hash(jsonb_build_array(to_jsonb(d),to_jsonb(o),to_jsonb(q),k.usage)::text) from media_operations_private.dispatches d join fb_lifecycle_private.operations o on o.id=d.operation_id join publish_quota_private.operations q on q.operation_id=d.quota_operation join api_keys k on k.id=d.key_id where d.job_id='+lit(j3))
 late_before=late_snapshot();assert re.fullmatch(r'[a-f0-9]{64}',late_before)
 assert h.query('select count(*) from media_operations_private.dispatches d join fb_lifecycle_private.operations o on o.id=d.operation_id join publish_quota_private.operations q on q.operation_id=d.quota_operation join api_keys k on k.id=d.key_id where d.job_id='+lit(j3))=='1'
 late_result=accepted(j3,n3)
 h.record('late_accepted_receipt_no_rich_resurrection',late_result['state']=='conflict' and late_snapshot()==late_before and h.query('select count(*) from publish_jobs where id='+lit(j3))=='0' and h.query("select state='unknown' and receipt_id is null and page_id='' from media_operations_private.dispatches where job_id="+lit(j3))=='t' and h.query('select count(*) from connections where id='+lit(CONNS[3]))=='0')
 h.record('late_receipt_repeats_leave_durable_unknown_no_false_settlement',accepted(j3,n3)==late_result and late_snapshot()==late_before and h.query("select o.state in('dispatched','unknown') from fb_lifecycle_private.operations o join media_operations_private.dispatches d on d.operation_id=o.id where d.job_id="+lit(j3))=='t' and call('fb_erase_status',late['operationId'],late_scope)['externalOutcomeUnknown'])
 h.record('erased_late_accept_accounting_cannot_adopt_receipt',q('accept',q3['operationId'],q3['dispatchToken'],{'provider':'meta','providerPostId':'123_456','status':'queued'}) is None and q('account',q3['operationId']) is None and late_snapshot()==late_before and h.query('select count(*) from publish_quota_private.accounting_entries where operation_id='+lit(q3['operationId']))=='0')
 h.record('erased_unknown_cannot_read_republish_or_cleanup',call('claim_media_dispatch',KEY,j3,str(uuid.uuid4())) is None and call('begin_media_dispatch',KEY,j3,n3) is None and call('claim_media_receipt_read',KEY,j3,str(uuid.uuid4())) is None and call('claim_media_cleanup',KEY,aid3,str(uuid.uuid4())) is None and late_snapshot()==late_before)
 # Actual separate-session begin-vs-fence race; either order must prevent any later dispatch.
 aid4,_=make_asset();j4,_=job(CONNS[4],aid4);n4=str(uuid.uuid4());assert call('claim_media_dispatch',KEY,j4,n4)
 assert call('record_media_read_sign',KEY,j4,n4,{'outcome':'issued','assetId':aid4,'expiresAt':int(time.time()*1000)+300000})['state']=='issued'
 race_scope=deletion('9004','b'*64)
 with ThreadPoolExecutor(max_workers=2) as pool:
  begin_future=pool.submit(lambda:call('begin_media_dispatch',KEY,j4,n4));fence_future=pool.submit(lambda:call('fb_erase_begin',race_scope));began=begin_future.result();fence=fence_future.result()
 raced=call('fb_erase_finalize',fence['operationId'],race_scope)
 h.record('native_begin_erase_race_fenced_no_late_send',call('begin_media_dispatch',KEY,j4,n4) is None and h.query('select count(*) from connections where id='+lit(CONNS[4]))=='0' and (began is None or raced['externalOutcomeUnknown']))
 # Current scope binding, not an operation UUID or a different app, authorizes erase.
 wrong_app={**deletion('9005','c'*64),'appId':'99999'}
 h.record('foreign_app_cannot_erase_enrolled_connection',h.sql(statement('fb_erase_begin',wrong_app),False).returncode!=0 and h.query('select count(*) from connections where id='+lit(CONNS[5]))=='1')
 # An existing exact regrant acquisition is fenced before late rich provider evidence.
 state=hashlib.sha256(uuid.uuid4().bytes).hexdigest();browser='b'*64
 payload={'apiKeyFingerprint':FP,'apiKeyRecordId':KEY,'ownerUserId':OWNER,'authorizationUrl':'https://www.facebook.com/dialog/oauth','provider':'meta','nonce':uuid.uuid4().hex,'issuedAt':datetime.now(timezone.utc).isoformat(),'useCase':'publishing','replaceConnectionId':CONNS[6]}
 assert call('fb_oauth_create_transaction',state,payload,'12345',CONNS[6])
 assert call('bind_provider_oauth_transaction',state,OWNER,browser)
 acquired=call('fb_oauth_consume_admit',state,browser,'meta',{'meta':'12345'},'c'*64);assert acquired['status']=='admitted';child=str(uuid.uuid4())
 assert call('fb_oauth_begin_child',acquired['operationId'],child,'code_exchange','d'*64,1)['allowed']
 late_unbound=new_oauth() # No subject/connection known at the provider-erasure cutoff.
 oauth_erased=erase(deletion('9006','f'*64));assert oauth_erased['state']=='pending'
 rich={'kind':'code_exchange','ordinal':1,'requestDigest':'d'*64,'responseDigest':'e'*64,'tokenDigest':'f'*64,'expiresAt':datetime.fromtimestamp(time.time()+3600,timezone.utc).isoformat(),'refreshedAt':int(time.time()*1000)}
 late_oauth=call('fb_oauth_record_child',acquired['operationId'],child,'received',rich)
 h.record('late_oauth_evidence_cannot_recreate_erased_tokens',late_oauth['status'] in ['blocked','unknown'] and h.query('select evidence is null from fb_lifecycle_private.oauth_children where child_id='+lit(child))=='t' and h.query('select count(*) from connections where id='+lit(CONNS[6]))=='0')
 late_identity=identify_oauth(late_unbound,'9006')
 h.record('late_preidentity_after_finalize_scrubs_all_rich_authority_fields',late_identity['status']=='blocked' and h.query("select subject_id is null and source_semantic is null and source_hash is null and key_hash='' from fb_lifecycle_private.oauth_operations where id="+lit(late_unbound))=='t' and h.query("select count(*) from fb_lifecycle_private.oauth_children where operation_id="+lit(late_unbound)+" and (evidence is not null or request_digest is distinct from fb_erasure_private.hash('erased:'||child_id::text))")=='0' and h.query('select count(*) from fb_erasure_private.late_operations where operation_id='+lit(late_unbound))=='1' and h.query('select count(*) from connections where id='+lit(CONNS[6]))=='0')
 # Disconnect subject mapping holds fresh same-subject OAuth while original dispatch is unresolved.
 _,_,disconnect_job,disconnect_nonce,_=media_begin(CONNS[9]);dscope=disconnect(CONNS[9]);dresult=erase(dscope)
 h.record('disconnect_unknown_native_pin_preserved',dresult['state']=='pending' and h.query('select count(*) from publish_jobs where id='+lit(disconnect_job))=='1')

 fresh=new_oauth();blocked=identify_oauth(fresh,'9009')
 h.record('disconnect_digest_blocks_new_same_subject_lineage',blocked['status']=='blocked' and h.query('select count(*) from fb_lifecycle_private.oauth_children where operation_id='+lit(fresh)+' and evidence is not null')=='0')
 upgraded=erase(deletion('9009','9'*64))
 h.record('pending_disconnect_provider_upgrade_purges_history_preserves_unknown_pin',upgraded['localErasureComplete'] and upgraded['state']=='pending' and upgraded['externalOutcomeUnknown'] and upgraded['counts']['connections']==0 and h.query('select count(*) from publish_jobs where id='+lit(disconnect_job))=='0' and call('fb_erase_status',dresult['operationId'],dscope)['state']=='pending')
 unrelated_op=new_oauth();h.record('disconnect_unrelated_subject_unaffected',identify_oauth(unrelated_op,'999001')['status']=='attached')
 # A pre-existing NEW OAuth transaction is not canceled merely by a settled disconnect cutoff.
 before_disconnect=new_oauth();settled=erase(disconnect(CONNS[10]));assert settled['state']=='completed'
 h.record('settled_disconnect_allows_explicit_fresh_identity_without_precutoff_cancel',identify_oauth(before_disconnect,'9010')['status']=='attached')
 # Multiple obligations for the same verified subject retain distinct immutable fence rows.
 later=erase(deletion('9010','0'*64))
 h.record('subject_fence_obligations_not_overwritten',h.query("select count(distinct erasure_id) from fb_erasure_private.subject_fences where app_id='12345' and provider='meta' and subject_digest=fb_erasure_private.hash('12345:meta:9010')")=='2')
 # Current source changes while erase waits for owner locks: reject before fencing/purge.
 mutation_input={'id':CONNS[7],'expected':{'userAccessToken':'synthetic-user'},'patch':{'userAccessToken':'changed-before-erase'},'scope':{'apiKeyId':FP,'provider':'meta'}}
 with ThreadPoolExecutor(max_workers=2) as pool:
  mutation=pool.submit(lambda:h.sql("begin;set local application_name='erase_scope_change';select owner_id from fb_lifecycle_private.owners where owner_id="+lit(OWNER)+" for update;select pg_sleep(1);select public.fb_lifecycle_compare_credentials("+lit(js(mutation_input))+"::jsonb);commit;"))
  deadline=time.time()+5
  while h.query("select exists(select 1 from pg_stat_activity where application_name='erase_scope_change' and wait_event='PgSleep')")!='t':
   if time.time()>deadline:raise AssertionError('erase_scope_wait_not_observed')
   time.sleep(.01)
  waiting=pool.submit(lambda:h.sql(statement('fb_erase_begin',disconnect(CONNS[7])),False));mutation.result();denied=waiting.result()
 h.record('source_change_during_scope_lock_rejected_no_purge',denied.returncode!=0 and 'facebook_erasure_scope_changed' in denied.stderr and h.query('select status from connections where id='+lit(CONNS[7]))=='active')
 # Real queued first-comment command has authored replicas beyond publish_jobs.
 def fc(name,*args):return json.loads(h.query(statement(name,*args).replace('public.'+name,'first_comment_authority.'+name)))
 parent={'accountId':CONNS[8],'connectionId':CONNS[8],'platform':'facebook','pageId':'123','text':'Sensitive queued parent','mediaUrls':[],'scheduledAt':None,'firstComment':{'text':'Sensitive queued comment','commentsConnectionId':CONNS[15]}}
 seen=fc('request_inspect',OWNER,KEY,FP,'erase-queued-comment',parent);assert seen
 policy=json.loads(h.query('select publish_quota_private.policy_for_locked_key('+lit(KEY)+');'))
 command=fc('request_admit',OWNER,KEY,FP,'erase-queued-comment',parent,seen['snapshotHash'],policy);assert command['status']=='admitted';command_job=command['receipt']['jobId']
 # Service callers cannot mint transaction tickets or turn a forged GUC into immutable DELETE authority.
 for table in ['intents','publication_origins']:
  forged=h.sql("begin;set role service_role;set local app.facebook_erasure_authorized='true';set local app.facebook_erasure_job="+lit(command_job)+";delete from first_comment_authority."+table+" where job_id="+lit(command_job)+";commit;",False)
  h.record('service_forged_guc_delete_'+table+'_denied',forged.returncode!=0 and h.query('select count(*) from fb_erasure_private.delete_tickets')=='0')
  h.record('immutable_'+table+'_truncate_denied',h.sql('truncate first_comment_authority.'+table+';',False).returncode!=0)
 h.record('immutable_intent_direct_update_delete_denied',h.sql('update first_comment_authority.intents set comment_text=comment_text where job_id='+lit(command_job)+';',False).returncode!=0 and h.sql('delete from first_comment_authority.intents where job_id='+lit(command_job)+';',False).returncode!=0)
 h.record('service_cannot_mint_erasure_ticket',h.sql("set role service_role;insert into fb_erasure_private.delete_tickets values(txid_current(),pg_backend_pid(),'fc_intents',"+lit(command_job)+");",False).returncode!=0)
 # Fail AFTER the real intent-delete ticket has been consumed; the entire purge and tickets roll back.
 queued_scope=deletion('9008','8'*64);queued_erase=call('fb_erase_begin',queued_scope)
 h.sql("create function public.fail_fc_erase_fixture()returns trigger language plpgsql as $$begin raise exception 'synthetic_fc_purge_failure';end$$;create trigger fail_fc_erase_fixture before delete on public.connections for each row execute function public.fail_fc_erase_fixture();")
 rolled=h.sql(statement('fb_erase_finalize',queued_erase['operationId'],queued_scope),False)
 h.record('consumed_immutable_ticket_purge_rollback_atomic',rolled.returncode!=0 and h.query('select count(*) from first_comment_authority.intents where job_id='+lit(command_job))=='1' and h.query('select count(*) from fb_erasure_private.delete_tickets')=='0' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
 h.sql('drop trigger fail_fc_erase_fixture on public.connections;drop function public.fail_fc_erase_fixture();')
 removed=call('fb_erase_finalize',queued_erase['operationId'],queued_scope)
 h.record('immutable_delete_success_zero_private_tickets',h.query('select count(*) from fb_erasure_private.delete_tickets')=='0' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
 h.record('queued_comment_authored_replicas_erased_without_sibling_purge',removed['localErasureComplete'] and h.query('select count(*) from first_comment_authority.requests where job_id='+lit(command_job))=='0' and h.query('select count(*) from first_comment_authority.intents where job_id='+lit(command_job))=='0' and h.query('select count(*) from publish_jobs where id='+lit(command_job))=='0' and h.query('select count(*) from connections where id='+lit(CONNS[15]))=='1')
 # Text first-comment tombstone is checked before taking a new snapshot or allocating a job.
 count_before=h.query('select count(*) from publish_jobs')
 for changed in [parent,{**parent,'text':'Different erased first-comment command'}]:
  h.record('text_first_comment_tombstone_'+('changed' if changed!=parent else 'same'),fc('request_lookup',OWNER,KEY,FP,'erase-queued-comment',changed)['status']=='conflict' and fc('request_admit',OWNER,KEY,FP,'erase-queued-comment',changed,seen['snapshotHash'],policy)['status']=='conflict' and h.query('select count(*) from publish_jobs')==count_before)
 # Mixed common command retains the legitimate survivor but never recreates its erased target.
 mixed_targets=[{'index':i,'request':{'accountId':cid,'connectionId':cid,'provider':'meta','platform':'facebook','pageId':'123','text':'Mixed target proof','mediaUrls':[]}} for i,cid in enumerate([CONNS[14],CONNS[13]])]
 mixed_body={'text':'Mixed target proof','targets':[CONNS[14],CONNS[13]]};mixed=q('command_admit',actor,'erase-mixed',mixed_body,mixed_targets);assert mixed['status']=='admitted'
 erased_job=mixed['targets'][0]['jobId'];survivor_job=mixed['targets'][1]['jobId'];erase(deletion('9014','4'*64));count_before=h.query('select count(*) from publish_jobs')
 replay=q('command_admit',actor,'erase-mixed',mixed_body,mixed_targets)
 h.record('mixed_command_same_body_preserves_only_survivor',replay['status']=='existing' and len(replay['targets'])==1 and replay['targets'][0]['jobId']==survivor_job and h.query('select count(*) from publish_jobs where id='+lit(erased_job))=='0' and h.query('select count(*) from publish_jobs')==count_before)
 altered={**mixed_body,'text':'Changed mixed body'}
 h.record('mixed_command_changed_body_conflict_no_new_job',q('command_admit',actor,'erase-mixed',altered,mixed_targets)['status']=='conflict' and h.query('select count(*) from publish_jobs')==count_before)
 # Owned-image wrapper must honor the same FC identity tombstone, with no replacement asset/job pin.
 owned_asset,_=make_asset();owned_parent={**parent,'accountId':CONNS[5],'connectionId':CONNS[5],'provider':'meta','mediaAssetIds':[owned_asset]}
 owned_seen=fc('request_inspect',OWNER,KEY,FP,'erase-owned-comment',owned_parent);assert owned_seen and 'snapshotHash' in owned_seen
 owned=fc('request_admit',OWNER,KEY,FP,'erase-owned-comment',owned_parent,owned_seen['snapshotHash'],policy);assert owned['status']=='admitted'
 erase(deletion('9005','5'*64));count_before=h.query('select count(*) from publish_jobs');pins_before=h.query('select count(*) from media_asset_job_refs where asset_id='+lit(owned_asset))
 for changed in [owned_parent,{**owned_parent,'text':'Changed erased owned command'}]:
  h.record('owned_first_comment_tombstone_'+('changed' if changed!=owned_parent else 'same'),fc('request_lookup',OWNER,KEY,FP,'erase-owned-comment',changed)['status']=='conflict' and fc('request_admit',OWNER,KEY,FP,'erase-owned-comment',changed,owned_seen['snapshotHash'],policy)['status']=='conflict' and h.query('select count(*) from publish_jobs')==count_before and h.query('select count(*) from media_asset_job_refs where asset_id='+lit(owned_asset))==pins_before)
 # Existing private enrollment proof contains Page/scope/source evidence and must be removed too.
 h.sql("insert into fb_lifecycle_private.oauth_enrollment_proofs(id,connection_id,owner_id,key_id,app_id,subject_id,consent_id,page_ids,scopes,lane,expected_lineage_generation,validated_at,expires_at,source_hash,source_version) select gen_random_uuid(),c.id,a.owner_id,a.key_id,l.app_id,l.subject_id,a.consent_id,a.page_ids,a.scopes,a.lane,l.credential_generation,clock_timestamp(),clock_timestamp()+interval '1 minute',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),c.updated_at from connections c join fb_lifecycle_private.connection_authority a on a.connection_id=c.id join fb_lifecycle_private.grant_lineages l on l.id=a.lineage_id where c.id="+lit(CONNS[13])+";")
 assert h.query('select count(*) from fb_lifecycle_private.oauth_enrollment_proofs where connection_id='+lit(CONNS[13]))=='1'
 proof_erased=erase(deletion('9013','3'*64))
 h.record('enrollment_proof_rich_source_evidence_erased',proof_erased['localErasureComplete'] and h.query('select count(*) from fb_lifecycle_private.oauth_enrollment_proofs where connection_id='+lit(CONNS[13]))=='0')
 # Actual independent admitted parents: disconnect never invents pre-send cancellation.
 status_cases=[];confirmed_job=None
 for label,pub_index,comments_index in [('accepted',17,20),('confirmed',18,21),('unknown',19,22)]:
  request={'accountId':CONNS[pub_index],'connectionId':CONNS[pub_index],'provider':'meta','platform':'facebook','pageId':'123','text':'Truthful '+label+' parent','mediaUrls':[],'scheduledAt':None,'firstComment':{'text':'Explicit comment','commentsConnectionId':CONNS[comments_index]}}
  if label=='accepted':request['mediaAssetIds']=[make_asset()[0]]
  seen_parent=fc('request_inspect',OWNER,KEY,FP,'truthful-'+label,request);assert seen_parent and 'snapshotHash' in seen_parent
  parent_record=fc('request_admit',OWNER,KEY,FP,'truthful-'+label,request,seen_parent['snapshotHash'],policy)['receipt'];parent_job=parent_record['jobId'];nonce=str(uuid.uuid4())
  if label=='accepted':
   assert call('claim_media_dispatch',KEY,parent_job,nonce)
   assert call('record_media_read_sign',KEY,parent_job,nonce,{'outcome':'issued','assetId':request['mediaAssetIds'][0],'expiresAt':int(time.time()*1000)+300000})['state']=='issued'
   observed=call('inspect_owned_image_comment',KEY,parent_job);assert observed
   assert call('begin_owned_image_comment',KEY,parent_job,nonce,observed['snapshotHash'],int(time.time()*1000)+120000)
   assert accepted(parent_job,nonce)['state']=='accepted'
  else:
   observed=fc('inspect_publication',OWNER,KEY,parent_record['intentId']);assert observed
   assert fc('admit_publication',OWNER,KEY,parent_record['intentId'],nonce,observed['snapshotHash'])
   if label=='confirmed':
    confirmed=fc('confirm_publication',OWNER,KEY,parent_job,nonce,'123_888');assert confirmed['publishOutcome']=='confirmed'
    assert h.query('select count(*) from first_comment_authority.publication_origins where job_id='+lit(parent_job))=='1'
    comment_seen=fc('inspect_claim',OWNER,KEY,parent_record['intentId']);assert comment_seen
    comment_nonce=str(uuid.uuid4());assert fc('claim',OWNER,KEY,parent_record['intentId'],comment_nonce,comment_seen['snapshotHash'])
    assert fc('begin_dispatch',OWNER,KEY,parent_record['intentId'],comment_nonce)
    assert fc('finish',OWNER,KEY,parent_record['intentId'],comment_nonce,'f'*64)
    assert h.query('select state from first_comment_authority.attempts where job_id='+lit(parent_job))=='confirmed'
    h.record('real_confirmed_origin_immutable_update_delete_truncate',h.sql('update first_comment_authority.publication_origins set post_id=post_id where job_id='+lit(parent_job)+';',False).returncode!=0 and h.sql('delete from first_comment_authority.publication_origins where job_id='+lit(parent_job)+';',False).returncode!=0 and h.sql('truncate first_comment_authority.publication_origins;',False).returncode!=0)
  before_state=fc('request_status',OWNER,KEY,FP,parent_job);assert before_state['parentState']==label
  disconnected=erase(disconnect(CONNS[pub_index]));after_state=fc('request_status',OWNER,KEY,FP,parent_job)
  h.record('disconnect_'+label+'_parent_truth_not_canceled',disconnected['localErasureComplete'] and after_state['parentState']==label and after_state['canceled'] is False and h.query('select canceled_at is null from first_comment_authority.requests where job_id='+lit(parent_job))=='t')
  status_cases.append({'jobId':parent_job,'outcome':label})
  if label=='confirmed':confirmed_job=parent_job
 projection_env={**h.ENV,'EARLY_ERASURE_PSQL':json.dumps([str(x) for x in h.PSQL]),'EARLY_ERASURE_STATUS_CASES':js({'actor':{'ownerId':OWNER,'keyId':KEY,'keyFingerprint':FP},'jobs':status_cases})}
 projection=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_early_erasure_bridge.ts')],cwd=ROOT,env=projection_env,text=True,capture_output=True,timeout=60)
 if projection.returncode:
  marker=re.search(r'EARLY_ERASURE_BRIDGE_FAILURE stage=[a-z_]+ category=[a-z_]+',projection.stderr)
  if marker:print(marker.group(),flush=True)
 h.record('actual_typescript_parent_status_projection_after_disconnect',projection.returncode==0)
 assert h.query('select state from first_comment_authority.publication_operations where job_id='+lit(confirmed_job))=='settled'
 later=erase(deletion('9018','7'*64))
 h.record('actual_confirmed_origin_erased_by_exact_ticket',later['localErasureComplete'] and h.query('select count(*) from first_comment_authority.publication_origins where job_id='+lit(confirmed_job))=='0' and h.query('select count(*) from fb_erasure_private.delete_tickets')=='0')
 h.record('provider_erasure_preserves_known_settled_parent_without_rich_receipt',h.query("select p.state='settled' and p.receipt_hash is null and p.grant_hash='' and p.request_hash='' and o.state='settled' from first_comment_authority.publication_operations p join fb_lifecycle_private.operations o on o.id=p.operation_id where p.job_id="+lit(confirmed_job))=='t' and h.query('select count(*) from publish_jobs where id='+lit(confirmed_job))=='0' and h.query('select count(*) from first_comment_authority.intents where job_id='+lit(confirmed_job))=='0')
 h.record('provider_erasure_preserves_terminal_comment_without_receipt',h.query("select a.state='confirmed' and a.receipt_hash is null and a.snapshot_hash='' and a.dispatch_snapshot_hash is null and o.state='settled' from first_comment_authority.attempts a join fb_lifecycle_private.operations o on o.id=a.nonce where a.job_id="+lit(confirmed_job))=='t')
 # An erased terminal acknowledgment refers only to the original durable outcome,
 # never equality of a newly supplied native identifier or new send authority.
 settled_nonce=h.query('select operation_id from first_comment_authority.publication_operations where job_id='+lit(confirmed_job))
 settled_before=h.query('select row_to_json(p)::text from first_comment_authority.publication_operations p where job_id='+lit(confirmed_job))
 for supplied in ['123_888',None,'999_999']:
  terminal=fc('confirm_publication',OWNER,KEY,confirmed_job,settled_nonce,supplied)
  h.record('erased_terminal_ack_'+('null' if supplied is None else 'original' if supplied=='123_888' else 'different_receipt_not_compared'),terminal=={'status':'already_settled','publishOutcome':'confirmed','retryAllowed':False} and h.query('select row_to_json(p)::text from first_comment_authority.publication_operations p where job_id='+lit(confirmed_job))==settled_before and h.query('select count(*) from publish_jobs where id='+lit(confirmed_job))=='0' and h.query('select count(*) from first_comment_authority.publication_origins where job_id='+lit(confirmed_job))=='0')
 h.record('transport_wrapper_erased_terminal_null_ack_no_restore',call('fb_comment_confirm_publication',OWNER,KEY,confirmed_job,settled_nonce,None)=={'status':'already_settled','publishOutcome':'confirmed','retryAllowed':False} and h.query('select row_to_json(p)::text from first_comment_authority.publication_operations p where job_id='+lit(confirmed_job))==settled_before and h.query('select count(*) from publish_jobs where id='+lit(confirmed_job))=='0' and h.query('select count(*) from first_comment_authority.publication_origins where job_id='+lit(confirmed_job))=='0')
 for label,owner,key,opid in [('owner',str(uuid.uuid4()),KEY,settled_nonce),('key',OWNER,'foreign-key',settled_nonce),('nonce',OWNER,KEY,str(uuid.uuid4()))]:
  denied=fc('confirm_publication',owner,key,confirmed_job,opid,'123_888')
  h.record('erased_terminal_wrong_'+label+'_unavailable',denied=={'status':'unavailable','publishOutcome':'unconfirmed','retryAllowed':False} and h.query('select row_to_json(p)::text from first_comment_authority.publication_operations p where job_id='+lit(confirmed_job))==settled_before)
 expired_ack=h.query('begin;update fb_erasure_private.erasures set evidence_until=clock_timestamp()-interval \'1 second\' where id='+lit(later['operationId'])+';select first_comment_authority.confirm_publication('+','.join([lit(OWNER)+'::uuid',lit(KEY),lit(confirmed_job),lit(settled_nonce)+'::uuid',"null"])+');rollback;').splitlines()[-1]
 h.record('erased_terminal_expired_no_confirmed_claim',json.loads(expired_ack)=={'status':'unavailable','publishOutcome':'unconfirmed','retryAllowed':False})
 unknown_parent=next(item['jobId'] for item in status_cases if item['outcome']=='unknown')
 unknown_nonce=h.query('select operation_id from first_comment_authority.publication_operations where job_id='+lit(unknown_parent))
 erased_unknown=erase(deletion('9019','6'*64));assert erased_unknown['externalOutcomeUnknown']
 h.record('erased_unknown_not_promoted_by_terminal_wrapper',h.sql('set role service_role;select first_comment_authority.confirm_publication('+','.join([lit(OWNER)+'::uuid',lit(KEY),lit(unknown_parent),lit(unknown_nonce)+'::uuid',lit('123_777')])+');',False).returncode!=0 and h.query('select state from first_comment_authority.publication_operations where job_id='+lit(unknown_parent))=='unknown' and h.query('select count(*) from publish_jobs where id='+lit(unknown_parent))=='0')
 # No current rows can hide a preidentity operation that reveals the erased subject later.
 preidentity=new_oauth();empty_scope=deletion('998877','a'*64);empty_erased=erase(empty_scope);assert empty_erased['counts']['connections']==0
 h.record('zero_current_scope_late_preidentity_blocks',identify_oauth(preidentity,'998877')['status']=='blocked' and call('fb_erase_status',empty_erased['operationId'],empty_scope)['externalOutcomeUnknown'])
 postcutoff=new_oauth();h.record('late_unknown_pins_fresh_postcutoff_same_subject',identify_oauth(postcutoff,'998877')['status']=='blocked' and h.query('select count(*) from fb_erasure_private.late_operations where erasure_id='+lit(empty_erased['operationId']))=='2')
 other_identity=new_oauth();h.record('zero_scope_unknown_other_subject_unaffected',identify_oauth(other_identity,'998878')['status']=='attached')
 # Actual accepted receipt survives a failed projection, erasure, and accounting-only repair.
 accounting_actor={'keyId':ACCOUNT_KEY,'keyFingerprint':ACCOUNT_FP,'ownerId':OWNER}
 def accounting_dispatch(label):
  request={'accountId':CONNS[16],'connectionId':CONNS[16],'provider':'meta','platform':'facebook','pageId':'123','text':'Synthetic accounting '+label,'mediaUrls':[]}
  command=q('command_admit',accounting_actor,'account-'+label,request,[{'index':0,'request':request}]);assert command['status']=='admitted';j=command['targets'][0]['jobId']
  scope={**accounting_actor,'jobId':j,'platform':'facebook','kind':'initial','commandKey':None};observed=q('inspect',scope,request);limits=json.loads(h.query('select publish_quota_private.policy_for_locked_key('+lit(ACCOUNT_KEY)+');'))
  reservation=q('reserve',scope,request,observed['snapshotHash'],limits);assert reservation['status']=='reserved';observed=q('inspect_operation',reservation['operationId'],reservation['admissionToken'])
  return q('begin',reservation['operationId'],reservation['admissionToken'],observed['snapshotHash'],limits)
 account_current=accounting_dispatch('current');account_old=accounting_dispatch('old-period');account_hold=accounting_dispatch('identity-hold');account_unknown=accounting_dispatch('unknown')
 # Disposable time-shift of captured bucket ONLY; no runtime admission backdating capability.
 h.sql("update publish_quota_private.operations set period_start=period_start-interval '1 month' where operation_id="+lit(account_old['operationId'])+';')
 h.sql("create function public.fail_erased_account_projection()returns trigger language plpgsql as $$begin if new.id='erase-accounting' then raise exception 'synthetic_account_projection_failure';end if;return new;end$$;create trigger zz_fail_erased_account_projection after update of usage on api_keys for each row execute function public.fail_erased_account_projection();")
 for dispatch in [account_current,account_old,account_hold]:
  receipt=q('accept',dispatch['operationId'],dispatch['dispatchToken'],{'provider':'meta','providerPostId':'123_777','status':'published'})
  assert receipt['status']=='pending' and receipt['receipt']['state']=='accepted'
 q('unknown',account_unknown['operationId'],account_unknown['dispatchToken'])
 h.sql('drop trigger zz_fail_erased_account_projection on api_keys;drop function public.fail_erased_account_projection();')
 account_erased=erase(deletion('9016','6'*64));assert account_erased['localErasureComplete']
 h.record('accepted_before_erase_creates_only_authoritative_obligations',h.query('select count(*) from fb_erasure_private.accounting_obligations where key_id='+lit(ACCOUNT_KEY))=='3' and h.query('select count(*) from publish_quota_private.accounting_entries where key_id='+lit(ACCOUNT_KEY))=='0' and h.query('select count(*) from publish_jobs where api_key_id='+lit(ACCOUNT_KEY))=='0')
 # Explicit disposable usage projection setup via exact private old/new ticket, never a service bypass.
 period=h.query('select publish_quota_private.iso(publish_quota_private.month_start(clock_timestamp()));');usage={'periodStart':period,'publishAttempts':37,'platformTypes':['twitter'],'trialPublishAttempts':9}
 h.sql('begin;insert into publish_quota_private.usage_tickets(transaction_id,backend_pid,key_id,old_usage,new_usage)select txid_current(),pg_backend_pid(),id,usage,'+lit(js(usage))+'::jsonb from api_keys where id='+lit(ACCOUNT_KEY)+' for update;update api_keys set usage='+lit(js(usage))+'::jsonb where id='+lit(ACCOUNT_KEY)+';commit;')
 h.record('erased_old_period_does_not_reset_newer_usage_or_trial',q('account',account_old['operationId'])['status']=='accounted' and json.loads(h.query('select usage from api_keys where id='+lit(ACCOUNT_KEY)))['publishAttempts']==37 and json.loads(h.query('select usage from api_keys where id='+lit(ACCOUNT_KEY)))['trialPublishAttempts']==9)
 # First settlement races in independent sessions; discard one returned receipt and retry.
 with ThreadPoolExecutor(max_workers=2) as pool:accounted=list(pool.map(lambda _:q('account',account_current['operationId']),range(2)))
 accounted[0]=q('account',account_current['operationId'])
 projected=json.loads(h.query('select usage from api_keys where id='+lit(ACCOUNT_KEY)))
 h.record('erased_account_lost_repeated_concurrent_exactly_once',all(x['status']=='accounted' for x in accounted) and projected['publishAttempts']==38 and projected['trialPublishAttempts']==9 and projected['periodStart']==period and projected['platformTypes']==['facebook','twitter'] and h.query('select count(*) from publish_quota_private.accounting_entries where operation_id='+lit(account_current['operationId']))=='1')
 h.record('unknown_erased_cannot_fabricate_accounting',q('account',account_unknown['operationId']) is None and h.query('select count(*) from fb_erasure_private.accounting_obligations where operation_id='+lit(account_unknown['operationId']))=='0' and h.query('select count(*) from publish_quota_private.accounting_entries where operation_id='+lit(account_unknown['operationId']))=='0')
 # Privileged synthetic lifecycle mutations use exact tickets inside rollback transactions.
 # Neither moved nor missing key can apply an old owner's accounting obligation.
 moved_owner='91000000-0000-4000-8000-000000000002';h.sql('insert into auth.users(id)values('+lit(moved_owner)+');insert into fb_lifecycle_private.owners(owner_id)values('+lit(moved_owner)+');')
 for label,mutation in [('moved',"select fb_lifecycle_private.ticket('api_keys',id,'key_billing',to_jsonb(k),to_jsonb(k)||jsonb_build_object('user_id',"+lit(moved_owner)+"::uuid)) from api_keys k where id="+lit(ACCOUNT_KEY)+";update api_keys set user_id="+lit(moved_owner)+" where id="+lit(ACCOUNT_KEY)+";"),('deleted',"select fb_lifecycle_private.ticket('api_keys',id,'key_revoke',to_jsonb(k),'{}'::jsonb) from api_keys k where id="+lit(ACCOUNT_KEY)+";delete from api_keys where id="+lit(ACCOUNT_KEY)+";")]:
  guarded="begin;select owner_id from fb_lifecycle_private.owners where owner_id in("+lit(OWNER)+','+lit(moved_owner)+") order by owner_id for update;"+mutation+"do $$begin if public.publish_quota_account("+lit(account_hold['operationId'])+") is not null then raise exception 'unexpected_erased_account';end if;if exists(select 1 from fb_lifecycle_private.write_tickets where tx=txid_current() and pid=pg_backend_pid()) then raise exception 'unconsumed_fixture_ticket';end if;end$$;rollback;"
  h.record('erased_account_'+label+'_key_holds',h.sql(guarded,False).returncode==0 and h.query('select count(*) from publish_quota_private.accounting_entries where operation_id='+lit(account_hold['operationId']))=='0')
 h.record('erased_account_current_identity_restored_only_accounting',q('account',account_hold['operationId'])['status']=='accounted' and h.query('select count(*) from publish_jobs where api_key_id='+lit(ACCOUNT_KEY))=='0' and h.query('select count(*) from publish_quota_private.usage_tickets')=='0')
 # Explicit disposable passage beyond policy evidence deadline never implies completion or releases pins.
 for label,operation,scope in [('completed',broader[0]['operationId'],escalation),('unknown',unknown['operationId'],unknown_scope)]:
  pin_snapshot=h.query('select coalesce(jsonb_agg(to_jsonb(o) order by id),$$[]$$::jsonb) from fb_lifecycle_private.operations o where id in(select unnest(operation_ids) from fb_erasure_private.erasures where id='+lit(operation)+')')
  h.sql("update fb_erasure_private.erasures set evidence_until=clock_timestamp()-interval '1 second' where id="+lit(operation)+';')
  before_jobs=h.query('select count(*) from publish_jobs');before_connections=h.query('select count(*) from connections')
  for result in [call('fb_erase_status',operation,scope),call('fb_erase_begin',scope),call('fb_erase_finalize',operation,scope),call('fb_erase_finalize',operation,scope)]:
   assert result['state']=='pending' and result['policyStatus']=='requires_resolution' and result['localErasureComplete']
  h.record('expired_'+label+'_status_retry_no_purge_or_pin_release',h.query('select count(*) from publish_jobs')==before_jobs and h.query('select count(*) from connections')==before_connections and pin_snapshot==h.query('select coalesce(jsonb_agg(to_jsonb(o) order by id),$$[]$$::jsonb) from fb_lifecycle_private.operations o where id in(select unnest(operation_ids) from fb_erasure_private.erasures where id='+lit(operation)+')'))
  broader_expired={**scope,'providers':['facebook','facebook_comments','meta'],'requestDigest':'f'*64}
  h.record('expired_'+label+'_broader_scope_no_deadline_reset',h.sql(statement('fb_erase_begin',broader_expired),False).returncode!=0 and h.query('select evidence_until<clock_timestamp() from fb_erasure_private.erasures where id='+lit(operation))=='t')
 # Cached authorization is checked again after waiting for actual owner/key revocation.
 cached_scope=disconnect(CONNS[12]);cached=call('fb_erase_begin',cached_scope)
 with ThreadPoolExecutor(max_workers=3) as pool:
  revoking=pool.submit(lambda:h.sql("begin;set local application_name='erase_revoke_wait';select owner_id from fb_lifecycle_private.owners where owner_id="+lit(OWNER)+" for update;select pg_sleep(1);select public.fb_lifecycle_revoke_key("+lit(KEY)+','+lit(OWNER)+");commit;"))
  deadline=time.time()+5
  while h.query("select exists(select 1 from pg_stat_activity where application_name='erase_revoke_wait' and wait_event='PgSleep')")!='t':
   if time.time()>deadline:raise AssertionError('erase_revoke_wait_not_observed')
   time.sleep(.01)
  cached_begin=pool.submit(lambda:h.sql(statement('fb_erase_begin',cached_scope),False))
  cached_finish=pool.submit(lambda:h.sql(statement('fb_erase_finalize',cached['operationId'],cached_scope),False))
  revoking.result();rb=cached_begin.result();rf=cached_finish.result()
 h.record('cached_begin_finalize_reauthorize_after_revoke',rb.returncode!=0 and rf.returncode!=0 and h.query('select count(*) from connections where id='+lit(CONNS[12]))=='1' and h.query('select local_complete from fb_erasure_private.erasures where id='+lit(cached['operationId']))=='f')
 h.record('cached_status_rejects_revoked_key',h.sql(statement('fb_erase_status',cached['operationId'],cached_scope),False).returncode!=0)
 for role in ['anon','authenticated']:
  h.record(role+'_erase_denied',h.sql('set role '+role+';select public.fb_erase_begin('+lit(js(disconnect(CONNS[3])))+'::jsonb);',False).returncode!=0)
 h.record('zero_erasure_tickets',h.query('select count(*) from fb_erasure_private.delete_tickets')=='0')
 h.record('zero_lifecycle_tickets',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
 env={**h.ENV,'EARLY_ERASURE_PSQL':json.dumps([str(x) for x in h.PSQL])}
 result=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_early_erasure_bridge.ts')],cwd=ROOT,env=env,text=True,capture_output=True,timeout=120)
 if result.returncode:
  marker=re.search(r'EARLY_ERASURE_BRIDGE_FAILURE stage=[a-z_]+ category=[a-z_]+',result.stderr)
  if marker:print(marker.group(),flush=True)
 h.record('actual_mounted_early_erasure_current_transport_bridge',result.returncode==0)
h.run_suite(exercise)
