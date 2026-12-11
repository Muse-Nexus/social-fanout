-- SOURCE-ONLY disposable fulfillment candidate. No production schema/activation.
-- The designated comp identity below is SYNTHETIC, never the live catalog UUID.
create table fb_lifecycle_private.fulfillment_admissions(pid integer not null,tx bigint not null,key_id text not null,owner_id uuid not null,protected boolean not null,primary key(pid,tx,key_id));
create table fb_lifecycle_private.fulfillment_shape(name text primary key,definition_hash text not null,function_oid oid);
create function fb_lifecycle_private.comp_billing_final(p_owner uuid,p_billing jsonb) returns jsonb language sql immutable set search_path=pg_catalog as $$
 select case when p_owner='81000000-0000-4000-8000-000000000009'::uuid then coalesce(p_billing,'{}'::jsonb)||jsonb_build_object('plan','builder','source','comp','status','active') else p_billing end
$$;
create function fb_lifecycle_private.project_key_final(p_row jsonb,p_billing jsonb) returns jsonb language sql immutable set search_path=pg_catalog as $$
 select p_row||jsonb_build_object('billing',fb_lifecycle_private.comp_billing_final((p_row->>'user_id')::uuid,p_billing))
$$;
create or replace function public.comp_test_account_billing() returns trigger language plpgsql security definer set search_path=pg_catalog as $$begin
 NEW.billing:=fb_lifecycle_private.comp_billing_final(NEW.user_id,NEW.billing);return NEW;
end$$;
-- Existing catalog-matched comp trigger is supplied by the disposable bootstrap.
-- Final guard runs after the approved comp transformer. Unknown future BEFORE
-- transformers invalidate readiness rather than silently changing ticket meaning.
drop trigger fb_lifecycle_guard on public.api_keys;
create trigger zz_fb_lifecycle_final_guard before insert or update or delete on public.api_keys for each row execute function fb_lifecycle_private.guard_write();
create function fb_lifecycle_private.apply_key_mutation(p_old public.api_keys,p_proposed jsonb,p_category text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$declare v_final jsonb;v_current public.api_keys;begin
 if p_category is null or p_category not in('key_billing','key_revoke') then raise exception 'facebook_fulfillment_mutation_invalid';end if;
 select * into v_current from public.api_keys where id=p_old.id for update;
 if coalesce((public.fb_lifecycle_fulfillment_readiness()->>'guardLast')::boolean,false) is not true then raise exception 'facebook_fulfillment_guard_shape_changed';end if;
 if coalesce((public.fb_lifecycle_readiness()->>'strictGuards')::boolean,false) is not true then raise exception 'facebook_fulfillment_guards_disabled';end if;
 if v_current.id is null or fb_lifecycle_private.authority_hash('api_keys',to_jsonb(v_current)) is distinct from fb_lifecycle_private.authority_hash('api_keys',to_jsonb(p_old)) or p_proposed->>'id' is distinct from p_old.id or p_proposed->>'user_id' is distinct from p_old.user_id::text or p_proposed->>'key_fingerprint' is distinct from p_old.key_fingerprint then raise exception 'facebook_fulfillment_source_changed';end if;
 v_final:=fb_lifecycle_private.project_key_final(p_proposed,(case when p_category='key_revoke' then p_old.billing else p_proposed->'billing' end));
 if fb_lifecycle_private.authority_hash('api_keys',to_jsonb(p_old))=fb_lifecycle_private.authority_hash('api_keys',v_final) then return false;end if;
 perform fb_lifecycle_private.ticket('api_keys',p_old.id,p_category,to_jsonb(p_old),v_final);perform fb_lifecycle_private.advance(p_old.user_id);
 if p_category='key_billing' then update public.api_keys set billing=p_proposed->'billing' where id=p_old.id;
 else update public.api_keys set revoked_at=(p_proposed->>'revoked_at')::timestamptz where id=p_old.id;end if;
 return true;
end$$;
create function fb_lifecycle_private.fulfillment_lock(p_key text,p_owner uuid,p_mode text,p_session text,p_plan text,p_customer text,p_subscription text,p_event text) returns void language plpgsql security definer set search_path=pg_catalog as $$declare v_initial public.api_keys;v_key public.api_keys;v_protected boolean;v_receipt_only boolean:=false;begin
 select * into v_initial from public.api_keys where id=p_key;
 if v_initial.id is null or v_initial.user_id is distinct from p_owner or p_owner is null then raise exception 'Checkout API key is missing, revoked, or owned by another user';end if;
 v_protected:=exists(select 1 from fb_lifecycle_private.owners where owner_id=p_owner) or exists(select 1 from public.connections where api_key_id=v_initial.key_fingerprint and provider in('meta','facebook_comments','facebook_messages'));
 if v_protected then perform 1 from fb_lifecycle_private.owners where owner_id=p_owner for update;if not found then raise exception 'facebook_lifecycle_scope_unavailable';end if;end if;
 -- Preserve session -> key -> paid-event ordering inside the existing financial bodies.
 perform pg_advisory_xact_lock(hashtextextended(p_session,0));select * into v_key from public.api_keys where id=p_key for update;
 if v_key.user_id is distinct from p_owner or v_key.id is null or v_key.key_fingerprint is distinct from v_initial.key_fingerprint then raise exception 'facebook_lifecycle_scope_changed';end if;
 if p_event is not null and v_key.billing->>'source'='stripe' and v_key.billing->>'checkoutSessionId'=p_session then
 if p_mode='current' then v_receipt_only:=v_key.billing->>'stripeCustomerId' is not distinct from p_customer and v_key.billing->>'stripeSubscriptionId' is not distinct from p_subscription;
 elsif p_mode='paid_receipt' then v_receipt_only:=v_key.billing->>'plan' is not distinct from p_plan;end if;end if;
 if v_protected and not v_receipt_only and (not exists(select 1 from fb_lifecycle_private.owners where owner_id=p_owner and phase='active') or not exists(select 1 from auth.users where id=p_owner and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))) then raise exception 'facebook_lifecycle_owner_unavailable';end if;
 insert into fb_lifecycle_private.fulfillment_admissions values(pg_backend_pid(),txid_current(),p_key,p_owner,v_protected) on conflict(pid,tx,key_id) do nothing;
 if not exists(select 1 from fb_lifecycle_private.fulfillment_admissions where pid=pg_backend_pid() and tx=txid_current() and key_id=p_key and owner_id=p_owner and protected=v_protected) then raise exception 'facebook_fulfillment_admission_changed';end if;
end$$;
create function fb_lifecycle_private.fulfillment_apply_billing(p_old public.api_keys,p_billing jsonb) returns void language plpgsql security definer set search_path=pg_catalog as $$declare a fb_lifecycle_private.fulfillment_admissions;begin
 select * into a from fb_lifecycle_private.fulfillment_admissions where pid=pg_backend_pid() and tx=txid_current() and key_id=p_old.id and owner_id=p_old.user_id;if not found then raise exception 'facebook_fulfillment_admission_required';end if;
 if a.protected then perform fb_lifecycle_private.apply_key_mutation(p_old,to_jsonb(p_old)||jsonb_build_object('billing',p_billing),'key_billing');
 else update public.api_keys set billing=p_billing where id=p_old.id;end if;
end$$;

-- Preserved catalog financial body; exact approved replacement spans in proof artifact.
CREATE OR REPLACE FUNCTION fb_lifecycle_private.fulfill_social_fanout_checkout_legacy(p_api_key_id text, p_user_id uuid, p_checkout_session_id text, p_plan text, p_stripe_customer_id text DEFAULT NULL::text, p_stripe_subscription_id text DEFAULT NULL::text, p_updated_at timestamp with time zone DEFAULT now())
 RETURNS TABLE(status text, api_key_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  perform fb_lifecycle_private.fulfillment_apply_billing(v_key, jsonb_strip_nulls(
    (
      coalesce(v_key.billing, '{}'::jsonb)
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
  ));

  return query select 'fulfilled'::text, p_api_key_id;
end;
$function$;

-- Preserved catalog financial body; exact approved replacement spans in proof artifact.
CREATE OR REPLACE FUNCTION fb_lifecycle_private.fulfill_social_fanout_checkout_current_legacy(p_api_key_id text, p_user_id uuid, p_checkout_session_id text, p_plan text, p_stripe_customer_id text, p_stripe_subscription_id text, p_updated_at timestamp with time zone, p_stripe_event_id text, p_paid_at timestamp with time zone, p_current_status text, p_current_plan text, p_grace_until timestamp with time zone)
 RETURNS TABLE(status text, api_key_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_key public.api_keys%rowtype;
  v_existing public.commercial_paid_entitlement_receipts%rowtype;
  v_status text := 'already_fulfilled';
  v_billing_updated_at timestamptz;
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
      -- Stripe never revives a canceled subscription, so a key whose paid
      -- billing ended may be checked out again and rebound. Live billing
      -- (active, trialing, past_due, unpaid) is never replaced.
      if v_key.billing->>'status' is distinct from 'canceled' then
        raise exception 'Checkout API key is already bound to different paid billing';
      end if;
      -- A checkout whose subscription is canceled too (for example an older
      -- session replayed after the key was rebound and canceled again) has
      -- nothing live to bind. Keep billing and write no receipt for it.
      if p_current_status = 'canceled' then
        return query select v_status,p_api_key_id;
        return;
      end if;
      -- A signed payment older than the key's current billing never takes the
      -- key back. Unreadable stored timestamps skip this check.
      if p_paid_at is not null then
        begin
          v_billing_updated_at := (v_key.billing->>'updatedAt')::timestamptz;
        exception when data_exception then
          v_billing_updated_at := null;
        end;
        if v_billing_updated_at is not null and p_paid_at < v_billing_updated_at then
          raise exception 'Checkout API key is already bound to newer paid billing';
        end if;
      end if;
    end if;
    perform fb_lifecycle_private.fulfillment_apply_billing(v_key, jsonb_strip_nulls(
      ((coalesce(v_key.billing,'{}'::jsonb)-'trialStartedAt'-'trialExpiresAt'-'graceUntil') || jsonb_build_object(
        'plan',coalesce(p_current_plan,p_plan),'status',p_current_status,'source','stripe',
        'checkoutSessionId',p_checkout_session_id,'stripeCustomerId',p_stripe_customer_id,
        'stripeSubscriptionId',p_stripe_subscription_id,'updatedAt',p_updated_at,'graceUntil',p_grace_until
      ))
    ));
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
$function$;

-- Preserved catalog financial body; exact approved replacement spans in proof artifact.
CREATE OR REPLACE FUNCTION fb_lifecycle_private.fulfill_social_fanout_checkout_with_paid_receipt_legacy(p_api_key_id text, p_user_id uuid, p_checkout_session_id text, p_plan text, p_stripe_customer_id text DEFAULT NULL::text, p_stripe_subscription_id text DEFAULT NULL::text, p_updated_at timestamp with time zone DEFAULT now(), p_stripe_event_id text DEFAULT NULL::text, p_paid_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS TABLE(status text, api_key_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
    from fb_lifecycle_private.fulfill_social_fanout_checkout_legacy(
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
$function$;

create or replace function public.fb_lifecycle_revoke_key(p_key_id text,p_owner_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;o uuid;stamp timestamptz:=clock_timestamp();begin
 select * into k from public.api_keys where id=p_key_id;if not found then return jsonb_build_object('handled',true,'changed',0);end if;
 if not exists(select 1 from fb_lifecycle_private.owners where owner_id=k.user_id) and not exists(select 1 from public.connections where api_key_id=k.key_fingerprint and provider in('meta','facebook_comments','facebook_messages')) then return jsonb_build_object('handled',false);end if;
 o:=k.user_id;if p_owner_id is not null and o is distinct from p_owner_id then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.lock_owner(o);select * into k from public.api_keys where id=p_key_id for update;
 if not found or k.user_id is distinct from o then raise exception 'facebook_lifecycle_scope_changed';end if;
 if k.revoked_at is not null then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.apply_key_mutation(k,to_jsonb(k)||jsonb_build_object('revoked_at',stamp),'key_revoke');return jsonb_build_object('handled',true,'changed',1);
end$$;

create or replace function public.fb_lifecycle_compare_billing(p_key_id text,p_owner_id uuid,p_previous_billing jsonb,p_billing jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;o uuid;begin
 select * into k from public.api_keys where id=p_key_id;if not found then return jsonb_build_object('handled',true,'changed',0);end if;
 if not exists(select 1 from fb_lifecycle_private.owners where owner_id=k.user_id) and not exists(select 1 from public.connections where api_key_id=k.key_fingerprint and provider in('meta','facebook_comments','facebook_messages')) then return jsonb_build_object('handled',false);end if;
 o:=k.user_id;if o is distinct from p_owner_id or jsonb_typeof(p_billing) is distinct from 'object' then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.lock_owner(o);select * into k from public.api_keys where id=p_key_id for update;
 if not found or k.user_id is distinct from o or k.revoked_at is not null or k.billing is distinct from p_previous_billing then return jsonb_build_object('handled',true,'changed',0);end if;
 if not fb_lifecycle_private.apply_key_mutation(k,to_jsonb(k)||jsonb_build_object('billing',p_billing),'key_billing') then return jsonb_build_object('handled',true,'changed',0);end if;return jsonb_build_object('handled',true,'changed',1);
end$$;

CREATE OR REPLACE FUNCTION public.fulfill_social_fanout_checkout(p_api_key_id text, p_user_id uuid, p_checkout_session_id text, p_plan text, p_stripe_customer_id text DEFAULT NULL::text, p_stripe_subscription_id text DEFAULT NULL::text, p_updated_at timestamp with time zone DEFAULT now())
 RETURNS TABLE(status text, api_key_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
 perform fb_lifecycle_private.fulfillment_lock(p_api_key_id,p_user_id,'base',p_checkout_session_id,p_plan,p_stripe_customer_id,p_stripe_subscription_id,null);
 return query select * from fb_lifecycle_private.fulfill_social_fanout_checkout_legacy(p_api_key_id,p_user_id,p_checkout_session_id,p_plan,p_stripe_customer_id,p_stripe_subscription_id,p_updated_at);
 delete from fb_lifecycle_private.fulfillment_admissions where pid=pg_backend_pid() and tx=txid_current() and key_id=p_api_key_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.fulfill_social_fanout_checkout_current(p_api_key_id text, p_user_id uuid, p_checkout_session_id text, p_plan text, p_stripe_customer_id text, p_stripe_subscription_id text, p_updated_at timestamp with time zone, p_stripe_event_id text, p_paid_at timestamp with time zone, p_current_status text, p_current_plan text, p_grace_until timestamp with time zone)
 RETURNS TABLE(status text, api_key_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
 perform fb_lifecycle_private.fulfillment_lock(p_api_key_id,p_user_id,'current',p_checkout_session_id,p_plan,p_stripe_customer_id,p_stripe_subscription_id,p_stripe_event_id);
 return query select * from fb_lifecycle_private.fulfill_social_fanout_checkout_current_legacy(p_api_key_id,p_user_id,p_checkout_session_id,p_plan,p_stripe_customer_id,p_stripe_subscription_id,p_updated_at,p_stripe_event_id,p_paid_at,p_current_status,p_current_plan,p_grace_until);
 delete from fb_lifecycle_private.fulfillment_admissions where pid=pg_backend_pid() and tx=txid_current() and key_id=p_api_key_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.fulfill_social_fanout_checkout_with_paid_receipt(p_api_key_id text, p_user_id uuid, p_checkout_session_id text, p_plan text, p_stripe_customer_id text DEFAULT NULL::text, p_stripe_subscription_id text DEFAULT NULL::text, p_updated_at timestamp with time zone DEFAULT now(), p_stripe_event_id text DEFAULT NULL::text, p_paid_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS TABLE(status text, api_key_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
 perform fb_lifecycle_private.fulfillment_lock(p_api_key_id,p_user_id,'paid_receipt',p_checkout_session_id,p_plan,p_stripe_customer_id,p_stripe_subscription_id,p_stripe_event_id);
 return query select * from fb_lifecycle_private.fulfill_social_fanout_checkout_with_paid_receipt_legacy(p_api_key_id,p_user_id,p_checkout_session_id,p_plan,p_stripe_customer_id,p_stripe_subscription_id,p_updated_at,p_stripe_event_id,p_paid_at);
 delete from fb_lifecycle_private.fulfillment_admissions where pid=pg_backend_pid() and tx=txid_current() and key_id=p_api_key_id;
end;
$function$;
create function public.fb_lifecycle_fulfill_checkout(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare v_rows jsonb;v_error text;begin
 if jsonb_typeof(p_input) is distinct from 'object' or octet_length(p_input::text)>16384 or p_input->>'mode' is null or p_input->>'mode' not in('current','paid_receipt') or exists(select 1 from jsonb_object_keys(p_input) x where x not in('mode','apiKeyId','ownerId','checkoutSessionId','plan','stripeCustomerId','stripeSubscriptionId','updatedAt','stripeEventId','paidAt','currentStatus','currentPlan','graceUntil')) then raise exception 'facebook_fulfillment_input_invalid';end if;
 if exists(select 1 from unnest(array['mode','apiKeyId','ownerId','checkoutSessionId','plan','updatedAt']) f where jsonb_typeof(p_input->f) is distinct from 'string')
 or exists(select 1 from unnest(array['stripeCustomerId','stripeSubscriptionId','stripeEventId','paidAt','currentPlan','graceUntil']) f where p_input ? f and jsonb_typeof(p_input->f) not in('string','null'))
 or (p_input->>'mode'='current' and jsonb_typeof(p_input->'currentStatus') is distinct from 'string')
 or (p_input->>'mode'='paid_receipt' and (p_input ? 'currentStatus' or p_input ? 'currentPlan' or p_input ? 'graceUntil')) then raise exception 'facebook_fulfillment_input_invalid';end if;
 begin
 if p_input->>'mode'='current' then
 select jsonb_agg(to_jsonb(result)) into v_rows from public.fulfill_social_fanout_checkout_current(p_input->>'apiKeyId',(p_input->>'ownerId')::uuid,p_input->>'checkoutSessionId',p_input->>'plan',p_input->>'stripeCustomerId',p_input->>'stripeSubscriptionId',(p_input->>'updatedAt')::timestamptz,p_input->>'stripeEventId',(p_input->>'paidAt')::timestamptz,p_input->>'currentStatus',p_input->>'currentPlan',(p_input->>'graceUntil')::timestamptz) result;
 else
 select jsonb_agg(to_jsonb(result)) into v_rows from public.fulfill_social_fanout_checkout_with_paid_receipt(p_input->>'apiKeyId',(p_input->>'ownerId')::uuid,p_input->>'checkoutSessionId',p_input->>'plan',p_input->>'stripeCustomerId',p_input->>'stripeSubscriptionId',(p_input->>'updatedAt')::timestamptz,p_input->>'stripeEventId',(p_input->>'paidAt')::timestamptz) result;
 end if;
 exception when sqlstate 'P0001' then
 get stacked diagnostics v_error=MESSAGE_TEXT;
 if v_error in('Checkout API key is already bound to different paid billing','Checkout API key is already bound to a different paid session') then return jsonb_build_object('handled',true,'conflict','bound_to_other_session');
 elsif v_error='Checkout API key is already bound to newer paid billing' then return jsonb_build_object('handled',true,'conflict','bound_to_newer_billing');else raise;end if;
 end;
 return jsonb_build_object('handled',true,'rows',v_rows);
end$$;
-- Capture exact source definitions/order in this disposable installation. A later
-- row transformer or changed projection/guard invalidates readiness.
set search_path=pg_catalog;
insert into fb_lifecycle_private.fulfillment_shape
 select 'api_key_before_triggers',encode(sha256(convert_to(string_agg(pg_get_triggerdef(t.oid),E'\n' order by t.tgname),'UTF8')),'hex'),null::oid from pg_trigger t where t.tgrelid='public.api_keys'::regclass and not t.tgisinternal and (t.tgtype&2)=2;
insert into fb_lifecycle_private.fulfillment_shape select p.oid::text,encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex'),p.oid from pg_proc p where p.oid in('fb_lifecycle_private.project_key_final(jsonb,jsonb)'::regprocedure,'fb_lifecycle_private.comp_billing_final(uuid,jsonb)'::regprocedure,'fb_lifecycle_private.guard_write()'::regprocedure,'public.comp_test_account_billing()'::regprocedure,to_regprocedure('publish_quota_private.usage_guard()'));
create function public.fb_lifecycle_fulfillment_readiness() returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('schemaVersion',1,'guardLast',
 (select count(*) between 2 and 3 and bool_and(t.tgenabled='O' and t.tgqual is null and (
 (t.tgname='trg_comp_test_account_billing' and t.tgfoid='public.comp_test_account_billing()'::regprocedure and t.tgtype=23 and t.tgattr::text='')
 or (t.tgname='zz_fb_lifecycle_final_guard' and t.tgfoid='fb_lifecycle_private.guard_write()'::regprocedure and t.tgtype=31 and t.tgattr::text='')
 or (t.tgname='publish_quota_usage_guard' and t.tgfoid=to_regprocedure('publish_quota_private.usage_guard()') and t.tgtype=23 and t.tgattr::text=(select attnum::text from pg_attribute where attrelid='public.api_keys'::regclass and attname='usage'))
 )) from pg_trigger t where t.tgrelid='public.api_keys'::regclass and not t.tgisinternal and (t.tgtype&2)=2)
 and exists(select 1 from pg_trigger where tgrelid='public.api_keys'::regclass and tgname='trg_comp_test_account_billing')
 and exists(select 1 from pg_trigger where tgrelid='public.api_keys'::regclass and tgname='zz_fb_lifecycle_final_guard' and tgfoid='fb_lifecycle_private.guard_write()'::regprocedure and tgtype=31)
 and exists(select 1 from fb_lifecycle_private.fulfillment_shape where name='api_key_before_triggers' and definition_hash=(select encode(sha256(convert_to(string_agg(pg_get_triggerdef(t.oid),E'\n' order by t.tgname),'UTF8')),'hex') from pg_trigger t where t.tgrelid='public.api_keys'::regclass and not t.tgisinternal and (t.tgtype&2)=2))
 and not exists(select 1 from fb_lifecycle_private.fulfillment_shape s left join pg_proc p on p.oid=s.function_oid where s.name<>'api_key_before_triggers' and (p.oid is null or s.definition_hash<>encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex'))),
 'coverageComplete',false,'databaseIncarnation','disposable-fixture','deploymentGeneration','fulfillment-incomplete')
$$;
alter table fb_lifecycle_private.fulfillment_admissions enable row level security;
alter table fb_lifecycle_private.fulfillment_shape enable row level security;
revoke all on fb_lifecycle_private.fulfillment_admissions,fb_lifecycle_private.fulfillment_shape from public,anon,authenticated,service_role;
revoke all on all functions in schema fb_lifecycle_private from public,anon,authenticated,service_role;
revoke all on function public.fb_lifecycle_fulfill_checkout(jsonb),public.fb_lifecycle_fulfillment_readiness() from public,anon,authenticated;
grant execute on function public.fb_lifecycle_fulfill_checkout(jsonb),public.fb_lifecycle_fulfillment_readiness() to service_role;

-- Existing startup readiness, not an unused auxiliary signal, fails on shape drift.
alter function public.fb_lifecycle_readiness() rename to fb_lifecycle_readiness_before_fulfillment;
alter function public.fb_lifecycle_readiness_before_fulfillment() set schema fb_lifecycle_private;
create function public.fb_lifecycle_readiness() returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select fb_lifecycle_private.fb_lifecycle_readiness_before_fulfillment()||jsonb_build_object('strictGuards',coalesce((fb_lifecycle_private.fb_lifecycle_readiness_before_fulfillment()->>'strictGuards')::boolean,false) and coalesce((public.fb_lifecycle_fulfillment_readiness()->>'guardLast')::boolean,false),'coverageComplete',false)
$$;
revoke all on function fb_lifecycle_private.fb_lifecycle_readiness_before_fulfillment() from public,anon,authenticated,service_role;
revoke all on function public.fb_lifecycle_readiness() from public,anon,authenticated;
grant execute on function public.fb_lifecycle_readiness() to service_role;
