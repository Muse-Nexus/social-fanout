-- Durable, tenant-bound claims for native Instagram Comments moderation.
-- Raw provider target ids are not duplicated here: target_fingerprint is a
-- SHA-256 receipt, while the owned engagement row remains the only source of
-- the provider id used for an upstream write.

create table if not exists public.instagram_comment_moderation_actions (
  id uuid primary key default gen_random_uuid(),
  api_key_fingerprint text not null,
  connection_id uuid not null references public.connections(id) on delete cascade,
  engagement_event_id uuid not null references public.engagement_events(id) on delete cascade,
  operation text not null check (
    operation in ('reply_create', 'visibility_set', 'reply_delete')
  ),
  target_fingerprint text not null check (
    target_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  idempotency_key text not null check (
    length(btrim(idempotency_key)) between 1 and 200
  ),
  request_fingerprint text not null check (
    request_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  desired_hidden boolean,
  status text not null default 'claimed' check (
    status in ('claimed', 'confirmed', 'rejected', 'outcome_unknown')
  ),
  provider_receipt_fingerprint text check (
    provider_receipt_fingerprint is null
    or provider_receipt_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  provider_http_status integer,
  error_code text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  unique (api_key_fingerprint, idempotency_key),
  check (
    (operation = 'visibility_set' and desired_hidden is not null)
    or (operation <> 'visibility_set' and desired_hidden is null)
  )
);

alter table public.instagram_comment_moderation_actions enable row level security;
revoke all on table public.instagram_comment_moderation_actions
  from public, anon, authenticated;
grant select, insert, update, delete
  on table public.instagram_comment_moderation_actions to service_role;

-- Create/delete are non-idempotent and stay blocked after confirmation or an
-- ambiguous outcome. A definitive rejection releases the target for a new key.
create unique index if not exists instagram_comment_moderation_non_idempotent_target_idx
  on public.instagram_comment_moderation_actions (
    api_key_fingerprint,
    connection_id,
    operation,
    target_fingerprint
  )
  where operation in ('reply_create', 'reply_delete')
    and status in ('claimed', 'confirmed', 'outcome_unknown');

-- Visibility is an absolute setter. A confirmed hide may later be followed by
-- a separately keyed unhide, but an ambiguous setter remains locked.
create unique index if not exists instagram_comment_moderation_visibility_target_idx
  on public.instagram_comment_moderation_actions (
    api_key_fingerprint,
    connection_id,
    operation,
    target_fingerprint
  )
  where operation = 'visibility_set'
    and status in ('claimed', 'outcome_unknown');

create or replace function public.set_instagram_comment_moderation_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  new.updated_at := greatest(
    clock_timestamp(),
    old.updated_at + interval '1 millisecond'
  );
  return new;
end;
$$;

drop trigger if exists instagram_comment_moderation_updated_at
  on public.instagram_comment_moderation_actions;
create trigger instagram_comment_moderation_updated_at
before update on public.instagram_comment_moderation_actions
for each row execute function public.set_instagram_comment_moderation_updated_at();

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

revoke all on function public.set_instagram_comment_moderation_updated_at()
  from public, anon, authenticated;
revoke all on function public.claim_instagram_comment_moderation_action(
  text, uuid, uuid, text, text, text, text, boolean
) from public, anon, authenticated;
grant execute on function public.set_instagram_comment_moderation_updated_at()
  to service_role;
grant execute on function public.claim_instagram_comment_moderation_action(
  text, uuid, uuid, text, text, text, text, boolean
) to service_role;

alter table public.engagement_events
  add column if not exists reply_text text,
  add column if not exists reply_provider_id_fingerprint text check (
    reply_provider_id_fingerprint is null
    or reply_provider_id_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  add column if not exists provider_hidden boolean,
  add column if not exists visibility_updated_at timestamptz,
  add column if not exists reply_deleted_at timestamptz;
