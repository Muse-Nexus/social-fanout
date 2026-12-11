-- Standalone Instagram Messages app namespace, provider-authored message time,
-- and cross-worker activation/deletion serialization.

alter table public.engagement_events
  add column if not exists provider_occurred_at timestamptz;

create index if not exists engagement_events_provider_occurred_at_idx
  on public.engagement_events (provider, provider_occurred_at desc)
  where provider_occurred_at is not null;

-- Reserve one Professional account for one API-key owner while its dedicated
-- Messages grant is pending, active, or awaiting native reconciliation.
create unique index if not exists connections_instagram_messages_owner_idx
  on public.connections ((credentials ->> 'instagramUserId'))
  where provider = 'instagram_messages'
    and status = 'active'
    and credentials ->> 'messagesGrantState'
      in ('pending', 'active', 'reconnect_required')
    and credentials ->> 'instagramUserId' is not null
    and btrim(credentials ->> 'instagramUserId') <> '';

create table if not exists public.instagram_messages_connection_fences (
  connection_id uuid primary key
    references public.connections(id) on delete cascade,
  operation text not null check (operation in ('activation', 'deletion', 'send')),
  owner_id uuid not null,
  reservation_id uuid not null,
  state text not null default 'active'
    check (state in ('active', 'retryable')),
  provider_unsubscribed boolean not null default false,
  lease_expires_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);

-- This ledger intentionally contains fingerprints only. The candidate token is
-- kept in the fenced connection credential so an ambiguous provider outcome
-- can still be unsubscribed; raw tokens never enter the operation ledger.
create table if not exists public.instagram_messages_subscription_attempts (
  connection_id uuid primary key
    references public.connections(id) on delete cascade,
  state_fingerprint text not null
    check (state_fingerprint ~ '^[0-9a-f]{64}$'),
  token_fingerprint text not null
    check (token_fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null
    check (status in ('claimed', 'confirmed', 'rejected', 'outcome_unknown')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz
);

create index if not exists instagram_messages_subscription_attempts_status_idx
  on public.instagram_messages_subscription_attempts (status, updated_at);

-- One user-initiated DM reply becomes one durable, fingerprint-only action.
-- Raw recipient/message ids stay on the signed event or are discarded after
-- hashing; the ledger itself never stores either provider identifier.
create table if not exists public.instagram_messages_send_actions (
  id uuid primary key default gen_random_uuid(),
  api_key_fingerprint text not null,
  connection_id uuid not null
    references public.connections(id) on delete cascade,
  engagement_event_id uuid not null
    references public.engagement_events(id) on delete cascade,
  recipient_fingerprint text not null
    check (recipient_fingerprint ~ '^[0-9a-f]{64}$'),
  token_fingerprint text not null
    check (token_fingerprint ~ '^[0-9a-f]{64}$'),
  idempotency_key_fingerprint text not null
    check (idempotency_key_fingerprint ~ '^[0-9a-f]{64}$'),
  request_fingerprint text not null
    check (request_fingerprint ~ '^[0-9a-f]{64}$'),
  reply_window_anchor timestamptz not null,
  reply_window_expires_at timestamptz not null,
  status text not null default 'claimed'
    check (status in ('claimed', 'confirmed', 'rejected', 'outcome_unknown')),
  provider_receipt_fingerprint text
    check (
      provider_receipt_fingerprint is null
      or provider_receipt_fingerprint ~ '^[0-9a-f]{64}$'
    ),
  provider_http_status integer
    check (
      provider_http_status is null
      or provider_http_status between 100 and 599
    ),
  error_code text check (
    error_code is null or length(error_code) between 1 and 100
  ),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  check (
    reply_window_expires_at = reply_window_anchor + interval '24 hours'
  ),
  constraint instagram_messages_send_actions_state_check check (
    (
      status = 'claimed'
      and provider_receipt_fingerprint is null
      and provider_http_status is null
      and error_code is null
      and completed_at is null
    )
    or (
      status = 'confirmed'
      and provider_receipt_fingerprint is not null
      and provider_http_status is not null
      and provider_http_status between 200 and 299
      and error_code is null
      and completed_at is not null
    )
    or (
      status = 'rejected'
      and provider_receipt_fingerprint is null
      and (
        provider_http_status is null
        or (
          provider_http_status between 400 and 499
          and provider_http_status not in (408, 429)
        )
      )
      and error_code is not null
      and btrim(error_code) <> ''
      and completed_at is not null
    )
    or (
      status = 'outcome_unknown'
      and provider_receipt_fingerprint is null
      and (
        provider_http_status is null
        or provider_http_status < 400
        or provider_http_status in (408, 429)
        or provider_http_status >= 500
      )
      and error_code is not null
      and btrim(error_code) <> ''
      and completed_at is not null
    )
  ),
  check (completed_at is null or completed_at >= created_at),
  unique (api_key_fingerprint, idempotency_key_fingerprint)
);

create unique index if not exists instagram_messages_send_actions_target_idx
  on public.instagram_messages_send_actions (
    api_key_fingerprint,
    connection_id,
    engagement_event_id
  )
  where status in ('claimed', 'confirmed', 'outcome_unknown');

create index if not exists instagram_messages_send_actions_status_idx
  on public.instagram_messages_send_actions (status, updated_at);

alter table public.instagram_messages_connection_fences enable row level security;
alter table public.instagram_messages_subscription_attempts enable row level security;
alter table public.instagram_messages_send_actions enable row level security;

revoke all on table public.instagram_messages_connection_fences
  from public, anon, authenticated;
revoke all on table public.instagram_messages_subscription_attempts
  from public, anon, authenticated;
revoke all on table public.instagram_messages_send_actions
  from public, anon, authenticated;
grant select, insert, update, delete
  on table public.instagram_messages_connection_fences to service_role;
grant select, insert, update, delete
  on table public.instagram_messages_subscription_attempts to service_role;
grant select, insert, update, delete
  on table public.instagram_messages_send_actions to service_role;

-- Once a fence exists, generic connection updates/deletes fail closed. Only an
-- RPC holding the exact reservation id may cross this trigger.
create or replace function public.block_instagram_messages_connection_change_during_fence()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_reservation_id uuid;
  v_bypass text;
begin
  select fences.reservation_id into v_reservation_id
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = old.id;
  if not found then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  v_bypass := current_setting('app.instagram_messages_fence_reservation', true);
  if v_bypass = v_reservation_id::text then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  raise exception 'instagram_messages_connection_fenced'
    using errcode = 'P0001';
end;
$$;

drop trigger if exists block_instagram_messages_connection_change_during_fence
  on public.connections;
create trigger block_instagram_messages_connection_change_during_fence
before update or delete on public.connections
for each row
when (old.provider = 'instagram_messages')
execute function public.block_instagram_messages_connection_change_during_fence();

create or replace function public.claim_instagram_messages_connection_fence(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_expected_api_key_fingerprint text default null,
  p_expected_provider_user_id text default null,
  p_allow_subscription_outcome_unknown boolean default false
)
returns table (
  claim_result text,
  blocking_operation text,
  blocking_reason text,
  provider_unsubscribed boolean
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_existing public.instagram_messages_connection_fences%rowtype;
  v_attempt public.instagram_messages_subscription_attempts%rowtype;
  v_now timestamptz;
  v_provider_unsubscribed boolean := false;
begin
  if p_connection_id is null
    or p_operation not in ('activation', 'deletion', 'send')
    or p_owner_id is null
    or p_reservation_id is null
    or p_allow_subscription_outcome_unknown is null
    or (p_expected_api_key_fingerprint is null) =
      (p_expected_provider_user_id is null)
    or btrim(coalesce(
      p_expected_api_key_fingerprint,
      p_expected_provider_user_id,
      ''
    )) = '' then
    raise exception 'Invalid Instagram Messages fence claim'
      using errcode = '22023';
  end if;

  -- Every Messages RPC locks in the same order: connection, fence, attempt.
  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then
    return query
      select 'scope_mismatch'::text, null::text, null::text, false;
    return;
  end if;
  if not exists (
    select 1 from public.connections as connections
     where connections.id = p_connection_id
       and connections.provider = 'instagram_messages'
       and (
         connections.status = 'active'
         or (
           connections.status = 'revoked'
           and p_operation = 'deletion'
           and p_expected_api_key_fingerprint is null
           and p_expected_provider_user_id is not null
         )
       )
       and (
         (p_expected_api_key_fingerprint is not null
           and connections.api_key_id is not distinct from
             p_expected_api_key_fingerprint)
         or (p_expected_provider_user_id is not null
           and connections.credentials ->> 'userId' is not distinct from
             p_expected_provider_user_id)
       )
  ) then
    return query
      select 'scope_mismatch'::text, null::text, null::text, false;
    return;
  end if;

  select fences.* into v_existing
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = p_connection_id
   for update;
  select attempts.* into v_attempt
    from public.instagram_messages_subscription_attempts as attempts
   where attempts.connection_id = p_connection_id
   for update;
  v_now := clock_timestamp();

  -- A crashed provider write is never retried as if it were rejected.
  if found and v_attempt.status = 'claimed'
    and v_attempt.updated_at <= v_now - interval '15 minutes' then
    update public.instagram_messages_subscription_attempts
       set status = 'outcome_unknown',
           updated_at = v_now,
           completed_at = v_now
     where connection_id = p_connection_id
       and status = 'claimed';
    v_attempt.status := 'outcome_unknown';
  end if;

  if v_attempt.status = 'claimed' then
    return query select
      'blocked'::text,
      'activation'::text,
      'subscription_in_progress'::text,
      false;
    return;
  end if;
  if v_attempt.status = 'outcome_unknown'
    and not p_allow_subscription_outcome_unknown then
    return query select
      'blocked'::text,
      'activation'::text,
      'subscription_outcome_unknown'::text,
      false;
    return;
  end if;

  -- A crashed send is never treated as rejected. Reconcile its durable
  -- action before an expired send fence may be taken over by activation,
  -- deletion, or another send.
  update public.instagram_messages_send_actions as actions
     set status = 'outcome_unknown',
         error_code = 'instagram_messages_send_claim_stale_timeout',
         updated_at = v_now,
         completed_at = v_now
   where actions.connection_id = p_connection_id
     and actions.status = 'claimed'
     and actions.updated_at <= v_now - interval '15 minutes';
  perform 1
    from public.instagram_messages_send_actions as actions
   where actions.connection_id = p_connection_id
     and actions.status = 'claimed'
   order by actions.created_at
   limit 1
   for update;
  if found then
    return query select
      'blocked'::text,
      'send'::text,
      'message_send_in_progress'::text,
      false;
    return;
  end if;
  -- A deletion request is durable recovery state, not an expired ordinary
  -- lease. Only deletion may reclaim it: a worker can crash after the provider
  -- edge but before persisting provider_unsubscribed or deferring the fence.
  if v_existing.operation = 'deletion'
    and p_operation <> 'deletion' then
    return query select
      'blocked'::text,
      'deletion'::text,
      'operation_in_progress'::text,
      v_existing.provider_unsubscribed;
    return;
  end if;
  if v_existing.connection_id is not null
    and v_existing.state = 'active'
    and v_existing.lease_expires_at > v_now then
    return query select
      'blocked'::text,
      v_existing.operation,
      'operation_in_progress'::text,
      v_existing.provider_unsubscribed;
    return;
  end if;

  v_provider_unsubscribed :=
    exists (
      select 1 from public.connections as connections
       where connections.id = p_connection_id
         and connections.status = 'revoked'
    )
    or coalesce(
      p_operation = 'deletion'
        and v_existing.operation = 'deletion'
        and v_existing.provider_unsubscribed,
      false
    );

  insert into public.instagram_messages_connection_fences (
    connection_id,
    operation,
    owner_id,
    reservation_id,
    state,
    provider_unsubscribed,
    lease_expires_at,
    created_at,
    updated_at
  ) values (
    p_connection_id,
    p_operation,
    p_owner_id,
    p_reservation_id,
    'active',
    v_provider_unsubscribed,
    v_now + interval '5 minutes',
    v_now,
    v_now
  )
  on conflict (connection_id) do update
    set operation = excluded.operation,
        owner_id = excluded.owner_id,
        reservation_id = excluded.reservation_id,
        state = 'active',
        provider_unsubscribed = excluded.provider_unsubscribed,
        lease_expires_at = excluded.lease_expires_at,
        updated_at = excluded.updated_at;

  return query select
    'claimed'::text,
    null::text,
    null::text,
    v_provider_unsubscribed;
end;
$$;

create or replace function public.renew_instagram_messages_connection_fence(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_expected_api_key_fingerprint text default null,
  p_expected_provider_user_id text default null
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_updated integer;
begin
  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then return false; end if;
  if not exists (
    select 1 from public.connections as connections
     where connections.id = p_connection_id
       and connections.provider = 'instagram_messages'
       and (
         connections.status = 'active'
         or (
           connections.status = 'revoked'
           and p_operation = 'deletion'
           and p_expected_api_key_fingerprint is null
           and p_expected_provider_user_id is not null
         )
       )
       and (
         (p_expected_api_key_fingerprint is not null
           and p_expected_provider_user_id is null
           and connections.api_key_id is not distinct from
             p_expected_api_key_fingerprint)
         or (p_expected_provider_user_id is not null
           and p_expected_api_key_fingerprint is null
           and connections.credentials ->> 'userId' is not distinct from
             p_expected_provider_user_id)
       )
  ) then return false; end if;
  update public.instagram_messages_connection_fences
     set lease_expires_at = clock_timestamp() + interval '5 minutes',
         updated_at = clock_timestamp()
   where connection_id = p_connection_id
     and operation = p_operation
     and owner_id = p_owner_id
     and reservation_id = p_reservation_id
     and state = 'active'
     and lease_expires_at > clock_timestamp();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.begin_instagram_messages_subscription_attempt(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_expected_api_key_fingerprint text,
  p_state_fingerprint text,
  p_token_fingerprint text,
  p_prepared_credentials jsonb
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_current_credentials jsonb;
  v_attempt_status text;
  v_updated integer;
begin
  if p_operation <> 'activation'
    or p_state_fingerprint !~ '^[0-9a-f]{64}$'
    or p_token_fingerprint !~ '^[0-9a-f]{64}$'
    or p_prepared_credentials is null then
    return false;
  end if;
  select connections.credentials into v_current_credentials
    from public.connections as connections
   where connections.id = p_connection_id
     and connections.provider = 'instagram_messages'
     and connections.status = 'active'
     and connections.api_key_id is not distinct from
       p_expected_api_key_fingerprint
   for update;
  if not found then return false; end if;
  perform 1
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = p_connection_id
     and fences.operation = 'activation'
     and fences.owner_id = p_owner_id
     and fences.reservation_id = p_reservation_id
     and fences.state = 'active'
     and fences.lease_expires_at > clock_timestamp()
   for update;
  if not found then return false; end if;
  select attempts.status into v_attempt_status
    from public.instagram_messages_subscription_attempts as attempts
   where attempts.connection_id = p_connection_id
   for update;
  if found and v_attempt_status in ('claimed', 'outcome_unknown') then
    return false;
  end if;
  if p_prepared_credentials ->> 'useCase' <> 'messages'
    or p_prepared_credentials ->> 'userId' is distinct from
      v_current_credentials ->> 'userId'
    or p_prepared_credentials ->> 'instagramUserId' is distinct from
      v_current_credentials ->> 'instagramUserId'
    or encode(
      extensions.digest(
        coalesce(
          p_prepared_credentials ->> 'messagesPendingAccessToken',
          p_prepared_credentials ->> 'messagesAccessToken',
          ''
        ),
        'sha256'
      ),
      'hex'
    ) <> p_token_fingerprint then
    return false;
  end if;

  perform set_config(
    'app.instagram_messages_fence_reservation', p_reservation_id::text, true
  );
  update public.connections
     set credentials = p_prepared_credentials,
         updated_at = clock_timestamp()
   where id = p_connection_id
     and provider = 'instagram_messages'
     and status = 'active'
     and api_key_id is not distinct from p_expected_api_key_fingerprint;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then return false; end if;

  insert into public.instagram_messages_subscription_attempts (
    connection_id,
    state_fingerprint,
    token_fingerprint,
    status,
    created_at,
    updated_at,
    completed_at
  ) values (
    p_connection_id,
    p_state_fingerprint,
    p_token_fingerprint,
    'claimed',
    clock_timestamp(),
    clock_timestamp(),
    null
  )
  on conflict (connection_id) do update
    set state_fingerprint = excluded.state_fingerprint,
        token_fingerprint = excluded.token_fingerprint,
        status = 'claimed',
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        completed_at = null;
  return true;
end;
$$;

create or replace function public.mark_instagram_messages_provider_unsubscribed(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_expected_api_key_fingerprint text default null,
  p_expected_provider_user_id text default null
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_updated integer;
begin
  if p_operation <> 'deletion' then return false; end if;
  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then return false; end if;
  if not exists (
    select 1 from public.connections as connections
     where connections.id = p_connection_id
       and connections.provider = 'instagram_messages'
       and (
         connections.status = 'active'
         or (
           connections.status = 'revoked'
           and p_operation = 'deletion'
           and p_expected_api_key_fingerprint is null
           and p_expected_provider_user_id is not null
         )
       )
       and (
         (p_expected_api_key_fingerprint is not null
           and p_expected_provider_user_id is null
           and connections.api_key_id is not distinct from
             p_expected_api_key_fingerprint)
         or (p_expected_provider_user_id is not null
           and p_expected_api_key_fingerprint is null
           and connections.credentials ->> 'userId' is not distinct from
             p_expected_provider_user_id)
       )
  ) then return false; end if;
  update public.instagram_messages_connection_fences
     set provider_unsubscribed = true,
         lease_expires_at = clock_timestamp() + interval '5 minutes',
         updated_at = clock_timestamp()
   where connection_id = p_connection_id
     and operation = 'deletion'
     and owner_id = p_owner_id
     and reservation_id = p_reservation_id
     and state = 'active'
     and lease_expires_at > clock_timestamp();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.finalize_instagram_messages_activation(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_expected_api_key_fingerprint text,
  p_credentials jsonb,
  p_state_fingerprint text,
  p_token_fingerprint text,
  p_status text
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_current_credentials jsonb;
  v_updated integer;
begin
  if p_operation <> 'activation'
    or p_status not in ('confirmed', 'rejected', 'outcome_unknown')
    or p_credentials is null then
    return false;
  end if;
  select connections.credentials into v_current_credentials
    from public.connections as connections
   where connections.id = p_connection_id
     and connections.provider = 'instagram_messages'
     and connections.status = 'active'
     and connections.api_key_id is not distinct from
       p_expected_api_key_fingerprint
   for update;
  if not found then return false; end if;
  perform 1
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = p_connection_id
     and fences.operation = 'activation'
     and fences.owner_id = p_owner_id
     and fences.reservation_id = p_reservation_id
     and fences.state = 'active'
     and fences.lease_expires_at > clock_timestamp()
   for update;
  if not found then return false; end if;
  perform 1
    from public.instagram_messages_subscription_attempts as attempts
   where attempts.connection_id = p_connection_id
     and attempts.state_fingerprint = p_state_fingerprint
     and attempts.token_fingerprint = p_token_fingerprint
     and attempts.status = 'claimed'
   for update;
  if not found then return false; end if;
  if p_credentials ->> 'useCase' <> 'messages'
    or p_credentials ->> 'userId' is distinct from
      v_current_credentials ->> 'userId'
    or p_credentials ->> 'instagramUserId' is distinct from
      v_current_credentials ->> 'instagramUserId'
    or (p_status = 'confirmed' and (
      p_credentials ->> 'messagesGrantState' <> 'active'
      or p_credentials ->> 'messagesGrantedViaOAuth' <> 'true'
    ))
    or (p_status = 'outcome_unknown' and
      p_credentials ->> 'messagesGrantState' <> 'reconnect_required')
    or encode(
      extensions.digest(
        coalesce(
          v_current_credentials ->> 'messagesPendingAccessToken',
          v_current_credentials ->> 'messagesAccessToken',
          ''
        ),
        'sha256'
      ),
      'hex'
    ) <> p_token_fingerprint
    or (p_status in ('confirmed', 'outcome_unknown') and encode(
      extensions.digest(
        coalesce(p_credentials ->> 'messagesAccessToken', ''),
        'sha256'
      ),
      'hex'
    ) <> p_token_fingerprint) then
    return false;
  end if;

  perform set_config(
    'app.instagram_messages_fence_reservation', p_reservation_id::text, true
  );
  update public.connections
     set credentials = p_credentials,
         updated_at = clock_timestamp()
   where id = p_connection_id
     and provider = 'instagram_messages'
     and status = 'active'
     and api_key_id is not distinct from p_expected_api_key_fingerprint;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then return false; end if;
  update public.instagram_messages_subscription_attempts
     set status = p_status,
         updated_at = clock_timestamp(),
         completed_at = clock_timestamp()
   where connection_id = p_connection_id
     and state_fingerprint = p_state_fingerprint
     and token_fingerprint = p_token_fingerprint
     and status = 'claimed';
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then return false; end if;
  delete from public.instagram_messages_connection_fences
   where connection_id = p_connection_id
     and operation = 'activation'
     and owner_id = p_owner_id
     and reservation_id = p_reservation_id;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.finalize_instagram_messages_deletion(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_expected_api_key_fingerprint text default null,
  p_expected_provider_user_id text default null
)
returns table (
  deleted_connection_count bigint,
  deleted_engagement_event_count bigint
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_events integer;
  v_deleted integer;
begin
  if p_operation <> 'deletion' then
    raise exception 'Invalid Instagram Messages deletion operation'
      using errcode = '22023';
  end if;
  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then
    return query select 0::bigint, 0::bigint;
    return;
  end if;
  if not exists (
    select 1 from public.connections as connections
     where connections.id = p_connection_id
       and connections.provider = 'instagram_messages'
       and (
         connections.status = 'active'
         or (
           connections.status = 'revoked'
           and p_operation = 'deletion'
           and p_expected_api_key_fingerprint is null
           and p_expected_provider_user_id is not null
         )
       )
       and (
         (p_expected_api_key_fingerprint is not null
           and p_expected_provider_user_id is null
           and connections.api_key_id is not distinct from
             p_expected_api_key_fingerprint)
         or (p_expected_provider_user_id is not null
           and p_expected_api_key_fingerprint is null
           and connections.credentials ->> 'userId' is not distinct from
             p_expected_provider_user_id)
       )
  ) then
    return query select 0::bigint, 0::bigint;
    return;
  end if;
  perform 1
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = p_connection_id
     and fences.operation = 'deletion'
     and fences.owner_id = p_owner_id
     and fences.reservation_id = p_reservation_id
     and fences.state = 'active'
     and fences.lease_expires_at > clock_timestamp()
   for update;
  if not found then
    return query select 0::bigint, 0::bigint;
    return;
  end if;
  perform 1
    from public.instagram_messages_subscription_attempts as attempts
   where attempts.connection_id = p_connection_id
   for update;

  -- engagement_events uses ON DELETE SET NULL, so delete explicitly before
  -- credentials; otherwise privacy deletion would orphan rather than purge.
  delete from public.engagement_events
   where connection_id = p_connection_id;
  get diagnostics v_events = row_count;
  perform set_config(
    'app.instagram_messages_fence_reservation', p_reservation_id::text, true
  );
  delete from public.connections where id = p_connection_id;
  get diagnostics v_deleted = row_count;
  return query select v_deleted::bigint, v_events::bigint;
end;
$$;

create or replace function public.release_instagram_messages_connection_fence(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare v_deleted integer;
begin
  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then return false; end if;
  delete from public.instagram_messages_connection_fences
   where connection_id = p_connection_id
     and operation = p_operation
     and owner_id = p_owner_id
     and reservation_id = p_reservation_id
     and state = 'active';
  get diagnostics v_deleted = row_count;
  return v_deleted = 1;
end;
$$;

create or replace function public.defer_instagram_messages_connection_fence(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare v_updated integer;
begin
  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then return false; end if;
  update public.instagram_messages_connection_fences
     set state = 'retryable',
         updated_at = clock_timestamp()
   where connection_id = p_connection_id
     and operation = p_operation
     and owner_id = p_owner_id
     and reservation_id = p_reservation_id
     and state = 'active';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.claim_instagram_messages_send_action(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_api_key_fingerprint text,
  p_engagement_event_id uuid,
  p_recipient_fingerprint text,
  p_idempotency_key text,
  p_request_fingerprint text
)
returns table (
  claim_result text,
  id uuid,
  api_key_fingerprint text,
  connection_id uuid,
  engagement_event_id uuid,
  recipient_fingerprint text,
  token_fingerprint text,
  idempotency_key_fingerprint text,
  request_fingerprint text,
  reply_window_anchor timestamptz,
  reply_window_expires_at timestamptz,
  status text,
  provider_receipt_fingerprint text,
  provider_http_status integer,
  error_code text,
  created_at timestamptz,
  updated_at timestamptz,
  completed_at timestamptz
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_action public.instagram_messages_send_actions%rowtype;
  v_event public.engagement_events%rowtype;
  v_credentials jsonb;
  v_now timestamptz;
  v_idempotency_fingerprint text;
  v_token_fingerprint text;
  v_reply_window_anchor timestamptz;
begin
  if p_operation <> 'send'
    or p_connection_id is null
    or p_owner_id is null
    or p_reservation_id is null
    or btrim(coalesce(p_api_key_fingerprint, '')) = ''
    or p_engagement_event_id is null
    or p_recipient_fingerprint !~ '^[0-9a-f]{64}$'
    or btrim(coalesce(p_idempotency_key, '')) = ''
    or length(p_idempotency_key) > 200
    or p_request_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid Instagram Messages send claim'
      using errcode = '22023';
  end if;
  v_idempotency_fingerprint := encode(
    extensions.digest(p_idempotency_key, 'sha256'),
    'hex'
  );

  -- Match every Messages RPC lock order: connection, fence, action, event.
  select connections.credentials into v_credentials
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then
    return query select 'scope_mismatch'::text, v_action.*;
    return;
  end if;
  if not exists (
    select 1 from public.connections as connections
     where connections.id = p_connection_id
       and connections.provider = 'instagram_messages'
       and connections.status = 'active'
       and connections.api_key_id is not distinct from p_api_key_fingerprint
  ) then
    return query select 'scope_mismatch'::text, v_action.*;
    return;
  end if;
  perform 1
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = p_connection_id
     and fences.operation = 'send'
     and fences.owner_id = p_owner_id
     and fences.reservation_id = p_reservation_id
     and fences.state = 'active'
     and fences.lease_expires_at > clock_timestamp()
   for update;
  if not found then
    return query select 'fence_lost'::text, v_action.*;
    return;
  end if;

  v_now := clock_timestamp();
  update public.instagram_messages_send_actions as actions
     set status = 'outcome_unknown',
         error_code = 'instagram_messages_send_claim_stale_timeout',
         updated_at = v_now,
         completed_at = v_now
   where actions.connection_id = p_connection_id
     and actions.status = 'claimed'
     and actions.updated_at <= v_now - interval '15 minutes';

  select actions.* into v_action
    from public.instagram_messages_send_actions as actions
   where actions.api_key_fingerprint = p_api_key_fingerprint
     and actions.idempotency_key_fingerprint = v_idempotency_fingerprint
   for update;
  if found then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select
      case when v_action.connection_id = p_connection_id
        and v_action.engagement_event_id = p_engagement_event_id
        and v_action.recipient_fingerprint = p_recipient_fingerprint
        and v_action.request_fingerprint = p_request_fingerprint
        then 'replay' else 'mismatch' end,
      v_action.*;
    return;
  end if;

  select actions.* into v_action
    from public.instagram_messages_send_actions as actions
   where actions.api_key_fingerprint = p_api_key_fingerprint
     and actions.connection_id = p_connection_id
     and actions.engagement_event_id = p_engagement_event_id
     and actions.status in ('claimed', 'confirmed', 'outcome_unknown')
   order by actions.created_at
   limit 1
   for update;
  if found then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'target_conflict'::text, v_action.*;
    return;
  end if;

  select events.* into v_event
    from public.engagement_events as events
   where events.id = p_engagement_event_id
   for update;
  if not found
    or v_event.connection_id is distinct from p_connection_id
    or v_event.api_key_fingerprint is distinct from p_api_key_fingerprint
    or v_event.provider <> 'instagram_messages'
    or v_event.platform <> 'instagram'
    or v_event.event_type <> 'message'
    or btrim(coalesce(v_event.author_id, '')) = ''
    or encode(
      extensions.digest(coalesce(v_event.author_id, ''), 'sha256'),
      'hex'
    ) <> p_recipient_fingerprint then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'scope_mismatch'::text, v_action.*;
    return;
  end if;
  if v_event.status <> 'new' then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'event_not_actionable'::text, v_action.*;
    return;
  end if;
  if v_event.provider_occurred_at is null then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'window_unavailable'::text, v_action.*;
    return;
  end if;
  v_reply_window_anchor := least(
    v_event.provider_occurred_at,
    v_event.received_at
  );
  if v_reply_window_anchor > v_now then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'window_unavailable'::text, v_action.*;
    return;
  end if;
  if v_credentials ->> 'useCase' <> 'messages'
    or v_credentials ->> 'messagesGrantState' <> 'active'
    or v_credentials ->> 'messagesGrantedViaOAuth' <> 'true'
    or btrim(coalesce(v_credentials ->> 'messagesAccessToken', '')) = ''
    or btrim(coalesce(v_credentials ->> 'instagramUserId', '')) = ''
    or v_credentials ->> 'instagramUserId' is distinct from v_event.page_id
    or jsonb_typeof(v_credentials -> 'messagesScopes') <> 'array'
    or not (
      v_credentials -> 'messagesScopes'
        @> '["instagram_business_basic"]'::jsonb
    )
    or not (
      v_credentials -> 'messagesScopes'
        @> '["instagram_business_manage_messages"]'::jsonb
    )
    or (
      case
        when jsonb_typeof(v_credentials -> 'messagesExpiresAt') = 'number'
          then (v_credentials ->> 'messagesExpiresAt')::numeric
            <= extract(epoch from v_now) * 1000
        else true
      end
    ) then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'grant_unavailable'::text, v_action.*;
    return;
  end if;
  v_token_fingerprint := encode(
    extensions.digest(v_credentials ->> 'messagesAccessToken', 'sha256'),
    'hex'
  );
  if v_now >= v_reply_window_anchor + interval '24 hours' then
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'window_expired'::text, v_action.*;
    return;
  end if;

  begin
    insert into public.instagram_messages_send_actions (
      api_key_fingerprint,
      connection_id,
      engagement_event_id,
      recipient_fingerprint,
      token_fingerprint,
      idempotency_key_fingerprint,
      request_fingerprint,
      reply_window_anchor,
      reply_window_expires_at,
      status,
      created_at,
      updated_at
    ) values (
      p_api_key_fingerprint,
      p_connection_id,
      p_engagement_event_id,
      p_recipient_fingerprint,
      v_token_fingerprint,
      v_idempotency_fingerprint,
      p_request_fingerprint,
      v_reply_window_anchor,
      v_reply_window_anchor + interval '24 hours',
      'claimed',
      v_now,
      v_now
    ) returning * into v_action;
  exception when unique_violation then
    select actions.* into v_action
      from public.instagram_messages_send_actions as actions
     where actions.api_key_fingerprint = p_api_key_fingerprint
       and actions.idempotency_key_fingerprint = v_idempotency_fingerprint
     for update;
    if found then
      delete from public.instagram_messages_connection_fences as fences
       where fences.connection_id = p_connection_id
         and fences.operation = 'send'
         and fences.owner_id = p_owner_id
         and fences.reservation_id = p_reservation_id;
      return query select
        case when v_action.connection_id = p_connection_id
          and v_action.engagement_event_id = p_engagement_event_id
          and v_action.recipient_fingerprint = p_recipient_fingerprint
          and v_action.request_fingerprint = p_request_fingerprint
          then 'replay' else 'mismatch' end,
        v_action.*;
      return;
    end if;
    select actions.* into v_action
      from public.instagram_messages_send_actions as actions
     where actions.api_key_fingerprint = p_api_key_fingerprint
       and actions.connection_id = p_connection_id
       and actions.engagement_event_id = p_engagement_event_id
       and actions.status in ('claimed', 'confirmed', 'outcome_unknown')
     order by actions.created_at
     limit 1
     for update;
    if not found then raise; end if;
    delete from public.instagram_messages_connection_fences as fences
     where fences.connection_id = p_connection_id
       and fences.operation = 'send'
       and fences.owner_id = p_owner_id
       and fences.reservation_id = p_reservation_id;
    return query select 'target_conflict'::text, v_action.*;
    return;
  end;

  update public.engagement_events as events
     set status = 'replying',
         reply_claimed_at = v_now
   where events.id = p_engagement_event_id
     and events.status = 'new';
  if not found then
    raise exception 'Instagram Messages event claim changed unexpectedly'
      using errcode = 'P0001';
  end if;
  update public.instagram_messages_connection_fences as fences
     set lease_expires_at = v_now + interval '5 minutes',
         updated_at = v_now
   where fences.connection_id = p_connection_id
     and fences.operation = 'send'
     and fences.owner_id = p_owner_id
     and fences.reservation_id = p_reservation_id;
  return query select 'claimed'::text, v_action.*;
end;
$$;

create or replace function public.renew_instagram_messages_send_action(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_action_id uuid,
  p_api_key_fingerprint text,
  p_engagement_event_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_action public.instagram_messages_send_actions%rowtype;
  v_credentials jsonb;
  v_event public.engagement_events%rowtype;
  v_now timestamptz;
begin
  if p_operation <> 'send' then return false; end if;
  select connections.credentials into v_credentials
    from public.connections as connections
   where connections.id = p_connection_id
     and connections.provider = 'instagram_messages'
     and connections.status = 'active'
     and connections.api_key_id is not distinct from p_api_key_fingerprint
   for update;
  if not found then return false; end if;
  perform 1
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = p_connection_id
     and fences.operation = 'send'
     and fences.owner_id = p_owner_id
     and fences.reservation_id = p_reservation_id
     and fences.state = 'active'
     and fences.lease_expires_at > clock_timestamp()
   for update;
  if not found then return false; end if;
  select actions.* into v_action
    from public.instagram_messages_send_actions as actions
   where actions.id = p_action_id
     and actions.api_key_fingerprint = p_api_key_fingerprint
     and actions.connection_id = p_connection_id
     and actions.engagement_event_id = p_engagement_event_id
     and actions.status = 'claimed'
   for update;
  if not found then return false; end if;
  select events.* into v_event
    from public.engagement_events as events
   where events.id = p_engagement_event_id
     and events.connection_id = p_connection_id
     and events.api_key_fingerprint = p_api_key_fingerprint
     and events.provider = 'instagram_messages'
     and events.platform = 'instagram'
     and events.event_type = 'message'
     and events.status = 'replying'
   for update;
  if not found then return false; end if;
  v_now := clock_timestamp();
  if btrim(coalesce(v_event.author_id, '')) = ''
    or encode(
      extensions.digest(v_event.author_id, 'sha256'),
      'hex'
    ) <> v_action.recipient_fingerprint
    or btrim(coalesce(v_event.page_id, '')) = ''
    or v_event.provider_occurred_at is null
    or v_action.reply_window_anchor is distinct from least(
      v_event.provider_occurred_at,
      v_event.received_at
    )
    or v_action.reply_window_expires_at is distinct from
      least(v_event.provider_occurred_at, v_event.received_at)
        + interval '24 hours'
    or v_action.reply_window_anchor > v_now
    or v_now >= v_action.reply_window_expires_at
    or v_credentials ->> 'useCase' <> 'messages'
    or v_credentials ->> 'messagesGrantState' <> 'active'
    or v_credentials ->> 'messagesGrantedViaOAuth' <> 'true'
    or btrim(coalesce(v_credentials ->> 'messagesAccessToken', '')) = ''
    or v_credentials ->> 'instagramUserId' is distinct from v_event.page_id
    or jsonb_typeof(v_credentials -> 'messagesScopes') <> 'array'
    or not (
      v_credentials -> 'messagesScopes'
        @> '["instagram_business_basic"]'::jsonb
    )
    or not (
      v_credentials -> 'messagesScopes'
        @> '["instagram_business_manage_messages"]'::jsonb
    )
    or (
      case
        when jsonb_typeof(v_credentials -> 'messagesExpiresAt') = 'number'
          then (v_credentials ->> 'messagesExpiresAt')::numeric
            <= extract(epoch from v_now) * 1000
        else true
      end
    )
    or encode(
      extensions.digest(v_credentials ->> 'messagesAccessToken', 'sha256'),
      'hex'
    ) <> v_action.token_fingerprint then
    return false;
  end if;
  update public.instagram_messages_connection_fences
     set lease_expires_at = v_now + interval '5 minutes',
         updated_at = v_now
   where connection_id = p_connection_id
     and operation = 'send'
     and owner_id = p_owner_id
     and reservation_id = p_reservation_id
     and state = 'active';
  update public.instagram_messages_send_actions
     set updated_at = v_now
   where id = p_action_id
     and status = 'claimed';
  return true;
end;
$$;

create or replace function public.finish_instagram_messages_send_action(
  p_connection_id uuid,
  p_operation text,
  p_owner_id uuid,
  p_reservation_id uuid,
  p_action_id uuid,
  p_api_key_fingerprint text,
  p_status text,
  p_provider_receipt_fingerprint text default null,
  p_provider_http_status integer default null,
  p_error_code text default null,
  p_reply_text text default null
)
returns setof public.instagram_messages_send_actions
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_action public.instagram_messages_send_actions%rowtype;
  v_now timestamptz;
begin
  if p_operation <> 'send'
    or p_status not in ('confirmed', 'rejected', 'outcome_unknown')
    or (
      p_provider_http_status is not null
      and p_provider_http_status not between 100 and 599
    )
    or (
      p_status = 'confirmed'
      and (
        p_provider_receipt_fingerprint !~ '^[0-9a-f]{64}$'
        or btrim(coalesce(p_reply_text, '')) = ''
        or p_provider_http_status not between 200 and 299
        or p_error_code is not null
      )
    )
    or (
      p_status = 'rejected'
      and (
        p_provider_receipt_fingerprint is not null
        or p_reply_text is not null
        or (
          p_provider_http_status is not null
          and (
            p_provider_http_status not between 400 and 499
            or p_provider_http_status in (408, 429)
          )
        )
        or btrim(coalesce(p_error_code, '')) = ''
      )
    )
    or (
      p_status = 'outcome_unknown'
      and (
        p_provider_receipt_fingerprint is not null
        or p_reply_text is not null
        or (
          p_provider_http_status is not null
          and p_provider_http_status between 400 and 499
          and p_provider_http_status not in (408, 429)
        )
        or btrim(coalesce(p_error_code, '')) = ''
      )
    )
    or length(coalesce(p_error_code, '')) > 100 then
    return;
  end if;

  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
     and connections.provider = 'instagram_messages'
     and connections.status = 'active'
     and connections.api_key_id is not distinct from p_api_key_fingerprint
   for update;
  if not found then return; end if;
  perform 1
    from public.instagram_messages_connection_fences as fences
   where fences.connection_id = p_connection_id
     and fences.operation = 'send'
     and fences.owner_id = p_owner_id
     and fences.reservation_id = p_reservation_id
     and fences.state = 'active'
     and fences.lease_expires_at > clock_timestamp()
   for update;
  if not found then return; end if;
  select actions.* into v_action
    from public.instagram_messages_send_actions as actions
   where actions.id = p_action_id
     and actions.api_key_fingerprint = p_api_key_fingerprint
     and actions.connection_id = p_connection_id
     and actions.status = 'claimed'
   for update;
  if not found then return; end if;
  perform 1
    from public.engagement_events as events
   where events.id = v_action.engagement_event_id
     and events.connection_id = p_connection_id
     and events.api_key_fingerprint = p_api_key_fingerprint
     and events.provider = 'instagram_messages'
     and events.event_type = 'message'
     and events.status = 'replying'
   for update;
  if not found then return; end if;

  v_now := clock_timestamp();
  if p_status = 'confirmed' then
    update public.engagement_events
       set status = 'replied',
           reply_claimed_at = null,
           replied_post_id = null,
           reply_provider_id_fingerprint = p_provider_receipt_fingerprint,
           reply_text = p_reply_text,
           replied_at = v_now
     where id = v_action.engagement_event_id;
  elsif p_status = 'rejected' then
    update public.engagement_events
       set status = 'new',
           reply_claimed_at = null
     where id = v_action.engagement_event_id;
  end if;

  update public.instagram_messages_send_actions
     set status = p_status,
         provider_receipt_fingerprint = p_provider_receipt_fingerprint,
         provider_http_status = p_provider_http_status,
         error_code = p_error_code,
         updated_at = v_now,
         completed_at = v_now
   where id = p_action_id
   returning * into v_action;
  delete from public.instagram_messages_connection_fences
   where connection_id = p_connection_id
     and operation = 'send'
     and owner_id = p_owner_id
     and reservation_id = p_reservation_id;
  return next v_action;
  return;
end;
$$;

revoke all on function public.block_instagram_messages_connection_change_during_fence()
  from public, anon, authenticated;
revoke all on function public.claim_instagram_messages_connection_fence(
  uuid, text, uuid, uuid, text, text, boolean
) from public, anon, authenticated;
revoke all on function public.renew_instagram_messages_connection_fence(
  uuid, text, uuid, uuid, text, text
) from public, anon, authenticated;
revoke all on function public.begin_instagram_messages_subscription_attempt(
  uuid, text, uuid, uuid, text, text, text, jsonb
) from public, anon, authenticated;
revoke all on function public.mark_instagram_messages_provider_unsubscribed(
  uuid, text, uuid, uuid, text, text
) from public, anon, authenticated;
revoke all on function public.finalize_instagram_messages_activation(
  uuid, text, uuid, uuid, text, jsonb, text, text, text
) from public, anon, authenticated;
revoke all on function public.finalize_instagram_messages_deletion(
  uuid, text, uuid, uuid, text, text
) from public, anon, authenticated;
revoke all on function public.release_instagram_messages_connection_fence(
  uuid, text, uuid, uuid
) from public, anon, authenticated;
revoke all on function public.defer_instagram_messages_connection_fence(
  uuid, text, uuid, uuid
) from public, anon, authenticated;
revoke all on function public.claim_instagram_messages_send_action(
  uuid, text, uuid, uuid, text, uuid, text, text, text
) from public, anon, authenticated;
revoke all on function public.renew_instagram_messages_send_action(
  uuid, text, uuid, uuid, uuid, text, uuid
) from public, anon, authenticated;
revoke all on function public.finish_instagram_messages_send_action(
  uuid, text, uuid, uuid, uuid, text, text, text, integer, text, text
) from public, anon, authenticated;

grant execute on function public.block_instagram_messages_connection_change_during_fence()
  to service_role;
grant execute on function public.claim_instagram_messages_connection_fence(
  uuid, text, uuid, uuid, text, text, boolean
) to service_role;
grant execute on function public.renew_instagram_messages_connection_fence(
  uuid, text, uuid, uuid, text, text
) to service_role;
grant execute on function public.begin_instagram_messages_subscription_attempt(
  uuid, text, uuid, uuid, text, text, text, jsonb
) to service_role;
grant execute on function public.mark_instagram_messages_provider_unsubscribed(
  uuid, text, uuid, uuid, text, text
) to service_role;
grant execute on function public.finalize_instagram_messages_activation(
  uuid, text, uuid, uuid, text, jsonb, text, text, text
) to service_role;
grant execute on function public.finalize_instagram_messages_deletion(
  uuid, text, uuid, uuid, text, text
) to service_role;
grant execute on function public.release_instagram_messages_connection_fence(
  uuid, text, uuid, uuid
) to service_role;
grant execute on function public.defer_instagram_messages_connection_fence(
  uuid, text, uuid, uuid
) to service_role;
grant execute on function public.claim_instagram_messages_send_action(
  uuid, text, uuid, uuid, text, uuid, text, text, text
) to service_role;
grant execute on function public.renew_instagram_messages_send_action(
  uuid, text, uuid, uuid, uuid, text, uuid
) to service_role;
grant execute on function public.finish_instagram_messages_send_action(
  uuid, text, uuid, uuid, uuid, text, text, text, integer, text, text
) to service_role;
