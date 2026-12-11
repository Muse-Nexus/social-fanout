-- Signed Stripe money evidence for connector attribution.
--
-- This is deliberately separate from paid entitlement. Checkout value and
-- collected cash are not recognized revenue, and refunds/disputes must remain
-- visible as their own evidence. Raw Stripe ids stay in this protected table;
-- the collector returns pseudonymous receipts only.
begin;

create table public.commercial_money_event_snapshots (
  stripe_event_id text primary key,
  stripe_event_type text not null,
  economic_object_type text not null
    check (economic_object_type in ('checkout_session','invoice','refund','dispute')),
  economic_object_id text not null,
  api_key_id text not null references public.api_keys(id) on delete restrict,
  product_id text not null check (product_id = 'social_publisher_api'),
  kind text not null check (kind in (
    'gross_checkout_value','cash_collected','refund',
    'dispute_withdrawal','dispute_reinstatement'
  )),
  status text not null check (status in (
    'succeeded','pending','requires_action','failed','canceled',
    'withdrawn','reinstated'
  )),
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  livemode boolean not null,
  occurred_at timestamptz not null check (isfinite(occurred_at)),
  recorded_at timestamptz not null default clock_timestamp(),
  acquisition_source text not null check (
    acquisition_source in ('claude','openai','unknown','multiple')
  ),
  connector_source text not null check (
    connector_source in ('claude','openai','unknown','multiple')
  ),
  checkout_session_id text,
  stripe_subscription_id text,
  stripe_invoice_id text,
  stripe_payment_intent_id text,
  stripe_charge_id text,
  check (length(stripe_event_id) between 1 and 255),
  check (length(stripe_event_type) between 1 and 255),
  check (length(economic_object_id) between 1 and 255),
  check (checkout_session_id is null or length(checkout_session_id) between 1 and 255),
  check (stripe_subscription_id is null or length(stripe_subscription_id) between 1 and 255),
  check (stripe_invoice_id is null or length(stripe_invoice_id) between 1 and 255),
  check (stripe_payment_intent_id is null or length(stripe_payment_intent_id) between 1 and 255),
  check (stripe_charge_id is null or length(stripe_charge_id) between 1 and 255),
  check (
    (kind in ('gross_checkout_value','cash_collected') and status = 'succeeded')
    or (kind = 'refund' and status in ('succeeded','pending','requires_action','failed','canceled'))
    or (kind = 'dispute_withdrawal' and status = 'withdrawn')
    or (kind = 'dispute_reinstatement' and status = 'reinstated')
  )
);

create index commercial_money_economic_state_idx
  on public.commercial_money_event_snapshots(
    kind, economic_object_type, economic_object_id, occurred_at desc
  );
create index commercial_money_key_time_idx
  on public.commercial_money_event_snapshots(api_key_id, occurred_at desc);
create index commercial_money_subscription_idx
  on public.commercial_money_event_snapshots(stripe_subscription_id)
  where stripe_subscription_id is not null;
create index commercial_money_payment_intent_idx
  on public.commercial_money_event_snapshots(stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;
create index commercial_money_charge_idx
  on public.commercial_money_event_snapshots(stripe_charge_id)
  where stripe_charge_id is not null;

alter table public.commercial_money_event_snapshots enable row level security;
revoke all on public.commercial_money_event_snapshots
  from public, anon, authenticated, service_role;

comment on table public.commercial_money_event_snapshots is
  'Service-only signed Stripe event snapshots. Supports gross checkout value and net-collected cash evidence; it is not a recognized-revenue ledger.';

-- Minimal, signed inputs only. An early reversal must survive acknowledgement
-- even when its cash receipt has not arrived. These are not money receipts.
create table public.commercial_money_pending_reversals (
  stripe_event_id text primary key,
  event_input jsonb not null check (jsonb_typeof(event_input) = 'object'),
  stripe_payment_intent_id text,
  stripe_charge_id text,
  received_at timestamptz not null default clock_timestamp(),
  check (stripe_payment_intent_id is not null or stripe_charge_id is not null)
);
create index commercial_money_pending_payment_idx
  on public.commercial_money_pending_reversals(stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;
create index commercial_money_pending_charge_idx
  on public.commercial_money_pending_reversals(stripe_charge_id)
  where stripe_charge_id is not null;
alter table public.commercial_money_pending_reversals enable row level security;
revoke all on public.commercial_money_pending_reversals
  from public, anon, authenticated, service_role;

create function public.record_commercial_money_event_snapshot(
  p_stripe_event_id text,
  p_stripe_event_type text,
  p_economic_object_type text,
  p_economic_object_id text,
  p_kind text,
  p_status text,
  p_amount_minor bigint,
  p_currency text,
  p_product_id text,
  p_livemode boolean,
  p_occurred_at timestamptz,
  p_api_key_id text default null,
  p_checkout_session_id text default null,
  p_subscription_id text default null,
  p_invoice_id text default null,
  p_payment_intent_id text default null,
  p_charge_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_key public.api_keys%rowtype;
  v_existing public.commercial_money_event_snapshots%rowtype;
  v_created public.commercial_money_event_snapshots%rowtype;
  v_parent public.commercial_money_event_snapshots%rowtype;
  v_parent_count integer;
  v_input jsonb;
  v_pending_input jsonb;
  v_pending record;
  v_is_reversal boolean;
  v_api_key_id text;
  v_acquisition_source text := 'unknown';
  v_connector_sources text[];
  v_connector_source text := 'unknown';
begin
  if nullif(btrim(p_stripe_event_id),'') is null
    or length(p_stripe_event_id) > 255
    or nullif(btrim(p_stripe_event_type),'') is null
    or length(p_stripe_event_type) > 255
    or p_economic_object_type is null
    or p_economic_object_type not in ('checkout_session','invoice','refund','dispute')
    or nullif(btrim(p_economic_object_id),'') is null
    or length(p_economic_object_id) > 255
    or p_kind is null or p_kind not in (
      'gross_checkout_value','cash_collected','refund',
      'dispute_withdrawal','dispute_reinstatement'
    )
    or p_status is null or p_status not in (
      'succeeded','pending','requires_action','failed','canceled',
      'withdrawn','reinstated'
    )
    or p_amount_minor is null or p_amount_minor <= 0
    or p_currency is null or p_currency !~ '^[A-Z]{3}$'
    or p_product_id is distinct from 'social_publisher_api'
    or p_livemode is null
    or p_occurred_at is null or not isfinite(p_occurred_at)
    or not (
      (p_kind in ('gross_checkout_value','cash_collected') and p_status = 'succeeded')
      or (p_kind = 'refund' and p_status in ('succeeded','pending','requires_action','failed','canceled'))
      or (p_kind = 'dispute_withdrawal' and p_status = 'withdrawn')
      or (p_kind = 'dispute_reinstatement' and p_status = 'reinstated')
    ) then
    raise exception 'Commercial money event input is invalid';
  end if;

  v_is_reversal := p_kind in ('refund','dispute_withdrawal','dispute_reinstatement');
  if v_is_reversal and p_payment_intent_id is null and p_charge_id is null then
    raise exception 'Commercial reversal requires an exact payment reference';
  end if;
  if exists (
    select 1 from unnest(array[p_api_key_id,p_checkout_session_id,
      p_subscription_id,p_invoice_id,p_payment_intent_id,p_charge_id]) as reference(value)
    where value is not null and (length(value) not between 1 and 255 or btrim(value) = '')
  ) then
    raise exception 'Commercial money reference is invalid';
  end if;

  v_input := jsonb_build_object(
    'stripe_event_id',p_stripe_event_id,'stripe_event_type',p_stripe_event_type,
    'economic_object_type',p_economic_object_type,'economic_object_id',p_economic_object_id,
    'kind',p_kind,'status',p_status,'amount_minor',p_amount_minor,
    'currency',p_currency,'product_id',p_product_id,'livemode',p_livemode,
    'occurred_at',p_occurred_at,'api_key_id',p_api_key_id,
    'checkout_session_id',p_checkout_session_id,'subscription_id',p_subscription_id,
    'invoice_id',p_invoice_id,'payment_intent_id',p_payment_intent_id,'charge_id',p_charge_id
  );
  -- Serialize parent insertion and pending reconciliation in one transaction.
  -- Otherwise a concurrent early reversal could be staged after its parent
  -- already performed reconciliation, with no subsequent webhook to wake it.
  perform pg_advisory_xact_lock(
    hashtextextended('sf-money-ledger-v1', 0)
  );
  select pending.event_input into v_pending_input
    from public.commercial_money_pending_reversals as pending
    where pending.stripe_event_id = p_stripe_event_id;
  if found and v_pending_input is distinct from v_input then
    raise exception 'Commercial money event conflicts with a pending Stripe receipt';
  end if;
  select snapshots.* into v_existing
    from public.commercial_money_event_snapshots as snapshots
    where snapshots.stripe_event_id = p_stripe_event_id;
  if found then
    if v_existing.stripe_event_type is distinct from p_stripe_event_type
      or v_existing.economic_object_type is distinct from p_economic_object_type
      or v_existing.economic_object_id is distinct from p_economic_object_id
      or v_existing.kind is distinct from p_kind
      or v_existing.status is distinct from p_status
      or v_existing.amount_minor is distinct from p_amount_minor
      or v_existing.currency is distinct from p_currency
      or v_existing.livemode is distinct from p_livemode
      or v_existing.occurred_at is distinct from p_occurred_at
      or (p_api_key_id is not null and v_existing.api_key_id is distinct from p_api_key_id)
      or v_existing.checkout_session_id is distinct from p_checkout_session_id
      or v_existing.stripe_subscription_id is distinct from p_subscription_id
      or v_existing.stripe_invoice_id is distinct from p_invoice_id
      or v_existing.stripe_payment_intent_id is distinct from p_payment_intent_id
      or v_existing.stripe_charge_id is distinct from p_charge_id then
      raise exception 'Commercial money event conflicts with an existing Stripe receipt';
    end if;
    return to_jsonb(v_existing);
  end if;

  -- Resolve only exact durable identities. Never infer a customer from email,
  -- timestamps, amount, or campaign parameters.
  if v_is_reversal then
    -- Only an exact collected-cash parent can attribute a reversal. A checkout,
    -- another reversal, amount, email or bare key id is not a cash parent.
    select count(distinct (parent.economic_object_id,parent.api_key_id))
      into v_parent_count
    from public.commercial_money_event_snapshots as parent
    where parent.kind = 'cash_collected'
      and parent.currency = p_currency and parent.livemode = p_livemode
      and ((p_payment_intent_id is not null and parent.stripe_payment_intent_id = p_payment_intent_id)
        or (p_charge_id is not null and parent.stripe_charge_id = p_charge_id))
      and (p_payment_intent_id is null or parent.stripe_payment_intent_id is null
        or parent.stripe_payment_intent_id = p_payment_intent_id)
      and (p_charge_id is null or parent.stripe_charge_id is null
        or parent.stripe_charge_id = p_charge_id);
    if v_parent_count <> 1 then
      insert into public.commercial_money_pending_reversals(
        stripe_event_id,event_input,stripe_payment_intent_id,stripe_charge_id
      ) values (p_stripe_event_id,v_input,p_payment_intent_id,p_charge_id)
      on conflict (stripe_event_id) do nothing;
      return null;
    end if;
    select parent.* into v_parent
    from public.commercial_money_event_snapshots as parent
    where parent.kind = 'cash_collected'
      and parent.currency = p_currency and parent.livemode = p_livemode
      and ((p_payment_intent_id is not null and parent.stripe_payment_intent_id = p_payment_intent_id)
        or (p_charge_id is not null and parent.stripe_charge_id = p_charge_id))
      and (p_payment_intent_id is null or parent.stripe_payment_intent_id is null
        or parent.stripe_payment_intent_id = p_payment_intent_id)
      and (p_charge_id is null or parent.stripe_charge_id is null
        or parent.stripe_charge_id = p_charge_id)
    order by parent.recorded_at asc, parent.stripe_event_id asc limit 1;
    if p_api_key_id is not null and p_api_key_id <> v_parent.api_key_id then
      raise exception 'Commercial reversal conflicts with its cash parent';
    end if;
    select keys.* into v_key from public.api_keys as keys
      where keys.id = v_parent.api_key_id for share;
  elsif p_api_key_id is not null then
    select keys.* into v_key from public.api_keys as keys
      where keys.id = p_api_key_id for share;
  elsif p_subscription_id is not null then
    select keys.* into v_key from public.api_keys as keys
      where keys.billing ->> 'stripeSubscriptionId' = p_subscription_id
      order by keys.created_at asc, keys.id asc limit 1 for share;
  end if;

  if v_key.id is null then
    -- Unrelated checkout/invoice events are not guessed into product evidence.
    return null;
  end if;
  v_api_key_id := v_key.id;

  v_acquisition_source := case v_key.acquisition_attribution ->> 'ref'
    when 'g1-claude-connector' then 'claude'
    when 'g1-claude-plugin' then 'claude'
    when 'g1-openai-plugin' then 'openai'
    else 'unknown'
  end;

  select array_agg(distinct grants.source order by grants.source)
    into v_connector_sources
  from public.mcp_oauth_grants as grants
  where grants.api_key_id = v_api_key_id
    and grants.source in ('claude','openai')
    and grants.approved_at <= p_occurred_at
    and (grants.revoked_at is null or grants.revoked_at >= p_occurred_at);
  v_connector_source := case coalesce(cardinality(v_connector_sources), 0)
    when 0 then 'unknown'
    when 1 then v_connector_sources[1]
    else 'multiple'
  end;

  if v_is_reversal then
    v_acquisition_source := v_parent.acquisition_source;
    v_connector_source := v_parent.connector_source;
  elsif p_kind = 'cash_collected' then
    -- invoice.paid and invoice.payment_succeeded describe the same cash. Their
    -- aliases must preserve the first recorded source even if a grant changes.
    select parent.* into v_parent
    from public.commercial_money_event_snapshots as parent
    where parent.kind = 'cash_collected'
      and parent.economic_object_id = p_economic_object_id
      and parent.livemode = p_livemode
    order by parent.recorded_at asc, parent.stripe_event_id asc limit 1;
    if found then
      if v_parent.api_key_id <> v_api_key_id or v_parent.currency <> p_currency then
        raise exception 'Commercial cash identity conflicts with an existing receipt';
      end if;
      v_acquisition_source := v_parent.acquisition_source;
      v_connector_source := v_parent.connector_source;
    end if;
  end if;

  insert into public.commercial_money_event_snapshots(
    stripe_event_id, stripe_event_type, economic_object_type,
    economic_object_id, api_key_id, product_id, kind, status,
    amount_minor, currency, livemode, occurred_at,
    acquisition_source, connector_source, checkout_session_id,
    stripe_subscription_id, stripe_invoice_id,
    stripe_payment_intent_id, stripe_charge_id
  ) values (
    p_stripe_event_id, p_stripe_event_type, p_economic_object_type,
    p_economic_object_id, v_api_key_id, p_product_id, p_kind, p_status,
    p_amount_minor, p_currency, p_livemode, p_occurred_at,
    v_acquisition_source, v_connector_source, p_checkout_session_id,
    p_subscription_id, p_invoice_id, p_payment_intent_id, p_charge_id
  ) returning * into v_created;

  delete from public.commercial_money_pending_reversals
    where stripe_event_id = p_stripe_event_id;

  if p_kind = 'cash_collected' then
    for v_pending in
      select pending.event_input as input
      from public.commercial_money_pending_reversals as pending
      where (p_payment_intent_id is not null and pending.stripe_payment_intent_id = p_payment_intent_id)
        or (p_charge_id is not null and pending.stripe_charge_id = p_charge_id)
      order by pending.stripe_event_id
    loop
      perform public.record_commercial_money_event_snapshot(
        v_pending.input->>'stripe_event_id',v_pending.input->>'stripe_event_type',
        v_pending.input->>'economic_object_type',v_pending.input->>'economic_object_id',
        v_pending.input->>'kind',v_pending.input->>'status',
        (v_pending.input->>'amount_minor')::bigint,v_pending.input->>'currency',
        v_pending.input->>'product_id',(v_pending.input->>'livemode')::boolean,
        (v_pending.input->>'occurred_at')::timestamptz,v_pending.input->>'api_key_id',
        v_pending.input->>'checkout_session_id',v_pending.input->>'subscription_id',
        v_pending.input->>'invoice_id',v_pending.input->>'payment_intent_id',
        v_pending.input->>'charge_id'
      );
    end loop;
  end if;

  return to_jsonb(v_created);
end;
$$;

revoke all on function public.record_commercial_money_event_snapshot(
  text,text,text,text,text,text,bigint,text,text,boolean,timestamptz,
  text,text,text,text,text,text
) from public, anon, authenticated;
grant execute on function public.record_commercial_money_event_snapshot(
  text,text,text,text,text,text,bigint,text,text,boolean,timestamptz,
  text,text,text,text,text,text
) to service_role;

create function public.get_connector_money_receipts()
returns table(
  money_receipt text,
  key_receipt text,
  subject_class text,
  acquisition_source text,
  connector_source text,
  kind text,
  status text,
  amount_minor bigint,
  currency text,
  livemode boolean,
  occurred_at timestamptz
)
language sql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
  with latest as (
    select distinct on (
      snapshots.kind,
      snapshots.economic_object_type,
      snapshots.economic_object_id
    ) snapshots.*
    from public.commercial_money_event_snapshots as snapshots
    order by
      snapshots.kind,
      snapshots.economic_object_type,
      snapshots.economic_object_id,
      snapshots.occurred_at desc,
      snapshots.recorded_at desc,
      snapshots.stripe_event_id desc
  )
  select
    'sfm_' || encode(
      digest(
        'sf-money-v1:' || latest.stripe_event_id || ':' || latest.kind,
        'sha256'
      ),
      'hex'
    ) as money_receipt,
    'sfk_' || encode(
      digest('sf-dir-key-v1:' || latest.api_key_id, 'sha256'),
      'hex'
    ) as key_receipt,
    coalesce(classification.subject_class, 'UNKNOWN') as subject_class,
    latest.acquisition_source,
    latest.connector_source,
    latest.kind,
    latest.status,
    latest.amount_minor,
    latest.currency,
    latest.livemode,
    latest.occurred_at
  from latest
  left join public.commercial_subject_classifications as classification
    on classification.api_key_id = latest.api_key_id
  order by latest.occurred_at asc, latest.stripe_event_id asc;
$$;

revoke all on function public.get_connector_money_receipts()
  from public, anon, authenticated;
grant execute on function public.get_connector_money_receipts()
  to service_role;

comment on function public.get_connector_money_receipts() is
  'Returns privacy-safe latest-state money receipts by currency and source. Gross checkout value and net-collected components remain separate; no recognized revenue is calculated.';

commit;
