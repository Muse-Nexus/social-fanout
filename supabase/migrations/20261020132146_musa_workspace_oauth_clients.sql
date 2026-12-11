begin;
create table public.musa_workspace_oauth_clients(
 tenant_id uuid primary key,
 client_id text unique,
 lease_id uuid not null default gen_random_uuid(),
 created_at timestamptz not null default clock_timestamp(),
 lease_expires_at timestamptz not null default clock_timestamp()+interval '30 seconds',
 constraint musa_client_shape check(client_id is null or client_id ~* '^[a-f0-9-]{36}$')
);
alter table public.musa_workspace_oauth_clients enable row level security;
revoke all on public.musa_workspace_oauth_clients from public,anon,authenticated,service_role;
create function public.musa_oauth_client_claim(p_tenant_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare c public.musa_workspace_oauth_clients;
begin
 if p_tenant_id is null then raise exception 'Musa tenant required'; end if;
 perform pg_advisory_xact_lock(hashtextextended('musa-client:'||p_tenant_id::text,0));
 select * into c from public.musa_workspace_oauth_clients where tenant_id=p_tenant_id for update;
 if found then
  if c.client_id is not null then return jsonb_build_object('status','ready','clientId',c.client_id); end if;
  return jsonb_build_object('status',case when c.lease_expires_at>clock_timestamp() then 'busy' else 'uncertain' end,'leaseId',c.lease_id);
 end if;
 insert into public.musa_workspace_oauth_clients(tenant_id) values(p_tenant_id) returning * into c;
 return jsonb_build_object('status','create','leaseId',c.lease_id);
end $$;
create function public.musa_oauth_client_finish(p_tenant_id uuid,p_lease_id uuid,p_client_id text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
 if p_client_id is null or p_client_id !~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' then raise exception 'Invalid client'; end if;
 update public.musa_workspace_oauth_clients set client_id=p_client_id where tenant_id=p_tenant_id and lease_id=p_lease_id and (client_id is null or client_id=p_client_id);
 return found;
end $$;
create function public.musa_oauth_client_tenant(p_client_id text)
returns uuid language sql stable security definer set search_path=pg_catalog as $$
 select tenant_id from public.musa_workspace_oauth_clients where client_id=p_client_id
$$;
revoke all on function public.musa_oauth_client_claim(uuid),public.musa_oauth_client_finish(uuid,uuid,text),public.musa_oauth_client_tenant(text) from public,anon,authenticated,service_role;
grant execute on function public.musa_oauth_client_claim(uuid),public.musa_oauth_client_finish(uuid,uuid,text),public.musa_oauth_client_tenant(text) to service_role;
commit;
