#!/usr/bin/env python3
"""SF01 composed disposable PG proof. No live storage/provider calls or enrollment."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
import json,uuid,time,hashlib,subprocess,re
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='91000000-0000-4000-8000-000000000001';KEY='media-fixture';FP=hashlib.sha256(KEY.encode()).hexdigest()
CONNS=[f'92000000-0000-4000-8000-{n:012d}' for n in range(1,17)]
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
def exercise():
 h.record('fresh_private_socket_database',h.query("select current_database()='postgres' and current_user='postgres' and session_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
 h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
 migrations=['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql','20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261023120822_musa_managed_workspaces.sql','20261101121556_linkedin_review_oauth_transaction.sql']
 for f in migrations:h.sql((ROOT/'supabase/migrations'/f).read_text())
 h.sql('insert into auth.users(id) values('+lit(OWNER)+');')
 billing={'plan':'pro','source':'stripe','status':'active','updatedAt':datetime.now(timezone.utc).isoformat()}
 h.sql('insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing)values('+','.join(map(lit,[KEY,OWNER,'Synthetic','synthetic-hash','sf_',FP,js(billing)]))+');')
 expiry=datetime.fromtimestamp(time.time()+86400,timezone.utc).isoformat()
 for i,c in enumerate(CONNS):
  creds={'userId':str(9000+i),'userAccessToken':'synthetic-user','expiresAt':expiry,'scopes':['pages_manage_posts'],'pages':[{'id':'123','name':'Synthetic','accessToken':'synthetic-page'}]}
  if i==15:creds.update(scopes=COMMENT_SCOPES,useCase='comments',grantState='active',refreshedAt=int(time.time()*1000))
  h.sql('insert into connections(id,api_key_id,provider,handle,credentials)values('+','.join(map(lit,[c,FP,'facebook_comments' if i==15 else 'meta','Synthetic-'+str(i),js(creds)]))+');')
 for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-oauth-enrollment.sql','publish-quota.sql','media-assets-durable-preparation.sql','media-assets-dispatch-preparation.sql','media-operations-integration.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
 h.sql('insert into fb_lifecycle_private.owners(owner_id) values('+lit(OWNER)+');insert into fb_lifecycle_private.key_authority(key_id,owner_id)values('+lit(KEY)+','+lit(OWNER)+');')
 # Explicit synthetic publishing-authority setup only. No service enrollment RPC,
 # token inference or historical media backfill; publishing enrollment remains OFF.
 for i,c in enumerate(CONNS):
  lineage=str(uuid.uuid4());consent=str(uuid.uuid4())
  h.sql('insert into fb_lifecycle_private.grant_lineages(id,app_id,subject_id)values('+','.join(map(lit,[lineage,'12345',str(9000+i)]))+');insert into fb_lifecycle_private.connection_authority(connection_id,owner_id,key_id,lineage_id,consent_id,lane,page_ids,scopes)values('+','.join(map(lit,[c,OWNER,KEY,lineage,consent,'comments' if i==15 else 'publishing',js(['123']),js(COMMENT_SCOPES if i==15 else ['pages_manage_posts'])]))+');')
 h.record('no_default_policy_or_false_readiness',not call('media_operations_ready',POLICY['policyVersion'],POLICY['bucket'],300)['ready'] and h.query('select count(*) from media_operations_private.policies')=='0')
 h.sql('insert into media_operations_private.policies values('+lit(POLICY['policyVersion'])+','+lit(POLICY['bucket'])+',0,true,300);')
 h.record('incomplete_shared_coverage_remains_false',not call('media_operations_ready',POLICY['policyVersion'],POLICY['bucket'],300)['ready'])
 for sql in ["set role service_role;select public.reserve_media_asset('{}',52428800,52428800,1)","set role service_role;select public.finish_media_dispatch('x','x',gen_random_uuid(),true)","set role service_role;select public.finish_media_cleanup('x',gen_random_uuid(),gen_random_uuid(),true)","set role service_role;select public.purge_cleaned_media_asset('x',gen_random_uuid())"]:h.record('legacy_mutation_denied_'+str(len(sql)),h.sql(sql,False).returncode!=0)
 upload_unknown,upload_expiry=make_asset(sign=False)
 h.record('verification_requires_upload_sign_receipt',call('claim_media_verification',KEY,upload_unknown,str(uuid.uuid4())) is None)
 assert call('record_media_upload_sign',KEY,upload_unknown,{'outcome':'unknown'})['state']=='unknown';assert call('cancel_media_asset',KEY,upload_unknown)
 elapsed(upload_expiry);quiesce_upload(upload_unknown)
 h.sql('update fb_lifecycle_private.operations set expires_at=clock_timestamp()-interval \'2 days\' where id=(select operation_id from media_operations_private.upload_signing where asset_id='+lit(upload_unknown)+');')
 h.record('unknown_upload_sign_survives_cancel_horizon_and_ttl',call('claim_media_cleanup',KEY,upload_unknown,str(uuid.uuid4())) is None and h.query('select op.state from fb_lifecycle_private.operations op join media_operations_private.upload_signing u on u.operation_id=op.id where u.asset_id='+lit(upload_unknown))=='unknown')
 # Actual existing L2b Comments renewal shares the owner barrier but does not
 # advance its owner epoch. Publishing enrollment/refresh is NOT claimed wired.
 renewal_asset,_=make_asset();before_epoch=h.query('select epoch from fb_lifecycle_private.owners where owner_id='+lit(OWNER))
 cap=call('fb_refresh_capture',CONNS[15],'comments',KEY,FP,OWNER);assert cap
 now_ms=int(time.time()*1000);until=datetime.fromtimestamp((now_ms+86400000)/1000,timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
 output={'userAccessToken':'renewed-synthetic','expiresAt':until,'refreshedAt':now_ms,'scopes':COMMENT_SCOPES,'pages':[{'id':'123','name':'Synthetic','accessToken':'renewed-page'}]};children=[]
 for ordinal,kind in enumerate(['exchange','identity','permissions_page','accounts_page'],1):
  child=str(uuid.uuid4());digest=f'{ordinal:064x}';children.append(child)
  assert call('fb_refresh_begin_child',cap['operationId'],child,kind,digest,ordinal)['allowed'];call('fb_refresh_settle_child',cap['operationId'],child,'received')
  ev={'kind':kind,'ordinal':ordinal,'requestDigest':digest,'responseDigest':'b'*64,'appId':'12345','subjectId':'9015'}
  if kind=='exchange':ev.update(tokenDigest=hashlib.sha256(b'renewed-synthetic').hexdigest(),expiresAt=until,refreshedAt=now_ms)
  if kind=='permissions_page':ev.update(scopes=COMMENT_SCOPES,pageComplete=True)
  if kind=='accounts_page':ev.update(pageIds=['123'],pageComplete=True,pageCredentials=[{'pageId':'123','tokenDigest':hashlib.sha256(b'renewed-page').hexdigest(),'nameDigest':hashlib.sha256(b'Synthetic').hexdigest()}])
  assert call('fb_refresh_record_semantic_child',cap['operationId'],child,kind,digest,ordinal,ev)['status']=='validated_success'
 assert call('fb_refresh_seal_children',cap['operationId'],'{'+','.join(children)+'}')['sealed']
 h.record('actual_same_owner_l2b_renewal_preserves_asset_epoch',call('fb_refresh_finish',cap['operationId'],output,'commit')['status']=='committed' and h.query('select epoch from fb_lifecycle_private.owners where owner_id='+lit(OWNER))==before_epoch and call('get_media_asset',KEY,renewal_asset) is not None)
 previous=json.loads(h.query('select billing from api_keys where id='+lit(KEY)));next_billing={**previous,'updatedAt':datetime.now(timezone.utc).isoformat()}
 assert call('fb_lifecycle_compare_billing',KEY,OWNER,previous,next_billing)['changed']==1
 h.record('billing_epoch_holds_old_asset_without_implicit_readoption',call('get_media_asset',KEY,renewal_asset) is None)
 # Pre-cutover rows cannot be adopted from a matching current key.
 historical=str(uuid.uuid4())
 h.sql("insert into media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until)values("+','.join(map(lit,[historical,KEY,'assets/'+historical+'.jpg','image/jpeg',100,'verified',1,52428800]))+",clock_timestamp());")
 h.record('legacy_asset_without_origin_unavailable',call('get_media_asset',KEY,historical) is None and call('claim_media_cleanup',KEY,historical,str(uuid.uuid4())) is None)
 moving,_=make_asset();movingjob,_=job(CONNS[9],moving);new_owner=str(uuid.uuid4())
 h.sql('insert into auth.users(id)values('+lit(new_owner)+');insert into fb_lifecycle_private.owners(owner_id)values('+lit(new_owner)+');')
 # Explicit fixture administrator ownership transition; not a claim that production
 # move writers are integrated. Same fingerprint must never imply original ownership.
 h.sql('begin;select 1 from fb_lifecycle_private.owners where owner_id in('+lit(OWNER)+','+lit(new_owner)+') order by owner_id for update;select 1 from api_keys where id='+lit(KEY)+' for update;select fb_lifecycle_private.ticket(\'api_keys\',id,\'key_billing\',to_jsonb(k),to_jsonb(k)||jsonb_build_object(\'user_id\','+lit(new_owner)+'::uuid)) from api_keys k where id='+lit(KEY)+' for update;update api_keys set user_id='+lit(new_owner)+' where id='+lit(KEY)+';commit;')
 h.record('owner_move_exact_ticket_consumed',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
 h.record('changed_current_owner_cannot_adopt_original_asset',call('get_media_asset',KEY,moving) is None and call('claim_media_dispatch',KEY,movingjob,str(uuid.uuid4())) is None)
 h.sql('begin;select 1 from fb_lifecycle_private.owners where owner_id in('+lit(OWNER)+','+lit(new_owner)+') order by owner_id for update;select 1 from api_keys where id='+lit(KEY)+' for update;select fb_lifecycle_private.ticket(\'api_keys\',id,\'key_billing\',to_jsonb(k),to_jsonb(k)||jsonb_build_object(\'user_id\','+lit(OWNER)+'::uuid)) from api_keys k where id='+lit(KEY)+' for update;update api_keys set user_id='+lit(OWNER)+' where id='+lit(KEY)+';commit;')
 h.record('owner_restore_exact_ticket_consumed',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
 raceasset,raceexpiry=make_asset();racejob,_=job(CONNS[10],raceasset,pin=False);elapsed(raceexpiry);quiesce_upload(raceasset);raceclaim=str(uuid.uuid4())
 with ThreadPoolExecutor(max_workers=2) as pool:
  cleanup=pool.submit(lambda:call('claim_media_cleanup',KEY,raceasset,raceclaim));pin=pool.submit(lambda:call('pin_media_asset_job',KEY,raceasset,racejob));cleaned,pinned=cleanup.result(),pin.result()
 h.record('actual_cleanup_pin_race_exactly_one_admitted',(cleaned is not None) != pinned)
 holdasset,_=make_asset();holdjob,_=job(CONNS[11],holdasset);hn=str(uuid.uuid4());assert call('claim_media_dispatch',KEY,holdjob,hn);assert call('record_media_read_sign',KEY,holdjob,hn,{'outcome':'issued','assetId':holdasset,'expiresAt':int(time.time()*1000)+300000})['state']=='issued'
 h.record('durable_hold_wins_native_begin_race',hold_wins(lambda:call('begin_media_dispatch',KEY,holdjob,hn)) is None and h.query('select state from media_operations_private.dispatches where job_id='+lit(holdjob))=='admitted')
 deleteasset,deleteexpiry=make_asset();elapsed(deleteexpiry);quiesce_upload(deleteasset);dn=str(uuid.uuid4());assert call('claim_media_cleanup',KEY,deleteasset,dn)
 h.record('durable_hold_wins_delete_begin_race',hold_wins(lambda:call('begin_media_cleanup',KEY,deleteasset,dn)) is None and h.query('select state from media_operations_private.cleanups where asset_id='+lit(deleteasset))=='acquired')
 # Canonical enrollment facts must match actual credentials before any signer admission.
 original=json.loads(h.query('select credentials from connections where id='+lit(CONNS[6])))
 for label,patch in [('duplicate_pages',{'pages':original['pages']*2}),('wrong_scope',{'scopes':['pages_read_engagement']}),('missing_expiry',{'expiresAt':None})]:
  current=json.loads(h.query('select credentials from connections where id='+lit(CONNS[6])))
  assert call('fb_lifecycle_compare_credentials',{'id':CONNS[6],'scope':{'apiKeyId':FP,'provider':'meta'},'expected':current,'patch':patch})['changed']==1
  badasset,_=make_asset();badjob,_=job(CONNS[6],badasset)
  h.record(label+'_no_sign_admission',call('claim_media_dispatch',KEY,badjob,str(uuid.uuid4())) is None and h.query('select count(*) from media_operations_private.dispatches where job_id='+lit(badjob))=='0')
  current=json.loads(h.query('select credentials from connections where id='+lit(CONNS[6])))
  assert call('fb_lifecycle_compare_credentials',{'id':CONNS[6],'scope':{'apiKeyId':FP,'provider':'meta'},'expected':current,'patch':original})['changed']==1
 # Signing uncertainty is a distinct shared operation, surviving native abort.
 signing_asset,signing_expiry=make_asset();signing_job,_=job(CONNS[7],signing_asset);signing_nonce=str(uuid.uuid4())
 assert call('claim_media_dispatch',KEY,signing_job,signing_nonce)
 h.record('native_begin_without_sign_receipt_denied',call('begin_media_dispatch',KEY,signing_job,signing_nonce) is None)
 assert call('record_media_read_sign',KEY,signing_job,signing_nonce,{'outcome':'unknown','assetId':signing_asset})['state']=='unknown'
 assert call('abort_media_dispatch',KEY,signing_job,signing_nonce)
 assert call('release_media_asset_job',KEY,signing_asset,signing_job)
 elapsed(signing_expiry);quiesce_upload(signing_asset)
 h.sql('update media_operations_private.asset_origins set read_horizon_until=clock_timestamp()-interval \'1 day\' where asset_id='+lit(signing_asset)+';update fb_lifecycle_private.operations set expires_at=clock_timestamp()-interval \'1 day\' where id=(select shared_operation_id from media_operations_private.signing where operation_id='+lit(signing_nonce)+');')
 h.record('unknown_sign_survives_abort_and_blocks_cleanup',call('claim_media_cleanup',KEY,signing_asset,str(uuid.uuid4())) is None and h.query('select o.state from fb_lifecycle_private.operations o join media_operations_private.signing s on s.shared_operation_id=o.id where s.operation_id='+lit(signing_nonce))=='unknown')
 aid,exp,jid,nonce,quota=media_begin(CONNS[0])
 h.record('wrong_native_identity_rejected',call('finish_media_dispatch',KEY,jid,nonce,{'outcome':'accepted','provider':'meta','nativeTargetId':'999','nativeReceiptId':'999_456'})['state']=='conflict')
 h.record('acceptance_not_publication',accepted(jid,nonce)['state']=='accepted' and h.query('select status from publish_jobs where id='+lit(jid))=='queued')
 h.record('acceptance_atomic_original_quota_obligation',h.query('select state from publish_quota_private.operations where operation_id='+lit(quota['operationId'])) in ['accepted','accounted'])
 h.record('lost_finish_reply_duplicate_no_new_native_admission',accepted(jid,nonce)['state']=='accepted' and call('begin_media_dispatch',KEY,jid,nonce) is None and call('claim_media_dispatch',KEY,jid,str(uuid.uuid4())) is None)
 h.record('unknown_read_preserves_parent_allows_fresh_exact_read',read(jid,'unknown')['state']=='unknown' and h.query('select state from media_operations_private.dispatches where job_id='+lit(jid))=='accepted')
 h.sql("update publish_quota_private.control set mode='hold' where singleton;")
 h.record('hold_allows_exact_historical_publication',read(jid)['state']=='published' and h.query('select count(*) from media_asset_job_refs where job_id='+lit(jid))=='0')
 elapsed(exp);clean=str(uuid.uuid4());h.record('hold_blocks_cleanup_claim',call('claim_media_cleanup',KEY,aid,clean) is None)
 h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
 h.record('token_expiry_alone_still_holds_provider_upload_capability',call('claim_media_cleanup',KEY,aid,clean) is None)
 quiesce_upload(aid)
 h.record('signed_read_horizon_still_blocks_cleanup',call('claim_media_cleanup',KEY,aid,clean) is None)
 # Explicit disposable time advancement after observing the real authorization barrier.
 h.sql('update media_operations_private.asset_origins set read_horizon_until=clock_timestamp()-interval \'1 second\' where asset_id='+lit(aid)+';')
 h.record('terminal_cleanup_claim',call('claim_media_cleanup',KEY,aid,clean)['protocolVersion']==2)
 h.record('cleanup_single_admission',call('begin_media_cleanup',KEY,aid,clean)['allowed'] and call('begin_media_cleanup',KEY,aid,clean) is None)
 wrong=evidence(aid,clean);wrong['objectPath']='assets/wrong.jpg'
 h.record('wrong_storage_path_no_capacity_release',call('finish_media_cleanup',KEY,aid,clean,wrong)['state']=='conflict' and h.query('select reserved_bytes from media_assets where id='+lit(aid))=='52428800')
 proof=evidence(aid,clean);h.record('exact_delete_absence_releases_once',call('finish_media_cleanup',KEY,aid,clean,proof)['state']=='cleaned' and call('finish_media_cleanup',KEY,aid,clean,proof)['state']=='cleaned' and h.query('select reserved_bytes from media_assets where id='+lit(aid))=='0')
 aid2,exp2,jid2,n2,_=media_begin(CONNS[1]);assert call('finish_media_dispatch',KEY,jid2,n2,{'outcome':'unknown','provider':'meta','nativeTargetId':'123'})['state']=='unknown'
 h.sql('update media_operations_private.dispatches set expires_at=clock_timestamp()-interval \'1 day\' where job_id='+lit(jid2)+';update publish_jobs set status=\'failed\' where id='+lit(jid2)+';')
 h.record('unknown_never_ttl_retries_or_releases',call('claim_media_dispatch',KEY,jid2,str(uuid.uuid4())) is None and not call('release_media_asset_job',KEY,aid2,jid2) and call('claim_media_cleanup',KEY,aid2,str(uuid.uuid4())) is None)
 aid3,exp3=make_asset();j3,_=job(CONNS[2],aid3)
 with ThreadPoolExecutor(max_workers=4) as pool:claims=list(pool.map(lambda _:call('claim_media_dispatch',KEY,j3,str(uuid.uuid4())),range(4)))
 winners=[v for v in claims if v];h.record('concurrent_claim_one_winner',len(winners)==1)
 n3=winners[0]['claim'];assert call('record_media_read_sign',KEY,j3,n3,{'outcome':'issued','assetId':aid3,'expiresAt':int(time.time()*1000)+300000})['state']=='issued'
 with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(lambda _:call('begin_media_dispatch',KEY,j3,n3),range(2)))
 h.record('concurrent_begin_one_external_admission',sum(v is not None for v in results)==1)
 # Actual shared asset references prevent early cleanup even after one job settles.
 shared,sharedexp=make_asset();ja,_=job(CONNS[3],shared);jb,_=job(CONNS[4],shared);na=str(uuid.uuid4());assert call('claim_media_dispatch',KEY,ja,na);assert call('record_media_read_sign',KEY,ja,na,{'outcome':'issued','assetId':shared,'expiresAt':int(time.time()*1000)+300000})['state']=='issued';assert call('begin_media_dispatch',KEY,ja,na);assert accepted(ja,na)['state']=='accepted';assert read(ja)['state']=='published'
 h.record('shared_asset_other_job_pin_preserved',h.query('select count(*) from media_asset_job_refs where asset_id='+lit(shared))=='1' and call('claim_media_cleanup',KEY,shared,str(uuid.uuid4())) is None)
 # A late verification cannot resurrect an asset already fenced for deletion.
 unclaimed,unclaimedexp=make_asset();elapsed(unclaimedexp);quiesce_upload(unclaimed);cl=str(uuid.uuid4());assert call('claim_media_cleanup',KEY,unclaimed,cl);assert call('begin_media_cleanup',KEY,unclaimed,cl)
 h.record('late_upload_completion_denied',call('finish_media_verification',KEY,unclaimed,str(uuid.uuid4()),True) is None)
 assert call('finish_media_cleanup',KEY,unclaimed,cl,{'protocolVersion':2,'outcome':'unknown'})['state']=='unknown'
 h.sql('update media_operations_private.cleanups set expires_at=clock_timestamp()-interval \'1 day\' where asset_id='+lit(unclaimed)+';')
 h.record('unknown_delete_no_ttl_takeover',call('claim_media_cleanup',KEY,unclaimed,str(uuid.uuid4())) is None and h.query('select reserved_bytes from media_assets where id='+lit(unclaimed))=='52428800')
 conflict_asset,_,conflict_job,conflict_nonce,conflict_quota=media_begin(CONNS[12])
 assert q('accept',conflict_quota['operationId'],conflict_quota['dispatchToken'],{'provider':'meta','providerPostId':'123_999','status':'queued'})['status']=='accounted'
 contradiction=h.sql(statement('finish_media_dispatch',KEY,conflict_job,conflict_nonce,{'outcome':'accepted','provider':'meta','nativeTargetId':'123','nativeReceiptId':'123_456'}),False)
 h.record('contradictory_quota_receipt_rolls_back_media_and_job',contradiction.returncode!=0 and 'media_quota_settlement_unconfirmed' in contradiction.stderr and h.query('select state from media_operations_private.dispatches where job_id='+lit(conflict_job))=='sending' and h.query('select provider_post_id is null from publish_jobs where id='+lit(conflict_job))=='t')
 # Scoped key change is effected by the actual shared revoke RPC, not raw REST.
 prior,_,prior_job,prior_nonce,_=media_begin(CONNS[8]);assert accepted(prior_job,prior_nonce)['state']=='accepted';late_read=str(uuid.uuid4());prior_read=call('claim_media_receipt_read',KEY,prior_job,late_read);assert prior_read
 late,_,jl,nl,_=media_begin(CONNS[5]);h.sql('set role service_role;select public.fb_lifecycle_revoke_key('+lit(KEY)+','+lit(OWNER)+');')
 h.record('late_accepted_after_revoke_minimal_unknown',accepted(jl,nl)['state']=='unknown' and h.query('select receipt_id is null from media_operations_private.dispatches where job_id='+lit(jl))=='t' and h.query('select state from fb_lifecycle_private.operations where id='+lit(nl))=='unknown')
 h.record('late_published_after_revoke_minimal_settlement',call('settle_media_receipt_read',KEY,prior_job,late_read,prior_read['receiptRevision'],{'outcome':'published','provider':'meta','nativeTargetId':'123','nativeReceiptId':'123_456'})['state']=='settled_erased' and h.query('select status from publish_jobs where id='+lit(prior_job))=='queued' and h.query('select receipt_id is null from media_operations_private.dispatches where job_id='+lit(prior_job))=='t')
 h.record('revoked_asset_read_denied',call('get_media_asset',KEY,late) is None)
 for role in ['anon','authenticated']:h.record(role+'_rpc_denied',h.sql('set role '+role+";select public.media_cleanup_due(null,1);",False).returncode!=0)
 # Mounted bridge seeds its own new owner/key before registering protection.
 env={**h.ENV,'MEDIA_OPERATIONS_PSQL':json.dumps([str(x) for x in h.PSQL])}
 try:
  result=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/media_operations_bridge.ts')],cwd=ROOT,env=env,text=True,capture_output=True,timeout=90)
  ok=result.returncode==0
  if not ok:
   match=re.search(r'MEDIA_OPERATIONS_BRIDGE_FAILURE stage=[a-z_-]+ category=[a-z_]+ phase=[a-z_]+ status=[0-9]{1,3} rpc=[a-z_]+ failed_rpc=[a-z_]+ rpc_outcome=(?:none|started|returned|failed) storage=[a-z_]+ route_code=[a-z_]+',result.stderr)
   if match:print(match.group(),flush=True)
 except subprocess.TimeoutExpired:ok=False
 h.record('actual_mounted_runtime_pg_bridge',ok)
h.run_suite(exercise)
