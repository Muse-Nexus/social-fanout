-- Foundation only: expired, failed and legacy claims require review, never auto-replay.
-- Deploy only with the claim-aware handler; direct legacy writes are revoked.
begin;
alter table public.billing_webhook_events
  add column claim_token uuid,
  add column claim_generation bigint not null default 0 check (claim_generation >= 0),
  add column lease_expires_at timestamptz,
  add column attempt_count integer not null default 0 check (attempt_count >= 0),
  add column payload_fingerprint text,
  add column outcome jsonb;

create function public.claim_billing_webhook_event(p_event_id text,p_type text,p_fingerprint text,p_lease_seconds integer default 120)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v public.billing_webhook_events%rowtype; inserted integer; token uuid; stamp timestamptz;
begin
 if nullif(btrim(p_event_id),'') is null or length(p_event_id)>255
   or nullif(btrim(p_type),'') is null or length(p_type)>255
   or p_fingerprint is null or p_fingerprint !~ '^[a-f0-9]{64}$'
   or p_lease_seconds is null or p_lease_seconds not between 30 and 300 then
   raise exception 'Invalid billing event claim input';
 end if;
 insert into public.billing_webhook_events(event_id,type,status)
 values(p_event_id,p_type,'processing') on conflict(event_id) do nothing;
 get diagnostics inserted=row_count;
 select * into v from public.billing_webhook_events where event_id=p_event_id for update;
 stamp:=clock_timestamp();
 if v.type is distinct from p_type or (v.payload_fingerprint is not null and v.payload_fingerprint is distinct from p_fingerprint) then
   return jsonb_build_object('action','needs_review','reason','identity_conflict');
 end if;
 if inserted=0 then
   if v.status='processed' then return jsonb_build_object('action','processed','outcome',v.outcome,'affectedApiKeys',v.affected_api_keys); end if;
   if v.status='failed' then return jsonb_build_object('action','needs_review','reason','prior_failure'); end if;
   if v.claim_token is null or v.payload_fingerprint is null or v.lease_expires_at is null then
     return jsonb_build_object('action','needs_review','reason','legacy_claim');
   end if;
   if v.lease_expires_at<=stamp then return jsonb_build_object('action','needs_review','reason','expired_claim'); end if;
   return jsonb_build_object('action','busy','leaseExpiresAt',v.lease_expires_at);
 end if;
 token:=gen_random_uuid();
 update public.billing_webhook_events set claim_token=token,claim_generation=1,attempt_count=1,
 payload_fingerprint=p_fingerprint,lease_expires_at=stamp+make_interval(secs=>p_lease_seconds),updated_at=stamp
 where event_id=p_event_id;
 return jsonb_build_object('action','acquired','claim',jsonb_build_object('eventId',p_event_id,'token',token,'generation',1));
end $$;

create function public.renew_billing_webhook_claim(p_event_id text,p_token uuid,p_generation bigint,p_lease_seconds integer default 120)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare v public.billing_webhook_events%rowtype; stamp timestamptz;
begin
 if p_lease_seconds is null or p_lease_seconds not between 30 and 300 then raise exception 'Invalid billing claim lease'; end if;
 select * into v from public.billing_webhook_events where event_id=p_event_id for update;
 stamp:=clock_timestamp();
 if not found or v.status<>'processing' or v.claim_token is distinct from p_token
 or v.claim_generation is distinct from p_generation or v.lease_expires_at is null or v.lease_expires_at<=stamp then return false; end if;
 update public.billing_webhook_events set lease_expires_at=stamp+make_interval(secs=>p_lease_seconds),updated_at=stamp where event_id=p_event_id;
 return true;
end $$;

create function public.finish_billing_webhook_claim(p_event_id text,p_token uuid,p_generation bigint,p_success boolean,p_affected integer default 0,p_outcome text default 'completed')
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare v public.billing_webhook_events%rowtype; stamp timestamptz;
begin
 if p_success is null or p_affected is null or p_affected<0 or p_outcome is null
 or p_outcome not in ('completed','payment_pending','checkout_superseded','not_applicable') then raise exception 'Invalid billing claim outcome'; end if;
 select * into v from public.billing_webhook_events where event_id=p_event_id for update;
 stamp:=clock_timestamp();
 if not found or v.status<>'processing' or v.claim_token is distinct from p_token
 or v.claim_generation is distinct from p_generation or v.lease_expires_at is null or v.lease_expires_at<=stamp then return false; end if;
 update public.billing_webhook_events set status=case when p_success then 'processed' else 'failed' end,
 affected_api_keys=p_affected,outcome=case when p_success then jsonb_build_object('reason',p_outcome) else null end,
 error_message=case when p_success then null else 'processing_failed' end,
 processed_at=case when p_success then stamp else null end,updated_at=stamp,lease_expires_at=null
 where event_id=p_event_id;
 return true;
end $$;

alter table public.billing_webhook_events enable row level security;
revoke all on public.billing_webhook_events from public,anon,authenticated,service_role;
grant select on public.billing_webhook_events to service_role;
revoke all on function public.claim_billing_webhook_event(text,text,text,integer),public.renew_billing_webhook_claim(text,uuid,bigint,integer),public.finish_billing_webhook_claim(text,uuid,bigint,boolean,integer,text) from public,anon,authenticated;
grant execute on function public.claim_billing_webhook_event(text,text,text,integer),public.renew_billing_webhook_claim(text,uuid,bigint,integer),public.finish_billing_webhook_claim(text,uuid,bigint,boolean,integer,text) to service_role;
commit;
