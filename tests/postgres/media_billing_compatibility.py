#!/usr/bin/env python3
"""Billing-only fresh media compatibility composed disposable PG proof. No live storage/provider calls or enrollment."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
import json,uuid,time,hashlib,subprocess,re,ast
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
 aid=str(uuid.uuid4());expiry=int(time.time()*1000)+120000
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
 migrations=['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260707120000_engagement_events.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql','20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261023120822_musa_managed_workspaces.sql','20261101121556_linkedin_review_oauth_transaction.sql']
 for f in migrations+['20260812020000_checkout_fulfillment_integrity.sql','20260820220000_durable_paid_entitlement_receipts.sql','20260925010000_rebind_canceled_checkout_key.sql']:h.sql((ROOT/'supabase/migrations'/f).read_text())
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
 # Additional real keys exist before strict guards; no provisioning bypass in the feature.
 comp_owner='81000000-0000-4000-8000-000000000009'
 h.sql('insert into auth.users(id)values('+lit(comp_owner)+');')
 for extra_key,extra_owner in [('media-comp',comp_owner),('media-race-billing',OWNER),('media-race-revoke',OWNER)]:
  extra_fp=hashlib.sha256(extra_key.encode()).hexdigest()
  h.sql('insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing)values('+','.join(map(lit,[extra_key,extra_owner,'Synthetic extra',extra_key+'-hash','sf_',extra_fp,js({'plan':'pro','status':'active','source':'stripe'})]))+');')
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
 # Exact synthetic existing comp/attachment triggers, without importing a suite
 # (importing that module would launch its own cluster).
 source=ast.parse((ROOT/'tests/postgres/facebook_fulfillment.py').read_text())
 catalog={node.targets[0].id:ast.literal_eval(node.value) for node in source.body if isinstance(node,ast.Assign) and len(node.targets)==1 and isinstance(node.targets[0],ast.Name) and node.targets[0].id in ['CATALOG_COMP','CATALOG_ATTACH']}
 h.sql(catalog['CATALOG_COMP']+';'+catalog['CATALOG_ATTACH']+';create trigger trg_comp_test_account_billing before insert or update on api_keys for each row execute function public.comp_test_account_billing();create trigger trg_attach_test_account_connections after insert on api_keys for each row execute function public.attach_test_account_connections();')
 h.sql('insert into fb_lifecycle_private.owners(owner_id)values('+lit(comp_owner)+');insert into fb_lifecycle_private.key_authority(key_id,owner_id)values(\'media-comp\','+lit(comp_owner)+');')
 h.sql((ROOT/'tests/fixtures/facebook-lifecycle-fulfillment.sql').read_text())
 # Full late erasure composition stays active, not removed for this proof.
 h.sql((ROOT/'tests/fixtures/facebook-early-erasure.sql').read_text())
 old_asset,_=make_asset()
 mutation_oid=h.query("select 'fb_lifecycle_private.apply_key_mutation(public.api_keys,jsonb,text)'::regprocedure::oid")
 h.sql((ROOT/'tests/fixtures/media-billing-compatibility.sql').read_text())
 h.record('existing_shared_mutation_oid_preserved',h.query("select 'fb_lifecycle_private.apply_key_mutation(public.api_keys,jsonb,text)'::regprocedure::oid")==mutation_oid)
 h.record('old_asset_not_backfilled',call('get_media_asset',KEY,old_asset) is None)
 h.record('coverage_still_incomplete',call('fb_lifecycle_readiness')['coverageComplete'] is False and not call('media_operations_ready',POLICY['policyVersion'],POLICY['bucket'],300)['ready'])
 def epoch():return int(h.query('select epoch from fb_lifecycle_private.owners where owner_id='+lit(OWNER)))
 def billing():return json.loads(h.query('select billing from api_keys where id='+lit(KEY)))
 def change(marker):
  old=billing();new={**old,'syntheticBillingMarker':marker}
  result=call('fb_lifecycle_compare_billing',KEY,OWNER,old,new);assert result['changed']==1
  return result
 def compatibility(aid):return json.loads(h.query('select row_to_json(b) from media_operations_private.billing_compatibility b where asset_id='+lit(aid)))
 def readable(aid):return call('get_media_asset',KEY,aid) is not None
 def frozen(aid):return h.query("select jsonb_build_object('origin',to_jsonb(o),'asset',to_jsonb(a),'dispatches',(select coalesce(jsonb_agg(d),'[]') from media_operations_private.dispatches d where a.id=any(d.asset_ids)),'refs',(select coalesce(jsonb_agg(r),'[]') from media_asset_job_refs r where asset_id=a.id),'signing',(select coalesce(jsonb_agg(s),'[]') from media_operations_private.signing s where asset_id=a.id),'cleanup',(select coalesce(jsonb_agg(c),'[]') from media_operations_private.cleanups c where asset_id=a.id)) from media_operations_private.asset_origins o join media_assets a on a.id=o.asset_id where a.id="+lit(aid))
 def make_for(key):
  aid=str(uuid.uuid4());expiry=int(time.time()*1000)+120000
  asset={'id':aid,'ownerKeyId':key,'objectPath':'assets/'+aid+'.jpg','mime':'image/jpeg','bytes':100,'status':'reserved','reservedBytes':52428800,'authorizationExpiresAt':expiry}
  assert call('reserve_media_asset',asset,52428800*50,52428800*100,50,POLICY)
  assert call('record_media_upload_sign',key,aid,{'outcome':'issued','assetId':aid,'bucket':POLICY['bucket'],'objectPath':asset['objectPath'],'expiresAt':expiry})['state']=='issued'
  nonce=str(uuid.uuid4());assert call('claim_media_verification',key,aid,nonce);assert call('finish_media_verification',key,aid,nonce,True)
  return aid
 def bill_for(key):return json.loads(h.query('select billing from api_keys where id='+lit(key)))
 def checkout(key,owner):
  return call('fb_lifecycle_fulfill_checkout',{'mode':'current','apiKeyId':key,'ownerId':owner,'checkoutSessionId':'cs-'+key,'plan':'pro','stripeCustomerId':'cus-'+key,'stripeSubscriptionId':'sub-'+key,'updatedAt':datetime.now(timezone.utc).isoformat(),'stripeEventId':None,'paidAt':None,'currentStatus':'active','currentPlan':'pro','graceUntil':None})
 checkout_asset,_=make_asset();before=frozen(checkout_asset)
 h.record('real_checkout_wrapper_advances_compatibility',checkout(KEY,OWNER)['rows'][0]['status']=='fulfilled' and readable(checkout_asset) and frozen(checkout_asset)==before)
 comp_asset=make_for('media-comp');prior_comp=compatibility(comp_asset)
 h.record('real_comp_final_row_checkout',checkout('media-comp',comp_owner)['rows'][0]['status']=='fulfilled' and call('get_media_asset','media-comp',comp_asset) is not None and bill_for('media-comp')['source']=='comp' and bill_for('media-comp')['plan']=='builder' and compatibility(comp_asset)['compatible_epoch']==prior_comp['compatible_epoch']+1)
 comp_marker=compatibility(comp_asset);current=bill_for('media-comp')
 result=call('fb_lifecycle_compare_billing','media-comp',comp_owner,current,{**current,'plan':'pro','source':'stripe'})
 h.record('comp_normalized_noop_not_a_new_epoch',result['changed']==0 and compatibility(comp_asset)==comp_marker)
 sibling_asset,_=make_asset();sibling_marker=compatibility(sibling_asset);sibling_old=bill_for('media-race-billing')
 assert call('fb_lifecycle_compare_billing','media-race-billing',OWNER,sibling_old,{**sibling_old,'syntheticSiblingBilling':True})['changed']==1
 h.record('sibling_key_billing_does_not_revalidate_this_key',not readable(sibling_asset) and compatibility(sibling_asset)==sibling_marker)
 # Deterministic lock handoff, not timing guesses: observe the first holder asleep
 # with owner lock retained, then launch the second service mutation.
 def ordered_race(first_sql,second_sql,label):
  with ThreadPoolExecutor(max_workers=2) as pool:
   first=pool.submit(lambda:h.sql("begin;set local application_name='"+label+"';"+first_sql+"select pg_sleep(1);commit;"))
   deadline=time.time()+5
   while h.query("select exists(select 1 from pg_stat_activity where application_name='"+label+"' and wait_event='PgSleep')")!='t':
    if time.time()>deadline:raise AssertionError('race lock not observed')
    time.sleep(.01)
   second=pool.submit(lambda:h.sql(second_sql));first.result();return second.result()
 for key,billing_first in [('media-race-billing',True),('media-race-revoke',False)]:
  aid=make_for(key);current=bill_for(key);prior=compatibility(aid)
  bs=statement('fb_lifecycle_compare_billing',key,OWNER,current,{**current,'syntheticRace':True})
  rs=statement('fb_lifecycle_revoke_key',key,OWNER)
  ordered_race(bs if billing_first else rs,rs if billing_first else bs,key)
  h.record('billing_revoke_lock_order_'+str(billing_first),call('get_media_asset',key,aid) is None and compatibility(aid)['compatible_epoch']==prior['compatible_epoch']+(1 if billing_first else 0))
 # A cleanup lease is not discarded or adopted by billing revalidation.
 cleaning,_=make_asset()
 h.sql('begin;alter table media_assets disable trigger media_asset_immutable;update media_assets set authorization_expires_at=floor(extract(epoch from clock_timestamp()-interval '+lit('24 hours 1 second')+')*1000) where id='+lit(cleaning)+';alter table media_assets enable trigger media_asset_immutable;update media_operations_private.upload_signing set issued_expiry=clock_timestamp()-interval '+lit('24 hours 1 second')+' where asset_id='+lit(cleaning)+';commit;')
 cleanup_nonce=str(uuid.uuid4());cleanup_marker=compatibility(cleaning);current=billing()
 ordered_race(statement('claim_media_cleanup',KEY,cleaning,cleanup_nonce),statement('fb_lifecycle_compare_billing',KEY,OWNER,current,{**current,'syntheticBillingMarker':'cleanup-held'}),'media-cleanup-billing-race')
 h.record('cleanup_wins_billing_race_lease_and_capacity_retained',not readable(cleaning) and compatibility(cleaning)==cleanup_marker and h.query('select cleanup_claim from media_assets where id='+lit(cleaning))==cleanup_nonce and h.query('select reserved_bytes from media_assets where id='+lit(cleaning))=='52428800' and h.query('select state from media_operations_private.cleanups where asset_id='+lit(cleaning))=='acquired')
 fresh,_=make_asset();before=frozen(fresh);e=epoch();change('one')
 h.record('real_billing_cas_preserves_unused_verified_asset',readable(fresh) and compatibility(fresh)['compatible_epoch']==e+1 and frozen(fresh)==before)
 change('two')
 h.record('consecutive_billing_only_transitions',readable(fresh) and compatibility(fresh)['compatible_epoch']==e+2 and frozen(fresh)==before)
 before_marker=compatibility(fresh);stale=call('fb_lifecycle_compare_billing',KEY,OWNER,{'plan':'stale'},{'plan':'pro'})
 h.record('stale_cas_no_compatibility_mint',stale['changed']==0 and compatibility(fresh)==before_marker)
 current=billing();noop=call('fb_lifecycle_compare_billing',KEY,OWNER,current,current)
 h.record('billing_noop_no_compatibility_mint',noop['changed']==0 and compatibility(fresh)==before_marker)
 # A real image+comment request must traverse asset_lock and final context.
 receipt=admit(parent(fresh));nonce=signing(receipt);begun=begin(receipt,nonce)
 h.record('fresh_use_actual_owned_image_context_after_billing',begun is not None)
 accepted=accept(receipt,nonce);assert accepted['state']=='accepted'
 before=frozen(fresh);native=h.query('select row_to_json(o) from fb_lifecycle_private.operations o where id=(select operation_id from media_operations_private.dispatches where job_id='+lit(receipt['jobId'])+')')
 change('accepted-held')
 h.record('accepted_job_pins_receipt_and_unknown_authority_unchanged',not readable(fresh) and frozen(fresh)==before and h.query('select row_to_json(o) from fb_lifecycle_private.operations o where id=(select operation_id from media_operations_private.dispatches where job_id='+lit(receipt['jobId'])+')')==native)
 h.record('accepted_job_not_reopened',call('claim_media_dispatch',KEY,receipt['jobId'],str(uuid.uuid4())) is None)
 # Real provider erasure scrubs the accepted job; subsequent billing cannot
 # restore the original receipt, rich job, pin or compatibility.
 erase_policy='synthetic-billing-erasure-v1'
 h.sql("insert into fb_erasure_private.policies values("+lit(erase_policy)+",true,3600,fb_erasure_private.fields(),'synthetic-disposable-approval','approved-access-review','approved-manual-resolution');")
 erase_scope={'kind':'provider_deletion','appId':'12345','providers':['facebook','meta'],'providerUserId':'9000','includePlatformAccountIds':True,'requestDigest':'d'*64,'policyVersion':erase_policy}
 erasure=call('fb_erase_begin',erase_scope);erased=call('fb_erase_finalize',erasure['operationId'],erase_scope);assert erased['localErasureComplete']
 erased_before=frozen(fresh);erased_marker=compatibility(fresh);change('after-provider-erasure')
 h.record('actual_erasure_then_billing_no_rich_restoration',not readable(fresh) and frozen(fresh)==erased_before and compatibility(fresh)==erased_marker and h.query('select count(*) from publish_jobs where id='+lit(receipt['jobId']))=='0' and h.query('select count(*) from connections where id='+lit(CONNS[0]))=='0')
 h.record('late_receipt_after_erasure_not_readopted',accept(receipt,nonce)['state']=='conflict' and frozen(fresh)==erased_before)
 # Explicit unknown upload signing remains an independent unresolved obligation.
 sign_unknown,_=make_asset(sign=False);assert call('record_media_upload_sign',KEY,sign_unknown,{'outcome':'unknown'})['state']=='unknown'
 unknown_marker=compatibility(sign_unknown);unknown_before=h.query('select row_to_json(u) from media_operations_private.upload_signing u where asset_id='+lit(sign_unknown));change('sign-unknown-held')
 h.record('unknown_upload_signing_not_revalidated_or_released',not readable(sign_unknown) and compatibility(sign_unknown)==unknown_marker and h.query('select row_to_json(u) from media_operations_private.upload_signing u where asset_id='+lit(sign_unknown))==unknown_before and call('claim_media_cleanup',KEY,sign_unknown,str(uuid.uuid4())) is None)
 # Pending uploads and any missing epoch are deliberately not upgraded.
 pending,_=make_asset(sign=False);pm=compatibility(pending);change('pending-held')
 h.record('pending_upload_not_revalidated',not readable(pending) and compatibility(pending)==pm)
 gap,_=make_asset();h.sql('select fb_lifecycle_private.advance('+lit(OWNER)+');');change('after-nonbilling-gap')
 h.record('missing_nonbilling_epoch_never_bridged',not readable(gap))
 # Current key ownership and fingerprint checks remain mandatory.
 foreign,_=make_asset();h.sql('begin;alter table api_keys disable trigger zz_fb_lifecycle_final_guard;update api_keys set key_fingerprint=repeat(chr(101),64) where id='+lit(KEY)+';alter table api_keys enable trigger zz_fb_lifecycle_final_guard;commit;')
 h.record('changed_fingerprint_not_adopted',not readable(foreign))
 h.sql('begin;alter table api_keys disable trigger zz_fb_lifecycle_final_guard;update api_keys set key_fingerprint='+lit(FP)+' where id='+lit(KEY)+';alter table api_keys enable trigger zz_fb_lifecycle_final_guard;commit;')
 # Owner record can be deleted, but a copied nonce cannot revive old assets.
 reincarnated,_=make_asset();old_owner=json.loads(h.query('select row_to_json(o) from fb_lifecycle_private.owners o where owner_id='+lit(OWNER)))
 h.sql('delete from fb_lifecycle_private.owners where owner_id='+lit(OWNER)+';insert into fb_lifecycle_private.owners(owner_id,epoch,phase,media_incarnation)values('+','.join(map(lit,[OWNER,old_owner['epoch'],'active',old_owner['media_incarnation']]))+');')
 h.record('owner_delete_recreate_forces_new_incarnation',h.query('select media_incarnation from fb_lifecycle_private.owners where owner_id='+lit(OWNER))!=old_owner['media_incarnation'] and not readable(reincarnated))
 h.record('incarnation_cannot_be_reset',h.sql('update fb_lifecycle_private.owners set media_incarnation='+lit(old_owner['media_incarnation'])+' where owner_id='+lit(OWNER),False).returncode!=0)
 change('after-owner-recreate')
 h.record('billing_cannot_bridge_recreated_owner',not readable(reincarnated))
 # Direct marker/alias manipulation is denied for every non-owner role.
 for role in ['anon','authenticated','service_role']:
  h.record(role+'_marker_write_denied',h.sql('set role '+role+';update media_operations_private.billing_compatibility set compatible_epoch=999;',False).returncode!=0)
  h.record(role+'_alias_execute_denied',h.sql('set role '+role+";select fb_lifecycle_private.apply_key_mutation_before_media_billing(null,null,'key_billing');",False).returncode!=0)
  h.record(role+'_seed_execute_denied',h.sql('set role '+role+';select media_operations_private.seed_billing_compatibility();',False).returncode!=0)
 # Revocation still wins against fresh reuse and later billing cannot revive it.
 revoked,_=make_asset();before=compatibility(revoked);assert call('fb_lifecycle_revoke_key',KEY,OWNER)['changed']==1
 h.record('revoke_does_not_mint_compatibility',not readable(revoked) and compatibility(revoked)==before)
 current=billing();rejected=call('fb_lifecycle_compare_billing',KEY,OWNER,current,{**current,'syntheticBillingMarker':'revoked'})
 h.record('revoked_billing_cannot_revive',rejected['changed']==0 and not readable(revoked))
 h.record('final_coverage_not_fabricated',call('fb_lifecycle_readiness')['coverageComplete'] is False)
h.run_suite(exercise)
