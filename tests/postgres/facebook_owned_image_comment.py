#!/usr/bin/env python3
"""Owned image + first-comment composed disposable PG proof. No live storage/provider calls or enrollment."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
import json,uuid,time,hashlib,subprocess,re
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='91000000-0000-4000-8000-000000000001';KEY='media-fixture';FP=hashlib.sha256(KEY.encode()).hexdigest()
CONNS=[f'92000000-0000-4000-8000-{n:012d}' for n in range(1,17)]
COMMENT_SCOPES=sorted(['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement'])
AUX_OWNERS=['90000000-0000-4000-8000-000000000001','93000000-0000-4000-8000-000000000001'];AUX_KEYS=['owned-aux-one','owned-aux-two'];AUX_PUB=['94000000-0000-4000-8000-000000000001','94000000-0000-4000-8000-000000000002'];AUX_COMMENT=['93000000-0000-4000-8000-000000000011','93000000-0000-4000-8000-000000000012']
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
def fc(name,*args):
 stmt=statement(name,*args).replace('public.'+name,'first_comment_authority.'+name)
 return json.loads(h.query(stmt))
def policy():return json.loads(h.query("select publish_quota_private.policy_for_locked_key("+lit(KEY)+");"))
def parent(aid,conn=CONNS[0]):return {'accountId':conn,'connectionId':conn,'provider':'meta','platform':'facebook','pageId':'123','text':'Synthetic owned image and first comment.','mediaUrls':[],'mediaAssetIds':[aid],'firstComment':{'text':'Exact synthetic comment.','commentsConnectionId':CONNS[15]}}
def admit(body,key=None):
 key=key or 'image-'+str(uuid.uuid4());seen=fc('request_inspect',OWNER,KEY,FP,key,body);assert seen and 'snapshotHash' in seen
 v=fc('request_admit',OWNER,KEY,FP,key,body,seen['snapshotHash'],policy());assert v['status']=='admitted';return v['receipt']
def signing(receipt):
 nonce=str(uuid.uuid4());j=receipt['jobId'];a=receipt['parentRequest']['mediaAssetIds'][0]
 claim=call('claim_media_dispatch',KEY,j,nonce);assert claim
 assert call('record_media_read_sign',KEY,j,nonce,{'outcome':'issued','assetId':a,'expiresAt':int(time.time()*1000)+300000})['state']=='issued'
 return nonce
def begin(receipt,nonce):
 s=call('inspect_owned_image_comment',KEY,receipt['jobId'])
 if s is None:return None
 return call('begin_owned_image_comment',KEY,receipt['jobId'],nonce,s['snapshotHash'],int(time.time()*1000)+120000)
def accept(receipt,nonce):return call('finish_media_dispatch',KEY,receipt['jobId'],nonce,{'outcome':'accepted','provider':'meta','nativeTargetId':'123','nativeReceiptId':'123_456'})
def observe(receipt,outcome='published'):
 n=str(uuid.uuid4());v=call('claim_media_receipt_read',KEY,receipt['jobId'],n);assert v
 return call('settle_media_receipt_read',KEY,receipt['jobId'],n,v['receiptRevision'],{'outcome':outcome,'provider':'meta','nativeTargetId':'123','nativeReceiptId':'123_456'})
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
 # Synthetic cross-owner records exist before installing strict guards.
 for owner,key,pub,comments in zip(AUX_OWNERS,AUX_KEYS,AUX_PUB,AUX_COMMENT):
  fp=hashlib.sha256(key.encode()).hexdigest();h.sql('insert into auth.users(id)values('+lit(owner)+');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing)values('+','.join(map(lit,[key,owner,'Synthetic auxiliary',key+'-hash','sf_',fp,js(billing)]))+');')
  for cid,provider,subject,scopes in [(pub,'meta','9000',['pages_manage_posts']),(comments,'facebook_comments','9015',COMMENT_SCOPES)]:
   creds={'userId':subject,'userAccessToken':'synthetic-aux-user','expiresAt':expiry,'scopes':scopes,'pages':[{'id':'123','name':'Synthetic','accessToken':'synthetic-aux-page'}]}
   if provider=='facebook_comments':creds.update(useCase='comments',grantState='active')
   h.sql('insert into connections(id,api_key_id,provider,handle,credentials)values('+','.join(map(lit,[cid,fp,provider,'Synthetic auxiliary',js(creds)]))+');')
 for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-oauth-enrollment.sql','facebook-first-comment-runtime.sql','publish-quota.sql','facebook-first-comment-shared-quota.sql','media-assets-durable-preparation.sql','media-assets-dispatch-preparation.sql','media-operations-integration.sql','facebook-owned-image-comment.sql','facebook-comment-transport-wrappers.sql','facebook-publishing-transport-readiness.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
 h.sql('insert into fb_lifecycle_private.owners(owner_id) values('+lit(OWNER)+');insert into fb_lifecycle_private.key_authority(key_id,owner_id)values('+lit(KEY)+','+lit(OWNER)+');')
 # Explicit synthetic publishing-authority setup only. No service enrollment RPC,
 # token inference or historical media backfill; publishing enrollment remains OFF.
 for i,c in enumerate(CONNS):
  lineage=str(uuid.uuid4());consent=str(uuid.uuid4())
  h.sql('insert into fb_lifecycle_private.grant_lineages(id,app_id,subject_id)values('+','.join(map(lit,[lineage,'12345',str(9000+i)]))+');insert into fb_lifecycle_private.connection_authority(connection_id,owner_id,key_id,lineage_id,consent_id,lane,page_ids,scopes)values('+','.join(map(lit,[c,OWNER,KEY,lineage,consent,'comments' if i==15 else 'publishing',js(['123']),js(COMMENT_SCOPES if i==15 else ['pages_manage_posts'])]))+');')
 h.sql('insert into media_operations_private.policies values('+lit(POLICY['policyVersion'])+','+lit(POLICY['bucket'])+',0,true,300);')
 for owner,key,pub,comments in zip(AUX_OWNERS,AUX_KEYS,AUX_PUB,AUX_COMMENT):
  h.sql('insert into fb_lifecycle_private.owners(owner_id)values('+lit(owner)+');insert into fb_lifecycle_private.key_authority(key_id,owner_id)values('+lit(key)+','+lit(owner)+');')
  for cid,source,lane,scopes in [(pub,CONNS[0],'publishing',['pages_manage_posts']),(comments,CONNS[15],'comments',COMMENT_SCOPES)]:
   h.sql('insert into fb_lifecycle_private.connection_authority(connection_id,owner_id,key_id,lineage_id,consent_id,lane,page_ids,scopes)select '+','.join(map(lit,[cid,owner,key]))+',lineage_id,gen_random_uuid(),'+lit(lane)+',page_ids,'+lit(js(scopes))+'::jsonb from fb_lifecycle_private.connection_authority where connection_id='+lit(source)+';')
 # Opposite publication/comment connection UUID ordering, same shared lineage owner union.
 a1,_=make_asset();a2=str(uuid.uuid4());until=int(time.time()*1000)+120000
 value={'id':a2,'ownerKeyId':AUX_KEYS[0],'objectPath':'assets/'+a2+'.jpg','mime':'image/jpeg','bytes':100,'status':'reserved','reservedBytes':52428800,'authorizationExpiresAt':until}
 assert call('reserve_media_asset',value,52428800*50,52428800*100,50,POLICY);assert call('record_media_upload_sign',AUX_KEYS[0],a2,{'outcome':'issued','assetId':a2,'bucket':POLICY['bucket'],'objectPath':value['objectPath'],'expiresAt':until})['state']=='issued'
 vn=str(uuid.uuid4());assert call('claim_media_verification',AUX_KEYS[0],a2,vn);assert call('finish_media_verification',AUX_KEYS[0],a2,vn,True)
 pairs=[(OWNER,KEY,FP,parent(a1)),(AUX_OWNERS[0],AUX_KEYS[0],hashlib.sha256(AUX_KEYS[0].encode()).hexdigest(),{**parent(a2),'accountId':AUX_PUB[0],'connectionId':AUX_PUB[0],'firstComment':{'text':'Synthetic auxiliary comment.','commentsConnectionId':AUX_COMMENT[0]}})]
 def cross_admit(values):
  owner,key,fp,body=values;rk=str(uuid.uuid4());seen=fc('request_inspect',owner,key,fp,rk,body);assert seen
  pol=json.loads(h.query('select publish_quota_private.policy_for_locked_key('+lit(key)+');'))
  return fc('request_admit',owner,key,fp,rk,body,seen['snapshotHash'],pol)
 with ThreadPoolExecutor(max_workers=2) as pool:cross=list(pool.map(cross_admit,pairs))
 h.record('cross_owner_reversed_resource_order_no_deadlock',all(v['status']=='admitted' for v in cross))
 for (owner,key,fp,_),result in zip(pairs,cross):assert fc('request_cancel',owner,key,fp,result['receipt']['jobId'])['status']=='canceled'
 # Privileged disposable membership-removal transaction follows owner->lineage order.
 # This is a legal no-inflight auxiliary disconnect simulation, not a production adapter proof.
 saved=h.query('select row_to_json(a) from fb_lifecycle_private.connection_authority a where connection_id='+lit(AUX_PUB[1]));race_asset,_=make_asset();race_body=parent(race_asset)
 with ThreadPoolExecutor(max_workers=2) as pool:
  mutation=pool.submit(lambda:h.sql("begin;set local application_name='owned_union_membership';select 1 from fb_lifecycle_private.owners order by owner_id for update;select 1 from fb_lifecycle_private.grant_lineages order by id for update;select pg_sleep(1);delete from fb_lifecycle_private.connection_authority where connection_id="+lit(AUX_PUB[1])+";commit;"))
  end=time.time()+5
  while h.query("select exists(select 1 from pg_stat_activity where application_name='owned_union_membership' and wait_event='PgSleep')")!='t':
   if time.time()>end:raise AssertionError('membership_lock_not_observed')
   time.sleep(.01)
  waiter=pool.submit(lambda:h.sql(statement('request_inspect',OWNER,KEY,FP,'membership-race',race_body).replace('public.request_inspect','first_comment_authority.request_inspect'),False));mutation.result();denied=waiter.result()
 h.record('membership_change_during_owner_wait_aborts_no_late_lock',denied.returncode!=0 and 'owned_image_comment_scope_changed' in denied.stderr)
 h.sql('begin;select 1 from fb_lifecycle_private.owners order by owner_id for update;select 1 from fb_lifecycle_private.grant_lineages order by id for update;insert into fb_lifecycle_private.connection_authority select * from jsonb_populate_record(null::fb_lifecycle_private.connection_authority,'+lit(saved)+'::jsonb);commit;')
 # Capability preserves legacy text targets while marking only enrolled publishing pairs.
 before_caps=fc('request_capabilities',OWNER,KEY,FP)['targets'];assert any(t['publishingConnectionId']==CONNS[0] and t.get('ownedImage') is True for t in before_caps)
 saved_cap=h.query('select row_to_json(a) from fb_lifecycle_private.connection_authority a where connection_id='+lit(CONNS[14]))
 h.sql('begin;select 1 from fb_lifecycle_private.owners order by owner_id for update;select 1 from fb_lifecycle_private.grant_lineages order by id for update;delete from fb_lifecycle_private.connection_authority where connection_id='+lit(CONNS[14])+';commit;')
 mixed=fc('request_capabilities',OWNER,KEY,FP)['targets']
 h.record('mixed_capability_preserves_legacy_text_target',any(t['publishingConnectionId']==CONNS[14] and t.get('ownedImage') is False for t in mixed) and any(t['publishingConnectionId']==CONNS[0] and t.get('ownedImage') is True for t in mixed))
 stale_asset,_=make_asset();h.record('stale_owned_capability_cannot_admit',fc('request_inspect',OWNER,KEY,FP,'stale-capability',parent(stale_asset,CONNS[14])) is None)
 h.sql('begin;select 1 from fb_lifecycle_private.owners order by owner_id for update;select 1 from fb_lifecycle_private.grant_lineages order by id for update;insert into fb_lifecycle_private.connection_authority select * from jsonb_populate_record(null::fb_lifecycle_private.connection_authority,'+lit(saved_cap)+'::jsonb);commit;')
 h.record('coverage_still_false',not call('media_operations_ready',POLICY['policyVersion'],POLICY['bucket'],300)['ready'])
 asset,_=make_asset();body=parent(asset);key='owned-one';r=admit(body,key);j=r['jobId']
 h.record('atomic_single_job_intent_quota_pin',h.query('select count(*) from media_asset_job_refs where job_id='+lit(j))=='1' and h.query('select count(*) from publish_quota_private.operations where job_id='+lit(j)+" and kind='first_comment'")=='1')
 h.record('duplicate_command_same_job',fc('request_lookup',OWNER,KEY,FP,key,body)['receipt']['jobId']==j)
 changed={**body,'text':'Changed'};h.record('altered_command_conflict',fc('request_lookup',OWNER,KEY,FP,key,changed)['status']=='conflict')
 for bad in [{**body,'scheduledAt':'2099-01-01T00:00:00Z'},{**body,'mediaUrls':['https://example.invalid/image.jpg']},{**body,'mediaAssetIds':[asset,asset]}]:h.record('unsupported_shape_denied_'+str(len(js(bad))),fc('request_inspect',OWNER,KEY,FP,str(uuid.uuid4()),bad) is None)
 h.record('old_parent_admission_denied',fc('admit_publication',OWNER,KEY,r['intentId'],str(uuid.uuid4()),'0'*64) is None)
 n=signing(r);h.record('generic_media_begin_denied',call('begin_media_dispatch',KEY,j,n) is None)
 h.record('expired_entitlement_begin_denied',call('begin_owned_image_comment',KEY,j,n,call('inspect_owned_image_comment',KEY,j)['snapshotHash'],1) is None)
 with ThreadPoolExecutor(max_workers=2) as pool:started=list(pool.map(lambda _:begin(r,n),range(2)))
 h.record('one_parent_admission',sum(v is not None for v in started)==1)
 h.record('same_native_lifecycle_id',h.query('select operation_id from first_comment_authority.publication_operations where job_id='+lit(j))==n and h.query('select count(*) from fb_lifecycle_private.operation_resources where operation_id='+lit(n))=='1')
 h.record('accepted_not_comment_eligible',accept(r,n)['state']=='accepted' and fc('request_status',OWNER,KEY,FP,j)['parentState']=='accepted' and fc('inspect_claim',OWNER,KEY,r['intentId']) is None)
 h.record('no_direct_confirmation_bypass',fc('confirm_publication',OWNER,KEY,j,n,'123_456')['publishOutcome']=='unconfirmed')
 h.record('lost_finish_no_second_send',accept(r,n)['state']=='accepted' and call('claim_media_dispatch',KEY,j,str(uuid.uuid4())) is None)
 h.record('unknown_read_not_comment_eligible',observe(r,'unknown')['state']=='unknown' and fc('inspect_claim',OWNER,KEY,r['intentId']) is None)
 h.record('exact_get_creates_origin',observe(r)['state']=='published' and h.query('select count(*) from first_comment_authority.publication_origins where job_id='+lit(j))=='1')
 h.record('one_immutable_queued_quota_receipt',h.query('select provider_receipt->>\'status\' from publish_quota_private.operations where job_id='+lit(j))=='queued' and fc('request_account',j)['status']=='accounted' and h.query('select count(*) from publish_quota_private.accounting_entries e join publish_quota_private.operations o using(operation_id) where o.job_id='+lit(j))=='1')
 seen=fc('inspect_claim',OWNER,KEY,r['intentId']);assert seen;nonces=[str(uuid.uuid4()),str(uuid.uuid4())]
 with ThreadPoolExecutor(max_workers=2) as pool:claims=list(pool.map(lambda nonce:fc('claim',OWNER,KEY,r['intentId'],nonce,seen['snapshotHash']),nonces))
 h.record('one_comment_claim',sum(claims)==1);cn=nonces[claims.index(True)];assert fc('begin_dispatch',OWNER,KEY,r['intentId'],cn)
 h.record('comment_unknown_keeps_parent_published',fc('finish',OWNER,KEY,r['intentId'],cn,None) is True and h.query('select status from publish_jobs where id='+lit(j))=='published')
 asset2,_=make_asset();r2=admit(parent(asset2,CONNS[1]));n2=signing(r2)
 h.record('cancel_before_parent_releases_only_reference',fc('request_cancel',OWNER,KEY,FP,r2['jobId'])['status']=='canceled' and h.query('select count(*) from media_asset_job_refs where job_id='+lit(r2['jobId']))=='0' and call('inspect_owned_image_comment',KEY,r2['jobId']) is None)
 # Different Comments consent during an accepted parent blocks only the comment.
 asset3,_=make_asset();r3=admit(parent(asset3,CONNS[2]));n3=signing(r3);assert begin(r3,n3);assert accept(r3,n3)['state']=='accepted'
 h.sql('update fb_lifecycle_private.connection_authority set consent_id=gen_random_uuid(),semantic_revision=semantic_revision+1 where connection_id='+lit(CONNS[15])+';')
 h.record('comments_regrant_parent_true_comment_blocked',observe(r3)['state']=='published' and fc('request_status',OWNER,KEY,FP,r3['jobId'])['parentState']=='confirmed' and fc('request_status',OWNER,KEY,FP,r3['jobId'])['commentState']=='blocked' and fc('inspect_claim',OWNER,KEY,r3['intentId']) is None)
 # Actual billing epoch advance after an admitted exact observation produces only minimal terminal truth.
 asset4,_=make_asset();r4=admit(parent(asset4,CONNS[3]));n4=signing(r4)
 h.sql("update publish_quota_private.control set mode='hold' where singleton;")
 h.record('hold_denies_combined_begin',begin(r4,n4) is None)
 h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
 assert begin(r4,n4);assert accept(r4,n4)['state']=='accepted';read_nonce=str(uuid.uuid4());read_capture=call('claim_media_receipt_read',KEY,r4['jobId'],read_nonce);assert read_capture
 old_billing=json.loads(h.query('select billing from api_keys where id='+lit(KEY)));new_billing={**old_billing,'updatedAt':datetime.now(timezone.utc).isoformat()}
 changed=call('fb_lifecycle_compare_billing',KEY,OWNER,old_billing,new_billing);assert changed['changed']==1
 settled=call('settle_media_receipt_read',KEY,r4['jobId'],read_nonce,read_capture['receiptRevision'],{'outcome':'published','provider':'meta','nativeTargetId':'123','nativeReceiptId':'123_456'})
 h.record('stale_authority_exact_observation_minimal_confirmed',settled['state']=='settled_erased' and fc('request_status',OWNER,KEY,FP,r4['jobId'])['parentState']=='confirmed' and fc('request_status',OWNER,KEY,FP,r4['jobId'])['commentState']=='blocked' and h.query('select count(*) from first_comment_authority.publication_origins where job_id='+lit(r4['jobId']))=='0' and h.query('select receipt_hash is null from first_comment_authority.publication_operations where job_id='+lit(r4['jobId']))=='t' and h.query('select status from publish_jobs where id='+lit(r4['jobId']))=='queued')
 for role in ['anon','authenticated']:h.record(role+'_combined_begin_denied',h.sql('set role '+role+";select public.begin_owned_image_comment('x','y',gen_random_uuid(),'x',1);",False).returncode!=0)
 h.record('private_parent_bypass_denied',h.sql("set role service_role;select owned_image_comment_private.begin_media_dispatch_base('x','y',gen_random_uuid());",False).returncode!=0)
 h.record('transport_wrappers_exact_acl_and_search_path',h.query("select count(*)=26 and bool_and(prosecdef and proconfig=array['search_path=pg_catalog'] and not has_function_privilege('anon',p.oid,'EXECUTE') and not has_function_privilege('authenticated',p.oid,'EXECUTE') and has_function_privilege('service_role',p.oid,'EXECUTE')) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and (p.proname like 'fb_comment_%' or p.proname='fb_publishing_runtime_readiness');")=='t')
 h.record('transport_readiness_truthful_incomplete',call('fb_publishing_runtime_readiness')['quota']['writersCoordinated'] is False and call('fb_publishing_runtime_readiness')['firstComment']['coverageComplete'] is False)
 for role in ['anon','authenticated']:
  h.record(role+'_comment_transport_no_execute',h.sql('set role '+role+";select public.fb_comment_request_status(null,null,null,null);",False).returncode!=0)
 h.record('service_null_status_preserved',call('fb_comment_request_status',OWNER,KEY,FP,'missing-existing-command') is None)
 h.record('mounted_bridge_prior_queue_isolation',fc('request_parent_due',25,None)==[] and fc('request_comment_due',25,None)==[] and fc('request_account_due',100,None)==[] and call('media_receipt_due',None,100)['items']==[] and call('media_cleanup_due',None,100)['items']==[])
 env={**h.ENV,'OWNED_IMAGE_COMMENT_PSQL':json.dumps([str(x) for x in h.PSQL])}
 result=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_owned_image_comment_bridge.ts')],cwd=ROOT,env=env,text=True,capture_output=True,timeout=90)
 if result.returncode:
  marker=re.search(r'OWNED_IMAGE_COMMENT_BRIDGE_FAILURE stage=[a-z_]+ category=[a-z_]+',result.stderr)
  if marker:print(marker.group(),flush=True)
 h.record('actual_mounted_image_comment_bridge',result.returncode==0)
h.run_suite(exercise)
