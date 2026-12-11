#!/usr/bin/env python3
"""Signed-money ordering contracts in a disposable socket-only PostgreSQL.

No configured database, Stripe endpoint, credentials, or customer data is used.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys

sys.dont_write_bytecode = True
import isolated_postgres as h

ROOT = Path(__file__).resolve().parents[2]


def literal(value):
    if value is None:
        return 'null'
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, int):
        return str(value)
    return "'" + value.replace("'", "''") + "'"


def event(event_id, kind='refund', payment='pi_early', charge='ch_early', **overrides):
    types = {
        'refund': ('refund.updated', 'refund', 'succeeded'),
        'cash_collected': ('invoice.paid', 'invoice', 'succeeded'),
        'gross_checkout_value': ('checkout.session.completed', 'checkout_session', 'succeeded'),
        'dispute_withdrawal': ('charge.dispute.funds_withdrawn', 'dispute', 'withdrawn'),
        'dispute_reinstatement': ('charge.dispute.funds_reinstated', 'dispute', 'reinstated'),
    }
    event_type, object_type, status = types[kind]
    values = dict(
        stripe_event_id=event_id, stripe_event_type=event_type,
        economic_object_type=object_type, economic_object_id='object_' + event_id,
        kind=kind, status=status, amount_minor=250, currency='USD',
        product_id='social_publisher_api', livemode=True,
        occurred_at='2026-09-26T10:00:00Z',
        api_key_id='key_fixture' if kind in ('cash_collected', 'gross_checkout_value') else None,
        payment_intent_id=payment, charge_id=charge,
    )
    values.update(overrides)
    args = ','.join('p_' + key + '=>' + literal(value) for key, value in values.items())
    return 'public.record_commercial_money_event_snapshot(' + args + ')'


def exercise():
    h.sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;')
    # Supabase auth prerequisite for feedback's owner FK; no real identities exist here.
    h.sql('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);')
    for migration in sorted((ROOT / 'supabase/migrations').glob('*.sql')):
        h.sql(migration.read_text())
    h.record('all_migrations_apply', True)
    h.sql("""
      INSERT INTO api_keys(id,name,key_hash,key_prefix,acquisition_attribution,acquisition_attribution_recorded_at)
      VALUES('key_fixture','Synthetic key','synthetic_hash','sf_test',
        '{"ref":"g1-claude-plugin"}','2026-09-26T00:00:00Z');
      INSERT INTO mcp_oauth_grants(user_id,oauth_client_id,api_key_id,source,approved_at,revoked_at)
      VALUES('00000000-0000-4000-8000-000000000001','fixture-claude','key_fixture','claude',
        '2026-09-26T00:00:00Z','2026-09-26T12:00:00Z'),
        ('00000000-0000-4000-8000-000000000001','fixture-openai','key_fixture','openai',
        '2026-09-26T12:00:00Z',null);
    """)
    for kind in ['refund', 'dispute_withdrawal', 'dispute_reinstatement']:
        h.record('early_' + kind + '_is_staged', h.query('SELECT ' + event('early_' + kind, kind) + ' IS NULL;') == 't')
    h.record('staged_rows_excluded_from_money_receipts', h.query('SELECT count(*) FROM get_connector_money_receipts();') == '0')
    h.record('three_reversals_durable_before_cash', h.query('SELECT count(*) FROM commercial_money_pending_reversals;') == '3')
    h.record('pending_duplicate_is_idempotent', h.query('SELECT ' + event('early_refund') + ' IS NULL;') == 't')
    h.record('pending_mutation_is_rejected', h.sql('SELECT ' + event('early_refund', amount_minor=500) + ';', False).returncode != 0)
    h.query('SELECT ' + event('cash_early', 'cash_collected', amount_minor=999) + ';')
    h.record('cash_reconciles_all_early_reversals_without_redelivery', h.query('SELECT count(*) FROM commercial_money_event_snapshots;') == '4')
    h.record('reconciled_pending_rows_removed', h.query('SELECT count(*) FROM commercial_money_pending_reversals;') == '0')
    h.query('SELECT ' + event('early_refund') + ';')
    h.record('redelivery_does_not_duplicate_reconciled_event', h.query('SELECT count(*) FROM commercial_money_event_snapshots;') == '4')

    h.query('SELECT ' + event('late_refund', occurred_at='2026-09-26T13:00:00Z') + ';')
    h.record('late_refund_inherits_cash_source_after_grant_change', h.query("SELECT connector_source='claude' AND acquisition_source='claude' FROM commercial_money_event_snapshots WHERE stripe_event_id='late_refund';") == 't')
    h.query('SELECT ' + event('cash_alias', 'cash_collected', amount_minor=999,
      economic_object_id='object_cash_early', stripe_event_type='invoice.payment_succeeded',
      occurred_at='2026-09-26T13:00:00Z') + ';')
    h.record('cash_alias_keeps_original_source', h.query("SELECT connector_source='claude' FROM commercial_money_event_snapshots WHERE stripe_event_id='cash_alias';") == 't')

    for label, changed in [
        ('currency', dict(currency='EUR')),
        ('livemode', dict(livemode=False)),
        ('conflicting_charge', dict(charge='ch_other')),
        ('conflicting_payment', dict(payment='pi_other')),
    ]:
        h.record(label + '_stays_unattributed', h.query('SELECT ' + event('wrong_' + label, **changed) + ' IS NULL;') == 't')
    h.record('invalid_reference_rejected_before_staging', h.sql('SELECT ' + event('bad_reference', payment='', charge=None) + ';', False).returncode != 0)
    h.record('null_kind_rejected_before_staging', h.sql("SELECT record_commercial_money_event_snapshot('null_kind','refund.updated','refund','re_null',null,'succeeded',250,'USD','social_publisher_api',true,now(),p_charge_id=>'ch_null');", False).returncode != 0)

    h.query('SELECT ' + event('checkout_only', 'gross_checkout_value', payment='pi_checkout', charge='ch_checkout') + ';')
    h.record('checkout_is_not_cash_parent', h.query('SELECT ' + event('refund_checkout', payment='pi_checkout', charge='ch_checkout') + ' IS NULL;') == 't')
    h.query('SELECT ' + event('cash_checkout', 'cash_collected', payment='pi_checkout', charge='ch_checkout') + ';')
    h.record('later_cash_reconciles_checkout_linked_reversal', h.query("SELECT count(*) FROM commercial_money_event_snapshots WHERE stripe_event_id='refund_checkout';") == '1')

    h.query('SELECT ' + event('ambiguous_cash_a', 'cash_collected', payment='pi_ambiguous', charge=None) + ';')
    h.query('SELECT ' + event('ambiguous_cash_b', 'cash_collected', payment='pi_ambiguous', charge=None) + ';')
    h.record('ambiguous_cash_identity_is_not_guessed', h.query('SELECT ' + event('ambiguous_refund', payment='pi_ambiguous', charge=None) + ' IS NULL;') == 't')

    # Each call opens its own database connection; the advisory transaction lock
    # must close both possible parent/reversal races, not just the serial case.
    concurrent = [event('race_refund', payment='pi_race', charge='ch_race'),
        event('race_cash', 'cash_collected', payment='pi_race', charge='ch_race')]
    with ThreadPoolExecutor(max_workers=2) as executor:
        list(executor.map(lambda call: h.query('SELECT ' + call + ';'), concurrent))
    h.record('concurrent_parent_and_reversal_both_recorded', h.query("SELECT count(*) FROM commercial_money_event_snapshots WHERE stripe_event_id IN ('race_refund','race_cash');") == '2')
    h.record('concurrent_reversal_not_stranded', h.query("SELECT count(*) FROM commercial_money_pending_reversals WHERE stripe_event_id='race_refund';") == '0')

    h.record('pending_table_direct_access_denied', h.query("SELECT NOT has_table_privilege('service_role','commercial_money_pending_reversals','SELECT') AND NOT has_table_privilege('authenticated','commercial_money_pending_reversals','SELECT');") == 't')
    h.record('pending_table_has_rls', h.query("SELECT relrowsecurity FROM pg_class WHERE oid='public.commercial_money_pending_reversals'::regclass;") == 't')
    h.record('receipt_export_excludes_raw_ids', 'stripe_event_id' not in h.query('SELECT row_to_json(receipt) FROM get_connector_money_receipts() AS receipt LIMIT 1;'))

    # Destructive rollback is exercised only in this disposable synthetic DB.
    h.sql((ROOT / 'supabase/rollback/20260926020000_commercial_money_events.sql').read_text())
    h.record('rollback_removes_snapshots_and_pending_inputs', h.query("SELECT to_regclass('public.commercial_money_event_snapshots') IS NULL AND to_regclass('public.commercial_money_pending_reversals') IS NULL;") == 't')
    h.sql((ROOT / 'supabase/migrations/20260926020000_commercial_money_events.sql').read_text())
    h.record('money_migration_reapplies_after_rollback', h.query('SELECT count(*) FROM commercial_money_event_snapshots;') == '0' and h.query('SELECT count(*) FROM commercial_money_pending_reversals;') == '0')


if __name__ == '__main__':
    h.run_suite(exercise)
    print(f'{len(h.RESULTS)} commercial money PostgreSQL contracts passed.')
