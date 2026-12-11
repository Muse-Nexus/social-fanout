begin;
create table public.musa_account_inventory_approvals (
  user_id uuid not null,
  oauth_client_id text not null,
  approval_attempt_id uuid not null,
  scope_version text not null check(scope_version='accounts-v1'),
  approved_at timestamptz not null default clock_timestamp(),
  primary key(user_id,oauth_client_id)
);
alter table public.musa_account_inventory_approvals enable row level security;
revoke all on public.musa_account_inventory_approvals from public,anon,authenticated,service_role;
create function public.musa_inventory_allowed(p_user_id uuid,p_client_id text,p_grant_id uuid,p_attempt_id uuid)
returns boolean language sql stable security definer set search_path=pg_catalog as $$
  select exists(select 1 from public.musa_account_inventory_approvals a
    join public.mcp_oauth_grants g on g.user_id=a.user_id and g.oauth_client_id=a.oauth_client_id
      and g.approval_attempt_id=a.approval_attempt_id and g.revoked_at is null
    join public.musa_workspace_oauth_clients c on c.client_id=g.oauth_client_id
    where a.user_id=p_user_id and a.oauth_client_id=p_client_id and a.scope_version='accounts-v1' and g.id=p_grant_id and g.approval_attempt_id=p_attempt_id);
$$;
create function public.musa_inventory_approve(p_user_id uuid,p_client_id text,p_grant_id uuid,p_attempt_id uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare revision uuid;
begin
  select g.approval_attempt_id into revision from public.mcp_oauth_grants g
    join public.musa_workspace_oauth_clients c on c.client_id=g.oauth_client_id
    where g.user_id=p_user_id and g.oauth_client_id=p_client_id and g.revoked_at is null and g.id=p_grant_id and g.approval_attempt_id=p_attempt_id for update of g;
  if revision is null then return false; end if;
  insert into public.musa_account_inventory_approvals(user_id,oauth_client_id,approval_attempt_id,scope_version)
    values(p_user_id,p_client_id,revision,'accounts-v1')
    on conflict(user_id,oauth_client_id) do update set approval_attempt_id=excluded.approval_attempt_id,
      scope_version=excluded.scope_version,approved_at=clock_timestamp();
  return true;
end $$;
revoke all on function public.musa_inventory_allowed(uuid,text,uuid,uuid), public.musa_inventory_approve(uuid,text,uuid,uuid) from public,anon,authenticated;
grant execute on function public.musa_inventory_allowed(uuid,text,uuid,uuid), public.musa_inventory_approve(uuid,text,uuid,uuid) to service_role;
commit;
