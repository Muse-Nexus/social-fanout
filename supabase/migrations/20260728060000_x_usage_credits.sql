-- Provider-cost guardrails for X publishing.
-- Text-only X posts use a monthly allowance. Link-bearing X posts use prepaid
-- credits granted only by a verified Stripe Checkout webhook.

create table if not exists public.social_fanout_x_balances (
  api_key_id text primary key
    references public.api_keys(id) on delete cascade,
  link_credits integer not null default 0 check (link_credits >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.social_fanout_x_text_usage (
  api_key_id text not null
    references public.api_keys(id) on delete cascade,
  period_start date not null,
  used integer not null default 0 check (used >= 0),
  updated_at timestamptz not null default now(),
  primary key (api_key_id, period_start)
);

create table if not exists public.social_fanout_x_usage_reservations (
  reservation_id text primary key,
  api_key_id text not null
    references public.api_keys(id) on delete cascade,
  kind text not null check (kind in ('text', 'link')),
  period_start date not null,
  status text not null check (status in ('reserved', 'consumed', 'released')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists social_fanout_x_usage_reservations_api_key_idx
  on public.social_fanout_x_usage_reservations (api_key_id, created_at desc);

create table if not exists public.social_fanout_x_link_pack_grants (
  checkout_session_id text primary key,
  stripe_event_id text not null,
  api_key_id text not null
    references public.api_keys(id) on delete cascade,
  credits integer not null check (credits > 0),
  granted_at timestamptz not null default now()
);

create unique index if not exists social_fanout_x_link_pack_grants_event_idx
  on public.social_fanout_x_link_pack_grants (stripe_event_id);

alter table public.social_fanout_x_balances enable row level security;
alter table public.social_fanout_x_text_usage enable row level security;
alter table public.social_fanout_x_usage_reservations enable row level security;
alter table public.social_fanout_x_link_pack_grants enable row level security;

create or replace function public.social_fanout_x_usage_snapshot(
  p_api_key_id text
)
returns table (
  period_start text,
  text_publishes_used integer,
  link_credits_available integer
)
language sql
stable
security definer
set search_path = public
as $$
  with current_period as (
    select date_trunc('month', timezone('utc', now()))::date as start_date
  )
  select
    current_period.start_date::text,
    coalesce((
      select usage.used
      from public.social_fanout_x_text_usage usage
      where usage.api_key_id = p_api_key_id
        and usage.period_start = current_period.start_date
    ), 0)::integer,
    coalesce((
      select balance.link_credits
      from public.social_fanout_x_balances balance
      where balance.api_key_id = p_api_key_id
    ), 0)::integer
  from current_period;
$$;

create or replace function public.reserve_social_fanout_x_usage(
  p_api_key_id text,
  p_reservation_id text,
  p_kind text
)
returns table (
  allowed boolean,
  kind text,
  code text,
  period_start text,
  text_publishes_used integer,
  link_credits_available integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period_start date :=
    date_trunc('month', timezone('utc', now()))::date;
  v_reservation public.social_fanout_x_usage_reservations%rowtype;
  v_text_used integer := 0;
  v_link_credits integer := 0;
begin
  if p_kind not in ('text', 'link') then
    raise exception 'Unsupported X usage kind';
  end if;

  -- Serialize duplicate callers for the same job id before any balance
  -- mutation. Different jobs still run concurrently and serialize on the
  -- relevant balance/monthly-usage row.
  perform pg_advisory_xact_lock(hashtextextended(p_reservation_id, 0));

  select *
  into v_reservation
  from public.social_fanout_x_usage_reservations reservation
  where reservation.reservation_id = p_reservation_id
  for update;

  if found then
    if v_reservation.api_key_id <> p_api_key_id
       or v_reservation.kind <> p_kind then
      raise exception 'X usage reservation input mismatch';
    end if;
    if v_reservation.status in ('reserved', 'consumed') then
      return query
      select true, p_kind, null::text, snap.period_start,
        snap.text_publishes_used, snap.link_credits_available
      from public.social_fanout_x_usage_snapshot(p_api_key_id) snap;
      return;
    end if;
  end if;

  if p_kind = 'link' then
    insert into public.social_fanout_x_balances (
      api_key_id, link_credits, updated_at
    )
    values (p_api_key_id, 0, now())
    on conflict (api_key_id) do nothing;

    select balance.link_credits
    into v_link_credits
    from public.social_fanout_x_balances balance
    where balance.api_key_id = p_api_key_id
    for update;

    if v_link_credits < 1 then
      return query
      select false, p_kind, 'x_link_credits_required'::text,
        snap.period_start, snap.text_publishes_used,
        snap.link_credits_available
      from public.social_fanout_x_usage_snapshot(p_api_key_id) snap;
      return;
    end if;

    update public.social_fanout_x_balances
    set link_credits = link_credits - 1, updated_at = now()
    where api_key_id = p_api_key_id;
  else
    insert into public.social_fanout_x_text_usage (
      api_key_id, period_start, used, updated_at
    )
    values (p_api_key_id, v_period_start, 0, now())
    on conflict on constraint social_fanout_x_text_usage_pkey do nothing;

    select usage.used
    into v_text_used
    from public.social_fanout_x_text_usage usage
    where usage.api_key_id = p_api_key_id
      and usage.period_start = v_period_start
    for update;

    if v_text_used >= 100 then
      return query
      select false, p_kind, 'x_text_limit_exceeded'::text,
        snap.period_start, snap.text_publishes_used,
        snap.link_credits_available
      from public.social_fanout_x_usage_snapshot(p_api_key_id) snap;
      return;
    end if;

    update public.social_fanout_x_text_usage
    set used = used + 1, updated_at = now()
    where social_fanout_x_text_usage.api_key_id = p_api_key_id
      and social_fanout_x_text_usage.period_start = v_period_start;
  end if;

  insert into public.social_fanout_x_usage_reservations (
    reservation_id, api_key_id, kind, period_start, status, updated_at
  )
  values (
    p_reservation_id, p_api_key_id, p_kind, v_period_start, 'reserved', now()
  )
  on conflict (reservation_id) do update
    set period_start = excluded.period_start,
        status = 'reserved',
        updated_at = now()
    where social_fanout_x_usage_reservations.api_key_id = excluded.api_key_id
      and social_fanout_x_usage_reservations.kind = excluded.kind
      and social_fanout_x_usage_reservations.status = 'released';

  return query
  select true, p_kind, null::text, snap.period_start,
    snap.text_publishes_used, snap.link_credits_available
  from public.social_fanout_x_usage_snapshot(p_api_key_id) snap;
end;
$$;

create or replace function public.finalize_social_fanout_x_usage(
  p_reservation_id text,
  p_status text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reservation public.social_fanout_x_usage_reservations%rowtype;
begin
  if p_status not in ('consumed', 'released') then
    raise exception 'Unsupported X usage final status';
  end if;

  select *
  into v_reservation
  from public.social_fanout_x_usage_reservations reservation
  where reservation.reservation_id = p_reservation_id
  for update;

  if not found or v_reservation.status <> 'reserved' then
    return false;
  end if;

  if p_status = 'released' then
    if v_reservation.kind = 'link' then
      update public.social_fanout_x_balances
      set link_credits = link_credits + 1, updated_at = now()
      where api_key_id = v_reservation.api_key_id;
    else
      update public.social_fanout_x_text_usage
      set used = greatest(used - 1, 0), updated_at = now()
      where social_fanout_x_text_usage.api_key_id =
              v_reservation.api_key_id
        and social_fanout_x_text_usage.period_start =
              v_reservation.period_start;
    end if;
  end if;

  update public.social_fanout_x_usage_reservations
  set status = p_status, updated_at = now()
  where reservation_id = p_reservation_id;

  return true;
end;
$$;

create or replace function public.grant_social_fanout_x_link_pack(
  p_api_key_id text,
  p_checkout_session_id text,
  p_stripe_event_id text,
  p_credits integer
)
returns table (
  granted boolean,
  credits_granted integer,
  period_start text,
  text_publishes_used integer,
  link_credits_available integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inserted integer := 0;
begin
  if p_credits <= 0 or p_credits > 1000 then
    raise exception 'Invalid X Link Pack credit count';
  end if;

  insert into public.social_fanout_x_link_pack_grants (
    checkout_session_id, stripe_event_id, api_key_id, credits
  )
  values (
    p_checkout_session_id, p_stripe_event_id, p_api_key_id, p_credits
  )
  on conflict (checkout_session_id) do nothing;

  get diagnostics v_inserted = row_count;

  if v_inserted = 1 then
    insert into public.social_fanout_x_balances (
      api_key_id, link_credits, updated_at
    )
    values (p_api_key_id, p_credits, now())
    on conflict (api_key_id) do update
      set link_credits =
            public.social_fanout_x_balances.link_credits + excluded.link_credits,
          updated_at = now();
  end if;

  return query
  select (v_inserted = 1), case when v_inserted = 1 then p_credits else 0 end,
    snap.period_start, snap.text_publishes_used,
    snap.link_credits_available
  from public.social_fanout_x_usage_snapshot(p_api_key_id) snap;
end;
$$;

revoke all on function public.social_fanout_x_usage_snapshot(text)
  from public, anon, authenticated;
revoke all on function public.reserve_social_fanout_x_usage(text, text, text)
  from public, anon, authenticated;
revoke all on function public.finalize_social_fanout_x_usage(text, text)
  from public, anon, authenticated;
revoke all on function public.grant_social_fanout_x_link_pack(
  text, text, text, integer
) from public, anon, authenticated;

grant execute on function public.social_fanout_x_usage_snapshot(text)
  to service_role;
grant execute on function public.reserve_social_fanout_x_usage(text, text, text)
  to service_role;
grant execute on function public.finalize_social_fanout_x_usage(text, text)
  to service_role;
grant execute on function public.grant_social_fanout_x_link_pack(
  text, text, text, integer
) to service_role;
