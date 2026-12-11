-- Bind a paid Stripe Checkout Session to exactly one customer-owned API key.
-- The browser and signed webhook call the same function, so either arrival
-- order is safe and a repeated/concurrent delivery is a no-op.

do $$
begin
  if exists (
    select 1
    from public.api_keys
    where billing ->> 'checkoutSessionId' is not null
    group by billing ->> 'checkoutSessionId'
    having count(*) > 1
  ) then
    raise exception 'Duplicate checkoutSessionId bindings exist; reconcile them before applying checkout fulfillment integrity';
  end if;
end;
$$;

create unique index if not exists api_keys_checkout_session_unique_idx
  on public.api_keys ((billing ->> 'checkoutSessionId'))
  where billing ->> 'checkoutSessionId' is not null;

create or replace function public.fulfill_social_fanout_checkout(
  p_api_key_id text,
  p_user_id uuid,
  p_checkout_session_id text,
  p_plan text,
  p_stripe_customer_id text default null,
  p_stripe_subscription_id text default null,
  p_updated_at timestamptz default now()
)
returns table (
  status text,
  api_key_id text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key public.api_keys%rowtype;
  v_existing_session text;
begin
  if p_plan not in ('starter', 'builder', 'pro') then
    raise exception 'Unsupported paid plan';
  end if;
  if nullif(trim(p_checkout_session_id), '') is null then
    raise exception 'Checkout Session id is required';
  end if;

  -- Session-level and key-level locks make both duplicate delivery and two
  -- different sessions racing for one key deterministic.
  perform pg_advisory_xact_lock(hashtextextended(p_checkout_session_id, 0));

  select *
  into v_key
  from public.api_keys key
  where key.id = p_api_key_id
    and key.user_id = p_user_id
    and key.revoked_at is null
  for update;

  if not found then
    raise exception 'Checkout API key is missing, revoked, or owned by another user';
  end if;

  v_existing_session := v_key.billing ->> 'checkoutSessionId';
  if v_existing_session = p_checkout_session_id then
    return query select 'already_fulfilled'::text, p_api_key_id;
    return;
  end if;
  if v_existing_session is not null then
    raise exception 'Checkout API key is already bound to a different paid session';
  end if;

  update public.api_keys key
  set billing = jsonb_strip_nulls(
    (
      coalesce(key.billing, '{}'::jsonb)
      || jsonb_build_object(
        'plan', p_plan,
        'status', 'active',
        'source', 'stripe',
        'checkoutSessionId', p_checkout_session_id,
        'stripeCustomerId', p_stripe_customer_id,
        'stripeSubscriptionId', p_stripe_subscription_id,
        'updatedAt', p_updated_at
      )
    )
    - 'trialStartedAt'
    - 'trialExpiresAt'
    - 'graceUntil'
  )
  where key.id = p_api_key_id;

  return query select 'fulfilled'::text, p_api_key_id;
end;
$$;

revoke all on function public.fulfill_social_fanout_checkout(
  text, uuid, text, text, text, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.fulfill_social_fanout_checkout(
  text, uuid, text, text, text, text, timestamptz
) to service_role;

comment on function public.fulfill_social_fanout_checkout(
  text, uuid, text, text, text, text, timestamptz
) is 'Idempotently binds one verified paid Checkout Session to one customer-owned Social Fanout API key.';
