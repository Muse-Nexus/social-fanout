-- Disable socialfanout_mcp_access_token_hook in Supabase Authentication > Hooks
-- before this rollback. This removes every grant row, including revoked audit
-- history, so use it only before production consent or with explicit approval.
begin;
drop trigger if exists api_keys_revoke_mcp_oauth_grants on public.api_keys;
drop function if exists public.revoke_mcp_oauth_grants_for_api_key();
drop function if exists public.socialfanout_mcp_access_token_hook(jsonb);
drop function if exists public.mcp_publish_claims_ready();
drop function if exists public.complete_mcp_publish(text, uuid, text, text, jsonb);
drop function if exists public.claim_mcp_publish(text, uuid, text, text);
drop table if exists public.mcp_publish_claims;
drop function if exists public.mcp_oauth_grants_ready();
drop function if exists public.list_mcp_oauth_grants(uuid);
drop function if exists public.revoke_mcp_oauth_grant(uuid, text);
drop function if exists public.get_active_mcp_oauth_grant(uuid, text);
drop function if exists public.rollback_failed_mcp_oauth_approval(uuid, text, uuid, uuid);
drop function if exists public.upsert_mcp_oauth_grant(uuid, text, text, text);
drop table if exists public.mcp_oauth_grants;
commit;
