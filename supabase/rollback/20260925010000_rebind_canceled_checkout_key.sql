-- Roll back the #313 app deploy first; rebound keys are left as they are.
-- Reinstalls the 20260907010000 body of fulfill_social_fanout_checkout_current
-- (same signature, grants and comment), so a key whose billing is canceled
-- refuses a different Checkout Session again. No api_keys row or paid receipt
-- is changed.
begin;
create or replace function public.fulfill_social_fanout_checkout_current(
  p_api_key_id text, p_user_id uuid, p_checkout_session_id text, p_plan text,
  p_stripe_customer_id text, p_stripe_subscription_id text, p_updated_at timestamptz,
  p_stripe_event_id text, p_paid_at timestamptz,
  p_current_status text, p_current_plan text, p_grace_until timestamptz
)
returns table(status text, api_key_id text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_key public.api_keys%rowtype;
  v_existing public.commercial_paid_entitlement_receipts%rowtype;
  v_status text := 'already_fulfilled';
begin
  if p_plan is null or p_plan not in ('starter','builder','pro')
    or p_current_status is null or p_current_status not in ('active','trialing','past_due','unpaid','canceled')
    or (p_current_plan is not null and p_current_plan not in ('starter','builder','pro'))
    or nullif(trim(p_checkout_session_id),'') is null
    or nullif(trim(p_stripe_customer_id),'') is null
    or nullif(trim(p_stripe_subscription_id),'') is null
    or p_updated_at is null or not isfinite(p_updated_at)
    or (p_grace_until is not null and (not isfinite(p_grace_until) or p_current_status <> 'past_due')) then
    raise exception 'Current Stripe checkout billing input is invalid';
  end if;
  if (p_stripe_event_id is null) <> (p_paid_at is null)
    or (p_stripe_event_id is not null and (
      nullif(trim(p_stripe_event_id),'') is null or length(p_stripe_event_id)>255
      or not isfinite(p_paid_at) or p_paid_at<=to_timestamp(0)
    )) then
    raise exception 'Paid entitlement receipt input is invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_checkout_session_id,0));
  select keys.* into v_key from public.api_keys as keys
    where keys.id=p_api_key_id and keys.user_id=p_user_id for update;
  if not found then
    raise exception 'Checkout API key is missing, revoked, or owned by another user';
  end if;

  if v_key.billing->>'checkoutSessionId' is not distinct from p_checkout_session_id then
    if v_key.billing->>'source' is distinct from 'stripe'
      or v_key.billing->>'stripeCustomerId' is distinct from p_stripe_customer_id
      or v_key.billing->>'stripeSubscriptionId' is distinct from p_stripe_subscription_id
      or (v_key.revoked_at is not null and p_stripe_event_id is null) then
      raise exception 'Checkout API key billing identity does not match';
    end if;
    -- The exact signed receipt may be repaired after revocation. It never
    -- restores access, and a repeated old checkout never overwrites billing.
  else
    if v_key.revoked_at is not null then
      raise exception 'Checkout API key is missing, revoked, or owned by another user';
    end if;
    if v_key.billing->>'checkoutSessionId' is not null
      or (v_key.billing->>'stripeSubscriptionId' is not null and v_key.billing->>'stripeSubscriptionId' is distinct from p_stripe_subscription_id)
      or (v_key.billing->>'stripeCustomerId' is not null and v_key.billing->>'stripeCustomerId' is distinct from p_stripe_customer_id) then
      raise exception 'Checkout API key is already bound to different paid billing';
    end if;
    update public.api_keys as keys set billing=jsonb_strip_nulls(
      ((coalesce(keys.billing,'{}'::jsonb)-'trialStartedAt'-'trialExpiresAt'-'graceUntil') || jsonb_build_object(
        'plan',coalesce(p_current_plan,p_plan),'status',p_current_status,'source','stripe',
        'checkoutSessionId',p_checkout_session_id,'stripeCustomerId',p_stripe_customer_id,
        'stripeSubscriptionId',p_stripe_subscription_id,'updatedAt',p_updated_at,'graceUntil',p_grace_until
      ))
    ) where keys.id=p_api_key_id;
    v_status := 'fulfilled';
  end if;

  if p_stripe_event_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('sf-paid-event:'||p_stripe_event_id,0));
    select receipts.* into v_existing from public.commercial_paid_entitlement_receipts as receipts
      where receipts.stripe_event_id=p_stripe_event_id or receipts.checkout_session_id=p_checkout_session_id limit 1;
    if found then
      if v_existing.stripe_event_id is distinct from p_stripe_event_id
        or v_existing.checkout_session_id is distinct from p_checkout_session_id
        or v_existing.api_key_id is distinct from p_api_key_id
        or v_existing.plan is distinct from p_plan
        or v_existing.paid_at is distinct from p_paid_at then
        raise exception 'Paid entitlement receipt conflicts with an existing receipt';
      end if;
    else
      insert into public.commercial_paid_entitlement_receipts(stripe_event_id,checkout_session_id,api_key_id,plan,paid_at)
        values(p_stripe_event_id,p_checkout_session_id,p_api_key_id,p_plan,p_paid_at);
    end if;
  end if;
  return query select v_status,p_api_key_id;
end;
$$;
revoke all on function public.fulfill_social_fanout_checkout_current(text,uuid,text,text,text,text,timestamptz,text,timestamptz,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.fulfill_social_fanout_checkout_current(text,uuid,text,text,text,text,timestamptz,text,timestamptz,text,text,timestamptz) to service_role;
comment on function public.fulfill_social_fanout_checkout_current(text,uuid,text,text,text,text,timestamptz,text,timestamptz,text,text,timestamptz)
  is 'Atomically records owned checkout payment evidence and initializes only first fulfillment with verified current Stripe billing. Exact replays never overwrite current entitlement.';
commit;
-- Reapply 20260925010000_rebind_canceled_checkout_key.sql to restore rebinding.
