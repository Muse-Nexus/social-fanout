#!/usr/bin/env python3
"""Native PostgreSQL recovery rehearsal; synthetic data only, no Docker/network."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import sys
import time
sys.dont_write_bytecode = True
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
C='10000000-0000-4000-8000-000000000001'
M='10000000-0000-4000-8000-000000000002'
U='20000000-0000-4000-8000-000000000001'
V='20000000-0000-4000-8000-000000000002'
IDS=f"array['{C}','{M}']::uuid[]"
SNAPSHOT=(ROOT/'scripts/instagram-inbox-recovery-snapshot.sql').read_text().split('\n',1)[1].replace('p_connection_ids',IDS)
def call(digest,op='30000000-0000-4000-8000-000000000001',source_user=U):
    return f"select socialfanout_ops.recover_instagram_inbox('{op}','source','{source_user}','target','{V}',{IDS},'{digest}');"
def exercise():
    h.sql("create role anon; create role authenticated; create role service_role bypassrls; create schema extensions; create extension pgcrypto with schema extensions;")
    h.sql("create table api_keys(id text primary key,user_id uuid,key_fingerprint text,revoked_at timestamptz); create table outbound_webhooks(api_key_id text,active boolean);")
    for name in ['20260506000000_connections.sql','20260707120000_engagement_events.sql','20260715120000_engagement_reply_claim.sql','20260715210000_instagram_comment_moderation_actions.sql','20260715220000_instagram_comment_connection_deletion_gates.sql','20260715230000_instagram_messages_foundation.sql']:
        h.sql((ROOT/'supabase/migrations'/name).read_text())
    # Only the revision trigger from the independent publish migration is needed.
    h.sql("create function advance_connection_version() returns trigger language plpgsql as $$ begin new.updated_at:=greatest(clock_timestamp(),old.updated_at+interval '1 microsecond'); return new; end $$; create trigger advance_connection_version before update on connections for each row execute function advance_connection_version();")
    h.sql((ROOT/'supabase/migrations/20261021100955_instagram_inbox_owner_consistency.sql').read_text())
    h.sql(f"""insert into api_keys values('source','{U}','old',null),('target','{V}','new',null);
      insert into connections(id,api_key_id,provider,handle,credentials) values
      ('{C}','old','instagram_comments','@synthetic · Comments','{{"syntheticToken":"comments-only","commentsGrantState":"active","instagramUserId":"1"}}'),
      ('{M}','old','instagram_messages','@synthetic · Messages','{{"syntheticToken":"messages-only","messagesGrantState":"active","instagramUserId":"1"}}');
      insert into engagement_events(id,connection_id,api_key_fingerprint,provider,platform,event_type,external_id,text,status)
      values('40000000-0000-4000-8000-000000000001','{C}','old','instagram_comments','instagram','comment','synthetic-comment','Synthetic comment','replied'),
      ('40000000-0000-4000-8000-000000000002','{M}','old','instagram_messages','instagram','message','synthetic-message','Synthetic DM','replied');
      insert into instagram_comment_moderation_actions(api_key_fingerprint,connection_id,engagement_event_id,operation,target_fingerprint,idempotency_key,request_fingerprint,status,completed_at)
      values('old','{C}','40000000-0000-4000-8000-000000000001','reply_create',repeat('a',64),'synthetic-idempotency',repeat('b',64),'confirmed',clock_timestamp());
      insert into instagram_messages_send_actions(api_key_fingerprint,connection_id,engagement_event_id,recipient_fingerprint,token_fingerprint,idempotency_key_fingerprint,request_fingerprint,reply_window_anchor,reply_window_expires_at,status,provider_receipt_fingerprint,provider_http_status,completed_at)
      values('old','{M}','40000000-0000-4000-8000-000000000002',repeat('a',64),repeat('b',64),repeat('c',64),repeat('d',64),now(),now()+interval '24 hours','confirmed',repeat('e',64),200,clock_timestamp());
      insert into instagram_messages_subscription_attempts(connection_id,state_fingerprint,token_fingerprint,status,completed_at) values('{M}',repeat('a',64),repeat('b',64),'confirmed',clock_timestamp());
    """)
    digest=h.query(SNAPSHOT)
    moderation_time=h.query("select updated_at::text from instagram_comment_moderation_actions")
    h.record('wrong_owner_rejected',h.sql(call(digest,source_user=V),False).returncode != 0)
    h.record('stale_snapshot_rejected',h.sql(call('f'*64),False).returncode != 0)
    for name,mutation in [
      ('unknown_comment_action',"update instagram_comment_moderation_actions set status='outcome_unknown'"),
      ('reply_in_progress',"update engagement_events set status='replying' where provider='instagram_comments'"),
      ('unknown_subscription',"update instagram_messages_subscription_attempts set status='outcome_unknown'"),
      ('active_delivery_subscription',"insert into outbound_webhooks values('old',true)"),
      ('target_collision',f"insert into connections(api_key_id,provider,handle) values('new','instagram_comments','@other')"),
    ]:
        fresh_call=call(digest).replace("'"+digest+"'",'('+SNAPSHOT.strip().removesuffix(";")+')')
        result=h.sql('begin; '+mutation+'; '+fresh_call+' rollback;',False)
        h.record(name+'_aborts_without_mutation',result.returncode != 0 and h.query(SNAPSHOT)==digest)
    h.record('source_credentials_and_history_preserved', '"contentAndCredentialsPreserved": true' in h.query(call(digest)))
    h.record('all_owners_moved_together',h.query("select (select count(*) from connections where api_key_id='new')=2 and (select count(*) from engagement_events where api_key_fingerprint='new')=2 and (select count(*) from instagram_comment_moderation_actions where api_key_fingerprint='new')=1 and (select count(*) from instagram_messages_send_actions where api_key_fingerprint='new')=1;")=='t')
    h.record('protected_exact_ownership_archive_retained',h.query(f"select before_digest='{digest}' and jsonb_array_length(ownership_before->'events')=2 from socialfanout_ops.instagram_inbox_recoveries;")=='t')
    h.record('archive_does_not_copy_credentials_or_private_content',h.query("select ownership_before::text not like '%Synthetic%' and ownership_before::text not like '%syntheticToken%' and ownership_before::text not like '%comments-only%' from socialfanout_ops.instagram_inbox_recoveries")=='t')
    h.record('duplicate_operation_cannot_replay',h.sql(call(digest),False).returncode != 0)
    h.sql(f"insert into engagement_events(connection_id,api_key_fingerprint,provider,platform,event_type,external_id) values('{C}','old','instagram_comments','instagram','comment','late-cached-owner');")
    h.record('stale_webhook_owner_resolves_to_current_connection',h.query("select api_key_fingerprint='new' from engagement_events where external_id='late-cached-owner'")=='t')
    h.record('different_provider_rejected',h.sql(f"insert into engagement_events(connection_id,api_key_fingerprint,provider,platform,event_type,external_id) values('{C}','old','instagram_messages','instagram','message','wrong-provider');",False).returncode != 0)
    h.record('provenance_change_rejected',h.sql(f"update engagement_events set connection_id='{M}' where external_id='late-cached-owner';",False).returncode != 0)
    h.record('service_role_cannot_recover_or_read_backup',h.query("select not has_schema_privilege('service_role','socialfanout_ops','usage') and not has_table_privilege('service_role','socialfanout_ops.instagram_inbox_recoveries','select') and not has_function_privilege('service_role','socialfanout_ops.recover_instagram_inbox(uuid,text,uuid,text,uuid,uuid[],text)','execute')")=='t')
    h.sql('grant usage on schema public to service_role; grant select,update on connections to service_role; grant select,insert on engagement_events to service_role;')
    service_result=h.sql(f"set role service_role; insert into engagement_events(connection_id,api_key_fingerprint,provider,platform,event_type,external_id) values('{C}','old','instagram_comments','instagram','comment','service-owned'); reset role;",False)
    if service_result.returncode: print(service_result.stderr)
    h.record('service_role_ingestion_remains_supported',service_result.returncode==0)
    h.record('public_cannot_execute_guard',h.query("select not has_function_privilege('anon','guard_instagram_inbox_event_owner()','execute') and not has_function_privilege('authenticated','guard_instagram_inbox_event_owner()','execute')")=='t')
    # Actual concurrent write: a connection ownership update holds the row lock;
    # the webhook must wait, then resolve the committed owner rather than stale FP.
    with ThreadPoolExecutor(max_workers=2) as pool:
        pending=pool.submit(h.sql,f"begin; update connections set api_key_id='newer' where id='{C}'; select pg_sleep(0.4); commit;")
        time.sleep(0.1)
        h.sql(f"insert into engagement_events(connection_id,api_key_fingerprint,provider,platform,event_type,external_id) values('{C}','new','instagram_comments','instagram','comment','concurrent-cached-owner');")
        pending.result()
    h.record('concurrent_insert_waits_for_committed_ownership',h.query("select api_key_fingerprint='newer' from engagement_events where external_id='concurrent-cached-owner'")=='t')
    # Ownership changes preserve action time; a real action state change advances it.
    h.record('moderation_time_preserved',h.query(f"select updated_at='{moderation_time}'::timestamptz from instagram_comment_moderation_actions")=='t')
    h.sql("update instagram_comment_moderation_actions set error_code='synthetic' where status='confirmed'")
    h.record('real_moderation_update_still_advances_time',h.query(f"select updated_at>'{moderation_time}'::timestamptz from instagram_comment_moderation_actions")=='t')
if __name__=='__main__': h.run_suite(exercise)
