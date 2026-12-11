-- Serialize Instagram Comments moderation writes against connection deletion.
-- A persistent, fenced gate survives the route's multi-store purge. Both gate
-- installation and moderation claim creation lock the same connections row,
-- so their check-and-write decisions cannot pass each other.

create table if not exists public.instagram_comment_connection_deletion_gates (
  connection_id uuid primary key
    references public.connections(id) on delete cascade,
  -- Stable opaque operation owner. It contains no provider/user/token value.
  owner_id uuid not null,
  -- Per-attempt fencing token. A recovery attempt rotates this value.
  reservation_id uuid not null,
  block_outcome_unknown boolean not null,
  outcome_unknown_action_count bigint not null default 0
    check (outcome_unknown_action_count >= 0),
  state text not null default 'active'
    check (state in ('active', 'retryable')),
  lease_expires_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);

create index if not exists instagram_comment_connection_deletion_owner_idx
  on public.instagram_comment_connection_deletion_gates (owner_id);
create index if not exists instagram_comment_connection_deletion_reservation_idx
  on public.instagram_comment_connection_deletion_gates (reservation_id);

alter table public.instagram_comment_connection_deletion_gates
  enable row level security;
revoke all on table public.instagram_comment_connection_deletion_gates
  from public, anon, authenticated;
grant select, insert, update, delete
  on table public.instagram_comment_connection_deletion_gates to service_role;

create or replace function public.block_instagram_comment_connection_update_during_deletion()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_state text;
  v_lease_expires_at timestamptz;
begin
  select gates.state, gates.lease_expires_at
    into v_state, v_lease_expires_at
    from public.instagram_comment_connection_deletion_gates as gates
   where gates.connection_id = old.id;
  if not found then
    return new;
  end if;

  -- A key rotation/rehome may recover a retryable or abandoned deletion, but
  -- it cannot alter credentials, provider identity, status, or display data.
  if (
    v_state = 'retryable'
    or v_lease_expires_at <= clock_timestamp()
  ) and new.api_key_id is distinct from old.api_key_id
    and (to_jsonb(new) - 'api_key_id' - 'updated_at') =
    (to_jsonb(old) - 'api_key_id' - 'updated_at') then
    return new;
  end if;

  raise exception 'instagram_comment_connection_deleting'
    using errcode = 'P0001';
end;
$$;

drop trigger if exists block_instagram_comment_connection_update_during_deletion
  on public.connections;
create trigger block_instagram_comment_connection_update_during_deletion
before update on public.connections
for each row execute function
  public.block_instagram_comment_connection_update_during_deletion();

create or replace function public.claim_instagram_comment_connection_deletion(
  p_connection_ids uuid[],
  p_owner_id uuid,
  p_reservation_id uuid,
  p_block_outcome_unknown boolean,
  p_expected_api_key_fingerprint text,
  p_expected_provider_user_id text
)
returns table (
  claim_result text,
  blocking_status text,
  outcome_unknown_count bigint
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_connection_ids uuid[];
  v_locked_count integer;
  v_existing_gate_count integer;
  v_outcome_unknown_count bigint;
  v_now timestamptz;
begin
  if p_connection_ids is null
    or cardinality(p_connection_ids) = 0
    or array_position(p_connection_ids, null) is not null
    or p_owner_id is null
    or p_reservation_id is null
    or p_block_outcome_unknown is null
    or (p_expected_api_key_fingerprint is null) =
      (p_expected_provider_user_id is null)
    or btrim(coalesce(
      p_expected_api_key_fingerprint,
      p_expected_provider_user_id,
      ''
    )) = '' then
    raise exception 'Invalid Instagram Comments connection deletion claim'
      using errcode = '22023';
  end if;

  select array_agg(ids.connection_id order by ids.connection_id)
    into v_connection_ids
    from (
      select distinct unnest(p_connection_ids) as connection_id
    ) as ids;

  -- The moderation-claim RPC takes this same row lock before checking gates.
  -- Sorting gives multi-connection privacy requests a deterministic lock order.
  perform connections.id
    from public.connections as connections
   where connections.id = any(v_connection_ids)
   order by connections.id
   for update;
  get diagnostics v_locked_count = row_count;
  if v_locked_count <> cardinality(v_connection_ids) then
    raise exception 'Instagram Comments connection not found'
      using errcode = '23503';
  end if;

  if exists (
    select 1
      from public.connections as connections
     where connections.id = any(v_connection_ids)
       and (
         connections.provider <> 'instagram_comments'
         or (
           p_expected_api_key_fingerprint is not null
           and (
             connections.status <> 'active'
             or connections.api_key_id is distinct from
               p_expected_api_key_fingerprint
           )
         )
         or (
           p_expected_provider_user_id is not null
           and connections.credentials ->> 'userId' is distinct from
             p_expected_provider_user_id
         )
       )
  ) then
    raise exception 'Instagram Comments connection deletion target mismatch'
      using errcode = 'P0001';
  end if;

  -- finish() is a direct row PATCH rather than the connection-locking claim
  -- RPC. Lock every existing action before taking the status snapshot so a
  -- claimed -> outcome_unknown transition cannot slip between count/check and
  -- gate installation. UUID ordering keeps multi-connection locking stable.
  perform actions.id
    from public.instagram_comment_moderation_actions as actions
   where actions.connection_id = any(v_connection_ids)
   order by actions.id
   for update;

  -- Provider requests time out after 15 seconds. A claim that remains open for
  -- 15 minutes is therefore a crashed-worker ambiguity, not a live request.
  -- Preserve it as outcome_unknown: manual disconnect still blocks, while a
  -- verified privacy deletion may explicitly count and discard the receipt.
  v_now := clock_timestamp();
  update public.instagram_comment_moderation_actions as actions
     set status = 'outcome_unknown',
         error_code = 'instagram_comment_moderation_claim_stale_timeout',
         completed_at = v_now
   where actions.connection_id = any(v_connection_ids)
     and actions.status = 'claimed'
     and actions.updated_at <= v_now - interval '15 minutes';

  select count(*) into v_outcome_unknown_count
    from public.instagram_comment_moderation_actions as actions
   where actions.connection_id = any(v_connection_ids)
     and actions.status = 'outcome_unknown';

  select count(*) into v_existing_gate_count
    from public.instagram_comment_connection_deletion_gates as gates
   where gates.connection_id = any(v_connection_ids);
  -- Refresh after every potentially blocking/reconciliation step so the full
  -- five-minute recovery lease starts now, not before lock contention.
  v_now := clock_timestamp();
  if v_existing_gate_count > 0 then
    select greatest(
      v_outcome_unknown_count,
      coalesce(max(gates.outcome_unknown_action_count), 0)
    ) into v_outcome_unknown_count
      from public.instagram_comment_connection_deletion_gates as gates
     where gates.connection_id = any(v_connection_ids);
    -- The same logical operation may immediately resume a deliberately
    -- deferred purge, or recover an abandoned attempt after its bounded lease.
    -- Rotating reservation_id fences a late process from deleting credentials.
    if v_existing_gate_count = cardinality(v_connection_ids)
      and (not p_block_outcome_unknown or v_outcome_unknown_count = 0)
      and not exists (
        select 1
          from public.instagram_comment_connection_deletion_gates as gates
         where gates.connection_id = any(v_connection_ids)
           and not (
             gates.state = 'retryable'
             or gates.lease_expires_at <= v_now
           )
      ) then
      update public.instagram_comment_connection_deletion_gates as gates
         set owner_id = p_owner_id,
             reservation_id = p_reservation_id,
             block_outcome_unknown = p_block_outcome_unknown,
             outcome_unknown_action_count = v_outcome_unknown_count,
             state = 'active',
             lease_expires_at = v_now + interval '5 minutes',
             updated_at = v_now
       where gates.connection_id = any(v_connection_ids);
      return query select
        'claimed'::text,
        null::text,
        v_outcome_unknown_count;
      return;
    end if;

    return query select
      'deletion_in_progress'::text,
      null::text,
      v_outcome_unknown_count;
    return;
  end if;

  if exists (
    select 1
      from public.instagram_comment_moderation_actions as actions
     where actions.connection_id = any(v_connection_ids)
       and actions.status = 'claimed'
  ) then
    return query select
      'moderation_blocked'::text,
      'claimed'::text,
      v_outcome_unknown_count;
    return;
  end if;

  if p_block_outcome_unknown and v_outcome_unknown_count > 0 then
    return query select
      'moderation_blocked'::text,
      'outcome_unknown'::text,
      v_outcome_unknown_count;
    return;
  end if;

  insert into public.instagram_comment_connection_deletion_gates (
    connection_id,
    owner_id,
    reservation_id,
    block_outcome_unknown,
    outcome_unknown_action_count,
    state,
    lease_expires_at
  )
  select
    connection_id,
    p_owner_id,
    p_reservation_id,
    p_block_outcome_unknown,
    v_outcome_unknown_count,
    'active',
    v_now + interval '5 minutes'
  from unnest(v_connection_ids) as connection_id;

  return query select
    'claimed'::text,
    null::text,
    v_outcome_unknown_count;
end;
$$;

-- Fence each irreversible deletion effect against lease takeover. An exact
-- owner/reservation may renew an expired lease only while it still owns every
-- gate row; a recovery attempt rotates reservation_id under the same locks.
create or replace function public.renew_instagram_comment_connection_deletion(
  p_connection_ids uuid[],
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
  v_connection_ids uuid[];
  v_locked_count integer;
  v_gate_count integer;
  v_updated_count integer;
  v_now timestamptz;
begin
  if p_connection_ids is null
    or cardinality(p_connection_ids) = 0
    or array_position(p_connection_ids, null) is not null
    or p_owner_id is null
    or p_reservation_id is null
    or (p_expected_api_key_fingerprint is null) =
      (p_expected_provider_user_id is null)
    or btrim(coalesce(
      p_expected_api_key_fingerprint,
      p_expected_provider_user_id,
      ''
    )) = '' then
    raise exception 'Invalid Instagram Comments connection deletion renewal'
      using errcode = '22023';
  end if;

  select array_agg(ids.connection_id order by ids.connection_id)
    into v_connection_ids
    from (
      select distinct unnest(p_connection_ids) as connection_id
    ) as ids;

  -- Connection first, gate second: the same global order is used by claim,
  -- takeover, finalization, and moderation's pre-provider heartbeat.
  perform connections.id
    from public.connections as connections
   where connections.id = any(v_connection_ids)
   order by connections.id
   for update;
  get diagnostics v_locked_count = row_count;
  if v_locked_count <> cardinality(v_connection_ids) then
    return false;
  end if;

  if exists (
    select 1
      from public.connections as connections
     where connections.id = any(v_connection_ids)
       and (
         connections.provider <> 'instagram_comments'
         or (
           p_expected_api_key_fingerprint is not null
           and (
             connections.status <> 'active'
             or connections.api_key_id is distinct from
               p_expected_api_key_fingerprint
           )
         )
         or (
           p_expected_provider_user_id is not null
           and connections.credentials ->> 'userId' is distinct from
             p_expected_provider_user_id
         )
       )
  ) then
    return false;
  end if;

  perform gates.connection_id
    from public.instagram_comment_connection_deletion_gates as gates
   where gates.connection_id = any(v_connection_ids)
   order by gates.connection_id
   for update;
  get diagnostics v_gate_count = row_count;
  if v_gate_count <> cardinality(v_connection_ids) then
    return false;
  end if;
  if exists (
    select 1
      from public.instagram_comment_connection_deletion_gates as gates
     where gates.connection_id = any(v_connection_ids)
       and (
         gates.owner_id is distinct from p_owner_id
         or gates.reservation_id is distinct from p_reservation_id
         or gates.state <> 'active'
       )
  ) then
    return false;
  end if;

  v_now := clock_timestamp();
  update public.instagram_comment_connection_deletion_gates as gates
     set lease_expires_at = v_now + interval '5 minutes',
         updated_at = v_now
   where gates.connection_id = any(v_connection_ids)
     and gates.owner_id = p_owner_id
     and gates.reservation_id = p_reservation_id
     and gates.state = 'active';
  get diagnostics v_updated_count = row_count;
  return v_updated_count = cardinality(v_connection_ids);
end;
$$;

create or replace function public.defer_instagram_comment_connection_deletion(
  p_connection_ids uuid[],
  p_owner_id uuid,
  p_reservation_id uuid
)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_connection_ids uuid[];
  v_deferred_count integer;
begin
  if p_connection_ids is null
    or cardinality(p_connection_ids) = 0
    or array_position(p_connection_ids, null) is not null
    or p_owner_id is null
    or p_reservation_id is null then
    raise exception 'Invalid Instagram Comments connection deletion defer'
      using errcode = '22023';
  end if;

  select array_agg(ids.connection_id order by ids.connection_id)
    into v_connection_ids
    from (
      select distinct unnest(p_connection_ids) as connection_id
    ) as ids;

  perform connections.id
    from public.connections as connections
   where connections.id = any(v_connection_ids)
   order by connections.id
   for update;

  update public.instagram_comment_connection_deletion_gates as gates
     set state = 'retryable',
         updated_at = clock_timestamp()
   where gates.connection_id = any(v_connection_ids)
     and gates.owner_id = p_owner_id
     and gates.reservation_id = p_reservation_id
     and gates.state = 'active';
  get diagnostics v_deferred_count = row_count;
  if v_deferred_count <> cardinality(v_connection_ids) then
    raise exception 'Instagram Comments connection deletion gate is not owned'
      using errcode = 'P0001';
  end if;
  return v_deferred_count;
end;
$$;

create or replace function public.finalize_instagram_comment_connection_deletion(
  p_connection_ids uuid[],
  p_owner_id uuid,
  p_reservation_id uuid,
  p_expected_api_key_fingerprint text default null,
  p_expected_provider_user_id text default null
)
returns table (
  deleted_connection_count bigint,
  deleted_engagement_event_count bigint,
  deleted_moderation_action_count bigint
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_connection_ids uuid[];
  v_locked_count integer;
  v_gate_count integer;
  v_deleted_connection_count integer;
  v_deleted_engagement_event_count bigint;
  v_deleted_moderation_action_count bigint;
begin
  if p_connection_ids is null
    or cardinality(p_connection_ids) = 0
    or array_position(p_connection_ids, null) is not null
    or p_owner_id is null
    or p_reservation_id is null
    or (p_expected_api_key_fingerprint is null) =
      (p_expected_provider_user_id is null)
    or btrim(coalesce(
      p_expected_api_key_fingerprint,
      p_expected_provider_user_id,
      ''
    )) = '' then
    raise exception 'Invalid Instagram Comments connection deletion finalization'
      using errcode = '22023';
  end if;

  select array_agg(ids.connection_id order by ids.connection_id)
    into v_connection_ids
    from (
      select distinct unnest(p_connection_ids) as connection_id
    ) as ids;

  perform connections.id
    from public.connections as connections
   where connections.id = any(v_connection_ids)
   order by connections.id
   for update;
  get diagnostics v_locked_count = row_count;
  if v_locked_count <> cardinality(v_connection_ids) then
    raise exception 'Instagram Comments connection not found'
      using errcode = '23503';
  end if;

  if exists (
    select 1
      from public.connections as connections
     where connections.id = any(v_connection_ids)
       and (
         connections.provider <> 'instagram_comments'
         or (
           p_expected_api_key_fingerprint is not null
           and (
             connections.status <> 'active'
             or connections.api_key_id is distinct from
               p_expected_api_key_fingerprint
           )
         )
         or (
           p_expected_provider_user_id is not null
           and connections.credentials ->> 'userId' is distinct from
             p_expected_provider_user_id
         )
       )
  ) then
    raise exception 'Instagram Comments connection deletion target mismatch'
      using errcode = 'P0001';
  end if;

  select count(*) into v_gate_count
    from public.instagram_comment_connection_deletion_gates as gates
   where gates.connection_id = any(v_connection_ids)
     and gates.owner_id = p_owner_id
     and gates.reservation_id = p_reservation_id
     and gates.state = 'active'
     and gates.lease_expires_at > clock_timestamp();
  if v_gate_count <> cardinality(v_connection_ids) then
    raise exception 'Instagram Comments connection deletion gate is not owned'
      using errcode = 'P0001';
  end if;

  if exists (
    select 1
      from public.instagram_comment_moderation_actions as actions
     where actions.connection_id = any(v_connection_ids)
       and actions.status = 'claimed'
  ) then
    raise exception 'Instagram Comments moderation is still in progress'
      using errcode = 'P0001';
  end if;

  select count(*) into v_deleted_engagement_event_count
    from public.engagement_events as events
   where events.connection_id = any(v_connection_ids);
  select count(*) into v_deleted_moderation_action_count
    from public.instagram_comment_moderation_actions as actions
   where actions.connection_id = any(v_connection_ids);

  -- This is the final fence: credentials, attached engagement rows, action
  -- receipts, and the gate disappear in one transaction through FK cascades.
  delete from public.connections as connections
   where connections.id = any(v_connection_ids);
  get diagnostics v_deleted_connection_count = row_count;
  if v_deleted_connection_count <> cardinality(v_connection_ids) then
    raise exception 'Instagram Comments connection finalization was incomplete'
      using errcode = 'P0001';
  end if;

  return query select
    v_deleted_connection_count::bigint,
    v_deleted_engagement_event_count,
    v_deleted_moderation_action_count;
end;
$$;

create or replace function public.release_instagram_comment_connection_deletion(
  p_connection_ids uuid[],
  p_owner_id uuid,
  p_reservation_id uuid
)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_connection_ids uuid[];
  v_released_count integer;
begin
  if p_connection_ids is null
    or cardinality(p_connection_ids) = 0
    or array_position(p_connection_ids, null) is not null
    or p_owner_id is null
    or p_reservation_id is null then
    raise exception 'Invalid Instagram Comments connection deletion release'
      using errcode = '22023';
  end if;

  select array_agg(ids.connection_id order by ids.connection_id)
    into v_connection_ids
    from (
      select distinct unnest(p_connection_ids) as connection_id
    ) as ids;

  -- If rows still exist, serialize gate removal with any waiting moderation
  -- claim. Successful connection deletion already cascades the gates.
  perform connections.id
    from public.connections as connections
   where connections.id = any(v_connection_ids)
   order by connections.id
   for update;

  delete from public.instagram_comment_connection_deletion_gates as gates
   where gates.connection_id = any(v_connection_ids)
     and gates.owner_id = p_owner_id
     and gates.reservation_id = p_reservation_id
     and gates.state = 'active';
  get diagnostics v_released_count = row_count;
  return v_released_count;
end;
$$;

-- A worker can be suspended after caching a provider token. Refresh the claim
-- immediately before Graph under the same connection -> action lock order used
-- by deletion. If deletion won, or the durable scope changed, Graph is skipped.
create or replace function public.renew_instagram_comment_moderation_action(
  p_action_id uuid,
  p_api_key_fingerprint text,
  p_connection_id uuid,
  p_engagement_event_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_updated_count integer;
begin
  if p_action_id is null
    or btrim(coalesce(p_api_key_fingerprint, '')) = ''
    or p_connection_id is null
    or p_engagement_event_id is null then
    raise exception 'Invalid Instagram comment moderation renewal'
      using errcode = '22023';
  end if;

  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then
    return false;
  end if;

  perform actions.id
    from public.instagram_comment_moderation_actions as actions
   where actions.id = p_action_id
   for update;
  if not found then
    return false;
  end if;

  if not exists (
    select 1
      from public.connections as connections
     where connections.id = p_connection_id
       and connections.provider = 'instagram_comments'
       and connections.status = 'active'
       and connections.api_key_id is not distinct from p_api_key_fingerprint
  ) or not exists (
    select 1
      from public.engagement_events as events
     where events.id = p_engagement_event_id
       and events.connection_id = p_connection_id
       and events.api_key_fingerprint = p_api_key_fingerprint
  ) or exists (
    select 1
      from public.instagram_comment_connection_deletion_gates as gates
     where gates.connection_id = p_connection_id
  ) then
    return false;
  end if;

  update public.instagram_comment_moderation_actions as actions
     set updated_at = clock_timestamp()
   where actions.id = p_action_id
     and actions.api_key_fingerprint = p_api_key_fingerprint
     and actions.connection_id = p_connection_id
     and actions.engagement_event_id = p_engagement_event_id
     and actions.status = 'claimed';
  get diagnostics v_updated_count = row_count;
  return v_updated_count = 1;
end;
$$;

-- Replace the action claim with the same contract plus the shared connection
-- row lock and persistent deletion-gate check.
create or replace function public.claim_instagram_comment_moderation_action(
  p_api_key_fingerprint text,
  p_connection_id uuid,
  p_engagement_event_id uuid,
  p_operation text,
  p_target_fingerprint text,
  p_idempotency_key text,
  p_request_fingerprint text,
  p_desired_hidden boolean default null
)
returns table (
  claim_result text,
  id uuid,
  api_key_fingerprint text,
  connection_id uuid,
  engagement_event_id uuid,
  operation text,
  target_fingerprint text,
  idempotency_key text,
  request_fingerprint text,
  desired_hidden boolean,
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
  v_action public.instagram_comment_moderation_actions%rowtype;
begin
  if btrim(coalesce(p_api_key_fingerprint, '')) = ''
    or btrim(coalesce(p_idempotency_key, '')) = ''
    or length(p_idempotency_key) > 200
    or p_operation not in ('reply_create', 'visibility_set', 'reply_delete')
    or p_target_fingerprint !~ '^[a-f0-9]{64}$'
    or p_request_fingerprint !~ '^[a-f0-9]{64}$'
    or (p_operation = 'visibility_set' and p_desired_hidden is null)
    or (p_operation <> 'visibility_set' and p_desired_hidden is not null) then
    raise exception 'Invalid Instagram comment moderation claim'
      using errcode = '22023';
  end if;

  perform connections.id
    from public.connections as connections
   where connections.id = p_connection_id
   for update;
  if not found then
    raise exception 'Instagram Comments connection not found'
      using errcode = '23503';
  end if;
  if exists (
    select 1
      from public.connections as connections
     where connections.id = p_connection_id
       and (
         connections.provider <> 'instagram_comments'
         or connections.status <> 'active'
         or connections.api_key_id is distinct from p_api_key_fingerprint
       )
  ) then
    raise exception 'instagram_comment_connection_unavailable'
      using errcode = 'P0001';
  end if;
  if not exists (
    select 1
      from public.engagement_events as events
     where events.id = p_engagement_event_id
       and events.connection_id = p_connection_id
       and events.api_key_fingerprint = p_api_key_fingerprint
  ) then
    raise exception 'instagram_comment_connection_unavailable'
      using errcode = 'P0001';
  end if;
  if exists (
    select 1
      from public.instagram_comment_connection_deletion_gates as gates
     where gates.connection_id = p_connection_id
  ) then
    raise exception 'instagram_comment_connection_deleting'
      using errcode = 'P0001';
  end if;

  select actions.* into v_action
    from public.instagram_comment_moderation_actions as actions
   where actions.api_key_fingerprint = p_api_key_fingerprint
     and actions.idempotency_key = p_idempotency_key;
  if found then
    return query select
      case when v_action.connection_id = p_connection_id
        and v_action.engagement_event_id = p_engagement_event_id
        and v_action.operation = p_operation
        and v_action.target_fingerprint = p_target_fingerprint
        and v_action.request_fingerprint = p_request_fingerprint
        and v_action.desired_hidden is not distinct from p_desired_hidden
        then 'replay' else 'mismatch' end,
      v_action.*;
    return;
  end if;

  begin
    insert into public.instagram_comment_moderation_actions (
      api_key_fingerprint,
      connection_id,
      engagement_event_id,
      operation,
      target_fingerprint,
      idempotency_key,
      request_fingerprint,
      desired_hidden
    ) values (
      p_api_key_fingerprint,
      p_connection_id,
      p_engagement_event_id,
      p_operation,
      p_target_fingerprint,
      p_idempotency_key,
      p_request_fingerprint,
      p_desired_hidden
    ) returning * into v_action;
    return query select 'claimed', v_action.*;
    return;
  exception when unique_violation then
    select actions.* into v_action
      from public.instagram_comment_moderation_actions as actions
     where actions.api_key_fingerprint = p_api_key_fingerprint
       and actions.idempotency_key = p_idempotency_key;
    if found then
      return query select
        case when v_action.connection_id = p_connection_id
          and v_action.engagement_event_id = p_engagement_event_id
          and v_action.operation = p_operation
          and v_action.target_fingerprint = p_target_fingerprint
          and v_action.request_fingerprint = p_request_fingerprint
          and v_action.desired_hidden is not distinct from p_desired_hidden
          then 'replay' else 'mismatch' end,
        v_action.*;
      return;
    end if;

    select actions.* into v_action
      from public.instagram_comment_moderation_actions as actions
     where actions.api_key_fingerprint = p_api_key_fingerprint
       and actions.connection_id = p_connection_id
       and actions.operation = p_operation
       and actions.target_fingerprint = p_target_fingerprint
       and (
         (p_operation in ('reply_create', 'reply_delete')
           and actions.status in ('claimed', 'confirmed', 'outcome_unknown'))
         or (p_operation = 'visibility_set'
           and actions.status in ('claimed', 'outcome_unknown'))
       )
     order by actions.created_at
     limit 1;
    if not found then
      raise;
    end if;
    return query select 'target_conflict', v_action.*;
    return;
  end;
end;
$$;

revoke all on function public.claim_instagram_comment_connection_deletion(
  uuid[], uuid, uuid, boolean, text, text
) from public, anon, authenticated;
revoke all on function public.block_instagram_comment_connection_update_during_deletion()
  from public, anon, authenticated;
revoke all on function public.defer_instagram_comment_connection_deletion(
  uuid[], uuid, uuid
) from public, anon, authenticated;
revoke all on function public.renew_instagram_comment_connection_deletion(
  uuid[], uuid, uuid, text, text
) from public, anon, authenticated;
revoke all on function public.finalize_instagram_comment_connection_deletion(
  uuid[], uuid, uuid, text, text
) from public, anon, authenticated;
revoke all on function public.release_instagram_comment_connection_deletion(
  uuid[], uuid, uuid
) from public, anon, authenticated;
revoke all on function public.renew_instagram_comment_moderation_action(
  uuid, text, uuid, uuid
) from public, anon, authenticated;
revoke all on function public.claim_instagram_comment_moderation_action(
  text, uuid, uuid, text, text, text, text, boolean
) from public, anon, authenticated;

grant execute on function public.claim_instagram_comment_connection_deletion(
  uuid[], uuid, uuid, boolean, text, text
) to service_role;
grant execute on function public.block_instagram_comment_connection_update_during_deletion()
  to service_role;
grant execute on function public.defer_instagram_comment_connection_deletion(
  uuid[], uuid, uuid
) to service_role;
grant execute on function public.renew_instagram_comment_connection_deletion(
  uuid[], uuid, uuid, text, text
) to service_role;
grant execute on function public.finalize_instagram_comment_connection_deletion(
  uuid[], uuid, uuid, text, text
) to service_role;
grant execute on function public.release_instagram_comment_connection_deletion(
  uuid[], uuid, uuid
) to service_role;
grant execute on function public.renew_instagram_comment_moderation_action(
  uuid, text, uuid, uuid
) to service_role;
grant execute on function public.claim_instagram_comment_moderation_action(
  text, uuid, uuid, text, text, text, text, boolean
) to service_role;
