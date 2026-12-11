begin;
set local lock_timeout='5s';
create table public.musa_managed_workspaces (
 tenant_id uuid primary key, owner_id uuid not null unique, key_id text not null unique references public.api_keys(id),
 created_at timestamptz not null default clock_timestamp()
);
alter table public.musa_managed_workspaces enable row level security;
revoke all on public.musa_managed_workspaces from public,anon,authenticated,service_role;
create function public.musa_managed_scope(p_tenant_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('tenantId',w.tenant_id,'ownerId',w.owner_id,'keyId',w.key_id)
 from public.musa_managed_workspaces w join public.api_keys k on k.id=w.key_id
 where w.tenant_id=p_tenant_id and k.user_id=w.owner_id and k.revoked_at is null;
$$;
create function public.musa_managed_scope_ensure(p_tenant_id uuid,p_name text,p_owner_id uuid,p_key_id text,p_key_hash text,p_fingerprint text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb; t timestamptz:=clock_timestamp();
begin
 if p_tenant_id is null or p_owner_id is null or length(btrim(p_name)) not between 1 and 160 or p_key_id !~ '^[a-f0-9]{24}$' or p_key_hash !~ '^[a-f0-9]{64}$' or p_fingerprint !~ '^[a-f0-9]{64}$' then raise exception 'Invalid managed scope'; end if;
 perform pg_advisory_xact_lock(hashtextextended('musa-managed:'||p_tenant_id::text,0));
 result:=public.musa_managed_scope(p_tenant_id);
 if result is not null then return result; end if;
 if exists(select 1 from public.musa_managed_workspaces where tenant_id=p_tenant_id) then raise exception 'Managed scope revoked'; end if;
 -- A service principal, not a fabricated auth account. Public Free limits; no trial or paid subscription.
 insert into public.api_keys(id,user_id,name,key_hash,key_fingerprint,key_prefix,billing,usage)
 values(p_key_id,p_owner_id,p_name,p_key_hash,p_fingerprint,'musa_managed',
 jsonb_build_object('plan','free','status','active','source','internal','updatedAt',t),
 jsonb_build_object('periodStart',to_char(date_trunc('month',t at time zone 'UTC'),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'publishAttempts',0,'platformTypes','[]'::jsonb,'updatedAt',t));
 insert into public.musa_managed_workspaces(tenant_id,owner_id,key_id) values(p_tenant_id,p_owner_id,p_key_id);
 return public.musa_managed_scope(p_tenant_id);
end $$;
-- Mark an unbound transaction only after the caller's fresh Musa authority has been verified.
create function public.musa_mark_oauth_transaction(p_state_hash text,p_owner_id uuid,p_key_id text,p_tenant_id uuid,p_actor_id uuid,p_attempt_token text) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if p_tenant_id is null or p_actor_id is null or p_attempt_token !~ '^[A-Za-z0-9_-]{43}$' then return false; end if;
 update public.provider_oauth_transactions set payload=payload||jsonb_build_object('musaTenantId',p_tenant_id,'musaActorId',p_actor_id,'musaAttemptToken',p_attempt_token)
 where state_hash=p_state_hash and consumed_at is null and bound_at is null and expires_at>clock_timestamp()
 and payload->>'ownerUserId'=p_owner_id::text and payload->>'apiKeyRecordId'=p_key_id and payload->>'returnTo'='/integrations/musa/return'
 and not(payload ? 'handoffMode') and not(payload ? 'musaTenantId');
 return found;
end $$;
create function public.musa_bind_oauth_transaction(p_state_hash text,p_browser_hash text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare r public.provider_oauth_transactions;
begin
 select * into r from public.provider_oauth_transactions where state_hash=p_state_hash for update;
 if not found or r.payload->>'musaTenantId' is null or r.payload->>'musaActorId' is null or r.payload->>'musaAttemptToken' is null then return null; end if;
 return public.bind_provider_oauth_transaction(p_state_hash,(r.payload->>'ownerUserId')::uuid,p_browser_hash);
end $$;
revoke all on function public.musa_managed_scope(uuid),public.musa_managed_scope_ensure(uuid,text,uuid,text,text,text),public.musa_mark_oauth_transaction(text,uuid,text,uuid,uuid,text),public.musa_bind_oauth_transaction(text,text) from public,anon,authenticated;
grant execute on function public.musa_managed_scope(uuid),public.musa_managed_scope_ensure(uuid,text,uuid,text,text,text),public.musa_mark_oauth_transaction(text,uuid,text,uuid,uuid,text),public.musa_bind_oauth_transaction(text,text) to service_role;
commit;
