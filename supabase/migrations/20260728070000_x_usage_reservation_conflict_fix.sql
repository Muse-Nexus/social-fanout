-- Forward fix for production PL/pgSQL name resolution. The function returns a
-- field named period_start, so the original ON CONFLICT column list was
-- ambiguous to PL/pgSQL. Target the table constraint explicitly.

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

revoke all on function public.reserve_social_fanout_x_usage(text, text, text)
  from public, anon, authenticated;
grant execute on function public.reserve_social_fanout_x_usage(text, text, text)
  to service_role;
