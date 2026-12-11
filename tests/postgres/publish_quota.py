#!/usr/bin/env python3
"""Shared publish capacity: disposable socket-only PG16/17, no real provider calls."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json,hashlib,uuid,datetime,subprocess,time
import re as regex
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='10000000-0000-4000-8000-000000000001'
def lit(v):return 'NULL' if v is None else "'"+str(v).replace("'","''")+"'"
def js(v):return json.dumps(v,separators=(',',':'))
def invoke(name,*args):
 vals=[js(x) if isinstance(x,(dict,list)) else x for x in args]
 return 'set role service_role;select coalesce(to_jsonb(public.publish_quota_'+name+'('+','.join(map(lit,vals))+")),'null'::jsonb);"
def call(name,*args):return json.loads(h.query(invoke(name,*args)))
def policy(key):return json.loads(h.query("select coalesce(publish_quota_private.policy_for_locked_key("+lit(key)+"),'null'::jsonb);"))
def fp(key):return hashlib.sha256(('synthetic-'+key).encode()).hexdigest()
def seed(key,plan='pro',source='stripe',owner=OWNER,count=0,platforms=None,trial=False,status='active'):
 now=datetime.datetime.now(datetime.timezone.utc);period=now.replace(day=1,hour=0,minute=0,second=0,microsecond=0).isoformat(timespec='milliseconds').replace('+00:00','Z')
 billing={'plan':plan,'source':source,'status':status,'updatedAt':now.isoformat()}
 if trial:billing['trialExpiresAt']=(now+datetime.timedelta(days=1)).isoformat()
 usage={'periodStart':period,'publishAttempts':count,'platformTypes':platforms or [],'trialPublishAttempts':299 if trial else 0}
 h.sql('insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing,usage) values('+','.join(map(lit,[key,owner,'Synthetic','hash-'+key,'sf_',fp(key),js(billing),js(usage)]))+');')
def job(key,name,platform='facebook',kind='initial',status='queued',scheduled=False,command=None,owner=OWNER):
 request={'accountId':'synthetic-account','platform':platform,'text':'Synthetic publish '+name+'.'}
 if kind=='strict':
  connection=str(uuid.uuid4());credentials={'synthetic':True};request={'accountId':connection,'connectionId':connection,'platform':platform,'text':'Synthetic publish '+name+'.','mediaUrls':[],'reviewedTarget':{'kind':'page','id':'123'},'pageId':'123'}
  h.sql('insert into connections(id,api_key_id,provider,handle,credentials) values('+','.join(map(lit,[connection,fp(key),'meta','Synthetic strict',js(credentials)]))+');')
  version=h.query('select updated_at from connections where id='+lit(connection)+';')
  bodyhash=hashlib.sha256(json.dumps(request,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
  args=[key,hashlib.sha256(name.encode()).hexdigest(),bodyhash,name,js({**request,'provider':'meta'}),fp(key),version,js(credentials)]
  h.sql('set role service_role;select public.claim_strict_publish('+','.join(map(lit,args))+');')
  return {'keyId':key,'keyFingerprint':fp(key),'ownerId':owner,'jobId':name,'kind':kind,'commandKey':command,'platform':platform},request
 if kind=='initial':
  actor={'keyId':key,'keyFingerprint':fp(key),'ownerId':owner}
  mapped=call('command_admit',actor,'fixture-'+name,request,[{'index':0,'request':request}])
  assert mapped['status']=='admitted',mapped
  name=mapped['targets'][0]['jobId']
  return {**actor,'jobId':name,'kind':kind,'commandKey':command,'platform':platform},request
 at=(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(seconds=5)).isoformat() if scheduled else None
 if at:request['scheduledAt']=at
 h.sql('insert into publish_jobs(id,api_key_id,account_id,platform,text,status,provider,original_request,scheduled_at) values('+','.join(map(lit,[name,key,'synthetic-account',platform,request['text'],status,'pending',js(request),at]))+');')
 return {'keyId':key,'keyFingerprint':fp(key),'ownerId':owner,'jobId':name,'kind':kind,'commandKey':command,'platform':platform},request
def reserve(s,r):
 i=call('inspect',s,r)
 return call('reserve',s,r,i['snapshotHash'],policy(s['keyId'])) if i else None
def begin(a):
 i=call('inspect_operation',a['operationId'],a['admissionToken'])
 return call('begin',a['operationId'],a['admissionToken'],i['snapshotHash'],policy(i['scope']['keyId'])) if i else None
def accept(d,post='synthetic-native',status='published'):
 return call('accept',d['operationId'],d['dispatchToken'],{'provider':'synthetic','providerPostId':post,'status':status})
def usage(key):return json.loads(h.query('select usage from api_keys where id='+lit(key)+';'))
def synthetic_usage(key,value):
 h.sql('begin;insert into publish_quota_private.usage_tickets(transaction_id,backend_pid,key_id,old_usage,new_usage) select txid_current(),pg_backend_pid(),id,usage,'+lit(js(value))+'::jsonb from api_keys where id='+lit(key)+' for update;update api_keys set usage='+lit(js(value))+'::jsonb where id='+lit(key)+';commit;')
def install_dependencies():
 for f in ['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql']:h.sql((ROOT/'supabase/migrations'/f).read_text())
def exercise():
 h.record('fresh_private_socket_database',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
 h.sql('create role anon;create role authenticated;create role service_role bypassrls;')
 install_dependencies()
 for key in ['normal','cancel','reclaim','late','replay','downgrade','revoked','receipt','future','policy','off','intake','xaccepted','xunknown','xrelease','xlost','denial','denialrace','denialreplay'] :seed(key)
 seed('last',count=2999);seed('trial',plan='free',source='dashboard',trial=True);seed('platform',plan='free',source='internal',platforms=['twitter']);seed('principal',plan='free',source='internal',owner=None)
 h.sql((ROOT/'tests/fixtures/publish-quota.sql').read_text())
 artifact=(ROOT/'tests/fixtures/publish-quota-policy-v1.json').read_text().strip()
 h.record('descriptor_exact_generated_bytes',h.query("select policy_hash=encode(sha256(convert_to(raw_descriptor,'UTF8')),'hex') and descriptor=raw_descriptor::jsonb and jsonb_array_length(descriptor->'rows')=400 from publish_quota_private.policy_descriptor")=='t' and json.loads(artifact)==json.loads(h.query('select descriptor from publish_quota_private.policy_descriptor')))
 # The whole initial command owns all mapped jobs before native dispatch.
 actor={'keyId':'intake','keyFingerprint':fp('intake'),'ownerId':OWNER}
 raw={'text':'One immutable command','targets':[{'accountId':'a','platform':'facebook'},{'accountId':'b','platform':'bluesky'}],'mediaAssetIds':['asset-original']}
 targets=[{'index':i,'request':{'text':raw['text'],**target,'mediaAssetIds':['asset-original']}} for i,target in enumerate(raw['targets'])]
 with ThreadPoolExecutor(max_workers=2) as pool:mapped=list(pool.map(lambda _:call('command_admit',actor,'same-initial-key',raw,targets),range(2)))
 h.record('initial_concurrent_command_maps_exactly_two_jobs',sorted(v['status'] for v in mapped)==['admitted','existing'] and mapped[0]['targets']==mapped[1]['targets'] and h.query("select count(*) from publish_jobs where api_key_id='intake'")=='2')
 recovered=call('command_lookup',actor,'same-initial-key',raw)
 h.record('initial_lost_response_readonly_recovers_same_mapping',recovered['status']=='existing' and recovered['targets']==mapped[0]['targets'] and h.query("select count(*) from publish_quota_private.operations where key_id='intake'")=='0')
 spoof={**actor,'jobId':recovered['targets'][0]['jobId'],'kind':'first_comment','commandKey':None,'platform':'facebook'}
 h.record('ordinary_job_cannot_impersonate_first_comment_lane',call('inspect',spoof,targets[0]['request']) is None and call('reserve',spoof,targets[0]['request'],'0'*64,policy('intake'))['status']=='unavailable' and h.query("select count(*) from publish_quota_private.operations where key_id='intake'")=='0')
 h.record('initial_changed_assets_conflict_without_new_jobs',call('command_lookup',actor,'same-initial-key',{**raw,'mediaAssetIds':['changed']})['status']=='conflict' and h.query("select count(*) from publish_jobs where api_key_id='intake'")=='2')
 changed_targets=[{'index':i,'request':t['request']} for i,t in enumerate(reversed(targets))]
 h.record('initial_changed_resolved_target_order_conflicts',call('command_admit',actor,'same-initial-key',raw,changed_targets)['status']=='conflict')
 h.record('initial_changed_raw_target_order_conflicts',call('command_lookup',actor,'same-initial-key',{**raw,'targets':list(reversed(raw['targets']))})['status']=='conflict')
 h.record('initial_foreign_actor_cannot_recover',call('command_lookup',{**actor,'ownerId':'foreign-owner'},'same-initial-key',raw)['status']=='unavailable')
 h.record('initial_readonly_status_recovers_original_mapping',call('command_status',actor,'same-initial-key')==recovered and call('command_status',{**actor,'ownerId':'foreign-owner'},'same-initial-key') is None and call('command_status',actor,'unknown-command') is None)
 h.record('initial_missing_command_key_rejected',call('command_admit',actor,None,raw,targets)['status']=='unavailable')
 h.record('initial_invalid_last_target_atomic_no_jobs',call('command_admit',actor,'invalid-last',raw,[targets[0],{'index':1,'request':{'text':'invalid'}}])['status']=='unavailable' and h.query("select count(*) from publish_jobs where api_key_id='intake'")=='2')
 # Independent sessions contend across all actual operation kinds for one capacity slot.
 pairs=[job('last','last-'+kind,kind=kind,status='scheduled' if kind=='scheduled' else 'queued',scheduled=kind=='scheduled') for kind in ['initial','strict','scheduled']]
 with ThreadPoolExecutor(max_workers=3) as pool:admissions=list(pool.map(lambda p:reserve(*p),pairs))
 h.record('cross_kind_final_slot_one_reservation',sum(a is not None and a['status']=='reserved' for a in admissions)==1)
 for pair,a in zip(pairs,admissions):
  if a['status']!='reserved':h.record('final_slot_loser_denied_'+pair[0]['kind'],reserve(*pair)['status']=='denied')
 win=next(a for a in admissions if a['status']=='reserved');d=begin(win);assert d['status']=='dispatch'
 with ThreadPoolExecutor(max_workers=2) as pool:accepted=list(pool.map(lambda _:accept(d),range(2)))
 h.record('duplicate_accept_one_projection_and_ledger',all(a['status']=='accounted' for a in accepted) and usage('last')['publishAttempts']==3000 and h.query('select count(*) from publish_quota_private.accounting_entries where key_id=\'last\'')=='1')
 h.record('receipt_conflict_no_second_count',accept(d,'different-native')['status']=='conflict' and usage('last')['publishAttempts']==3000)
 # Reserved platform union, including service-principal quotas, is authoritative.
 p1=job('platform','platform-one','facebook');p2=job('platform','platform-two','bluesky')
 with ThreadPoolExecutor(max_workers=2) as pool:ps=list(pool.map(lambda p:reserve(*p),[p1,p2]))
 h.record('reserved_platform_union_blocks_competing_final_type',sum(x['status']=='reserved' for x in ps)==1 and reserve(*(p2 if ps[0]['status']=='reserved' else p1))['status']=='denied')
 sp,rp=job('principal','principal-one',owner=None);ap=reserve(sp,rp);h.record('service_principal_without_auth_user_preserved',ap['status']=='reserved' and accept(begin(ap))['status']=='accounted' and usage('principal')['publishAttempts']==1)
 # Trial reservations do not disappear on monthly boundaries.
 st,rt=job('trial','trial-one');at=reserve(st,rt);assert at['status']=='reserved'
 st2,rt2=job('trial','trial-two');h.record('trial_last_slot_reserved',reserve(st2,rt2)['status']=='denied')
 h.sql('update publish_quota_private.operations set period_start=period_start-interval \'1 month\' where operation_id='+lit(at['operationId'])+';')
 h.record('prior_month_unknown_trial_reservation_still_held',reserve(st2,rt2)['status']=='denied')
 # Scheduling intake reserves nothing; reserve remains discoverable until begin.
 ss,rs=job('normal','scheduled-one',kind='scheduled',status='scheduled',scheduled=True);ins=call('inspect_scheduled',ss['jobId']);assert ins['scope']==ss
 a=reserve(ss,rs);h.record('scheduled_reserve_leaves_due_job_discoverable',a['status']=='reserved' and h.query("select status from publish_jobs where id='scheduled-one'")=='scheduled')
 d=begin(a);h.record('scheduled_begin_atomically_marks_queued',d['status']=='dispatch' and h.query("select status from publish_jobs where id='scheduled-one'")=='queued')
 h.record('accepted_queued_upload_counts_once',accept(d,status='queued')['status']=='accounted' and usage('normal')['publishAttempts']==1)
 sf,rf=job('future','future-one',kind='scheduled',status='scheduled',scheduled=True);h.sql("update publish_jobs set scheduled_at=clock_timestamp()+interval '1 day' where id='future-one';")
 h.record('future_intake_has_no_reservation',call('inspect_scheduled','future-one') is None and call('inspect',sf,rf) is None and h.query("select count(*) from publish_quota_private.operations where key_id='future'")=='0')
 # Only expired never-begun reservations may be fenced and reclaimed.
 sc,rc=job('reclaim','reclaim-one');old=reserve(sc,rc);old_inspect=call('inspect_operation',old['operationId'],old['admissionToken']);h.sql('update publish_quota_private.operations set expires_at=clock_timestamp()-interval \'1 second\' where operation_id='+lit(old['operationId'])+';')
 new=reserve(sc,rc);h.record('expired_reserved_fenced_takeover',new['status']=='reserved' and new['admissionToken']!=old['admissionToken'] and call('inspect_operation',old['operationId'],old['admissionToken']) is None)
 h.record('stale_takeover_token_cannot_dispatch_or_release',call('begin',old['operationId'],old['admissionToken'],old_inspect['snapshotHash'],policy('reclaim'))['status']=='unavailable' and call('cancel',old['operationId'],old['admissionToken']) is None and call('status',sc)['state']=='reserved' and call('inspect_operation',new['operationId'],new['admissionToken']) is not None)
 dn=begin(new);call('unknown',dn['operationId'],dn['dispatchToken']);h.sql('update publish_quota_private.operations set expires_at=clock_timestamp()-interval \'1 year\' where operation_id='+lit(dn['operationId'])+';')
 h.record('unknown_never_ttl_reclaimed',reserve(sc,rc)['status']=='existing' and call('cancel',new['operationId'],new['admissionToken'])['state']=='unknown')
 # Cancellation and begin serialize; exactly one wins.
 sx,rx=job('cancel','cancel-one',kind='scheduled',status='scheduled',scheduled=True);ax=reserve(sx,rx)
 with ThreadPoolExecutor(max_workers=2) as pool:
  f=pool.submit(begin,ax);g=pool.submit(call,'cancel_job',sx);br,cr=f.result(),g.result()
 state=call('status',sx)['state'];h.record('cancel_dispatch_single_linearization',state in('released','dispatched') and not(br and br.get('status')=='dispatch' and cr.get('status')=='canceled'))
 # Canonical policy and current key authority, not caller-adjustable numeric limits.
 sk,rk=job('policy','policy-one');ik=call('inspect',sk,rk);pk=policy('policy')
 for field,value in [('monthlyLimit',None),('version',2),('policyHash','0'*64),('validUntil',9007199254740991)]:
  h.record('reject_relaxed_or_stale_policy_'+field,call('reserve',sk,rk,ik['snapshotHash'],{**pk,field:value})['status']=='denied')
 sd,rd=job('downgrade','downgrade-one');ad=reserve(sd,rd);h.sql("update api_keys set billing=billing||'{\"status\":\"unpaid\"}'::jsonb where id='downgrade';")
 h.record('billing_invalidates_before_send',begin(ad)['status']=='denied')
 sv,rv=job('revoked','revoked-one');av=reserve(sv,rv);dv=begin(av);h.sql("update api_keys set revoked_at=clock_timestamp() where id='revoked';")
 h.record('historical_accepted_accounting_after_revoke_no_send_permission',accept(dv)['status']=='accounted' and call('inspect',sv,rv) is None)
 # Stored policy/usage corruption fails closed, rather than accepting relaxed limits.
 original_billing=json.loads(h.query("select billing from api_keys where id='off'"))
 for field,value in [('plan','unknown'),('status',None),('source',42),('trialExpiresAt','not-a-time'),('graceUntil',None)]:
  h.sql("update api_keys set billing="+lit(js({**original_billing,field:value}))+"::jsonb where id='off';")
  h.record('malformed_stored_billing_'+field,policy('off') is None)
 h.sql("update api_keys set billing="+lit(js(original_billing))+"::jsonb where id='off';")
 for value in [-1,0.5,9007199254740992,'1',None]:
  bad={**usage('off'),'publishAttempts':value}
  h.record('unsafe_usage_rejected_'+str(value),h.query('select publish_quota_private.normalized_usage('+lit(js(bad))+"::jsonb,publish_quota_private.month_start(clock_timestamp())) is null;")=='t')
 h.record('descriptor_tamper_fails_closed',h.query("begin;update publish_quota_private.policy_descriptor set policy_hash=repeat('0',64);select publish_quota_private.policy_for_locked_key('off') is null;rollback;")=='t')
 h.sql("update api_keys set billing=billing||jsonb_build_object('plan','free','source','dashboard','trialExpiresAt',to_char(clock_timestamp()-interval '1 millisecond','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) where id='off';")
 h.record('expired_trial_has_no_capacity',policy('off')['allowed'] is False)
 h.sql("update api_keys set billing="+lit(js(original_billing))+"::jsonb where id='off';")
 # Preserve accepted obligation even when projection write fails, then repair only accounting.
 se,re=job('receipt','receipt-one');ae=reserve(se,re);de=begin(ae)
 h.record('null_status_receipt_rejected',call('accept',de['operationId'],de['dispatchToken'],{'provider':'synthetic','providerPostId':'bad','status':None})['status']=='conflict' and call('status',se)['state']=='dispatched')
 h.sql("create function public.fixture_usage_failure() returns trigger language plpgsql as $$begin if new.id='receipt' then raise exception 'synthetic_projection_failure';end if;return new;end$$;create trigger zz_fixture_usage_failure after update of usage on api_keys for each row execute function public.fixture_usage_failure();")
 ar=accept(de);h.record('accepted_obligation_survives_projection_failure',ar['status']=='pending' and ar['receipt']['state']=='accepted' and h.query("select count(*) from publish_quota_private.accounting_entries where key_id='receipt'")=='0')
 h.sql('drop trigger zz_fixture_usage_failure on api_keys;')
 h.record('accounting_only_repair',call('account',de['operationId'])['status']=='accounted' and call('account',de['operationId'])['status']=='accounted' and usage('receipt')['publishAttempts']==1)
 # No raw service usage write, private ticket minting or caller-controlled GUC bypass.
 for statement in ["update api_keys set usage='{\"publishAttempts\":9}' where id='off'", "insert into publish_quota_private.usage_tickets(transaction_id,backend_pid,key_id,old_usage,new_usage) values(txid_current(),pg_backend_pid(),'off','{}','{}')", "set local app.publish_quota_ticket='yes';update api_keys set usage='{\"publishAttempts\":9}' where id='off'"]:
  h.record('service_cannot_bypass_usage_guard_'+str(len(h.RESULTS)),h.sql('begin;set role service_role;'+statement+';rollback;',False).returncode!=0)
 h.record('all_consumed_usage_tickets_deleted',h.query('select count(*) from publish_quota_private.usage_tickets')=='0')
 for role in ['anon','authenticated']:h.record(role+'_quota_rpc_denied',h.sql('set role '+role+';select public.publish_quota_status('+lit(js(sk))+'::jsonb);',False).returncode!=0)
 h.record('no_historical_per_job_receipts_in_cutover',h.query("select count(*) from publish_quota_private.accounting_entries where key_id='last'")=='1' and json.loads(h.query("select usage from publish_quota_private.cutover_baselines where key_id='last'"))['publishAttempts']==2999)
 # An old captured period settles without clobbering a newer projection.
 sl,rl=job('late','late-one');al=reserve(sl,rl);dl=begin(al)
 h.sql('update publish_quota_private.operations set period_start=period_start-interval \'1 month\' where operation_id='+lit(dl['operationId'])+';')
 synthetic_usage('late',{**usage('late'),'publishAttempts':37,'platformTypes':['twitter'],'trialPublishAttempts':9})
 h.record('late_old_month_does_not_reset_current_month',accept(dl)['status']=='accounted' and usage('late')['publishAttempts']==37 and usage('late')['platformTypes']==['twitter'])
 # Explicit replay is a new operation only for a safe terminal predecessor.
 sr,rr=job('replay','replay-one');a=reserve(sr,rr);d=begin(a);accept(d);h.sql("update publish_jobs set status='published' where id="+lit(sr['jobId'])+';')
 replay={**sr,'kind':'replay','commandKey':'explicit-replay-1'};a2=reserve(replay,rr);assert a2['status']=='reserved';d2=begin(a2);accept(d2,'second-native')
 h.record('explicit_replay_new_operation_counted',a2['operationId']!=a['operationId'] and usage('replay')['publishAttempts']==2 and reserve(replay,rr)['status']=='existing')
 h.record('new_authorized_same_content_not_permanently_deduped',reserve({**replay,'commandKey':'explicit-replay-2'},rr)['status']=='reserved')
 failed,fr=job('replay','historical-failed',status='failed',kind='replay',command='unsafe-history')
 h.record('historical_ambiguous_failed_not_invented_safe',reserve(failed,fr)['status']=='conflict')
 # X settlement composes existing idempotent ledger operations; never native retry.
 def xreserve(scope,admission):
  result=json.loads(h.query('set role service_role;select to_jsonb(r) from public.reserve_social_fanout_x_usage('+lit(scope['keyId'])+','+lit(admission['operationId'])+",'text') r;"))
  assert result['allowed'],result
 def xfinal(operation,state):
  return h.query('set role service_role;select public.finalize_social_fanout_x_usage('+lit(operation)+','+lit(state)+');')
 def xstate(operation):return h.query('select status from social_fanout_x_usage_reservations where reservation_id='+lit(operation)+';')
 xa,xr=job('xaccepted','x-accepted','twitter');a=reserve(xa,xr)
 h.record('x_requires_confirmed_existing_reservation_before_send',begin(a)['status']=='denied')
 xreserve(xa,a);assert call('bind_x',a['operationId'],a['admissionToken'])['status']=='bound'
 d=begin(a);accept(d)
 h.record('x_known_accept_has_durable_commit_obligation',{'operationId':a['operationId'],'action':'commit'} in call('x_due',None,100) and xstate(a['operationId'])=='reserved')
 xfinal(a['operationId'],'consumed');xfinal(a['operationId'],'consumed')
 h.record('x_commit_repeated_only_existing_settlement',xstate(a['operationId'])=='consumed' and all(x['operationId']!=a['operationId'] for x in call('x_due',None,100)))
 xu,ru=job('xunknown','x-unknown','twitter');u=reserve(xu,ru);xreserve(xu,u);call('bind_x',u['operationId'],u['admissionToken']);du=begin(u);call('unknown',du['operationId'],du['dispatchToken'])
 h.record('x_unknown_no_guessed_commit_or_refund',xstate(u['operationId'])=='reserved' and all(x['operationId']!=u['operationId'] for x in call('x_due',None,100)))
 xl,rl=job('xlost','x-reserve-lost','twitter');l=reserve(xl,rl);xreserve(xl,l);call('cancel',l['operationId'],l['admissionToken'])
 h.record('x_lost_reserve_response_retains_unknown_credit',xstate(l['operationId'])=='reserved' and all(x['operationId']!=l['operationId'] for x in call('x_due',None,100)))
 xs,rs=job('xrelease','x-safe-release','twitter');a=reserve(xs,rs);xreserve(xs,a);call('bind_x',a['operationId'],a['admissionToken']);call('cancel',a['operationId'],a['admissionToken'])
 h.record('x_never_dispatched_exact_release_obligation',{'operationId':a['operationId'],'action':'release'} in call('x_due',None,100))
 xfinal(a['operationId'],'released');xfinal(a['operationId'],'released')
 h.record('x_undispatched_release_idempotent_no_native_permission',xstate(a['operationId'])=='released' and call('status',xs)['state']=='released')
 # A stale guarded process still observes durable HOLD at mutation boundaries.
 hold_scope,hold_request=job('off','hold-before-begin');hold_admission=reserve(hold_scope,hold_request)
 held_actor={'keyId':'off','keyFingerprint':fp('off'),'ownerId':OWNER}
 h.sql("update publish_quota_private.control set mode='hold' where singleton;")
 h.record('durable_hold_blocks_already_reserved_begin',begin(hold_admission)['code']=='quota_hold' and call('status',hold_scope)['state']=='reserved')
 h.record('hold_existing_command_read_allowed',call('command_lookup',held_actor,'fixture-hold-before-begin',hold_request)['status']=='existing')
 h.record('hold_new_command_no_job',call('command_admit',held_actor,'hold-new',hold_request,[{'index':0,'request':hold_request}])['code']=='quota_hold' and h.query("select count(*) from publish_quota_private.commands where key_id='off' and request_key='hold-new'")=='0')
 h.record('hold_proven_undispatched_cancel_allowed',call('cancel',hold_admission['operationId'],hold_admission['admissionToken'])['state']=='released')
 h.record('hold_accounting_only_idempotency_allowed',call('account',de['operationId'])['status']=='accounted')
 h.record('service_cannot_change_durable_hold',h.sql("set role service_role;update publish_quota_private.control set mode='guarded';",False).returncode!=0)
 h.sql("update publish_quota_private.control set mode='guarded' where singleton;")
 # Prove HOLD transition blocks on a committed-admission decision, not a racy read.
 race_scope,race_request=job('off','hold-race');race_admission=reserve(race_scope,race_request);race_inspect=call('inspect_operation',race_admission['operationId'],race_admission['admissionToken'])
 decision=invoke('begin',race_admission['operationId'],race_admission['admissionToken'],race_inspect['snapshotHash'],policy('off'))
 with ThreadPoolExecutor(max_workers=2) as pool:
  dispatch_tx=pool.submit(h.sql,"begin;set local application_name='quota_hold_admission';"+decision+"select pg_sleep(1);commit;")
  deadline=time.monotonic()+3
  while time.monotonic()<deadline and h.query("select exists(select 1 from pg_stat_activity where application_name='quota_hold_admission' and wait_event_type='Timeout')")!='t':time.sleep(.01)
  transition=pool.submit(h.sql,"set application_name='quota_hold_transition';update publish_quota_private.control set mode='hold' where singleton;")
  blocked=False;deadline=time.monotonic()+2
  while time.monotonic()<deadline and not transition.done():
   if h.query("select exists(select 1 from pg_stat_activity where application_name='quota_hold_transition' and wait_event_type='Lock')")=='t':blocked=True;break
   time.sleep(.01)
  dispatch_tx.result();transition.result()
 h.record('durable_hold_transition_serializes_with_begin',blocked and call('status',race_scope)['state']=='dispatched')
 h.sql("update publish_quota_private.control set mode='guarded' where singleton;")

 # Historical unmapped queued work has no proof that native sending never began.
 historical,hr=job('denial','historical-queued-no-operation',kind='scheduled',status='queued',scheduled=True)
 h.record('legacy_queued_without_admission_not_adopted',call('inspect_scheduled',historical['jobId']) is None and call('inspect',historical,hr) is None and call('reject_undispatched',historical,hr,'validation_failed',None)['status']=='unavailable' and h.query('select count(*) from publish_quota_private.operations where job_id='+lit(historical['jobId']))=='0')
 # A definitive no-send decision is operation-bound and cannot later auto-send.
 ds,dr=job('denial','known-rejection');before_usage=usage('denial')
 decision=call('reject_undispatched',ds,dr,'quota_capacity_exhausted',None)
 h.record('no_send_decision_persisted_before_definitive_response',decision=={'status':'rejected','jobId':ds['jobId'],'disposition':'rejected'} and call('status',ds)['state']=='released' and usage('denial')==before_usage)
 h.record('lost_no_send_response_same_decision_no_new_operation',call('reject_undispatched',ds,dr,'quota_capacity_exhausted',None)==decision)
 h.record('known_rejection_not_auto_recovered_after_capacity_available',ds['jobId'] not in call('intake_due',None,25) and reserve(ds,dr)['status']=='existing' and h.query('select status from publish_jobs where id='+lit(ds['jobId']))=='action_required')
 scheduled,sr=job('denial','scheduled-held',kind='scheduled',status='scheduled',scheduled=True)
 scheduled_at=h.query('select scheduled_at from publish_jobs where id='+lit(scheduled['jobId']))
 held=call('reject_undispatched',scheduled,sr,'quota_capacity_exhausted',None)
 h.record('scheduled_no_send_requires_deliberate_resume_retains_time',held['disposition']=='scheduled_hold' and h.query('select status from publish_jobs where id='+lit(scheduled['jobId']))=='action_required' and h.query('select scheduled_at from publish_jobs where id='+lit(scheduled['jobId']))==scheduled_at and 'scheduled' in h.query('select error_message from publish_jobs where id='+lit(scheduled['jobId'])).lower())
 # Existing reservations require the current exact claimant token, including after takeover.
 ts,tr=job('denial','rejection-takeover');old=reserve(ts,tr)
 h.record('null_no_send_token_cannot_cancel_other_reservation',call('reject_undispatched',ts,tr,'validation_failed',None)['status']=='pending' and call('status',ts)['state']=='reserved')
 h.sql("update publish_quota_private.operations set expires_at=clock_timestamp()-interval '1 second' where operation_id="+lit(old['operationId'])+';')
 current=reserve(ts,tr)
 h.record('stale_no_send_token_cannot_cancel_takeover',call('reject_undispatched',ts,tr,'validation_failed',old['admissionToken'])['status']=='pending' and call('status',ts)['state']=='reserved')
 current_decision=call('reject_undispatched',ts,tr,'validation_failed',current['admissionToken']);after_decision=begin(current)
 h.record('current_no_send_token_fences_delayed_begin',current_decision['status']=='rejected' and after_decision['status']=='existing' and after_decision['receipt']['state']=='released' and after_decision['receipt']['operationId']==current['operationId'] and 'dispatchToken' not in after_decision and call('status',ts)['state']=='released')
 # Concurrent rejection and reservation serialize: rejection wins OR reservation remains owned.
 rs,rr=job('denialrace','rejection-reserve-race');ri=call('inspect',rs,rr)
 with ThreadPoolExecutor(max_workers=2) as pool:
  reserve_future=pool.submit(call,'reserve',rs,rr,ri['snapshotHash'],policy('denialrace'))
  reject_future=pool.submit(call,'reject_undispatched',rs,rr,'validation_failed',None)
  reserve_result=reserve_future.result();reject_result=reject_future.result()
 state=call('status',rs)['state']
 h.record('no_send_vs_reservation_has_single_atomic_winner',(reject_result['status']=='rejected' and state=='released' and reserve_result['status']!='reserved') or (reject_result['status']=='pending' and state=='reserved' and reserve_result['status']=='reserved'))
 # Rejecting a new authorized replay never rewrites the already successful parent.
 ps,pr=job('denialreplay','successful-parent');pd=begin(reserve(ps,pr));accept(pd,'existing-success')
 h.sql("update publish_jobs set status='published',provider_post_id='existing-success' where id="+lit(ps['jobId'])+';')
 replay_scope={**ps,'kind':'replay','commandKey':'new-explicit-replay'}
 replay_decision=call('reject_undispatched',replay_scope,pr,'quota_capacity_exhausted',None)
 h.record('rejected_replay_preserves_successful_parent_and_original_receipt',replay_decision['status']=='rejected' and h.query("select status||':'||provider_post_id from publish_jobs where id="+lit(ps['jobId']))=='published:existing-success' and call('status',ps)['state']=='accounted' and call('status',replay_scope)['state']=='released')

 legacy,lr=job('replay','historical-published-empty',status='published',kind='replay',command='legacy-empty')
 h.record('legacy_published_without_native_receipt_held',reserve(legacy,lr)['status']=='conflict')
 h.sql("update publish_jobs set provider_post_id='known-native-receipt' where id='historical-published-empty';")
 h.record('legacy_known_published_explicit_replay_preserved',reserve(legacy,lr)['status']=='reserved')
 h.record('source_only_no_lifecycle_coverage_assertion',h.query("select not exists(select 1 from pg_namespace where nspname='fb_lifecycle_private')")=='t')


def exercise_bridge():
 # Global worker discovery must not consume unfinished commands from SQL assertion scenarios.
 # A second fresh socket-only cluster preserves real all-key discovery and exact send counts.
 h.record('bridge_fresh_private_socket_database',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
 h.sql('create role anon;create role authenticated;create role service_role bypassrls;')
 install_dependencies()
 h.sql((ROOT/'tests/fixtures/publish-quota.sql').read_text())
 h.record('bridge_has_no_existing_commands_or_jobs',h.query('select not exists(select 1 from publish_jobs) and not exists(select 1 from publish_quota_private.commands)')=='t')
 # Actual createApp/shared coordinator with synthetic providers and this disposable DB.
 bridge_env={**h.ENV,'PUBLISH_QUOTA_PSQL':json.dumps([str(x) for x in h.PSQL])}
 bridge=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/publish_quota_bridge.ts')],cwd=ROOT,env=bridge_env,capture_output=True,text=True,timeout=90)
 if bridge.returncode:
  for line in (bridge.stdout+'\n'+bridge.stderr).splitlines():
   if regex.fullmatch(r'QUOTA_BRIDGE_(?:FAILURE stage=[a-z_]+ category=[a-z_]+|COUNTS actual=(?:unknown|[0-9]{1,7}) expected=(?:unknown|[0-9]{1,7})|RPC name=[a-z_]+ state=[a-z_]+|HTTP status=[1-5][0-9]{2})',line):print(line,flush=True)
 h.record('actual_application_worker_quota_bridge',bridge.returncode==0)


h.run_suite(exercise)
h.run_suite(exercise_bridge)
