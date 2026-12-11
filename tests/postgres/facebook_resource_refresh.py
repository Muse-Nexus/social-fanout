#!/usr/bin/env python3
"""Resource-scoped synthetic protocol on an isolated real PostgreSQL cluster."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json,uuid,time,hashlib
from datetime import datetime,timezone
NOW_MS=int(time.time()*1000)
EXPIRES=datetime.fromtimestamp((NOW_MS+86400000)/1000,timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
OWNERS=[f'10000000-0000-4000-8000-{i:012d}' for i in range(1,4)]
CONNS=[f'20000000-0000-4000-8000-{i:012d}' for i in range(1,13)]
SCOPES=['pages_show_list','pages_read_engagement','pages_read_user_content','pages_manage_metadata','pages_manage_engagement']
def lit(v):return 'NULL' if v is None else "'"+str(v).replace("'","''")+"'"
def rpc(name,*args,role='service_role'):return 'set role '+role+';select coalesce(public.fb_refresh_'+name+'('+','.join(map(lit,args))+"),'null'::jsonb);"
def result(name,*args):return json.loads(h.query(rpc(name,*args)))
def creds(i):return {'userId':f'subject-{i}','userAccessToken':'synthetic-token','expiresAt':EXPIRES,'scopes':SCOPES,'useCase':'comments','grantState':'active','pages':[{'id':f'page-{i}','name':'Synthetic','accessToken':'synthetic-page-token'}],'refreshedAt':NOW_MS}
def owner_index(i):return 1 if i in(2,9) else 2 if i==10 else 0
def capture(i):
    oi=owner_index(i);return result('capture',CONNS[i],'comments',f'key-{oi}',f'fingerprint-{oi}',OWNERS[oi])
def patch(i):return {k:creds(i)[k] for k in ['userAccessToken','expiresAt','scopes','pages','refreshedAt']}
def evidence(a,kind,ordinal,digest,output=None):
    s=a['semanticAuthority'];output=output or {k:a['credentials'][k] for k in ['userAccessToken','expiresAt','scopes','pages','refreshedAt']};e={'kind':kind,'ordinal':ordinal,'requestDigest':digest,'responseDigest':'b'*64,'appId':s['appId'],'subjectId':s['subjectId']}
    if kind=='exchange':e.update(expiresAt=output['expiresAt'],refreshedAt=output['refreshedAt'],tokenDigest=hashlib.sha256(output['userAccessToken'].encode()).hexdigest())
    if kind=='permissions_page':e.update(scopes=s['scopes'],pageComplete=True)
    if kind=='accounts_page':e.update(pageIds=s['pageIds'],pageComplete=True,pageCredentials=[{'pageId':p['id'],'tokenDigest':hashlib.sha256(p['accessToken'].encode()).hexdigest(),'nameDigest':hashlib.sha256(p['name'].encode()).hexdigest()} for p in output['pages']])
    return e
def validated(a,output=None):
    ids=[]
    for n,kind in enumerate(['exchange','identity','permissions_page','accounts_page'],1):
        child=str(uuid.uuid4());digest=f'{n:064x}';ids.append(child)
        assert result('begin_child',a['operationId'],child,kind,digest,n)['allowed']
        assert result('settle_child',a['operationId'],child,'received')['status']=='received'
        assert result('record_semantic_child',a['operationId'],child,kind,digest,n,json.dumps(evidence(a,kind,n,digest,output)))['status']=='validated_success'
    assert result('seal_children',a['operationId'],'{'+','.join(ids)+'}')['sealed']
    return ids
def seed_proof(i,generation=1,expired=False):
    proof=str(uuid.uuid4());oi=owner_index(i);subject='subject-0' if i in(2,10) else 'subject-6' if i==9 else f'subject-{i}'
    when="clock_timestamp()-interval '3 minutes'" if expired else 'clock_timestamp()'
    expires="clock_timestamp()-interval '1 minute'" if expired else "clock_timestamp()+interval '1 minute'"
    h.sql(f"insert into fb_lifecycle_private.oauth_enrollment_proofs(id,connection_id,owner_id,key_id,app_id,subject_id,consent_id,page_ids,scopes,lane,expected_lineage_generation,validated_at,expires_at,source_hash,source_version) select '{proof}',c.id,'{OWNERS[oi]}','key-{oi}','synthetic-app','{subject}','{uuid.uuid4()}',{lit(json.dumps([f'page-{i}']))},{lit(json.dumps(SCOPES))},'comments',{generation},{when},{expires},fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),c.updated_at from connections c where c.id='{CONNS[i]}';")
    return proof
def exercise():
    h.record('fresh_actual_database',h.query("select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null and not pg_is_in_recovery() and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')")=='t')
    h.sql('create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,deleted_at timestamptz,banned_until timestamptz);')
    for f in ['20260506000000_connections.sql','20260521000000_api_keys.sql','20260525000000_api_key_entitlements.sql','20260612090000_api_key_fingerprint.sql']:h.sql((ROOT/'supabase/migrations'/f).read_text())
    h.sql('create unique index fixture_key_fingerprint on api_keys(key_fingerprint);grant select,insert,update,delete on api_keys,connections to service_role;')
    for i,owner in enumerate(OWNERS):h.sql(f"insert into auth.users(id) values('{owner}');insert into api_keys(id,user_id,name,key_hash,key_prefix,key_fingerprint,billing) values('key-{i}','{owner}','Synthetic','hash-{i}','sf_','fingerprint-{i}','{{}}');")
    for i,conn in enumerate(CONNS):
        c=creds(i)
        if i in(2,10):c['userId']='subject-0'
        if i==9:c['userId']='subject-6' # Explicit same upstream domain, different owner and selected Page.
        h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{conn}','fingerprint-{owner_index(i)}','facebook_comments','Synthetic-{i}',{lit(json.dumps(c))});")
    for f in ['facebook-lifecycle-l1.sql','facebook-refresh-lifecycle.sql','facebook-resource-refresh.sql']:h.sql((ROOT/'tests/fixtures'/f).read_text())
    for owner in OWNERS:h.sql(f"insert into fb_lifecycle_private.owners(owner_id) values('{owner}');")
    for i,conn in enumerate(CONNS[:10]):
        proof=seed_proof(i);h.sql(f"select fb_lifecycle_private.enroll_fixture_proof('{proof}');")
    stale_proof=seed_proof(10)
    expired_proof=seed_proof(11,expired=True)
    h.record('expired_oauth_proof_denied',h.sql(f"select fb_lifecycle_private.enroll_fixture_proof('{expired_proof}');",False).returncode!=0)
    stale_source_proof=seed_proof(11)
    h.sql(f"update connections set updated_at=clock_timestamp() where id='{CONNS[11]}';")
    h.record('source_changed_since_oauth_proof_denied',h.sql(f"select fb_lifecycle_private.enroll_fixture_proof('{stale_source_proof}');",False).returncode!=0)

    h.record('service_cannot_enroll',h.sql("set role service_role;select fb_lifecycle_private.enroll_fixture_proof('00000000-0000-4000-8000-000000000000');",False).returncode!=0)
    h.record('shared_subject_one_lineage',h.query(f"select count(distinct lineage_id) from fb_lifecycle_private.connection_authority where connection_id in('{CONNS[0]}','{CONNS[2]}')")=='1')
    with ThreadPoolExecutor(max_workers=2) as pool:a,b=list(pool.map(capture,[0,1]))
    h.record('independent_lineages_capture',a is not None and b is not None and a['semanticAuthority']['lineageId']!=b['semanticAuthority']['lineageId'])
    shared_before_renewal=capture(2)
    validated(a,{**patch(0),'userAccessToken':'renewed-0'});validated(b,{**patch(1),'userAccessToken':'renewed-1'});before=h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNERS[0]}'")
    with ThreadPoolExecutor(max_workers=2) as pool:done=list(pool.map(lambda pair:result('finish',pair[0]['operationId'],json.dumps({**patch(pair[1]),'userAccessToken':'renewed-'+str(pair[1])}),'commit'),[(a,0),(b,1)]))
    h.record('parallel_disjoint_commits',all(x['status']=='committed' for x in done))
    h.record('old_oauth_proof_cannot_stamp_new_lineage_generation',h.sql(f"select fb_lifecycle_private.enroll_fixture_proof('{stale_proof}');",False).returncode!=0 and h.query(f"select count(*) from fb_lifecycle_private.connection_authority where connection_id='{CONNS[10]}'")=='0')
    h.record('same_lineage_old_capture_denied_after_renewal',not result('begin_child',shared_before_renewal['operationId'],str(uuid.uuid4()),'exchange','a'*64,1)['allowed'])
    h.record('same_lineage_old_stored_credentials_cannot_recapture',capture(2) is None)
    h.record('renewed_resource_only_gets_new_lineage_stamp',h.query(f"select credential_lineage_revision from fb_lifecycle_private.connection_authority where connection_id='{CONNS[0]}'")=='2' and h.query(f"select credential_lineage_revision from fb_lifecycle_private.connection_authority where connection_id='{CONNS[2]}'")=='1')
    h.record('owner_epoch_unchanged',h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNERS[0]}'")==before)
    h.record('credential_revisions_only',h.query(f"select bool_and(credential_revision=2 and semantic_revision=1) from fb_lifecycle_private.connection_authority where connection_id in('{CONNS[0]}','{CONNS[1]}')")=='t')
    h.record('committed_receipt_idempotent_without_secret',result('finish',a['operationId'],None,'commit')=={'status':'committed'})
    h.record('no_tickets_left',h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0')

    a=capture(6);c=capture(9)
    # Both acquired first. Concurrent begin must derive BOTH owner locks and select only one external lineage winner.
    with ThreadPoolExecutor(max_workers=2) as pool:starts=list(pool.map(lambda op:result('begin_child',op['operationId'],str(uuid.uuid4()),'exchange','a'*64,1),[a,c]))
    h.record('cross_owner_same_lineage_single_dispatch',sum(x['allowed'] for x in starts)==1)
    winner=a if starts[0]['allowed'] else c
    result('finish',winner['operationId'],None,'failed')
    h.record('shared_lineage_unknown_blocks_both_owners',capture(6) is None and capture(9) is None)
    h.sql(f"update fb_lifecycle_private.operations set expires_at=now()-interval '1 day' where id='{winner['operationId']}';")
    h.record('unknown_not_ttl_reclaimed',capture(9) is None)
    moved_connection=winner['connectionId'];old_lineage=winner['semanticAuthority']['lineageId']
    other_lineage=h.query(f"select lineage_id from fb_lifecycle_private.connection_authority where connection_id='{CONNS[7]}'")
    h.sql(f"update fb_lifecycle_private.connection_authority set lineage_id='{other_lineage}' where connection_id='{moved_connection}';")
    remaining=9 if moved_connection==CONNS[6] else 6
    h.record('unknown_pin_keeps_captured_lineage_after_membership_move',capture(remaining) is None)
    h.sql(f"update fb_lifecycle_private.connection_authority set lineage_id='{old_lineage}' where connection_id='{moved_connection}';")


    a=capture(3);ids=validated(a)
    h.sql(f"update fb_lifecycle_private.connection_authority set semantic_revision=semantic_revision+1 where connection_id='{CONNS[3]}';")
    before=h.query(f"select credentials::text from connections where id='{CONNS[3]}'")
    h.record('known_stale_obsolete',result('finish',a['operationId'],json.dumps(patch(3)),'commit')=={'status':'obsolete_known'})
    h.record('obsolete_no_payload_write',h.query(f"select credentials::text from connections where id='{CONNS[3]}'")==before and h.query(f"select state from fb_lifecycle_private.operations where id='{a['operationId']}'")=='settled')
    h.record('obsolete_receipt_no_retry',result('finish',a['operationId'],None,'commit')=={'status':'obsolete_known'})
    a=capture(4);child=str(uuid.uuid4());result('begin_child',a['operationId'],child,'exchange','a'*64,1);result('settle_child',a['operationId'],child,'received')
    forged=evidence(a,'exchange',1,'a'*64);forged['subjectId']='wrong'
    h.record('forged_subject_not_semantic_success',result('record_semantic_child',a['operationId'],child,'exchange','a'*64,1,json.dumps(forged))['status']=='blocked')
    h.record('unvalidated_manifest_denied',not result('seal_children',a['operationId'],'{'+child+'}')['sealed'])
    h.record('unvalidated_received_stays_unknown',result('finish',a['operationId'],None,'failed')['status']=='unknown')
    a=capture(5);ids=validated(a)
    h.record('sealed_rejects_extra_child',not result('begin_child',a['operationId'],str(uuid.uuid4()),'identity','c'*64,5)['allowed'])
    before=h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNERS[0]}'")
    h.record('null_outcome_rejected',h.sql(rpc('finish',a['operationId'],json.dumps(patch(5)),None),False).returncode!=0)
    duplicate={**patch(5),'pages':creds(5)['pages']*2}
    h.record('duplicate_pages_rejected',h.sql(rpc('finish',a['operationId'],json.dumps(duplicate),'commit'),False).returncode!=0)
    unbound={**patch(5),'userAccessToken':'not-returned-by-the-validated-exchange'}
    h.record('unbound_exchange_token_rejected',h.sql(rpc('finish',a['operationId'],json.dumps(unbound),'commit'),False).returncode!=0)
    unbound={**patch(5),'pages':[{**creds(5)['pages'][0],'accessToken':'unbound-page-token'}]}
    h.record('unbound_page_token_rejected',h.sql(rpc('finish',a['operationId'],json.dumps(unbound),'commit'),False).returncode!=0)
    h.record('no_op_commit',result('finish',a['operationId'],json.dumps(patch(5)),'commit')['status']=='committed')
    h.record('no_op_no_revision_ticket',h.query(f"select credential_revision from fb_lifecycle_private.connection_authority where connection_id='{CONNS[5]}'")=='1' and h.query('select count(*) from fb_lifecycle_private.write_tickets')=='0' and h.query(f"select epoch from fb_lifecycle_private.owners where owner_id='{OWNERS[0]}'")==before)
    legacy=capture(11)
    h.record('legacy_not_enrolled',legacy is not None and 'semanticAuthority' not in legacy)
    h.record('legacy_cannot_use_semantic_begin',h.sql(rpc('begin_child',legacy['operationId'],str(uuid.uuid4()),'exchange','a'*64,1),False).returncode!=0)
    legacy_child=str(uuid.uuid4());result('begin_child',legacy['operationId'],legacy_child);result('settle_child',legacy['operationId'],legacy_child,'unknown')
    legacy_proof=seed_proof(11)
    h.record('legacy_unknown_cannot_be_enrolled_away',h.sql(f"select fb_lifecycle_private.enroll_fixture_proof('{legacy_proof}');",False).returncode!=0)

    h.record('enrolled_cannot_bypass_semantic_begin',not result('begin_child',capture(8)['operationId'],str(uuid.uuid4()))['allowed'])
    for role in ['anon','authenticated']:h.record(role+'_semantic_rpc_denied',h.sql(rpc('seal_children',a['operationId'],'{}',role=role),False).returncode!=0)
    # Hold the first sorted owner while a capture snapshots old membership and waits.
    # The legitimate enrollment writer already owns that first lock, adds owner C under
    # the same sorted order, then commits. The waiting capture must reject its old set.
    proof=seed_proof(10,generation=2)
    with ThreadPoolExecutor(max_workers=2) as pool:
        enrollment=pool.submit(h.sql,f"set application_name='fixture_membership_enroll';begin;select owner_id from fb_lifecycle_private.owners where owner_id='{OWNERS[0]}' for update;select pg_sleep(0.5);select fb_lifecycle_private.enroll_fixture_proof('{proof}');commit;")
        deadline=time.monotonic()+2;observed=False
        while time.monotonic()<deadline:
            if h.query("select count(*) from pg_stat_activity where application_name='fixture_membership_enroll' and wait_event='PgSleep'")=='1':observed=True;break
            time.sleep(0.01)
        h.record('membership_writer_first_lock_observed',observed)
        waiting=pool.submit(h.sql,rpc('capture',CONNS[0],'comments','key-0','fingerprint-0',OWNERS[0]),False)
        enrollment.result();rejected=waiting.result()
    h.record('membership_set_change_aborts_without_late_owner_lock',rejected.returncode!=0 and 'facebook_lineage_membership_changed' in rejected.stderr)
    h.record('enrollment_kept_unknown_pins',h.query("select count(*) from fb_lifecycle_private.operations where state='unknown'")!='0')
    # Simulate an administrative concurrent binding change while capture is waiting
    # on its already-derived owner lock. It must not adopt the new key after locking.
    with ThreadPoolExecutor(max_workers=2) as pool:
        mutation=pool.submit(h.sql,f"set application_name='fixture_scope_change';begin;select owner_id from fb_lifecycle_private.owners where owner_id='{OWNERS[0]}' for update;select pg_sleep(0.5);update fb_lifecycle_private.connection_authority set key_id='key-2' where connection_id='{CONNS[7]}';commit;")
        deadline=time.monotonic()+2;observed=False
        while time.monotonic()<deadline:
            if h.query("select count(*) from pg_stat_activity where application_name='fixture_scope_change' and wait_event='PgSleep'")=='1':observed=True;break
            time.sleep(0.01)
        h.record('scope_writer_owner_lock_observed',observed)
        waiting=pool.submit(h.sql,rpc('capture',CONNS[7],'comments','key-0','fingerprint-0',OWNERS[0]),False)
        mutation.result();rejected=waiting.result()
    h.record('capture_does_not_adopt_changed_key_membership',rejected.returncode!=0 and 'facebook_capture_scope_changed' in rejected.stderr)
    h.sql(f"update fb_lifecycle_private.connection_authority set key_id='key-0' where connection_id='{CONNS[7]}';")
    raw_scope_change={'id':CONNS[8],'expected':{'userId':'subject-8'},'patch':{'scopes':SCOPES+['unreviewed-scope']},'scope':{'apiKeyId':'fingerprint-0','provider':'facebook_comments'}}
    h.sql('set role service_role;select public.fb_lifecycle_compare_credentials('+lit(json.dumps(raw_scope_change))+');')
    h.record('generic_cas_cannot_reuse_stale_scope_enrollment',capture(8) is None)
    h.record('coverage_false',h.query('select coverage_complete from fb_lifecycle_private.config')=='f')
h.run_suite(exercise)
