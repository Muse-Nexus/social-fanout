begin;

-- A missing JSON key produces SQL NULL, not TRUE, for <> / !~ comparisons.
-- Ordinary Instagram starts have no delegation markers. Reject that absence
-- explicitly so they reach the signed-in owner flow and cannot be bound by
-- the delegated capability RPC. Keep existing owner/revocation checks/grants.
create or replace function public.get_provider_oauth_transaction_for_delegate(p_state_hash text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.provider_oauth_transactions%rowtype; k public.api_keys%rowtype;
begin
  select * into r from public.provider_oauth_transactions where state_hash=p_state_hash;
  if r.state_hash is null or r.consumed_at is not null or r.bound_at is not null or r.expires_at <= clock_timestamp()
     or r.provider is distinct from 'instagram' or r.payload->>'handoffMode' is distinct from 'delegated_instagram'
     or r.payload->>'useCase' is distinct from 'publishing' or coalesce(r.payload->>'expectedAccountHandle' !~ '^[a-z0-9._]{1,30}$', true) then return null; end if;
  select * into k from public.api_keys where id=r.payload->>'apiKeyRecordId';
  if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from r.payload->>'apiKeyFingerprint'
     or k.user_id is null or k.user_id::text is distinct from r.payload->>'ownerUserId' then return null; end if;
  return r.payload;
end $$;

create or replace function public.bind_provider_oauth_transaction_for_delegate(p_state_hash text, p_browser_hash text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.provider_oauth_transactions%rowtype; k public.api_keys%rowtype;
begin
  if p_browser_hash is null or p_browser_hash !~ '^[a-f0-9]{64}$' then return null; end if;
  select * into r from public.provider_oauth_transactions where state_hash=p_state_hash for update;
  if r.state_hash is null or r.consumed_at is not null or r.bound_at is not null or r.expires_at <= clock_timestamp()
     or r.provider is distinct from 'instagram' or r.payload->>'handoffMode' is distinct from 'delegated_instagram'
     or r.payload->>'useCase' is distinct from 'publishing' or coalesce(r.payload->>'expectedAccountHandle' !~ '^[a-z0-9._]{1,30}$', true) then return null; end if;
  select * into k from public.api_keys where id=r.payload->>'apiKeyRecordId' for share;
  if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from r.payload->>'apiKeyFingerprint'
     or k.user_id is null or k.user_id::text is distinct from r.payload->>'ownerUserId' then return null; end if;
  update public.provider_oauth_transactions set browser_hash=p_browser_hash,bound_at=clock_timestamp() where state_hash=p_state_hash;
  return r.payload;
end $$;

revoke all on function public.get_provider_oauth_transaction_for_delegate(text), public.bind_provider_oauth_transaction_for_delegate(text,text) from public,anon,authenticated;
grant execute on function public.get_provider_oauth_transaction_for_delegate(text), public.bind_provider_oauth_transaction_for_delegate(text,text) to service_role;

commit;
