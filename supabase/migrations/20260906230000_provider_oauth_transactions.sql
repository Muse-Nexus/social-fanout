begin;
-- Additive, independent of strict publishing. No social credential rows are changed.
create table public.provider_oauth_transactions (
  state_hash text primary key check (state_hash ~ '^[a-f0-9]{64}$'),
  provider text not null,
  payload jsonb,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  browser_hash text check (browser_hash ~ '^[a-f0-9]{64}$'),
  bound_at timestamptz,
  check ((browser_hash is null) = (bound_at is null)),
  check ((consumed_at is null) = (payload is not null))
);
create index provider_oauth_transactions_expiry_idx on public.provider_oauth_transactions(expires_at);
alter table public.provider_oauth_transactions enable row level security;
revoke all on public.provider_oauth_transactions from public, anon, authenticated, service_role;

create function public.create_provider_oauth_transaction(p_state_hash text, p_payload jsonb)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare t timestamptz := clock_timestamp(); k public.api_keys%rowtype;
begin
  if p_state_hash is null or p_state_hash !~ '^[a-f0-9]{64}$' or jsonb_typeof(p_payload) is distinct from 'object'
     or p_payload->>'apiKeyFingerprint' is null or p_payload->>'apiKeyFingerprint' !~ '^[a-f0-9]{64}$'
     or p_payload->>'provider' is null or p_payload->>'provider' !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]*$'
     or p_payload->>'nonce' is null or p_payload->>'nonce' !~ '^[a-f0-9]{32}$'
     or exists(select 1 from jsonb_object_keys(p_payload) as payload_keys(key_name) where payload_keys.key_name not in ('apiKeyFingerprint','apiKeyRecordId','provider','nonce','issuedAt','returnTo','useCase','replaceConnectionId','pkceCodeVerifier','ownerUserId','authorizationUrl'))
     or exists(select 1 from jsonb_each(p_payload) e where jsonb_typeof(e.value) <> 'string')
     or (p_payload ? 'replaceConnectionId' and (p_payload->>'provider' <> 'pinterest' or p_payload->>'replaceConnectionId' !~ '^[a-zA-Z0-9_-]{1,128}$'))
     or p_payload->>'apiKeyRecordId' is null or p_payload->>'apiKeyRecordId' !~ '^[a-zA-Z0-9_-]{1,128}$'
     or p_payload->>'ownerUserId' is null or p_payload->>'ownerUserId' !~ '^[a-fA-F0-9-]{36}$'
     or p_payload->>'authorizationUrl' is null or p_payload->>'authorizationUrl' !~ '^https://' or length(p_payload->>'authorizationUrl') > 8192
     or (p_payload ? 'pkceCodeVerifier' and p_payload->>'pkceCodeVerifier' !~ '^[a-zA-Z0-9._~-]{43,128}$')
     or (p_payload ? 'returnTo' and (length(p_payload->>'returnTo') > 512 or p_payload->>'returnTo' !~ '^/($|[^/])' or position(chr(92) in p_payload->>'returnTo') > 0 or p_payload->>'returnTo' ~ '[[:cntrl:]]'))
     or (p_payload ? 'useCase' and p_payload->>'useCase' !~ '^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$') then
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

create function public.get_provider_oauth_transaction_for_owner(p_state_hash text, p_owner_user_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.provider_oauth_transactions%rowtype; k public.api_keys%rowtype;
begin
  select * into r from public.provider_oauth_transactions where state_hash=p_state_hash;
  if r.state_hash is null or r.consumed_at is not null or r.bound_at is not null or r.expires_at <= clock_timestamp()
     or p_owner_user_id is null or r.payload->>'ownerUserId' is distinct from p_owner_user_id::text then return null; end if;
  select * into k from public.api_keys where id=r.payload->>'apiKeyRecordId';
  if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from r.payload->>'apiKeyFingerprint'
     or k.user_id is distinct from p_owner_user_id then return null; end if;
  return r.payload;
end $$;

create function public.bind_provider_oauth_transaction(p_state_hash text, p_owner_user_id uuid, p_browser_hash text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.provider_oauth_transactions%rowtype; k public.api_keys%rowtype;
begin
  if p_browser_hash is null or p_browser_hash !~ '^[a-f0-9]{64}$' then return null; end if;
  select * into r from public.provider_oauth_transactions where state_hash=p_state_hash for update;
  if r.state_hash is null or r.consumed_at is not null or r.bound_at is not null or r.expires_at <= clock_timestamp()
     or p_owner_user_id is null or r.payload->>'ownerUserId' is distinct from p_owner_user_id::text then return null; end if;
  select * into k from public.api_keys where id=r.payload->>'apiKeyRecordId' for share;
  if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from r.payload->>'apiKeyFingerprint'
     or k.user_id is distinct from p_owner_user_id then return null; end if;
  update public.provider_oauth_transactions set browser_hash=p_browser_hash,bound_at=clock_timestamp() where state_hash=p_state_hash;
  return r.payload;
end $$;

create function public.consume_provider_oauth_transaction(p_state_hash text, p_expected_provider text default null, p_browser_hash text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare r public.provider_oauth_transactions%rowtype; result jsonb; k public.api_keys%rowtype;
begin
  select * into r from public.provider_oauth_transactions where state_hash=p_state_hash for update;
  if r.state_hash is null or r.consumed_at is not null or r.bound_at is null or p_browser_hash is null or r.browser_hash is distinct from p_browser_hash or (p_expected_provider is not null and r.provider <> p_expected_provider) then return null; end if;
  result := r.payload;
  -- Clear the verifier even on expiry/revocation. Lost consume responses require a new start.
  update public.provider_oauth_transactions set consumed_at=clock_timestamp(),payload=null where state_hash=p_state_hash;
  if r.expires_at <= clock_timestamp() then return null; end if;
  if result ? 'apiKeyRecordId' then
    select * into k from public.api_keys where id=result->>'apiKeyRecordId' for share;
    if k.id is null or k.revoked_at is not null or k.key_fingerprint is distinct from result->>'apiKeyFingerprint' or k.user_id is null or k.user_id::text is distinct from result->>'ownerUserId' then return null; end if;
  end if;
  return result;
end $$;

create function public.provider_oauth_transactions_ready() returns boolean language sql security definer set search_path=public,pg_temp as $$
  select not exists(select 1 from public.provider_oauth_transactions where payload is not null and consumed_at is not null);
$$;
revoke all on function public.create_provider_oauth_transaction(text,jsonb), public.consume_provider_oauth_transaction(text,text,text), public.get_provider_oauth_transaction_for_owner(text,uuid), public.bind_provider_oauth_transaction(text,uuid,text), public.provider_oauth_transactions_ready() from public,anon,authenticated;
grant execute on function public.create_provider_oauth_transaction(text,jsonb), public.consume_provider_oauth_transaction(text,text,text), public.get_provider_oauth_transaction_for_owner(text,uuid), public.bind_provider_oauth_transaction(text,uuid,text), public.provider_oauth_transactions_ready() to service_role;
commit;
