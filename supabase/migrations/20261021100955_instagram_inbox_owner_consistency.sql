-- An inbox belongs to the connection's current owner, even if a webhook
-- resolved the previous owner before a reviewed recovery committed.
create or replace function public.guard_instagram_inbox_event_owner()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare v_owner text; v_provider text; v_status text;
begin
  if new.provider not in ('instagram_comments','instagram_messages') then return new; end if;
  if tg_op='UPDATE' and (new.connection_id is distinct from old.connection_id or new.provider is distinct from old.provider) then
    raise exception 'instagram_inbox_provenance_immutable' using errcode='23514';
  end if;
  select c.api_key_id,c.provider,c.status into v_owner,v_provider,v_status
    from public.connections c where c.id=new.connection_id for share;
  if not found or v_provider is distinct from new.provider or v_status is distinct from 'active' or nullif(v_owner,'') is null then
    raise exception 'instagram_inbox_connection_unavailable' using errcode='23514';
  end if;
  new.api_key_fingerprint := v_owner;
  return new;
end $$;
revoke all on function public.guard_instagram_inbox_event_owner() from public,anon,authenticated;
create trigger guard_instagram_inbox_event_owner
  before insert or update of connection_id,api_key_fingerprint,provider on public.engagement_events
  for each row execute function public.guard_instagram_inbox_event_owner();

-- Rehoming an existing terminal receipt is not a new provider action.
create or replace function public.set_instagram_comment_moderation_updated_at()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if new.api_key_fingerprint is distinct from old.api_key_fingerprint
    and (to_jsonb(new)-'api_key_fingerprint')=(to_jsonb(old)-'api_key_fingerprint') then return new; end if;
  new.updated_at := greatest(clock_timestamp(),old.updated_at+interval '1 millisecond');
  return new;
end $$;
revoke all on function public.set_instagram_comment_moderation_updated_at() from public,anon,authenticated;

-- Operator-only recovery archive. No REST exposure, service-role grant, or
-- customer policy. Retain only original ownership fields and a whole-snapshot
-- digest; never duplicate tokens, inbox text or provider payloads in the archive.
create schema if not exists socialfanout_ops;
revoke all on schema socialfanout_ops from public,anon,authenticated,service_role;
create table socialfanout_ops.instagram_inbox_recoveries (
  operation_id uuid primary key,
  created_at timestamptz not null default now(),
  source_key_id text not null,
  target_key_id text not null,
  ownership_before jsonb not null,
  before_digest text not null,
  counts jsonb not null
);
alter table socialfanout_ops.instagram_inbox_recoveries enable row level security;
revoke all on socialfanout_ops.instagram_inbox_recoveries from public,anon,authenticated,service_role;

-- This is deliberately NOT an API/customer transfer endpoint. A database
-- operator must verify explicit history-routing authority and provide an exact
-- server-side preflight digest. The ordinary connection move stays blocked.
create function socialfanout_ops.recover_instagram_inbox(
  p_operation_id uuid, p_source_key_id text, p_source_user_id uuid,
  p_target_key_id text, p_target_user_id uuid,
  p_connection_ids uuid[], p_expected_digest text
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare v_source text; v_target text; v_before jsonb; v_after jsonb;
  v_digest text; v_counts jsonb; v_expected jsonb; v_ownership jsonb;
begin
  if p_operation_id is null or p_source_key_id is not distinct from p_target_key_id
    or p_source_user_id is null or p_target_user_id is null
    or cardinality(p_connection_ids) is distinct from 2
    or (select count(distinct x) from unnest(p_connection_ids) x) <> 2
    or p_expected_digest is null or p_expected_digest !~ '^[a-f0-9]{64}$' then
    raise exception 'instagram_recovery_invalid_manifest';
  end if;
  -- Reject rather than wait through an unknown live operation. Exclusive table
  -- locks also fence older API claim paths that don't lock their connection.
  perform set_config('lock_timeout','3s',true);
  lock table public.api_keys,public.connections,
    public.instagram_comment_connection_deletion_gates,public.instagram_messages_connection_fences,
    public.instagram_comment_moderation_actions,public.instagram_messages_send_actions,
    public.instagram_messages_subscription_attempts,public.engagement_events,
    public.outbound_webhooks in exclusive mode;
  select key_fingerprint into v_source from public.api_keys
    where id=p_source_key_id and user_id=p_source_user_id and revoked_at is null;
  select key_fingerprint into v_target from public.api_keys
    where id=p_target_key_id and user_id=p_target_user_id and revoked_at is null;
  if v_source is null or v_target is null or v_source=v_target then raise exception 'instagram_recovery_owner_mismatch'; end if;
  if (select count(*) from public.connections where id=any(p_connection_ids)
    and api_key_id=v_source and status='active' and provider in ('instagram_comments','instagram_messages')) <> 2
    or (select count(distinct provider) from public.connections where id=any(p_connection_ids)) <> 2
    or (select count(distinct regexp_replace(lower(handle),' ·.*$','')) from public.connections where id=any(p_connection_ids)) <> 1 then
    raise exception 'instagram_recovery_connection_mismatch';
  end if;
  if exists(select 1 from public.connections where api_key_id=v_target and provider in ('instagram_comments','instagram_messages')) then
    raise exception 'instagram_recovery_target_conflict';
  end if;
  -- Stale application versions may emit using the resolver's cached owner.
  -- Require no delivery subscriptions until the corrected emitter is live.
  if exists(select 1 from public.outbound_webhooks where api_key_id in (v_source,v_target) and active) then
    raise exception 'instagram_recovery_webhook_review_required';
  end if;
  v_before := jsonb_build_object(
    'connections', (select coalesce(jsonb_agg(to_jsonb(c) order by c.id),'[]') from public.connections c where c.id=any(p_connection_ids)),
    'events', (select coalesce(jsonb_agg(to_jsonb(e) order by e.id),'[]') from public.engagement_events e where e.connection_id=any(p_connection_ids)),
    'comments', (select coalesce(jsonb_agg(to_jsonb(a) order by a.id),'[]') from public.instagram_comment_moderation_actions a where a.connection_id=any(p_connection_ids)),
    'messages', (select coalesce(jsonb_agg(to_jsonb(a) order by a.id),'[]') from public.instagram_messages_send_actions a where a.connection_id=any(p_connection_ids)),
    'subscriptions', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id,a.state_fingerprint),'[]') from public.instagram_messages_subscription_attempts a where a.connection_id=any(p_connection_ids)),
    'comment_gates', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id),'[]') from public.instagram_comment_connection_deletion_gates a where a.connection_id=any(p_connection_ids)),
    'message_fences', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id,a.operation),'[]') from public.instagram_messages_connection_fences a where a.connection_id=any(p_connection_ids))
  );
  v_digest := encode(extensions.digest(v_before::text,'sha256'),'hex');
  if v_digest <> p_expected_digest then raise exception 'instagram_recovery_snapshot_changed'; end if;
  if jsonb_array_length(v_before->'comment_gates') <> 0 or jsonb_array_length(v_before->'message_fences') <> 0
    or exists(select 1 from public.engagement_events where connection_id=any(p_connection_ids) and status='replying')
    or exists(select 1 from public.instagram_comment_moderation_actions where connection_id=any(p_connection_ids) and status in ('claimed','outcome_unknown'))
    or exists(select 1 from public.instagram_messages_send_actions where connection_id=any(p_connection_ids) and status in ('claimed','outcome_unknown'))
    or exists(select 1 from public.instagram_messages_subscription_attempts where connection_id=any(p_connection_ids) and status in ('claimed','outcome_unknown')) then
    raise exception 'instagram_recovery_operation_unresolved';
  end if;
  if exists(select 1 from public.engagement_events where connection_id=any(p_connection_ids) and api_key_fingerprint is distinct from v_source)
    or exists(select 1 from public.instagram_comment_moderation_actions where connection_id=any(p_connection_ids) and api_key_fingerprint is distinct from v_source)
    or exists(select 1 from public.instagram_messages_send_actions where connection_id=any(p_connection_ids) and api_key_fingerprint is distinct from v_source) then
    raise exception 'instagram_recovery_history_scope_mismatch';
  end if;
  v_counts := jsonb_build_object('connections',jsonb_array_length(v_before->'connections'),'events',jsonb_array_length(v_before->'events'),
    'commentActions',jsonb_array_length(v_before->'comments'),'messageActions',jsonb_array_length(v_before->'messages'),
    'subscriptionAttempts',jsonb_array_length(v_before->'subscriptions'));
  select jsonb_object_agg(key,case when key='connections' then
    (select jsonb_agg(jsonb_build_object('id',r->'id','api_key_id',r->'api_key_id','updated_at',r->'updated_at') order by r->>'id') from jsonb_array_elements(value) r)
    else (select coalesce(jsonb_agg(jsonb_build_object('id',r->'id','api_key_fingerprint',r->'api_key_fingerprint') order by r->>'id'),'[]') from jsonb_array_elements(value) r)
    end) into v_ownership from jsonb_each(v_before) where key in ('connections','events','comments','messages');
  insert into socialfanout_ops.instagram_inbox_recoveries(operation_id,source_key_id,target_key_id,ownership_before,before_digest,counts)
    values(p_operation_id,p_source_key_id,p_target_key_id,v_ownership,v_digest,v_counts);
  update public.connections set api_key_id=v_target where id=any(p_connection_ids);
  update public.engagement_events set api_key_fingerprint=v_target where connection_id=any(p_connection_ids);
  update public.instagram_comment_moderation_actions set api_key_fingerprint=v_target where connection_id=any(p_connection_ids);
  update public.instagram_messages_send_actions set api_key_fingerprint=v_target where connection_id=any(p_connection_ids);
  v_after := jsonb_build_object(
    'connections', (select coalesce(jsonb_agg(to_jsonb(c) order by c.id),'[]') from public.connections c where c.id=any(p_connection_ids)),
    'events', (select coalesce(jsonb_agg(to_jsonb(e) order by e.id),'[]') from public.engagement_events e where e.connection_id=any(p_connection_ids)),
    'comments', (select coalesce(jsonb_agg(to_jsonb(a) order by a.id),'[]') from public.instagram_comment_moderation_actions a where a.connection_id=any(p_connection_ids)),
    'messages', (select coalesce(jsonb_agg(to_jsonb(a) order by a.id),'[]') from public.instagram_messages_send_actions a where a.connection_id=any(p_connection_ids)),
    'subscriptions', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id,a.state_fingerprint),'[]') from public.instagram_messages_subscription_attempts a where a.connection_id=any(p_connection_ids)),
    'comment_gates', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id),'[]') from public.instagram_comment_connection_deletion_gates a where a.connection_id=any(p_connection_ids)),
    'message_fences', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id,a.operation),'[]') from public.instagram_messages_connection_fences a where a.connection_id=any(p_connection_ids))
  );
  -- Compare every field, including opaque credentials, content, reply windows,
  -- receipt/idempotency fingerprints and timestamps, except intended owner and
  -- the connection revision advanced by the existing database trigger.
  select jsonb_object_agg(key,case when key='connections' then
    (select jsonb_agg((r - 'api_key_id' - 'updated_at') || jsonb_build_object('api_key_id',v_target) order by r->>'id') from jsonb_array_elements(value) r)
    when key in ('events','comments','messages') then
    (select coalesce(jsonb_agg(r || jsonb_build_object('api_key_fingerprint',v_target) order by r->>'id'),'[]') from jsonb_array_elements(value) r)
    else value end) into v_expected from jsonb_each(v_before);
  v_after := jsonb_set(v_after,'{connections}',(select jsonb_agg(r-'updated_at' order by r->>'id') from jsonb_array_elements(v_after->'connections') r));
  if v_after is distinct from v_expected then raise exception 'instagram_recovery_preservation_failed'; end if;
  return jsonb_build_object('ok',true,'counts',v_counts,'archiveCreated',true,'contentAndCredentialsPreserved',true);
exception when unique_violation then
  raise exception 'instagram_recovery_conflict' using errcode='P0001';
end $$;
revoke all on function socialfanout_ops.recover_instagram_inbox(uuid,text,uuid,text,uuid,uuid[],text) from public,anon,authenticated,service_role;
