#!/usr/bin/env python3
"""Exercise durable intake with the independent socket-only PostgreSQL harness.

PG_MAJOR=16 PG_BINDIR=/opt/homebrew/opt/postgresql@16/bin python3 tests/postgres/inbound_email_handoff.py
No production DB, provider, credentials, or email transport is used.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import json
import sys

sys.dont_write_bytecode = True
import isolated_postgres as h

ROOT = Path(__file__).resolve().parents[2]
NO_CAPTURE = object()


def call(message, status='failed', first="now()-interval '1 hour'", observed='now()', claim=True, sender='owner@example.invalid', subject='Synthetic deletion request', body='Synthetic only', html=None, headers=None, capture=NO_CAPTURE):
    payload = {'from': sender, 'to': 'support@example.invalid', 'subject': subject, 'text': body, 'html': html, 'headers': headers}
    if capture is not NO_CAPTURE:
        payload['capture'] = capture
    encoded = json.dumps(payload).replace("'", "''")
    return f"record_inbound_email_intake('{message}','{encoded}',{first},'{status}',{observed},{str(claim).lower()})"


def capture_receipt(minutes_ago=1, **overrides):
    captured = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    iso = lambda value: value.isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    return {
        'rawKey': 'inbound/00000000-0000-4000-8000-000000000001.eml',
        'rawSha256': 'a' * 64, 'contentSha256': 'b' * 64, 'rawBytes': 1024,
        'capturedAt': iso(captured), 'expiresAt': iso(captured + timedelta(days=3)),
        'textTruncated': False, 'htmlTruncated': False, **overrides,
    }


def exercise():
    h.sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;')
    # Supabase supplies auth.users in production; this isolated fixture has no auth service.
    h.sql('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);')
    migrations = sorted((ROOT / 'supabase/migrations').glob('*.sql'))
    for migration in migrations:
        if migration.name.startswith('20260830010000'):
            h.sql("INSERT INTO inbound_emails(message_id,from_email,to_email,subject,body_text,status,received_at) VALUES('historical','owner@example.invalid','support@example.invalid','Synthetic deletion request','Synthetic only','replied',now()-interval '2 days');")
        h.sql('BEGIN;\n' + migration.read_text() + '\nCOMMIT;')
    h.record(f'all_{len(migrations)}_migrations_apply', True)
    h.record('historical_reply_not_backfilled_as_human_delivery', h.query("SELECT first_received_at IS NULL AND receipt_clock_source IS NULL AND human_handoff_status='unknown' AND human_review_required IS NULL AND NOT automatic_reply_allowed AND raw_capture IS NULL FROM inbound_emails WHERE message_id='historical';") == 't')
    signature = 'public.record_inbound_email_intake(text,jsonb,timestamp with time zone,text,timestamp with time zone,boolean)'
    h.record('intake_rpc_is_service_role_only', h.query(f"SELECT has_function_privilege('service_role','{signature}','execute') AND NOT has_function_privilege('anon','{signature}','execute') AND NOT has_function_privilege('authenticated','{signature}','execute');") == 't')
    h.record('legacy_metadata_stays_unknown_and_original_clock_null', h.query(f"SELECT NOT reply_claimed AND human_handoff_status='unknown' AND first_received_at IS NULL AND human_review_required FROM {call('historical', 'unknown', 'null', 'null')};") == 't')
    h.record('old_replied_row_with_new_worker_still_deduplicates', h.query(f"SELECT NOT reply_claimed AND reply_status='replied' AND human_handoff_status='delivered' FROM {call('historical', 'delivered', first='now()')};") == 't')
    h.record('new_worker_cannot_freshen_old_database_receipt', h.query("SELECT first_received_at=received_at AND first_received_at < now()-interval '47 hours' AND receipt_clock_source='database_arrival' FROM inbound_emails WHERE message_id='historical';") == 't')
    h.query(f"SELECT count(*) FROM {call('historical', 'delivered', first='now()')};")
    h.record('later_worker_preserves_database_arrival_source', h.query("SELECT first_received_at=received_at AND receipt_clock_source='database_arrival' FROM inbound_emails WHERE message_id='historical';") == 't')
    h.query(f"SELECT count(*) FROM {call('historical', 'delivered', first="(SELECT first_received_at FROM inbound_emails WHERE message_id='historical')")};")
    h.record('equal_clock_preserves_existing_source', h.query("SELECT first_received_at=received_at AND receipt_clock_source='database_arrival' FROM inbound_emails WHERE message_id='historical';") == 't')
    h.query(f"SELECT count(*) FROM {call('historical', 'delivered', first="now()-interval '3 days'")};")
    h.record('earlier_worker_clock_replaces_database_bound_and_source', h.query("SELECT first_received_at < received_at AND receipt_clock_source='worker_entry' FROM inbound_emails WHERE message_id='historical';") == 't')
    h.record('first_intake_claims_reply_and_records_failed_handoff', h.query(f"SELECT reply_claimed AND reply_status='processing' AND human_handoff_status='failed' AND human_review_required FROM {call('retry')};") == 't')
    h.sql("UPDATE inbound_emails SET status='replied' WHERE message_id='retry';")
    h.record('duplicate_success_updates_handoff_without_second_reply', h.query(f"SELECT NOT reply_claimed AND reply_status='replied' AND human_handoff_status='delivered' FROM {call('retry', 'delivered', "now()-interval '2 hours'")};") == 't')
    h.record('earliest_trusted_receipt_survives_later_attempt', h.query(f"SELECT NOT reply_claimed AND first_received_at < now()-interval '119 minutes' FROM {call('retry', 'failed', "now()-interval '10 minutes'")};") == 't')
    h.record('failed_retry_cannot_erase_confirmed_delivery', h.query("SELECT human_handoff_status='delivered' AND human_handoff_error_code IS NULL AND receipt_clock_source='worker_entry' FROM inbound_emails WHERE message_id='retry';") == 't')
    h.record('legacy_retry_cannot_erase_known_receipt', h.query(f"SELECT human_handoff_status='delivered' AND first_received_at IS NOT NULL FROM {call('retry', 'unknown', 'null', 'null')};") == 't')
    h.sql("UPDATE inbound_emails SET human_review_required=false WHERE message_id='retry';")
    h.record('duplicate_does_not_reopen_manually_reviewed_record', h.query(f"SELECT NOT human_review_required FROM {call('retry', 'delivered')};") == 't')
    h.record('message_id_collision_does_not_change_another_sender', h.sql(f"SELECT count(*) FROM {call('retry', sender='other@example.invalid')};", False).returncode != 0)
    h.query(f"SELECT count(*) FROM {call('content-collision')};")
    h.sql("UPDATE inbound_emails SET status='replied',human_review_required=false WHERE message_id='content-collision';")
    h.record('same_sender_reused_id_changed_body_rejected', h.sql(f"SELECT count(*) FROM {call('content-collision', 'delivered', body='Different request')};", False).returncode != 0)
    h.record('same_sender_reused_id_changed_subject_rejected', h.sql(f"SELECT count(*) FROM {call('content-collision', 'delivered', subject='Different subject')};", False).returncode != 0)
    h.record('same_sender_reused_id_changed_html_rejected', h.sql(f"SELECT count(*) FROM {call('content-collision', 'delivered', html='<p>Different request</p>')};", False).returncode != 0)
    h.record('empty_html_is_distinct_from_missing_html', h.sql(f"SELECT count(*) FROM {call('content-collision', 'delivered', html='')};", False).returncode != 0)
    h.record('changed_content_rolls_back_handoff_review_and_body', h.query("SELECT human_handoff_status='failed' AND human_handoff_error_code='forward_failed' AND NOT human_review_required AND status='replied' AND subject='Synthetic deletion request' AND body_text='Synthetic only' AND body_html IS NULL FROM inbound_emails WHERE message_id='content-collision';") == 't')
    h.record('mutable_transit_headers_do_not_conflict', h.query(f"SELECT NOT reply_claimed AND human_handoff_status='delivered' FROM {call('content-collision', 'delivered', headers={'Received': 'synthetic new transit'})};") == 't')
    h.record('future_clock_rejected', h.sql(f"SELECT count(*) FROM {call('future', first="now()+interval '1 hour'", observed="now()+interval '1 hour'")};", False).returncode != 0)
    h.record('reversed_observation_rejected', h.sql(f"SELECT count(*) FROM {call('reverse', first='now()', observed="now()-interval '1 hour'")};", False).returncode != 0)
    h.record('known_handoff_requires_trusted_clock', h.sql(f"SELECT count(*) FROM {call('missing-clock', first='null', observed='null')};", False).returncode != 0)
    h.record('small_future_skew_cannot_extend_deadline', h.query(f"SELECT first_received_at <= clock_timestamp() FROM {call('small-skew', first="now()+interval '1 minute'", observed="now()+interval '1 minute'")};") == 't')
    h.record('suppressed_reply_still_records_human_review_need', h.query(f"SELECT NOT reply_claimed AND reply_status='received' AND human_review_required FROM {call('suppressed', 'not_configured', claim=False)};") == 't')
    h.record('missing_fallback_uses_only_fixed_error_code', h.query("SELECT human_handoff_error_code='fallback_not_configured' FROM inbound_emails WHERE message_id='suppressed';") == 't')
    h.query(f"SELECT count(*) FROM {call('monotonic-failure', 'failed')};")
    h.query(f"SELECT count(*) FROM {call('monotonic-failure', 'not_configured', first="now()-interval '2 hours'", observed="now()-interval '1 hour'")};")
    h.record('older_failure_does_not_replace_newer_outcome', h.query("SELECT human_handoff_status='failed' FROM inbound_emails WHERE message_id='monotonic-failure';") == 't')
    with ThreadPoolExecutor(max_workers=2) as executor:
        replies = list(executor.map(lambda status: h.query(f"SELECT reply_claimed FROM {call('concurrent', status)};"), ['failed', 'delivered']))
    h.record('concurrent_deliveries_claim_only_one_reply', sorted(replies) == ['f', 't'])
    h.record('concurrent_success_is_not_lost', h.query("SELECT human_handoff_status='delivered' FROM inbound_emails WHERE message_id='concurrent';") == 't')
    h.sql("UPDATE inbound_emails SET status='processing',reply_started_at=now()-interval '4 minutes' WHERE message_id='concurrent';")
    h.record('stale_reply_retry_never_reclaims_or_resets_original_clock', h.query(f"SELECT NOT reply_claimed AND first_received_at < now()-interval '59 minutes' FROM {call('concurrent', 'delivered', first='now()')};") == 't')
    h.sql("UPDATE inbound_emails SET status='failed' WHERE message_id='concurrent';")
    h.record('failed_reply_is_not_another_automatic_send_opportunity', h.query(f"SELECT NOT reply_claimed AND reply_status='failed' FROM {call('concurrent', 'delivered')};") == 't')
    h.record('intake_only_preserves_one_initial_reply_opportunity', h.query(f"SELECT NOT reply_claimed AND reply_status='received' FROM {call('intake-first', claim=False)};") == 't' and h.query("SELECT automatic_reply_allowed FROM inbound_emails WHERE message_id='intake-first';") == 't')
    h.record('original_request_claims_once_after_queue_intake', h.query(f"SELECT reply_claimed FROM {call('intake-first')};") == 't' and h.query(f"SELECT NOT reply_claimed FROM {call('intake-first')};") == 't')

    # Main's older API writes only these original columns. The additive schema
    # must accept those writes before the new route is deployed, without
    # manufacturing a human-handoff receipt or losing metadata it later records.
    h.sql("""
      INSERT INTO inbound_emails(
        message_id,from_email,from_name,to_email,subject,body_text,body_html,headers,status
      ) VALUES(
        'old-api-after-migration','owner@example.invalid',NULL,'support@example.invalid',
        'Synthetic deletion request','Synthetic only',NULL,NULL,'processing'
      );
    """)
    h.record('old_api_insert_after_migration_keeps_handoff_unknown', h.query("SELECT status='processing' AND human_handoff_status='unknown' AND human_review_required IS NULL AND first_received_at IS NULL AND receipt_clock_source IS NULL AND NOT automatic_reply_allowed AND raw_capture IS NULL FROM inbound_emails WHERE message_id='old-api-after-migration';") == 't')
    h.record('intake_only_can_merge_old_processing_row_without_reply_claim', h.query(f"SELECT NOT reply_claimed AND reply_status='processing' AND human_handoff_status='failed' AND human_review_required AND first_received_at IS NOT NULL FROM {call('old-api-after-migration', claim=False)};") == 't')
    h.sql("UPDATE inbound_emails SET received_at=now()-interval '4 minutes' WHERE message_id='old-api-after-migration';")
    h.record('legacy_long_running_reply_is_never_reclaimed', h.query(f"SELECT NOT reply_claimed AND reply_status='processing' FROM {call('old-api-after-migration')};") == 't')
    h.sql("""
      UPDATE inbound_emails SET status='replied',ai_reply_sent_at=now(),
        ai_reply_subject='Re: Synthetic deletion request',
        ai_reply_body='Synthetic old API reply',ai_model='synthetic-old-api'
      WHERE message_id='old-api-after-migration';
    """)
    h.record('old_api_reply_update_preserves_handoff_and_original_receipt', h.query(f"SELECT NOT reply_claimed AND reply_status='replied' AND human_handoff_status='failed' AND human_review_required AND first_received_at < now()-interval '59 minutes' FROM {call('old-api-after-migration', 'unknown', 'null', 'null')};") == 't')

    initial = capture_receipt(minutes_ago=3, textTruncated=True)
    digest = initial['contentSha256']
    h.record('full_capture_allows_new_truncated_message_intake', h.query(f"SELECT NOT reply_claimed AND capture_content_sha256='{digest}' AND first_received_at < now()-interval '59 minutes' FROM {call('captured', claim=False, capture=initial)};") == 't')
    h.record('capture_private_reference_is_persisted_without_extra_fields', h.query("SELECT raw_capture->>'rawKey'='inbound/00000000-0000-4000-8000-000000000001.eml' AND (SELECT count(*) FROM jsonb_object_keys(raw_capture))=8 AND automatic_reply_allowed FROM inbound_emails WHERE message_id='captured';") == 't')
    original_clock = h.query("SELECT first_received_at FROM inbound_emails WHERE message_id='captured';")
    latest = capture_receipt(minutes_ago=1, rawKey='inbound/00000000-0000-4000-8000-000000000002.eml', rawSha256='c' * 64, textTruncated=True)
    h.query(f"SELECT count(*) FROM {call('captured', 'delivered', first="now()-interval '2 minutes'", claim=False, capture=latest)};")
    h.record('latest_valid_capture_replaces_raw_receipt_without_freshening_clock', h.query("SELECT raw_capture->>'rawKey'='inbound/00000000-0000-4000-8000-000000000002.eml' FROM inbound_emails WHERE message_id='captured';") == 't' and h.query("SELECT first_received_at FROM inbound_emails WHERE message_id='captured';") == original_clock)
    h.query(f"SELECT count(*) FROM {call('captured', claim=False, capture=initial)};")
    h.record('older_capture_cannot_replace_latest_private_reference', h.query("SELECT raw_capture->>'rawKey'='inbound/00000000-0000-4000-8000-000000000002.eml' FROM inbound_emails WHERE message_id='captured';") == 't')
    h.sql("UPDATE inbound_emails SET human_review_required=false WHERE message_id='captured';")
    before_conflict = h.query("SELECT row_to_json(e) FROM inbound_emails e WHERE message_id='captured';")
    collision = capture_receipt(contentSha256='d' * 64, textTruncated=True)
    h.record('changed_full_content_with_same_visible_prefix_is_rejected', h.sql(f"SELECT count(*) FROM {call('captured', first="now()-interval '2 hours'", capture=collision)};", False).returncode != 0)
    h.record('capture_collision_rolls_back_clock_handoff_review_and_reply_claim', h.query("SELECT row_to_json(e) FROM inbound_emails e WHERE message_id='captured';") == before_conflict)
    h.record('capture_cannot_be_downgraded_to_unverified_visible_body', h.sql(f"SELECT count(*) FROM {call('captured')};", False).returncode != 0)
    h.record('legacy_first_capture_requires_review_even_for_untruncated_body', h.sql(f"SELECT count(*) FROM {call('old-api-after-migration', capture=capture_receipt())};", False).returncode != 0)
    h.record('historical_legacy_upgrade_failure_preserves_all_columns', h.query("SELECT raw_capture IS NULL AND status='replied' AND NOT automatic_reply_allowed AND human_handoff_status='failed' FROM inbound_emails WHERE message_id='old-api-after-migration';") == 't')
    h.record('capture_requires_original_worker_receipt', h.sql(f"SELECT count(*) FROM {call('capture-no-clock', 'unknown', 'null', 'null', capture=capture_receipt())};", False).returncode != 0)

    invalid_captures = [
        ('null', None), ('not-object', []),
        ('unknown-field', capture_receipt(bucket='must-not-be-retained')),
        ('missing-field', {key: value for key, value in capture_receipt().items() if key != 'rawBytes'}),
        ('object-path', capture_receipt(rawKey='inbound/../private.eml')),
        ('raw-digest', capture_receipt(rawSha256='A' * 64)),
        ('content-digest', capture_receipt(contentSha256='b' * 63)),
        ('zero-bytes', capture_receipt(rawBytes=0)),
        ('too-large', capture_receipt(rawBytes=26214401)),
        ('fractional-bytes', capture_receipt(rawBytes=1.5)),
        ('string-bytes', capture_receipt(rawBytes='1024')),
        ('boolean-shape', capture_receipt(textTruncated='false')),
        ('non-iso-time', capture_receipt(capturedAt='yesterday')),
        ('impossible-time', capture_receipt(capturedAt='2026-99-99T00:00:00.000Z')),
        ('future-capture', capture_receipt(minutes_ago=-10)),
        ('capture-before-receipt', capture_receipt(minutes_ago=61)),
        ('wrong-expiry', capture_receipt(expiresAt='2099-01-01T00:00:00.000Z')),
        ('expired-capture', capture_receipt(minutes_ago=4321)),
    ]
    for name, invalid in invalid_captures:
        # The old receipt keeps the expired case focused on retention expiry.
        first = "now()-interval '4 days'" if name == 'expired-capture' else "now()-interval '1 hour'"
        h.record(f'capture_rejects_{name}', h.sql(f"SELECT count(*) FROM {call('invalid-capture-' + name, first=first, capture=invalid)};", False).returncode != 0)
    h.record('invalid_capture_never_inserts_partial_inbox_row', h.query("SELECT count(*) FROM inbound_emails WHERE message_id LIKE 'invalid-capture-%' OR message_id='capture-no-clock';") == '0')
    h.record('maximum_raw_capture_size_is_accepted', h.query(f"SELECT capture_content_sha256='{digest}' FROM {call('capture-maximum', claim=False, capture=capture_receipt(rawBytes=26214400))};") == 't')
    concurrent_capture = capture_receipt()
    with ThreadPoolExecutor(max_workers=2) as executor:
        captured_replies = list(executor.map(lambda status: h.query(f"SELECT reply_claimed FROM {call('capture-concurrent', status, capture=concurrent_capture)};"), ['failed', 'delivered']))
    h.record('same_full_capture_concurrently_claims_only_one_reply', sorted(captured_replies) == ['f', 't'] and h.query("SELECT NOT automatic_reply_allowed AND human_handoff_status='delivered' FROM inbound_emails WHERE message_id='capture-concurrent';") == 't')
    h.record('capture_rpc_still_forbids_authenticated_role', h.sql(f"SET ROLE authenticated; SELECT count(*) FROM {call('forbidden-capture', capture=capture_receipt())};", False).returncode != 0)
    print(f'Passed {len(h.RESULTS)} isolated inbound-intake PostgreSQL checks.')


if __name__ == '__main__':
    h.run_suite(exercise)
