-- Durable, one-key OAuth consent for the hosted Social Fanout MCP resource.
-- This migration creates the custom access-token hook function but does not
-- enable it. Hook enablement remains an explicit Supabase owner action after
-- the OAuth server and real client ids have been verified in staging.
begin;

create table public.mcp_oauth_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  oauth_client_id text not null,
  api_key_id text not null references public.api_keys(id) on delete restrict,
  source text not null check (source in ('claude', 'openai', 'other')),
  approval_attempt_id uuid not null default gen_random_uuid(),
  previous_grant_id uuid references public.mcp_oauth_grants(id),
  approved_at timestamptz not null default clock_timestamp(),
  revoked_at timestamptz,
  check (length(oauth_client_id) between 1 and 512),
  check (oauth_client_id = btrim(oauth_client_id)),
  check (oauth_client_id !~ '[[:cntrl:]]'),
  check (isfinite(approved_at)),
  check (revoked_at is null or (isfinite(revoked_at) and revoked_at >= approved_at))
);

create unique index mcp_oauth_grants_one_active_client_idx
  on public.mcp_oauth_grants(user_id, oauth_client_id)
  where revoked_at is null;
create index mcp_oauth_grants_user_history_idx
  on public.mcp_oauth_grants(user_id, approved_at desc);
create index mcp_oauth_grants_api_key_idx
  on public.mcp_oauth_grants(api_key_id);

alter table public.mcp_oauth_grants enable row level security;
revoke all on public.mcp_oauth_grants
  from public, anon, authenticated, service_role;

comment on table public.mcp_oauth_grants is
  'Service-only history of explicit OAuth client consent bound to one owned Social Fanout API key. Revocation is soft so install and attribution history remains durable.';

create function public.revoke_mcp_oauth_grants_for_api_key()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if old.revoked_at is null and new.revoked_at is not null then
    update public.mcp_oauth_grants
      set revoked_at = clock_timestamp()
      where api_key_id = new.id and revoked_at is null;
  end if;
  return new;
end;
$$;

create trigger api_keys_revoke_mcp_oauth_grants
after update of revoked_at on public.api_keys
for each row execute function public.revoke_mcp_oauth_grants_for_api_key();

revoke all on function public.revoke_mcp_oauth_grants_for_api_key()
  from public, anon, authenticated, service_role;

create function public.upsert_mcp_oauth_grant(
  p_user_id uuid,
  p_oauth_client_id text,
  p_api_key_id text,
  p_source text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz;
  v_key public.api_keys%rowtype;
  v_existing public.mcp_oauth_grants%rowtype;
  v_created public.mcp_oauth_grants%rowtype;
begin
  if p_user_id is null
    or p_oauth_client_id is null
    or length(p_oauth_client_id) not between 1 and 512
    or p_oauth_client_id is distinct from btrim(p_oauth_client_id)
    or p_oauth_client_id ~ '[[:cntrl:]]'
    or p_api_key_id is null
    or p_api_key_id !~ '^[a-zA-Z0-9_-]{1,128}$'
    or p_source is null
    or p_source not in ('claude', 'openai', 'other') then
    raise exception 'Invalid MCP OAuth grant';
  end if;

  -- Serialize re-consent for this exact user/client pair before inspecting the
  -- partial unique index. Concurrent approvals cannot leave two active rows.
  perform pg_advisory_xact_lock(
    hashtextextended(
      'socialfanout-mcp-oauth:' || p_user_id::text || ':' || p_oauth_client_id,
      0
    )
  );

  select keys.* into v_key
    from public.api_keys as keys
    where keys.id = p_api_key_id and keys.user_id = p_user_id
    for share;
  if not found or v_key.revoked_at is not null then
    raise exception 'MCP OAuth API key is missing, revoked, or owned by another user';
  end if;
  v_now := clock_timestamp();

  select grants.* into v_existing
    from public.mcp_oauth_grants as grants
    where grants.user_id = p_user_id
      and grants.oauth_client_id = p_oauth_client_id
      and grants.revoked_at is null
    for update;

  if found then
    if v_existing.api_key_id = p_api_key_id
      and v_existing.source = p_source then
      -- Preserve the binding identity, but fence compensation from every older
      -- approval attempt, including another attempt for this same key.
      update public.mcp_oauth_grants
        set approval_attempt_id = gen_random_uuid(), previous_grant_id = id
        where id = v_existing.id
        returning * into v_created;
      return to_jsonb(v_created);
    end if;

    update public.mcp_oauth_grants
      set revoked_at = v_now
      where id = v_existing.id;
  end if;

  insert into public.mcp_oauth_grants(
    user_id,
    oauth_client_id,
    api_key_id,
    source,
    previous_grant_id,
    approved_at
  ) values (
    p_user_id,
    p_oauth_client_id,
    p_api_key_id,
    p_source,
    v_existing.id,
    v_now
  ) returning * into v_created;

  return to_jsonb(v_created);
end;
$$;

-- An upstream failure may compensate only its still-current approval revision.
-- The prior binding is captured inside upsert's lock, never from a stale route
-- snapshot. A newer consent or Disconnect must always win over compensation.
create function public.rollback_failed_mcp_oauth_approval(
  p_user_id uuid,
  p_oauth_client_id text,
  p_attempted_grant_id uuid,
  p_approval_attempt_id uuid
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_current public.mcp_oauth_grants%rowtype;
  v_previous public.mcp_oauth_grants%rowtype;
  v_restore boolean := false;
  v_now timestamptz;
begin
  if p_user_id is null or p_oauth_client_id is null
    or p_attempted_grant_id is null or p_approval_attempt_id is null then
    raise exception 'Invalid MCP OAuth approval rollback';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'socialfanout-mcp-oauth:' || p_user_id::text || ':' || p_oauth_client_id, 0
  ));
  select grants.* into v_current
    from public.mcp_oauth_grants as grants
    where grants.user_id = p_user_id
      and grants.oauth_client_id = p_oauth_client_id
      and grants.revoked_at is null
      and grants.id = p_attempted_grant_id
      and grants.approval_attempt_id = p_approval_attempt_id;
  if not found or v_current.previous_grant_id = v_current.id then return; end if;

  select grants.* into v_previous
    from public.mcp_oauth_grants as grants
    where grants.id = v_current.previous_grant_id
      and grants.user_id = p_user_id
      and grants.oauth_client_id = p_oauth_client_id;
  if found then
    -- Match upsert's key-before-grant lock order, including the key revocation
    -- trigger. Never resurrect a binding whose key is no longer usable.
    perform 1 from public.api_keys as keys
      where keys.id = v_previous.api_key_id and keys.user_id = p_user_id
        and keys.revoked_at is null
      for share;
    v_restore := found;
  end if;

  v_now := clock_timestamp();
  update public.mcp_oauth_grants
    set revoked_at = v_now
    where id = p_attempted_grant_id
      and approval_attempt_id = p_approval_attempt_id
      and revoked_at is null;
  if not found then return; end if;
  if v_restore then
    insert into public.mcp_oauth_grants(
      user_id, oauth_client_id, api_key_id, source, approved_at
    ) values (
      p_user_id, p_oauth_client_id, v_previous.api_key_id, v_previous.source, v_now
    );
  end if;
end;
$$;

create function public.get_active_mcp_oauth_grant(
  p_user_id uuid,
  p_oauth_client_id text
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select to_jsonb(grants)
  from public.mcp_oauth_grants as grants
  join public.api_keys as keys
    on keys.id = grants.api_key_id
   and keys.user_id = grants.user_id
   and keys.revoked_at is null
  where grants.user_id = p_user_id
    and grants.oauth_client_id = p_oauth_client_id
    and grants.revoked_at is null
  limit 1;
$$;

create function public.revoke_mcp_oauth_grant(
  p_user_id uuid,
  p_oauth_client_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.mcp_oauth_grants%rowtype;
  v_revoked public.mcp_oauth_grants%rowtype;
begin
  if p_user_id is null or p_oauth_client_id is null then
    return null;
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(
      'socialfanout-mcp-oauth:' || p_user_id::text || ':' || p_oauth_client_id,
      0
    )
  );
  select grants.* into v_existing
    from public.mcp_oauth_grants as grants
    where grants.user_id = p_user_id
      and grants.oauth_client_id = p_oauth_client_id
      and grants.revoked_at is null
    for update;
  if not found then return null; end if;

  update public.mcp_oauth_grants
    set revoked_at = clock_timestamp()
    where id = v_existing.id
    returning * into v_revoked;
  return to_jsonb(v_revoked);
end;
$$;

create function public.list_mcp_oauth_grants(p_user_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    jsonb_agg(to_jsonb(grants) order by grants.approved_at desc, grants.id desc),
    '[]'::jsonb
  )
  from public.mcp_oauth_grants as grants
  where grants.user_id = p_user_id;
$$;

create function public.mcp_oauth_grants_ready()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select not exists (
    select 1
    from public.mcp_oauth_grants as grants
    left join public.api_keys as keys
      on keys.id = grants.api_key_id
     and keys.user_id = grants.user_id
    where grants.revoked_at is null
      and (keys.id is null or keys.revoked_at is not null)
  );
$$;

revoke all on function
  public.upsert_mcp_oauth_grant(uuid, text, text, text),
  public.rollback_failed_mcp_oauth_approval(uuid, text, uuid, uuid),
  public.get_active_mcp_oauth_grant(uuid, text),
  public.revoke_mcp_oauth_grant(uuid, text),
  public.list_mcp_oauth_grants(uuid),
  public.mcp_oauth_grants_ready()
from public, anon, authenticated, service_role;
grant execute on function
  public.upsert_mcp_oauth_grant(uuid, text, text, text),
  public.rollback_failed_mcp_oauth_approval(uuid, text, uuid, uuid),
  public.get_active_mcp_oauth_grant(uuid, text),
  public.revoke_mcp_oauth_grant(uuid, text),
  public.list_mcp_oauth_grants(uuid),
  public.mcp_oauth_grants_ready()
to service_role;

-- Exactly one hosted publish may leave the service for a signed preflight
-- receipt. A claim never expires into an automatic retry: after an ambiguous
-- provider outcome, operator reconciliation is safer than a duplicate post.
-- retain_until is the earliest owner-approved pruning time, not a lease.
create table public.mcp_publish_claims (
  receipt_key text primary key
    check (receipt_key ~ '^mcp-confirm:[0-9a-f]{64}$'),
  user_id uuid not null,
  oauth_client_id text not null,
  api_key_id text not null references public.api_keys(id) on delete restrict,
  status text not null default 'in_progress'
    check (status in ('in_progress', 'completed')),
  result jsonb,
  claimed_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  retain_until timestamptz not null
    default (clock_timestamp() + interval '24 hours'),
  check (length(oauth_client_id) between 1 and 512),
  check (oauth_client_id = btrim(oauth_client_id)),
  check (oauth_client_id !~ '[[:cntrl:]]'),
  check (api_key_id ~ '^[a-zA-Z0-9_-]{1,128}$'),
  check (isfinite(claimed_at)),
  check (retain_until >= claimed_at + interval '24 hours'),
  check (
    (status = 'in_progress' and result is null and completed_at is null)
    or
    (
      status = 'completed'
      and jsonb_typeof(result) = 'object'
      and jsonb_typeof(result->'content') = 'array'
      and completed_at is not null
      and isfinite(completed_at)
      and completed_at >= claimed_at
      and retain_until >= completed_at + interval '24 hours'
    )
  ),
  check (result is null or octet_length(result::text) <= 262144)
);

create index mcp_publish_claims_retain_until_idx
  on public.mcp_publish_claims(retain_until);
create index mcp_publish_claims_principal_idx
  on public.mcp_publish_claims(user_id, oauth_client_id, claimed_at desc);

alter table public.mcp_publish_claims enable row level security;
revoke all on public.mcp_publish_claims
  from public, anon, authenticated, service_role;

comment on table public.mcp_publish_claims is
  'Service-only, fail-closed claims for hosted MCP publishes. Receipt bindings and first terminal tool results are retained for at least 24 hours; in-progress rows are never automatically reclaimed.';

create function public.claim_mcp_publish(
  p_receipt_key text,
  p_user_id uuid,
  p_oauth_client_id text,
  p_api_key_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_existing public.mcp_publish_claims%rowtype;
begin
  if p_receipt_key is null
    or p_receipt_key !~ '^mcp-confirm:[0-9a-f]{64}$'
    or p_user_id is null
    or p_oauth_client_id is null
    or length(p_oauth_client_id) not between 1 and 512
    or p_oauth_client_id is distinct from btrim(p_oauth_client_id)
    or p_oauth_client_id ~ '[[:cntrl:]]'
    or p_api_key_id is null
    or p_api_key_id !~ '^[a-zA-Z0-9_-]{1,128}$' then
    raise exception 'Invalid MCP publish claim';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('socialfanout-mcp-publish:' || p_receipt_key, 0)
  );

  select claims.* into v_existing
  from public.mcp_publish_claims as claims
  where claims.receipt_key = p_receipt_key
  for update;

  if found then
    if v_existing.user_id is distinct from p_user_id
      or v_existing.oauth_client_id is distinct from p_oauth_client_id
      or v_existing.api_key_id is distinct from p_api_key_id then
      raise exception 'MCP publish receipt binding mismatch';
    end if;
    if v_existing.status = 'completed' then
      return jsonb_build_object(
        'status', 'completed',
        'result', v_existing.result
      );
    end if;
    return jsonb_build_object('status', 'in_progress');
  end if;

  -- Defense in depth: the exact user/client/key binding must still be active at
  -- the instant the irreversible operation is claimed.
  perform 1
  from public.mcp_oauth_grants as grants
  join public.api_keys as keys
    on keys.id = grants.api_key_id
   and keys.user_id = grants.user_id
   and keys.revoked_at is null
  where grants.user_id = p_user_id
    and grants.oauth_client_id = p_oauth_client_id
    and grants.api_key_id = p_api_key_id
    and grants.revoked_at is null;
  if not found then
    raise exception 'Active MCP publish grant is unavailable';
  end if;

  insert into public.mcp_publish_claims(
    receipt_key,
    user_id,
    oauth_client_id,
    api_key_id,
    claimed_at,
    retain_until
  ) values (
    p_receipt_key,
    p_user_id,
    p_oauth_client_id,
    p_api_key_id,
    v_now,
    v_now + interval '24 hours'
  );
  return jsonb_build_object('status', 'acquired');
end;
$$;

create function public.complete_mcp_publish(
  p_receipt_key text,
  p_user_id uuid,
  p_oauth_client_id text,
  p_api_key_id text,
  p_result jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_existing public.mcp_publish_claims%rowtype;
begin
  if p_receipt_key is null
    or p_receipt_key !~ '^mcp-confirm:[0-9a-f]{64}$'
    or p_user_id is null
    or p_oauth_client_id is null
    or length(p_oauth_client_id) not between 1 and 512
    or p_oauth_client_id is distinct from btrim(p_oauth_client_id)
    or p_oauth_client_id ~ '[[:cntrl:]]'
    or p_api_key_id is null
    or p_api_key_id !~ '^[a-zA-Z0-9_-]{1,128}$'
    or jsonb_typeof(p_result) is distinct from 'object'
    or jsonb_typeof(p_result->'content') is distinct from 'array'
    or (
      p_result ? 'isError'
      and jsonb_typeof(p_result->'isError') is distinct from 'boolean'
    )
    or octet_length(p_result::text) > 262144 then
    raise exception 'Invalid MCP publish completion';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(p_result->'content') as content_item
    where jsonb_typeof(content_item) is distinct from 'object'
      or jsonb_typeof(content_item->'type') is distinct from 'string'
  ) then
    raise exception 'Invalid MCP publish completion';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('socialfanout-mcp-publish:' || p_receipt_key, 0)
  );
  select claims.* into v_existing
  from public.mcp_publish_claims as claims
  where claims.receipt_key = p_receipt_key
  for update;

  if not found then
    raise exception 'MCP publish receipt was not claimed';
  end if;
  if v_existing.user_id is distinct from p_user_id
    or v_existing.oauth_client_id is distinct from p_oauth_client_id
    or v_existing.api_key_id is distinct from p_api_key_id then
    raise exception 'MCP publish receipt binding mismatch';
  end if;
  if v_existing.status = 'completed' then
    return jsonb_build_object(
      'status', 'completed',
      'result', v_existing.result
    );
  end if;

  update public.mcp_publish_claims
  set status = 'completed',
      result = p_result,
      completed_at = v_now,
      retain_until = v_now + interval '24 hours'
  where receipt_key = p_receipt_key
  returning * into v_existing;

  return jsonb_build_object(
    'status', 'completed',
    'result', v_existing.result
  );
end;
$$;

create function public.mcp_publish_claims_ready()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select not exists (
    select 1
    from public.mcp_publish_claims as claims
    left join public.api_keys as keys on keys.id = claims.api_key_id
    where keys.id is null
      or claims.retain_until < claims.claimed_at + interval '24 hours'
      or (
        claims.status = 'completed'
        and claims.retain_until < claims.completed_at + interval '24 hours'
      )
  );
$$;

revoke all on function
  public.claim_mcp_publish(text, uuid, text, text),
  public.complete_mcp_publish(text, uuid, text, text, jsonb),
  public.mcp_publish_claims_ready()
from public, anon, authenticated, service_role;
grant execute on function
  public.claim_mcp_publish(text, uuid, text, text),
  public.complete_mcp_publish(text, uuid, text, text, jsonb),
  public.mcp_publish_claims_ready()
to service_role;

-- Candidate Supabase Custom Access Token Hook. It is deliberately not enabled
-- by this migration. Once the owner enables it in Authentication > Hooks, it
-- changes claims only when the token's exact user/client pair has an active
-- grant whose fixed API key is still owned and unrevoked.
create function public.socialfanout_mcp_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id_text text := event->>'user_id';
  v_claims jsonb := event->'claims';
  -- Supabase's formal Custom Access Token Hook schema places client_id in
  -- claims; its OAuth token-security example currently shows it at the event
  -- root. Prefer the schema and accept the documented compatibility shape.
  v_client_id text := coalesce(
    event->'claims'->>'client_id',
    event->>'client_id'
  );
  v_source text;
begin
  if jsonb_typeof(event) is distinct from 'object'
    or jsonb_typeof(v_claims) is distinct from 'object'
    or v_user_id_text is null
    or v_user_id_text !~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    or v_client_id is null then
    return event;
  end if;

  select grants.source into v_source
  from public.mcp_oauth_grants as grants
  join public.api_keys as keys
    on keys.id = grants.api_key_id
   and keys.user_id = grants.user_id
   and keys.revoked_at is null
  where grants.user_id = v_user_id_text::uuid
    and grants.oauth_client_id = v_client_id
    and grants.revoked_at is null
  limit 1;

  if not found then return event; end if;

  v_claims := jsonb_set(
    v_claims,
    '{aud}',
    to_jsonb('https://socialfanout.com/mcp'::text),
    true
  );
  v_claims := jsonb_set(v_claims, '{mcp_source}', to_jsonb(v_source), true);
  return jsonb_set(event, '{claims}', v_claims, true);
end;
$$;

revoke all on function public.socialfanout_mcp_access_token_hook(jsonb)
  from public, anon, authenticated, service_role;
do $$
begin
  -- Supabase provides this role, while the repository's portable PostgreSQL
  -- migration contract runners deliberately do not. Keep the hook disabled
  -- and ungranted outside Supabase instead of making the whole schema fail.
  if exists (
    select 1 from pg_roles where rolname = 'supabase_auth_admin'
  ) then
    execute 'grant usage on schema public to supabase_auth_admin';
    execute 'grant execute on function public.socialfanout_mcp_access_token_hook(jsonb) to supabase_auth_admin';
  end if;
end;
$$;

comment on function public.socialfanout_mcp_access_token_hook(jsonb) is
  'Disabled-by-default Supabase Custom Access Token Hook. For an exact active MCP grant only, sets aud=https://socialfanout.com/mcp and mcp_source to claude, openai, or other.';

commit;
