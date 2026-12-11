-- Durable paid-entitlement receipts for the directory attribution chain.
--
-- Raw Stripe event/session identifiers stay in this protected table and are
-- never returned by the PII-free directory collector. There is intentionally
-- no historical backfill: only a currently verified, signed paid webhook may
-- enter the combined fulfillment RPC.

create table if not exists public.commercial_paid_entitlement_receipts (
  stripe_event_id text not null,
  checkout_session_id text not null,
  api_key_id text not null references public.api_keys(id) on delete restrict,
  plan text not null check (plan in ('starter', 'builder', 'pro')),
  paid_at timestamptz not null,
  recorded_at timestamptz not null default now(),
  constraint commercial_paid_entitlement_receipts_pkey primary key (
    stripe_event_id,
    checkout_session_id,
    api_key_id
  ),
  constraint commercial_paid_entitlement_receipts_event_unique
    unique (stripe_event_id),
  constraint commercial_paid_entitlement_receipts_session_unique
    unique (checkout_session_id),
  constraint commercial_paid_entitlement_receipts_event_required
    check (
      nullif(trim(stripe_event_id), '') is not null
      and length(stripe_event_id) <= 255
    ),
  constraint commercial_paid_entitlement_receipts_session_required
    check (
      nullif(trim(checkout_session_id), '') is not null
      and length(checkout_session_id) <= 255
    )
);

create index if not exists commercial_paid_entitlement_receipts_key_paid_idx
  on public.commercial_paid_entitlement_receipts (api_key_id, paid_at);

alter table public.commercial_paid_entitlement_receipts enable row level security;
revoke all on table public.commercial_paid_entitlement_receipts
  from public, anon, authenticated, service_role;
grant select on table public.commercial_paid_entitlement_receipts
  to service_role;

comment on table public.commercial_paid_entitlement_receipts is
  'Protected, immutable receipt of a verified signed Stripe paid Checkout webhook. Raw Stripe identifiers never leave protected storage.';

create or replace function public.fulfill_social_fanout_checkout_with_paid_receipt(
  p_api_key_id text,
  p_user_id uuid,
  p_checkout_session_id text,
  p_plan text,
  p_stripe_customer_id text default null,
  p_stripe_subscription_id text default null,
  p_updated_at timestamptz default now(),
  p_stripe_event_id text default null,
  p_paid_at timestamptz default null
)
returns table (
  status text,
  api_key_id text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_api_key_id text;
  v_key public.api_keys%rowtype;
  v_existing public.commercial_paid_entitlement_receipts%rowtype;
begin
  -- Reject a partial receipt before fulfillment. An exception anywhere in this
  -- function rolls the base fulfillment and receipt insert back together.
  if (p_stripe_event_id is null) <> (p_paid_at is null)
    or (
      p_stripe_event_id is not null
      and (
        nullif(trim(p_stripe_event_id), '') is null
        or length(p_stripe_event_id) > 255
        or not isfinite(p_paid_at)
        or p_paid_at <= to_timestamp(0)
      )
    ) then
    raise exception 'Paid entitlement receipt input is invalid';
  end if;

  if p_stripe_event_id is not null then
    -- Match the base function's session lock. This narrow preflight lets an
    -- exact signed replay repair a missing receipt after the key was revoked,
    -- without allowing a revoked key to be newly fulfilled or rebound.
    perform pg_advisory_xact_lock(hashtextextended(p_checkout_session_id, 0));
    select keys.*
    into v_key
    from public.api_keys as keys
    where keys.id = p_api_key_id
      and keys.user_id = p_user_id
    for update;

    if found
      and v_key.billing ->> 'source' is not distinct from 'stripe'
      and v_key.billing ->> 'checkoutSessionId' is not distinct from p_checkout_session_id
      and v_key.billing ->> 'plan' is not distinct from p_plan then
      v_status := 'already_fulfilled';
      v_api_key_id := p_api_key_id;
    end if;
  end if;

  if v_api_key_id is null then
    select base.status, base.api_key_id
    into v_status, v_api_key_id
    from public.fulfill_social_fanout_checkout(
      p_api_key_id,
      p_user_id,
      p_checkout_session_id,
      p_plan,
      p_stripe_customer_id,
      p_stripe_subscription_id,
      p_updated_at
    ) as base;
  end if;

  if v_api_key_id is null then
    raise exception 'Stripe checkout fulfillment returned no API key';
  end if;

  -- Browser provisioning deliberately passes no signed receipt. Keep the old
  -- fulfillment semantics while ensuring it cannot fabricate paid_entitled_at.
  if p_stripe_event_id is null then
    return query select v_status, v_api_key_id;
    return;
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('sf-paid-event:' || p_stripe_event_id, 0)
  );

  select keys.*
  into v_key
  from public.api_keys as keys
  where keys.id = p_api_key_id
    and keys.user_id = p_user_id
  for update;

  if not found
    or v_key.billing ->> 'source' is distinct from 'stripe'
    or v_key.billing ->> 'checkoutSessionId' is distinct from p_checkout_session_id
    or v_key.billing ->> 'plan' is distinct from p_plan then
    raise exception 'Paid entitlement receipt does not match the fulfilled API key';
  end if;

  select receipts.*
  into v_existing
  from public.commercial_paid_entitlement_receipts as receipts
  where receipts.stripe_event_id = p_stripe_event_id
    or receipts.checkout_session_id = p_checkout_session_id
  limit 1;

  if found then
    if v_existing.stripe_event_id is distinct from p_stripe_event_id
      or v_existing.checkout_session_id is distinct from p_checkout_session_id
      or v_existing.api_key_id is distinct from p_api_key_id
      or v_existing.plan is distinct from p_plan
      or v_existing.paid_at is distinct from p_paid_at then
      raise exception 'Paid entitlement receipt conflicts with an existing receipt';
    end if;
    return query select v_status, v_api_key_id;
    return;
  end if;

  insert into public.commercial_paid_entitlement_receipts (
    stripe_event_id,
    checkout_session_id,
    api_key_id,
    plan,
    paid_at
  ) values (
    p_stripe_event_id,
    p_checkout_session_id,
    p_api_key_id,
    p_plan,
    p_paid_at
  );

  return query select v_status, v_api_key_id;
end;
$$;

revoke all on function public.fulfill_social_fanout_checkout_with_paid_receipt(
  text, uuid, text, text, text, text, timestamptz, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.fulfill_social_fanout_checkout_with_paid_receipt(
  text, uuid, text, text, text, text, timestamptz, text, timestamptz
) to service_role;

comment on function public.fulfill_social_fanout_checkout_with_paid_receipt(
  text, uuid, text, text, text, text, timestamptz, text, timestamptz
) is
  'Atomically fulfills one Checkout Session and, only when supplied by the verified webhook path, records its signed paid receipt. Service role only.';

-- Replace only the collector definition. All privacy allowlists and activation
-- predicates from 20260820111500 remain unchanged; paid_entitled_at now comes
-- exclusively from the durable protected receipt table.
create or replace function public.get_directory_attribution_receipts(
  p_api_key_id text default null,
  p_api_key_fingerprint text default null
)
returns table (
  subject_class text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  utm_content text,
  utm_term text,
  campaign_ref text,
  landing_path text,
  referrer_host text,
  attribution_recorded_at timestamptz,
  key_receipt text,
  key_created_at timestamptz,
  paid_entitled_at timestamptz,
  first_connection_at timestamptz,
  first_connection_provider text,
  first_connection_receipt_fingerprint text,
  first_native_publish_at timestamptz,
  first_native_publish_provider text,
  first_native_publish_platform text,
  provider_receipt_fingerprint text
)
language plpgsql
stable
security invoker
set search_path = public, extensions, pg_temp
as $$
begin
  if (nullif(trim(p_api_key_id), '') is null) =
     (nullif(trim(p_api_key_fingerprint), '') is null) then
    raise exception 'Provide exactly one API-key id or fingerprint selector'
      using errcode = '22023';
  end if;

  return query
  select
    coalesce(classification.subject_class, 'UNKNOWN') as subject_class,
    case when nullif(trim(attribution.payload ->> 'utm_source'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_source') end as utm_source,
    case when nullif(trim(attribution.payload ->> 'utm_medium'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_medium') end as utm_medium,
    case when nullif(trim(attribution.payload ->> 'utm_campaign'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_campaign') end as utm_campaign,
    case when nullif(trim(attribution.payload ->> 'utm_content'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_content') end as utm_content,
    case when nullif(trim(attribution.payload ->> 'utm_term'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_term') end as utm_term,
    case when nullif(trim(attribution.payload ->> 'ref'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'ref') end as campaign_ref,
    case when nullif(trim(attribution.payload ->> 'landing_path'), '')
      ~ '^/[A-Za-z0-9._~/-]{0,255}$'
      then trim(attribution.payload ->> 'landing_path') end as landing_path,
    case when nullif(trim(attribution.payload ->> 'referrer_host'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9.-]{0,252}[A-Za-z0-9]$'
      then lower(trim(attribution.payload ->> 'referrer_host')) end as referrer_host,
    attribution.occurred_at as attribution_recorded_at,
    'sfk_' || encode(
      digest('sf-dir-key-v1:' || keys.id, 'sha256'),
      'hex'
    ) as key_receipt,
    keys.created_at as key_created_at,
    paid_entitlement.paid_at as paid_entitled_at,
    first_connection.created_at as first_connection_at,
    case when nullif(trim(first_connection.provider), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(first_connection.provider)) end as first_connection_provider,
    first_connection.receipt_fingerprint as first_connection_receipt_fingerprint,
    first_native_publish.published_at as first_native_publish_at,
    case when nullif(trim(first_native_publish.provider), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(first_native_publish.provider)) end as first_native_publish_provider,
    case when nullif(trim(first_native_publish.platform), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(first_native_publish.platform)) end as first_native_publish_platform,
    first_native_publish.provider_receipt_fingerprint
  from public.api_keys as keys
  left join public.commercial_subject_classifications as classification
    on classification.api_key_id = keys.id
  left join lateral (
    select
      events.properties -> 'attribution' as payload,
      events.occurred_at
    from public.analytics_events as events
    where (
        events.api_key_id = keys.id
        or (
          keys.key_fingerprint is not null
          and events.api_key_fingerprint = keys.key_fingerprint
        )
      )
      and events.event_type in ('key_created', 'signup')
      and jsonb_typeof(events.properties -> 'attribution') = 'object'
      and coalesce(
        nullif(trim(events.properties -> 'attribution' ->> 'utm_source'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_medium'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_campaign'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_content'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_term'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'ref'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'landing_path'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'referrer_host'), '')
      ) is not null
    order by
      case events.event_type when 'key_created' then 0 else 1 end,
      events.occurred_at asc,
      events.id asc
    limit 1
  ) as attribution on true
  left join lateral (
    select receipts.paid_at
    from public.commercial_paid_entitlement_receipts as receipts
    where receipts.api_key_id = keys.id
    order by receipts.paid_at asc, receipts.recorded_at asc
    limit 1
  ) as paid_entitlement on true
  left join lateral (
    select
      connections.created_at,
      connections.provider,
      'sfc_' || encode(
        digest('sf-dir-connection-v1:' || connections.id::text, 'sha256'),
        'hex'
      ) as receipt_fingerprint
    from public.connections as connections
    where keys.key_fingerprint is not null
      and connections.api_key_id = keys.key_fingerprint
      and nullif(trim(connections.provider), '') is not null
    order by connections.created_at asc, connections.id asc
    limit 1
  ) as first_connection on true
  left join lateral (
    select
      jobs.updated_at as published_at,
      jobs.provider,
      jobs.platform,
      'sfp_' || encode(
        digest(
          'sf-dir-native-publish-v1:' || jobs.id || ':' || jobs.provider_post_id,
          'sha256'
        ),
        'hex'
      ) as provider_receipt_fingerprint
    from public.publish_jobs as jobs
    where jobs.api_key_id = keys.id
      and jobs.status = 'published'
      and nullif(trim(jobs.provider), '') is not null
      and lower(trim(jobs.provider)) not in ('dry-run', 'pending', 'mock', 'test')
      and nullif(trim(jobs.provider_post_id), '') is not null
    order by jobs.updated_at asc, jobs.id asc
    limit 1
  ) as first_native_publish on true
  where (
      nullif(trim(p_api_key_id), '') is not null
      and keys.id = trim(p_api_key_id)
    )
    or (
      nullif(trim(p_api_key_fingerprint), '') is not null
      and keys.key_fingerprint = trim(p_api_key_fingerprint)
    );
end;
$$;

revoke all on function public.get_directory_attribution_receipts(text, text)
  from public, anon, authenticated;
grant execute on function public.get_directory_attribution_receipts(text, text)
  to service_role;

comment on function public.get_directory_attribution_receipts(text, text) is
  'Returns one PII-free, pseudonymous directory-to-key-to-connection-to-native-publish receipt for an exact API-key id or fingerprint. Paid entitlement comes only from a durable signed-webhook receipt. Service role only.';
