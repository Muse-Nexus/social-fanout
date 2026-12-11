#!/usr/bin/env python3
"""Metadata inventory approval must follow the exact live OAuth grant revision."""
import json
from pathlib import Path
import sys
sys.dont_write_bytecode=True
import isolated_postgres as h
ROOT=Path(__file__).resolve().parents[2]
USER='00000000-0000-4000-8000-000000000001'
CLIENT='10000000-0000-4000-8000-000000000001'
def exercise():
 h.sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE TABLE api_keys(id text PRIMARY KEY,user_id uuid,revoked_at timestamptz);')
 for name in ['20260926010000_mcp_oauth_grants.sql','20261020132146_musa_workspace_oauth_clients.sql','20261020230137_musa_account_inventory_approval.sql']:
  h.sql((ROOT/'supabase/migrations'/name).read_text())
 h.sql(f"INSERT INTO api_keys(id,user_id) VALUES('selected','{USER}'); INSERT INTO musa_workspace_oauth_clients(tenant_id,client_id) VALUES('{USER}','{CLIENT}');")
 def grant(): return json.loads(h.query(f"SELECT upsert_mcp_oauth_grant('{USER}','{CLIENT}','selected','other');"))
 def call(fn,g): return h.query(f"SELECT {fn}('{USER}','{CLIENT}','{g['id']}','{g['approval_attempt_id']}');")
 first=grant()
 h.record('inventory_default_off_for_existing_grant',call('musa_inventory_allowed',first)=='f')
 h.record('explicit_current_revision_approval',call('musa_inventory_approve',first)=='t')
 h.record('current_grant_inventory_allowed',call('musa_inventory_allowed',first)=='t')
 second=grant()
 h.record('reapproval_requires_new_inventory_choice',call('musa_inventory_allowed',second)=='f')
 h.record('late_old_approval_cannot_bless_new_grant',call('musa_inventory_approve',first)=='f')
 h.record('old_grant_read_refuses',call('musa_inventory_allowed',first)=='f')
 h.record('new_explicit_approval_succeeds',call('musa_inventory_approve',second)=='t')
 h.query(f"SELECT revoke_mcp_oauth_grant('{USER}','{CLIENT}');")
 h.record('revocation_removes_inventory_access',call('musa_inventory_allowed',second)=='f')
 for fn in ['musa_inventory_approve','musa_inventory_allowed']:
  signature=f'public.{fn}(uuid,text,uuid,uuid)'
  h.record(fn+'_service_only',h.query(f"SELECT has_function_privilege('service_role','{signature}','EXECUTE') AND NOT has_function_privilege('anon','{signature}','EXECUTE') AND NOT has_function_privilege('authenticated','{signature}','EXECUTE');")=='t')
 h.record('approval_table_private_rls',h.query("SELECT relrowsecurity AND NOT has_table_privilege('service_role','public.musa_account_inventory_approvals','SELECT') FROM pg_class WHERE oid='public.musa_account_inventory_approvals'::regclass;")=='t')
if __name__=='__main__': h.run_suite(exercise)
