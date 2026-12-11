#!/usr/bin/env python3
"""Revision-fenced OAuth compensation in a disposable socket-only PostgreSQL.

No configured database, OAuth endpoint, credentials, or customer data is used.
"""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
import isolated_postgres as h

ROOT = Path(__file__).resolve().parents[2]
USER = '00000000-0000-4000-8000-000000000001'


def approve(client, key):
    return json.loads(h.query(f"SELECT upsert_mcp_oauth_grant('{USER}','{client}','{key}','claude');"))


def compensate(grant):
    h.query(f"SELECT rollback_failed_mcp_oauth_approval('{USER}','{grant['oauth_client_id']}','{grant['id']}','{grant['approval_attempt_id']}');")


def active(client):
    value = h.query(f"SELECT get_active_mcp_oauth_grant('{USER}','{client}');")
    return json.loads(value) if value else None


def revoke(client):
    h.query(f"SELECT revoke_mcp_oauth_grant('{USER}','{client}');")


def exercise():
    h.sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;')
    h.sql('CREATE TABLE api_keys(id text PRIMARY KEY, user_id uuid, revoked_at timestamptz);')
    migration = ROOT / 'supabase/migrations/20260926010000_mcp_oauth_grants.sql'
    h.sql(migration.read_text())
    h.sql(f"INSERT INTO api_keys(id,user_id) VALUES('one','{USER}'),('two','{USER}'),('three','{USER}');")
    h.record('oauth_migration_applies', True)
    signature = 'public.rollback_failed_mcp_oauth_approval(uuid,text,uuid,uuid)'
    h.record('compensation_rpc_service_only', h.query(f"SELECT has_function_privilege('service_role','{signature}','EXECUTE') AND NOT has_function_privilege('anon','{signature}','EXECUTE') AND NOT has_function_privilege('authenticated','{signature}','EXECUTE');") == 't')
    h.record('grant_table_has_no_direct_service_access', h.query("SELECT NOT has_table_privilege('service_role','public.mcp_oauth_grants','SELECT');") == 't')

    prior = approve('restore', 'one')
    attempted = approve('restore', 'two')
    h.record('prior_binding_captured_inside_upsert', attempted['previous_grant_id'] == prior['id'])
    compensate(attempted)
    restored = active('restore')
    h.record('failed_change_restores_prior_owned_key', restored['api_key_id'] == 'one')
    h.record('restore_preserves_immutable_history', restored['id'] not in [prior['id'], attempted['id']] and h.query("SELECT count(*) FROM mcp_oauth_grants WHERE oauth_client_id='restore';") == '3')
    compensate(attempted)
    h.record('repeat_compensation_is_noop', active('restore') == restored)

    first = approve('fresh', 'one')
    compensate(first)
    h.record('failed_first_approval_revokes_binding', active('fresh') is None)

    for decision in ['disconnect', 'different-key', 'same-key']:
        approve(decision, 'one')
        attempt = approve(decision, 'two')
        if decision == 'disconnect':
            revoke(decision)
        else:
            approve(decision, 'two' if decision == 'same-key' else 'three')
        newer = active(decision)
        if decision == 'same-key':
            h.record('same_key_reapproval_preserves_binding_id', newer['id'] == attempt['id'])
            h.record('same_key_reapproval_rotates_attempt_revision', newer['approval_attempt_id'] != attempt['approval_attempt_id'])
        compensate(attempt)
        h.record('newer_' + decision + '_wins', active(decision) == newer)

    approve('unusable', 'one')
    attempted = approve('unusable', 'two')
    h.sql("UPDATE api_keys SET revoked_at=clock_timestamp() WHERE id='one';")
    compensate(attempted)
    h.record('compensation_never_restores_revoked_key', active('unusable') is None)

    # Independent connections exercise both possible serialization orders. A
    # Disconnect must remove access whether it precedes or follows restoration.
    for index in range(6):
        client = 'race-' + str(index)
        approve(client, 'two')
        attempted = approve(client, 'three')
        with ThreadPoolExecutor(max_workers=2) as executor:
            tasks = [executor.submit(compensate, attempted), executor.submit(revoke, client)]
            for task in tasks:
                task.result()
        h.record('concurrent_disconnect_wins_' + str(index), active(client) is None)

    h.sql((ROOT / 'supabase/rollback/20260926010000_mcp_oauth_grants.sql').read_text())
    h.record('rollback_removes_compensation_rpc', h.query(f"SELECT to_regprocedure('{signature}') IS NULL;") == 't')
    h.sql(migration.read_text())
    h.record('oauth_migration_reapplies_after_rollback', h.query('SELECT count(*) FROM mcp_oauth_grants;') == '0')


if __name__ == '__main__':
    h.run_suite(exercise)
    print(f'{len(h.RESULTS)} MCP OAuth grant PostgreSQL contracts passed.')
