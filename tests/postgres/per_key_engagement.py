#!/usr/bin/env python3
"""Every API key is independent: per-key inbox ownership contracts. Synthetic data only."""
from pathlib import Path
import sys
sys.dont_write_bytecode = True
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
A1='10000000-0000-4000-8000-0000000000a1'
B1='10000000-0000-4000-8000-0000000000b1'
A2='10000000-0000-4000-8000-0000000000a2'
B2='10000000-0000-4000-8000-0000000000b2'
def grant(lane,state='active'):
    field='commentsGrantState' if lane=='instagram_comments' else 'messagesGrantState'
    return f'{{"{field}":"{state}","instagramUserId":"ig-shared"}}'
def exercise():
    h.sql("create role anon; create role authenticated; create role service_role bypassrls; create schema extensions; create extension pgcrypto with schema extensions;")
    h.sql("create table api_keys(id text primary key,user_id uuid,key_fingerprint text,revoked_at timestamptz); create table outbound_webhooks(api_key_id text,active boolean);")
    for name in ['20260506000000_connections.sql','20260707120000_engagement_events.sql','20260715120000_engagement_reply_claim.sql','20260715210000_instagram_comment_moderation_actions.sql','20260715220000_instagram_comment_connection_deletion_gates.sql','20260715230000_instagram_messages_foundation.sql']:
        h.sql((ROOT/'supabase/migrations'/name).read_text())
    h.sql("create function advance_connection_version() returns trigger language plpgsql as $$ begin new.updated_at:=greatest(clock_timestamp(),old.updated_at+interval '1 microsecond'); return new; end $$; create trigger advance_connection_version before update on connections for each row execute function advance_connection_version();")
    h.sql((ROOT/'supabase/migrations/20261021100955_instagram_inbox_owner_consistency.sql').read_text())
    h.sql("insert into engagement_events(provider,platform,event_type,external_id) values('meta','facebook','comment','pre-existing');")
    h.sql((ROOT/'supabase/migrations/20261030100005_per_key_engagement_ownership.sql').read_text())

    for lane,(a,b) in {'instagram_comments':(A1,B1),'instagram_messages':(A2,B2)}.items():
        h.sql(f"insert into connections(id,api_key_id,provider,handle,credentials) values('{a}','key-a','{lane}','@shared a','{grant(lane)}'),('{b}','key-b','{lane}','@shared b','{grant(lane)}');")
        h.record(f'{lane}_two_keys_hold_one_account',h.query(f"select count(*) from connections where provider='{lane}'")=='2')
        h.record(f'{lane}_one_key_holds_one_grant',h.sql(f"insert into connections(api_key_id,provider,handle,credentials) values('key-a','{lane}','@shared again','{grant(lane,'pending')}');",False).returncode != 0)

    insert="insert into engagement_events(connection_id,api_key_fingerprint,provider,platform,event_type,external_id) values('{c}','{k}','instagram_comments','instagram','comment','shared-comment') on conflict (connection_id,provider,external_id) do nothing returning id;"
    h.record('each_key_stores_its_own_copy',bool(h.query(insert.format(c=A1,k='key-a'))) and bool(h.query(insert.format(c=B1,k='key-b'))))
    h.record('retried_delivery_dedupes_per_connection',h.query(insert.format(c=A1,k='key-a'))=='')
    h.record('copies_belong_to_their_keys',h.query("select string_agg(api_key_fingerprint,',' order by api_key_fingerprint) from engagement_events where external_id='shared-comment'")=='key-a,key-b')
    h.record('connectionless_rows_still_dedupe',h.sql("insert into engagement_events(provider,platform,event_type,external_id) values('meta','facebook','comment','pre-existing');",False).returncode != 0)
    h.record('global_provider_external_unique_dropped',h.query("select count(*) from pg_constraint where conname='engagement_events_provider_external_id_key'")=='0')
h.run_suite(exercise)
