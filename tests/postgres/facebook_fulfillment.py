#!/usr/bin/env python3
"""Disposable PostgreSQL fulfillment proof; synthetic billing only, no Stripe calls."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json,hashlib,time,subprocess,re,ast,uuid
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNER='81000000-0000-4000-8000-000000000001'
OTHER='81000000-0000-4000-8000-000000000002'
COMP='81000000-0000-4000-8000-000000000009'
STAMP='2026-11-01T20:00:00Z'
CATALOG_COMP="CREATE OR REPLACE FUNCTION public.comp_test_account_billing()\n RETURNS trigger\n LANGUAGE plpgsql\nAS $function$\nBEGIN\n  IF NEW.user_id = '81000000-0000-4000-8000-000000000009' THEN\n    NEW.billing := coalesce(NEW.billing,'{}'::jsonb) || jsonb_build_object('plan','builder','source','comp','status','active');\n  END IF;\n  RETURN NEW;\nEND $function$\n"
CATALOG_ATTACH="CREATE OR REPLACE FUNCTION public.attach_test_account_connections()\n RETURNS trigger\n LANGUAGE plpgsql\nAS $function$\nBEGIN\n  IF NEW.user_id = '81000000-0000-4000-8000-000000000009' AND NEW.key_fingerprint IS NOT NULL THEN\n    BEGIN\n      WITH ranked AS (\n        SELECT id, row_number() OVER (PARTITION BY provider, handle ORDER BY created_at DESC) AS rn\n        FROM public.connections\n        WHERE status='active' AND api_key_id IN (SELECT key_fingerprint FROM public.api_keys WHERE user_id = NEW.user_id)\n      )\n      UPDATE public.connections c SET status='revoked', updated_at=now()\n      FROM ranked r WHERE c.id=r.id AND r.rn>1;\n\n      WITH ranked AS (\n        SELECT id, row_number() OVER (PARTITION BY provider, handle ORDER BY created_at DESC) AS rn\n        FROM public.connections\n        WHERE status='active' AND api_key_id IN (SELECT key_fingerprint FROM public.api_keys WHERE user_id = NEW.user_id)\n      )\n      UPDATE public.connections c SET api_key_id = NEW.key_fingerprint, updated_at=now()\n      FROM ranked r WHERE c.id=r.id AND r.rn=1 AND c.api_key_id <> NEW.key_fingerprint;\n    EXCEPTION WHEN OTHERS THEN\n      NULL; -- never block key creation\n    END;\n  END IF;\n  RETURN NEW;\nEND $function$\n"
def lit(x):return 'NULL' if x is None else "'"+str(x).replace("'","''")+"'"
def queryfn(name,*args):return 'set role service_role;select coalesce(to_jsonb(public.'+name+'('+','.join(lit(x) for x in args)+")),'null'::jsonb);"
def call(name,*args):return json.loads(h.query(queryfn(name,*args)))
def payload(key,session,owner=OWNER,event=None,mode='current',**kwargs):
    return {'mode':mode,'apiKeyId':key,'ownerId':owner,'checkoutSessionId':session,'plan':'pro','stripeCustomerId':'cus-'+key,'stripeSubscriptionId':'sub-'+key,'updatedAt':STAMP,'stripeEventId':event,'paidAt':STAMP if event else None,**({'currentStatus':'active','currentPlan':'pro','graceUntil':None} if mode=='current' else {}),**kwargs}
def fulfill(p):
    result=call('fb_lifecycle_fulfill_checkout',json.dumps(p))
    assert h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0'
    assert h.query('select count(*) from fb_lifecycle_private.fulfillment_admissions')=='0'
    return result
def epoch(owner=OWNER):return h.query('select epoch from fb_lifecycle_private.owners where owner_id='+lit(owner))
def bill(key):return json.loads(h.query('select billing from api_keys where id='+lit(key)))
def seed(key,owner=OWNER,billing=None):
    h.sql('insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values('+','.join(map(lit,[key,owner,'Synthetic','hash-'+key,'sf_',hashlib.sha256(key.encode()).hexdigest(),json.dumps(billing or {'plan':'starter','status':'trialing','source':'trial'})]))+');')
def exercise():
    h.record('fresh_isolated_database',h.query("select current_database()='postgres' and current_user='postgres' and session_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    for name in ['20260505000000_runtime_persistence.sql','20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260530000000_publish_jobs_api_key.sql','20260612090000_api_key_fingerprint.sql','20260619115918_publish_replay.sql','20260906010000_strict_publish_claim.sql','20260728060000_x_usage_credits.sql','20260728070000_x_usage_reservation_conflict_fix.sql','20260527010000_analytics_and_inbox.sql','20260812003000_analytics_key_identity.sql','20260825040000_campaign_attribution_receipts.sql','20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261023120822_musa_managed_workspaces.sql','20261101121556_linkedin_review_oauth_transaction.sql','20260812020000_checkout_fulfillment_integrity.sql','20260820220000_durable_paid_entitlement_receipts.sql','20260925010000_rebind_canceled_checkout_key.sql']:
        h.sql((ROOT/'supabase/migrations'/name).read_text())
    h.sql(CATALOG_COMP+';'+CATALOG_ATTACH+';create trigger trg_comp_test_account_billing before insert or update on api_keys for each row execute function public.comp_test_account_billing();create trigger trg_attach_test_account_connections after insert on api_keys for each row execute function public.attach_test_account_connections();')
    for owner in [OWNER,OTHER,COMP,'81000000-0000-4000-8000-000000000003']:h.sql('insert into auth.users(id) values('+lit(owner)+');')
    for key in ['trigger-count','duplicate','different','event-a','event-b','repair','rollback','revokerace','casrace','foreign','fence','owner-race']:seed(key)
    seed('unprotected','81000000-0000-4000-8000-000000000003')
    seed('other-event',OTHER)
    for key in ['quota-reserve','quota-begin','oauth-race']:seed(key,billing={'plan':'pro','status':'active','source':'stripe','updatedAt':STAMP})
    for key in ['comp','comp-noop','fulfillment-bridge-comp-legacy','fulfillment-bridge-comp-current']:seed(key,COMP)
    canceled={'plan':'pro','status':'canceled','source':'stripe','checkoutSessionId':'cs-old','stripeCustomerId':'cus-canceled','stripeSubscriptionId':'sub-old','updatedAt':STAMP}
    seed('canceled',billing=canceled);seed('stale',billing={**canceled,'stripeCustomerId':'cus-stale','checkoutSessionId':'cs-stale-old'})
    h.sql((ROOT/'tests/fixtures/facebook-lifecycle-l1.sql').read_text())
    for owner in [OWNER,OTHER,COMP]:h.sql('insert into fb_lifecycle_private.owners(owner_id) values('+lit(owner)+');')
    for name in ['facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql','facebook-first-comment-authority.sql','facebook-oauth-enrollment.sql','publish-quota.sql','facebook-lifecycle-fulfillment.sql']:h.sql((ROOT/'tests/fixtures'/name).read_text())
    # Disposable-only table ACL models ordinary service-role REST write access.
    h.sql('grant select,update(billing) on public.api_keys to service_role;')
    h.record('service_unprotected_update_preserved',h.sql("set role service_role;update api_keys set billing='{\"plan\":\"starter\",\"source\":\"manual\",\"status\":\"active\"}'::jsonb where id='unprotected';",False).returncode==0 and bill('unprotected')['source']=='manual')
    forged="begin;select fb_lifecycle_private.ticket('api_keys','comp','key_billing',to_jsonb(k),to_jsonb(k)||jsonb_build_object('billing','{\"plan\":\"pro\",\"source\":\"stripe\",\"status\":\"active\",\"syntheticMarker\":\"pre-comp-ticket\"}'::jsonb)) from api_keys k where id='comp';set local role service_role;update api_keys set billing='{\"plan\":\"pro\",\"source\":\"stripe\",\"status\":\"active\",\"syntheticMarker\":\"pre-comp-ticket\"}'::jsonb where id='comp';commit;"
    bad_ticket=h.sql(forged,False)
    h.record('protected_pre_comp_ticket_rejected_by_final_guard',bad_ticket.returncode!=0 and 'facebook_lifecycle_unsupported_write' in bad_ticket.stderr and bill('comp')['source']=='comp' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('billing_column_nullable_without_json_type_constraint',h.query("select not attnotnull from pg_attribute where attrelid='public.api_keys'::regclass and attname='billing'")=='t')
    h.record('comp_sql_null_matches_catalog',h.query('select fb_lifecycle_private.comp_billing_final('+lit(COMP)+",NULL) = jsonb_build_object('plan','builder','source','comp','status','active')")=='t')
    h.record('comp_json_null_matches_catalog_concat',h.query('select fb_lifecycle_private.comp_billing_final('+lit(COMP)+",'null'::jsonb) = ('null'::jsonb || jsonb_build_object('plan','builder','source','comp','status','active'))")=='t')
    h.record('ordinary_sql_json_null_remain_distinct',h.query('select fb_lifecycle_private.comp_billing_final('+lit(OWNER)+",NULL) is null and fb_lifecycle_private.comp_billing_final("+lit(OWNER)+",'null'::jsonb)='null'::jsonb")=='t')
    h.record('guard_last_actual_readiness',call('fb_lifecycle_fulfillment_readiness')['guardLast'] and call('fb_lifecycle_readiness')['strictGuards'] and not call('fb_lifecycle_readiness')['coverageComplete'])
    disabled_old=bill('foreign');disabled_epoch=epoch()
    h.sql('update fb_lifecycle_private.config set strict_guards=false where singleton;')
    try:
        disabled_attempt=h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(payload('foreign','cs-disabled-guards'))),False)
        h.record('disabled_strict_guards_no_mutation_or_ticket',not call('fb_lifecycle_readiness')['strictGuards'] and disabled_attempt.returncode!=0 and 'facebook_fulfillment_guards_disabled' in disabled_attempt.stderr and bill('foreign')==disabled_old and epoch()==disabled_epoch and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0' and h.query('select count(*) from fb_lifecycle_private.fulfillment_admissions')=='0')
    finally:
        h.sql('update fb_lifecycle_private.config set strict_guards=true where singleton;')
    h.record('strict_guards_restored',call('fb_lifecycle_readiness')['strictGuards'])
    # Reconstruct each original catalog financial body from only documented edits.
    # The proof file is kept with the private documentation; without it this section is skipped.
    proof_path=ROOT/'docs/facebook-fulfillment-preservation-proof.json'
    if not proof_path.exists():print('SKIPPED: catalog body preservation proof (docs/facebook-fulfillment-preservation-proof.json is not in this tree)',flush=True)
    proof=json.loads(proof_path.read_text()) if proof_path.exists() else {'functions':[]};sql=(ROOT/'tests/fixtures/facebook-lifecycle-fulfillment.sql').read_text()
    for item in proof['functions'][:3]:
        candidate=sql.split('FUNCTION fb_lifecycle_private.'+item['name']+'_legacy(',1)[1].split('AS $function$\n',1)[1].split('$function$',1)[0]
        assert hashlib.sha256(candidate.encode()).hexdigest()==item['candidateBodySha256']
        restored=candidate
        for edit in reversed(item['replacements']):restored=restored.replace(edit['replacement'],edit['original'],1)
        h.record(item['name']+'_financial_body_preserved',hashlib.sha256(restored.encode()).hexdigest()==item['originalBodySha256'])
    for item in proof['functions'][3:]:
        candidate=re.search(r'create or replace function public\.'+item['name']+r'\(.*?end\$\$;',sql,re.S).group()
        assert hashlib.sha256(candidate.encode()).hexdigest()==item['candidateBodySha256']
        restored=candidate.replace('create or replace function','create function',1)
        for edit in reversed(item['replacements']):restored=restored.replace(edit['replacement'],edit['original'],1)
        h.record(item['name']+'_admission_predicates_preserved',hashlib.sha256(restored.encode()).hexdigest()==item['originalBodySha256'])
    unchanged=bill('foreign');before_invalid=epoch()
    for field,value in [('ownerId',17),('plan',None),('updatedAt',{}),('stripeCustomerId',[]),('stripeEventId',True),('currentStatus',False)]:
        bad={**payload('foreign','cs-malformed'),field:value}
        h.record('malformed_json_'+field+'_before_mutation',h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(bad)),False).returncode!=0 and bill('foreign')==unchanged and epoch()==before_invalid and h.query('select count(*) from fb_lifecycle_private.fulfillment_admissions')=='0')
    ignored={**payload('foreign','cs-ignored',mode='paid_receipt'),'currentPlan':None}
    h.record('paid_mode_rejects_ignored_current_fields',h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(ignored)),False).returncode!=0 and bill('foreign')==unchanged)
    # PostgreSQL's actual function counters confirm column-specific trigger firing.
    usage_before=int(h.query("select coalesce((select calls from pg_stat_user_functions where funcid='publish_quota_private.usage_guard()'::regprocedure),0)"))
    traced=h.sql("set track_functions='all';"+queryfn('fb_lifecycle_fulfill_checkout',json.dumps(payload('trigger-count','cs-trigger-count')))+queryfn('fb_lifecycle_revoke_key','trigger-count',OWNER),False)
    h.record('billing_and_revoke_do_not_fire_usage_guard',traced.returncode==0 and int(h.query("select coalesce((select calls from pg_stat_user_functions where funcid='publish_quota_private.usage_guard()'::regprocedure),0)"))==usage_before and int(h.query("select coalesce((select calls from pg_stat_user_functions where funcid='public.comp_test_account_billing()'::regprocedure),0)"))>=2)
    before=int(epoch());p=payload('duplicate','cs-duplicate',event='evt-duplicate')
    with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(lambda _:fulfill(p),range(2)))
    h.record('same_session_concurrent_once',sorted(x['rows'][0]['status'] for x in results)==['already_fulfilled','fulfilled'] and int(epoch())==before+1 and h.query("select count(*) from commercial_paid_entitlement_receipts where stripe_event_id='evt-duplicate'")=='1')
    h.record('same_session_replay_no_epoch_ticket',fulfill(p)['rows'][0]['status']=='already_fulfilled' and int(epoch())==before+1 and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(lambda sid:fulfill(payload('different',sid)),['cs-different-a','cs-different-b']))
    h.record('different_sessions_one_binding',sum('rows' in x for x in results)==1 and sum(x.get('conflict')=='bound_to_other_session' for x in results)==1)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results=list(pool.map(lambda args:h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(payload(*args,event='evt-shared'))),False),[('event-a','cs-event-a',OWNER),('other-event','cs-event-b',OTHER)]))
    h.record('same_paid_event_cross_owner_one_receipt',sum(r.returncode==0 for r in results)==1 and h.query("select count(*) from commercial_paid_entitlement_receipts where stripe_event_id='evt-shared'")=='1')
    rebind=payload('canceled','cs-new',event='evt-new',stripeSubscriptionId='sub-new',paidAt='2026-11-01T21:00:00Z',updatedAt='2026-11-01T21:00:00Z')
    h.record('canceled_rebind_preserved',fulfill(rebind)['rows'][0]['status']=='fulfilled' and bill('canceled')['checkoutSessionId']=='cs-new')
    stale=payload('stale','cs-stale',event='evt-stale',paidAt='2026-10-01T00:00:00Z')
    h.record('stale_payment_exact_conflict',fulfill(stale)['conflict']=='bound_to_newer_billing' and bill('stale')['checkoutSessionId']=='cs-stale-old')
    both_canceled=payload('stale','cs-stale-canceled',event='evt-stale-canceled',currentStatus='canceled')
    h.record('incoming_canceled_no_receipt',fulfill(both_canceled)['rows'][0]['status']=='already_fulfilled' and h.query("select count(*) from commercial_paid_entitlement_receipts where stripe_event_id='evt-stale-canceled'")=='0')
    before=int(epoch());original=bill('rollback');conflict=payload('rollback','cs-rollback',event='evt-duplicate')
    h.record('receipt_conflict_atomic_rollback',h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(conflict)),False).returncode!=0 and bill('rollback')==original and int(epoch())==before and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    comp_old=bill('comp');before_comp=int(epoch(COMP));comp_paid=payload('comp','cs-comp',COMP,'evt-comp',mode='paid_receipt')
    h.record('legacy_comp_paid_rejection_preserved',h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(comp_paid)),False).returncode!=0 and bill('comp')==comp_old and int(epoch(COMP))==before_comp)
    comp_unsigned=payload('comp','cs-comp',COMP,mode='paid_receipt');h.record('comp_final_projection_ticket_exact',fulfill(comp_unsigned)['rows'][0]['status']=='fulfilled' and bill('comp')['source']=='comp' and bill('comp')['plan']=='builder' and int(epoch(COMP))==before_comp+1)
    old=bill('comp-noop');before_comp=int(epoch(COMP));candidate={**old,'plan':'pro','source':'stripe'}
    h.record('comp_cas_final_noop_no_ticket',call('fb_lifecycle_compare_billing','comp-noop',COMP,json.dumps(old),json.dumps(candidate))['changed']==0 and bill('comp-noop')==old and int(epoch(COMP))==before_comp and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('comp_revoke_uses_same_final_projection',call('fb_lifecycle_revoke_key','comp-noop',COMP)['changed']==1 and bill('comp-noop')['source']=='comp' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    # Compose the real durable quota protocol; no fake quota state or native send.
    def qcall(name,*args):return call('publish_quota_'+name,*[json.dumps(x) if isinstance(x,(dict,list)) else x for x in args])
    def qpolicy(key):return json.loads(h.query('select publish_quota_private.policy_for_locked_key('+lit(key)+');'))
    for key,stage in [('quota-reserve','reserve'),('quota-begin','begin')]:
        actor={'keyId':key,'keyFingerprint':hashlib.sha256(key.encode()).hexdigest(),'ownerId':OWNER};request={'accountId':'synthetic-page','platform':'facebook','text':'Synthetic quota race.'}
        mapped=qcall('command_admit',actor,'command-'+key,request,[{'index':0,'request':request}]);assert mapped['status']=='admitted'
        scope={**actor,'jobId':mapped['targets'][0]['jobId'],'kind':'initial','commandKey':None,'platform':'facebook'}
        inspected=qcall('inspect',scope,request);policy=qpolicy(key)
        if stage=='begin':
            admission=qcall('reserve',scope,request,inspected['snapshotHash'],policy);assert admission['status']=='reserved'
            inspected=qcall('inspect_operation',admission['operationId'],admission['admissionToken'])
            quota_action=lambda:qcall('begin',admission['operationId'],admission['admissionToken'],inspected['snapshotHash'],policy)
        else:quota_action=lambda:qcall('reserve',scope,request,inspected['snapshotHash'],policy)
        with ThreadPoolExecutor(max_workers=2) as pool:
            quota_future=pool.submit(quota_action);billing_future=pool.submit(lambda:fulfill(payload(key,'cs-'+key)))
            quota_result=quota_future.result();billing_result=billing_future.result()
        h.record('real_quota_'+stage+'_versus_fulfillment',quota_result['status'] in (['reserved','stale'] if stage=='reserve' else ['dispatch','stale']) and billing_result['rows'][0]['status']=='fulfilled' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
        if stage=='begin':h.record('quota_ever_dispatched_not_cleared_by_billing',h.query('select ever_dispatched from publish_quota_private.operations where operation_id='+lit(admission['operationId']))==('t' if quota_result['status']=='dispatch' else 'f'))
    # Use the audited OAuth fixture's typed proof helpers, not a dummy operation.
    oauth_source=(ROOT/'tests/postgres/facebook_oauth_enrollment.py').read_text();oauth_ast=ast.parse(oauth_source)
    from datetime import datetime,timezone
    oauth_helpers={'h':h,'json':json,'time':time,'uuid':uuid,'datetime':datetime,'timezone':timezone,'lit':lit,'sha':lambda x:hashlib.sha256(x.encode()).hexdigest(),'SCOPES':sorted(['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement']),'rpc':lambda name,*args:call('fb_oauth_'+name,*args)}
    for function in oauth_ast.body:
        if isinstance(function,ast.FunctionDef) and function.name in ['child','identity','finishproof']:exec(compile(ast.Module(body=[function],type_ignores=[]),str(ROOT/'tests/postgres/facebook_oauth_enrollment.py'),'exec'),oauth_helpers)
    state=hashlib.sha256(b'fulfillment-oauth-race').hexdigest();browser='b'*64
    transaction={'apiKeyFingerprint':hashlib.sha256(b'oauth-race').hexdigest(),'apiKeyRecordId':'oauth-race','ownerUserId':OWNER,'authorizationUrl':'https://www.facebook.com/dialog/oauth','provider':'facebook_comments','nonce':'a'*32,'issuedAt':STAMP,'useCase':'comments'}
    assert call('fb_oauth_create_transaction',state,json.dumps(transaction),'11223344',None)
    assert call('bind_provider_oauth_transaction',state,OWNER,browser)
    oauth=call('fb_oauth_consume_admit',state,browser,None,json.dumps({'facebook_comments':'11223344','facebook_messages':'11223344'}),hashlib.sha256(b'synthetic-fulfillment-oauth-code').hexdigest());assert oauth['status']=='admitted'
    ids,now,expires=oauth_helpers['identity'](oauth,'998877');credentials=oauth_helpers['finishproof'](oauth,'998877',ids,now,expires)
    with ThreadPoolExecutor(max_workers=2) as pool:
        enroll=pool.submit(lambda:call('fb_oauth_finish',oauth['operationId'],json.dumps(credentials),'Synthetic enrollment','commit'))
        checkout=pool.submit(lambda:fulfill(payload('oauth-race','cs-oauth-race')))
        enrolled=enroll.result();checked=checkout.result()
    h.record('real_oauth_commit_versus_fulfillment_fenced',enrolled['status'] in ['committed','blocked'] and checked['rows'][0]['status']=='fulfilled' and h.query('select count(*) from connections where id='+lit(oauth['connectionId']))==('1' if enrolled['status']=='committed' else '0') and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')
    h.record('oauth_unknown_not_reopened_by_billing',h.query('select state from fb_lifecycle_private.operations where id='+lit(oauth['operationId']))==('settled' if enrolled['status']=='committed' else 'dispatched'))
    # Native sends are not retried/cleared when billing changes owner epoch.
    h.sql("insert into fb_lifecycle_private.operations values('82000000-0000-4000-8000-000000000001',"+lit(OWNER)+",(select epoch from fb_lifecycle_private.owners where owner_id="+lit(OWNER)+"),'dispatched',clock_timestamp()-interval '1 day');")
    with ThreadPoolExecutor(max_workers=2) as pool:rr=list(pool.map(lambda f:f(),[lambda:h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(payload('revokerace','cs-revoke'))),False),lambda:h.sql(queryfn('fb_lifecycle_revoke_key','revokerace',OWNER),False)]))
    h.record('revoke_fulfillment_serialized_no_resurrection',all(x.returncode==0 or 'revoked' in x.stderr for x in rr) and h.query("select revoked_at is not null from api_keys where id='revokerace'")=='t' and h.query("select state from fb_lifecycle_private.operations where id='82000000-0000-4000-8000-000000000001'")=='dispatched')
    previous=bill('casrace');cas_next={**previous,'customCasMarker':'synthetic-random-anti-aba','status':'past_due'};before=int(epoch())
    with ThreadPoolExecutor(max_workers=2) as pool:
        fc=pool.submit(lambda:fulfill(payload('casrace','cs-casrace')))
        cas=pool.submit(lambda:call('fb_lifecycle_compare_billing','casrace',OWNER,json.dumps(previous),json.dumps(cas_next)))
        fc_result=fc.result();cas_result=cas.result()
    h.record('billing_cas_fulfillment_real_race',fc_result['rows'][0]['status']=='fulfilled' and bill('casrace')['checkoutSessionId']=='cs-casrace' and int(epoch())==before+1+cas_result['changed'] and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0' and h.query('select count(*) from fb_lifecycle_private.fulfillment_admissions')=='0')
    # Synthetic admin transaction models an independently authorized owner move.
    # The runtime wrapper must reject the old captured owner, never lock the new one late.
    move_sql="begin;select owner_id from fb_lifecycle_private.owners where owner_id in("+lit(OWNER)+','+lit(OTHER)+") order by owner_id for update;select pg_sleep(1.5);select fb_lifecycle_private.ticket('api_keys','owner-race','key_billing',to_jsonb(k),to_jsonb(k)||jsonb_build_object('user_id',"+lit(OTHER)+"::uuid)) from api_keys k where id='owner-race';update api_keys set user_id="+lit(OTHER)+" where id='owner-race';commit;"
    with ThreadPoolExecutor(max_workers=2) as pool:
        moving=pool.submit(lambda:h.sql(move_sql,False));deadline=time.time()+5
        while time.time()<deadline:
            if h.query("select exists(select 1 from pg_stat_activity where pid<>pg_backend_pid() and query like '%pg_sleep(1.5)%' and wait_event='PgSleep')")=='t':break
            time.sleep(.01)
        else:raise AssertionError('owner_move_lock_not_observed')
        dispatch=pool.submit(lambda:h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(payload('owner-race','cs-owner-race'))),False));deadline=time.time()+1
        while time.time()<deadline:
            if h.query("select exists(select 1 from pg_stat_activity where pid<>pg_backend_pid() and query like '%fb_lifecycle_fulfill_checkout%' and wait_event_type='Lock')")=='t':break
            time.sleep(.01)
        else:raise AssertionError('fulfillment_owner_wait_not_observed')
        moved=moving.result();blocked=dispatch.result()
    h.record('captured_owner_move_revalidated_without_late_lock',moved.returncode==0 and blocked.returncode!=0 and 'facebook_lifecycle_scope_changed' in blocked.stderr and bill('owner-race').get('checkoutSessionId') is None and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0' and h.query('select count(*) from fb_lifecycle_private.fulfillment_admissions')=='0')
    repair=payload('repair','cs-repair');fulfill(repair);saved=bill('repair');call('fb_lifecycle_revoke_key','repair',OWNER);h.sql("update fb_lifecycle_private.owners set phase='draining' where owner_id="+lit(OWNER)+';');before=int(epoch())
    h.record('revoked_exact_receipt_repair_under_fence',fulfill(payload('repair','cs-repair',event='evt-repair'))['rows'][0]['status']=='already_fulfilled' and bill('repair')==saved and int(epoch())==before and h.query("select revoked_at is not null from api_keys where id='repair'")=='t')
    h.record('fenced_new_entitlement_denied',h.sql(queryfn('fb_lifecycle_fulfill_checkout',json.dumps(payload('fence','cs-fence'))),False).returncode!=0)
    h.record('raw_billing_writer_still_denied',h.sql("set role service_role;update public.api_keys set billing='{}' where id='foreign';",False).returncode!=0)
    h.record('private_financial_helper_not_callable',h.sql("set role service_role;select * from fb_lifecycle_private.fulfill_social_fanout_checkout_legacy('foreign',"+lit(OWNER)+",'cs-foreign','pro');",False).returncode!=0)
    for role in ['anon','authenticated']:h.record(role+'_typed_fulfillment_denied',h.sql('set role '+role+";select public.fb_lifecycle_fulfill_checkout('{}');",False).returncode!=0)
    h.sql("create function public.fixture_late_transformer() returns trigger language plpgsql as $$begin return new;end$$;create trigger zzz_unreviewed before update on api_keys for each row execute function public.fixture_late_transformer();")
    h.record('unknown_transformer_fails_actual_startup_readiness',not call('fb_lifecycle_readiness')['strictGuards'])
    h.sql('drop trigger zzz_unreviewed on api_keys;')
    h.sql('alter table public.api_keys disable trigger trg_comp_test_account_billing;')
    h.record('known_disabled_transformer_rejected',not call('fb_lifecycle_readiness')['strictGuards'])
    h.sql('alter table public.api_keys enable trigger trg_comp_test_account_billing;alter trigger trg_comp_test_account_billing on public.api_keys rename to trg_comp_changed;')
    h.record('known_trigger_name_drift_rejected',not call('fb_lifecycle_readiness')['strictGuards'])
    h.sql('alter trigger trg_comp_changed on public.api_keys rename to trg_comp_test_account_billing;')
    original_comp=h.query("select pg_get_functiondef('public.comp_test_account_billing()'::regprocedure);")
    assert 'begin' in original_comp
    h.sql(original_comp.replace('begin','begin -- synthetic harmless definition drift',1)+';')
    h.record('known_transformer_function_drift_rejected',not call('fb_lifecycle_readiness')['strictGuards'])
    h.sql(original_comp+';')
    h.record('quota_guard_exact_event_column',h.query("select tgtype=23 and tgattr::text=(select attnum::text from pg_attribute where attrelid='public.api_keys'::regclass and attname='usage') from pg_trigger where tgrelid='public.api_keys'::regclass and tgname='publish_quota_usage_guard'")=='t')
    h.sql('grant update(usage) on public.api_keys to service_role;')
    denied_usage=h.sql("set role service_role;update api_keys set usage='{\"publishAttempts\":1}' where id='unprotected';",False)
    h.record('usage_own_ticket_still_required',denied_usage.returncode!=0 and 'publish_quota_usage_write_without_ticket' in denied_usage.stderr)

    h.record('expected_guard_shape_restored',call('fb_lifecycle_readiness')['strictGuards'])
    h.record('no_transaction_tickets_leaked',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0' and h.query('select count(*) from fb_lifecycle_private.fulfillment_admissions')=='0')
    env={**h.ENV,'FULFILLMENT_PSQL':json.dumps([str(x) for x in h.PSQL])}
    try:
        bridge=subprocess.run(['node',str(ROOT/'node_modules/tsx/dist/cli.mjs'),str(ROOT/'tests/postgres/facebook_fulfillment_bridge.ts')],cwd=ROOT,env=env,capture_output=True,text=True,timeout=60)
        passed=bridge.returncode==0
        if not passed:
            match=re.search(r'FULFILLMENT_BRIDGE_FAILURE stage=[a-z_-]+ category=[a-z_]+',bridge.stderr)
            if match:print(match.group(0),flush=True)
    except subprocess.TimeoutExpired:passed=False
    h.record('actual_store_webhook_pg_bridge',passed)
h.run_suite(exercise)
