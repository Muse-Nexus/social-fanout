begin;

-- Delegated Instagram handoffs reuse the opaque, hashed, ten-minute OAuth
-- transaction. The bearer URL may inspect/bind only a transaction explicitly
-- marked for one canonical Instagram username; API-key ownership is still
-- verified at create, inspect, bind, and consume time.
create or replace function public.create_provider_oauth_transaction(p_state_hash text, p_payload jsonb)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare t timestamptz := clock_timestamp(); k public.api_keys%rowtype;
begin
  if p_state_hash is null or p_state_hash !~ '^[a-f0-9]{64}$' or jsonb_typeof(p_payload) is distinct from 'object'
     or p_payload->>'apiKeyFingerprint' is null or p_payload->>'apiKeyFingerprint' !~ '^[a-f0-9]{64}$'
     or p_payload->>'provider' is null or p_payload->>'provider' !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]*$'
     or p_payload->>'nonce' is null or p_payload->>'nonce' !~ '^[a-f0-9]{32}$'
     or exists(select 1 from jsonb_object_keys(p_payload) as payload_keys(key_name) where payload_keys.key_name not in ('apiKeyFingerprint','apiKeyRecordId','provider','nonce','issuedAt','returnTo','useCase','replaceConnectionId','pkceCodeVerifier','ownerUserId','authorizationUrl','handoffMode','expectedAccountHandle'))
     or exists(select 1 from jsonb_each(p_payload) e where jsonb_typeof(e.value) <> 'string')
     or (p_payload ? 'replaceConnectionId' and (p_payload->>'provider' <> 'pinterest' or p_payload->>'replaceConnectionId' !~ '^[a-zA-Z0-9_-]{1,128}$'))
     or p_payload->>'apiKeyRecordId' is null or p_payload->>'apiKeyRecordId' !~ '^[a-zA-Z0-9_-]{1,128}$'
     or p_payload->>'ownerUserId' is null or p_payload->>'ownerUserId' !~ '^[a-fA-F0-9-]{36}$'
     or p_payload->>'authorizationUrl' is null or p_payload->>'authorizationUrl' !~ '^https://' or length(p_payload->>'authorizationUrl') > 8192
     or (p_payload ? 'pkceCodeVerifier' and p_payload->>'pkceCodeVerifier' !~ '^[a-zA-Z0-9._~-]{43,128}$')
     or (p_payload ? 'returnTo' and (length(p_payload->>'returnTo') > 512 or p_payload->>'returnTo' !~ '^/($|[^/])' or position(chr(92) in p_payload->>'returnTo') > 0 or p_payload->>'returnTo' ~ '[[:cntrl:]]'))
     or (p_payload ? 'useCase' and p_payload->>'useCase' !~ '^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$')
     or ((p_payload ? 'handoffMode') <> (p_payload ? 'expectedAccountHandle'))
     or (p_payload ? 'handoffMode' and (
       p_payload->>'handoffMode' <> 'delegated_instagram'
       or p_payload->>'provider' <> 'instagram'
       or p_payload->>'useCase' <> 'publishing'
       or p_payload->>'expectedAccountHandle' !~ '^[a-z0-9._]{1,30}$'
     )) then
    raise exception 'Invalid OAuth transaction';
  end if;
  select * into k from public.api_keys where id=p_payload->>'apiKeyRecordId' for share;
  if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from p_payload->>'apiKeyFingerprint'
     or k.user_id is null or k.user_id::text is distinct from p_payload->>'ownerUserId' then
    raise exception 'OAuth key owner cannot be verified';
  end if;
  delete from public.provider_oauth_transactions where expires_at <= t;
  insert into public.provider_oauth_transactions(state_hash,provider,payload,created_at,expires_at)
    values(p_state_hash,p_payload->>'provider',p_payload || jsonb_build_object('issuedAt',t),t,t+interval '10 minutes');
  return true;
end $$;

create function public.get_provider_oauth_transaction_for_delegate(p_state_hash text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.provider_oauth_transactions%rowtype; k public.api_keys%rowtype;
begin
  select * into r from public.provider_oauth_transactions where state_hash=p_state_hash;
  if r.state_hash is null or r.consumed_at is not null or r.bound_at is not null or r.expires_at <= clock_timestamp()
     or r.provider <> 'instagram' or r.payload->>'handoffMode' <> 'delegated_instagram'
     or r.payload->>'useCase' <> 'publishing' or r.payload->>'expectedAccountHandle' !~ '^[a-z0-9._]{1,30}$' then return null; end if;
  select * into k from public.api_keys where id=r.payload->>'apiKeyRecordId';
  if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from r.payload->>'apiKeyFingerprint'
     or k.user_id is null or k.user_id::text is distinct from r.payload->>'ownerUserId' then return null; end if;
  return r.payload;
end $$;

create function public.bind_provider_oauth_transaction_for_delegate(p_state_hash text, p_browser_hash text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.provider_oauth_transactions%rowtype; k public.api_keys%rowtype;
begin
  if p_browser_hash is null or p_browser_hash !~ '^[a-f0-9]{64}$' then return null; end if;
  select * into r from public.provider_oauth_transactions where state_hash=p_state_hash for update;
  if r.state_hash is null or r.consumed_at is not null or r.bound_at is not null or r.expires_at <= clock_timestamp()
     or r.provider <> 'instagram' or r.payload->>'handoffMode' <> 'delegated_instagram'
     or r.payload->>'useCase' <> 'publishing' or r.payload->>'expectedAccountHandle' !~ '^[a-z0-9._]{1,30}$' then return null; end if;
  select * into k from public.api_keys where id=r.payload->>'apiKeyRecordId' for share;
  if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from r.payload->>'apiKeyFingerprint'
     or k.user_id is null or k.user_id::text is distinct from r.payload->>'ownerUserId' then return null; end if;
  update public.provider_oauth_transactions set browser_hash=p_browser_hash,bound_at=clock_timestamp() where state_hash=p_state_hash;
  return r.payload;
end $$;

create function public.provider_oauth_delegation_ready()
returns boolean language sql security definer set search_path=public,pg_temp as $$
  select not exists(
    select 1 from public.provider_oauth_transactions
    where payload ? 'handoffMode' and (
      provider <> 'instagram'
      or payload->>'handoffMode' <> 'delegated_instagram'
      or payload->>'useCase' <> 'publishing'
      or payload->>'expectedAccountHandle' !~ '^[a-z0-9._]{1,30}$'
    )
  );
$$;

revoke all on function public.get_provider_oauth_transaction_for_delegate(text), public.bind_provider_oauth_transaction_for_delegate(text,text), public.provider_oauth_delegation_ready() from public,anon,authenticated;
grant execute on function public.get_provider_oauth_transaction_for_delegate(text), public.bind_provider_oauth_transaction_for_delegate(text,text), public.provider_oauth_delegation_ready() to service_role;

commit;
