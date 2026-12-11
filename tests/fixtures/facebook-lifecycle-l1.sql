-- DISPOSABLE L1 ENFORCEMENT. NOT a production migration. Coverage deliberately incomplete.
create schema fb_lifecycle_private;
create table fb_lifecycle_private.config(singleton boolean primary key default true check(singleton),strict_guards boolean not null,coverage_complete boolean not null);
insert into fb_lifecycle_private.config values(true,true,false);
create table fb_lifecycle_private.owners(owner_id uuid primary key,epoch bigint not null default 0,phase text not null default 'active' check(phase in('active','draining','sealed')));
create table fb_lifecycle_private.operations(id uuid primary key,owner_id uuid not null,epoch bigint not null,state text not null check(state in('acquired','dispatched','unknown','settled')),expires_at timestamptz not null);
-- Private one-use transaction capability. No service-callable mint/SET-GUC shortcut.
create table fb_lifecycle_private.write_tickets(pid integer not null,tx bigint not null,resource text not null,resource_id text not null,category text not null,old_owner uuid,new_owner uuid,old_hash text not null,new_hash text not null,primary key(pid,tx,resource,resource_id,category));
create function fb_lifecycle_private.authority_hash(p_resource text,p_row jsonb) returns text language sql immutable set search_path=pg_catalog as $$
 select encode(sha256(convert_to(case when p_resource='connections' then jsonb_build_array(p_row->'id',p_row->'api_key_id',p_row->'provider',p_row->'status',p_row->'credentials')::text else jsonb_build_array(p_row->'id',p_row->'user_id',p_row->'key_fingerprint',p_row->'revoked_at',p_row->'billing')::text end,'UTF8')),'hex')
$$;
create function fb_lifecycle_private.row_owner(p_resource text,p_row jsonb) returns uuid language sql stable security definer set search_path=pg_catalog as $$
 select case when p_resource='api_keys' then (p_row->>'user_id')::uuid else (select user_id from public.api_keys where key_fingerprint=p_row->>'api_key_id') end
$$;
create function fb_lifecycle_private.guard_write() returns trigger language plpgsql security definer set search_path=pg_catalog,fb_lifecycle_private as $$
declare oldrow jsonb:=case when tg_op='INSERT' then '{}'::jsonb else to_jsonb(old) end;newrow jsonb:=case when tg_op='DELETE' then '{}'::jsonb else to_jsonb(new) end;protected boolean;v_resource_id text;oldowner uuid;newowner uuid;n integer;v_category text;begin
 if not (select strict_guards from fb_lifecycle_private.config where singleton) then if tg_op='DELETE' then return old;else return new;end if;end if;
 oldowner:=fb_lifecycle_private.row_owner(tg_table_name,oldrow);newowner:=fb_lifecycle_private.row_owner(tg_table_name,newrow);
 if tg_table_name='connections' then protected:=coalesce(oldrow->>'provider','') in('meta','facebook_comments','facebook_messages') or coalesce(newrow->>'provider','') in('meta','facebook_comments','facebook_messages');
 else protected:=exists(select 1 from fb_lifecycle_private.owners where owner_id in(oldowner,newowner)) or exists(select 1 from public.connections where api_key_id in(oldrow->>'key_fingerprint',newrow->>'key_fingerprint') and provider in('meta','facebook_comments','facebook_messages'));end if;
 if not protected or (tg_op='UPDATE' and fb_lifecycle_private.authority_hash(tg_table_name,oldrow)=fb_lifecycle_private.authority_hash(tg_table_name,newrow)) then if tg_op='DELETE' then return old;else return new;end if;end if;
 v_resource_id:=coalesce(newrow->>'id',oldrow->>'id');v_category:=case when tg_table_name='connections' then 'credentials_cas' when oldrow->'revoked_at' is distinct from newrow->'revoked_at' then 'key_revoke' else 'key_billing' end;
 -- Deliberately NO owner lock here: a row trigger may already hold the resource lock.
 delete from fb_lifecycle_private.write_tickets where pid=pg_backend_pid() and tx=txid_current() and resource=tg_table_name and write_tickets.resource_id=v_resource_id and write_tickets.category=v_category and old_owner is not distinct from oldowner and new_owner is not distinct from newowner and old_hash=fb_lifecycle_private.authority_hash(tg_table_name,oldrow) and new_hash=fb_lifecycle_private.authority_hash(tg_table_name,newrow);
 get diagnostics n=row_count;if n<>1 then raise exception 'facebook_lifecycle_unsupported_write' using errcode='P0001';end if;
 if tg_op='DELETE' then return old;else return new;end if;
end$$;
create trigger fb_lifecycle_guard before insert or update or delete on public.connections for each row execute function fb_lifecycle_private.guard_write();
create trigger fb_lifecycle_guard before insert or update or delete on public.api_keys for each row execute function fb_lifecycle_private.guard_write();
create function fb_lifecycle_private.lock_owner(p_owner uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$begin
 perform 1 from fb_lifecycle_private.owners where owner_id=p_owner and phase='active' for update;if not found then raise exception 'facebook_lifecycle_scope_unavailable';end if;
 -- Nonlocking auth-user read avoids reverse auth.users row-lock ordering.
 if not exists(select 1 from auth.users where id=p_owner and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp())) then raise exception 'facebook_lifecycle_owner_unavailable';end if;
end$$;
create function fb_lifecycle_private.advance(p_owner uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$begin
 update fb_lifecycle_private.owners set epoch=epoch+1 where owner_id=p_owner;
 update fb_lifecycle_private.operations set state='settled' where owner_id=p_owner and state='acquired';
 -- Dispatched/unknown remain unresolved regardless of expires_at.
end$$;
create function fb_lifecycle_private.ticket(p_resource text,p_id text,p_category text,p_old jsonb,p_new jsonb) returns void language sql security definer set search_path=pg_catalog as $$
 insert into fb_lifecycle_private.write_tickets values(pg_backend_pid(),txid_current(),p_resource,p_id,p_category,fb_lifecycle_private.row_owner(p_resource,p_old),fb_lifecycle_private.row_owner(p_resource,p_new),fb_lifecycle_private.authority_hash(p_resource,p_old),fb_lifecycle_private.authority_hash(p_resource,p_new))
$$;
create function public.fb_lifecycle_readiness() returns jsonb language sql security definer set search_path=pg_catalog as $$select jsonb_build_object('schemaVersion',1,'strictGuards',strict_guards,'coverageComplete',coverage_complete,'databaseIncarnation','disposable-fixture','deploymentGeneration','l1-incomplete') from fb_lifecycle_private.config where singleton$$;

-- Narrow typed CAS: only credential JSON can change, never owner/provider/resource identity.
create function public.fb_lifecycle_compare_credentials(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare c public.connections;k public.api_keys;o uuid;nextrow jsonb;begin
 select * into c from public.connections where id=(p_input->>'id')::uuid;
 if not found then return jsonb_build_object('handled',true,'changed',0);end if;
 if c.provider not in('meta','facebook_comments','facebook_messages') then return jsonb_build_object('handled',false);end if;
 if jsonb_typeof(p_input->'expected') is distinct from 'object' or p_input->'expected'='{}'::jsonb or jsonb_typeof(p_input->'patch') is distinct from 'object' or c.api_key_id is distinct from p_input#>>'{scope,apiKeyId}' or c.provider is distinct from p_input#>>'{scope,provider}' then raise exception 'facebook_lifecycle_binding_required';end if;
 select * into k from public.api_keys where key_fingerprint=c.api_key_id;o:=k.user_id;perform fb_lifecycle_private.lock_owner(o);
 select * into k from public.api_keys where id=k.id for update;
 if not found or k.user_id is distinct from o or k.revoked_at is not null or k.key_fingerprint is distinct from p_input#>>'{scope,apiKeyId}' then raise exception 'facebook_lifecycle_scope_changed';end if;
 select * into c from public.connections where id=(p_input->>'id')::uuid and api_key_id=k.key_fingerprint and provider=p_input#>>'{scope,provider}' and status='active' for update;
 if not found or not (c.credentials @> (p_input->'expected')) then return jsonb_build_object('handled',true,'changed',0);end if;
 nextrow:=to_jsonb(c)||jsonb_build_object('credentials',c.credentials||(p_input->'patch'));
 if fb_lifecycle_private.authority_hash('connections',to_jsonb(c)) is not distinct from fb_lifecycle_private.authority_hash('connections',nextrow) then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.ticket('connections',c.id::text,'credentials_cas',to_jsonb(c),nextrow);
 perform fb_lifecycle_private.advance(o);
 update public.connections set credentials=c.credentials||(p_input->'patch'),updated_at=clock_timestamp() where id=c.id;
 return jsonb_build_object('handled',true,'changed',1);
end$$;
create function public.fb_lifecycle_revoke_key(p_key_id text,p_owner_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;o uuid;stamp timestamptz:=clock_timestamp();begin
 select * into k from public.api_keys where id=p_key_id;if not found then return jsonb_build_object('handled',true,'changed',0);end if;
 if not exists(select 1 from fb_lifecycle_private.owners where owner_id=k.user_id) and not exists(select 1 from public.connections where api_key_id=k.key_fingerprint and provider in('meta','facebook_comments','facebook_messages')) then return jsonb_build_object('handled',false);end if;
 o:=k.user_id;if p_owner_id is not null and o is distinct from p_owner_id then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.lock_owner(o);select * into k from public.api_keys where id=p_key_id for update;
 if not found or k.user_id is distinct from o then raise exception 'facebook_lifecycle_scope_changed';end if;
 if k.revoked_at is not null then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.ticket('api_keys',k.id,'key_revoke',to_jsonb(k),to_jsonb(k)||jsonb_build_object('revoked_at',stamp));perform fb_lifecycle_private.advance(o);
 update public.api_keys set revoked_at=stamp where id=k.id;return jsonb_build_object('handled',true,'changed',1);
end$$;
create function public.fb_lifecycle_compare_billing(p_key_id text,p_owner_id uuid,p_previous_billing jsonb,p_billing jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;o uuid;begin
 select * into k from public.api_keys where id=p_key_id;if not found then return jsonb_build_object('handled',true,'changed',0);end if;
 if not exists(select 1 from fb_lifecycle_private.owners where owner_id=k.user_id) and not exists(select 1 from public.connections where api_key_id=k.key_fingerprint and provider in('meta','facebook_comments','facebook_messages')) then return jsonb_build_object('handled',false);end if;
 o:=k.user_id;if o is distinct from p_owner_id or jsonb_typeof(p_billing) is distinct from 'object' then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.lock_owner(o);select * into k from public.api_keys where id=p_key_id for update;
 if not found or k.user_id is distinct from o or k.revoked_at is not null or k.billing is distinct from p_previous_billing then return jsonb_build_object('handled',true,'changed',0);end if;
 if k.billing is not distinct from p_billing then return jsonb_build_object('handled',true,'changed',0);end if;
 perform fb_lifecycle_private.ticket('api_keys',k.id,'key_billing',to_jsonb(k),to_jsonb(k)||jsonb_build_object('billing',p_billing));perform fb_lifecycle_private.advance(o);
 update public.api_keys set billing=p_billing where id=k.id;return jsonb_build_object('handled',true,'changed',1);
end$$;
-- Not yet covered external/cross-owner/destructive writers must fail, not fall back.
create function fb_lifecycle_private.uncovered_connection(p_kind text,p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare protected boolean;begin
 if p_kind='create' then protected:=p_input#>>'{input,provider}' in('meta','facebook_comments','facebook_messages');
 elsif p_kind='deleteProviderUser' then protected:=exists(select 1 from jsonb_array_elements_text(p_input->'providers') p where p in('meta','facebook_comments','facebook_messages'));
 elsif p_kind='deleteIds' then protected:=exists(select 1 from public.connections where id::text in(select jsonb_array_elements_text(p_input->'ids')) and provider in('meta','facebook_comments','facebook_messages'));
 else protected:=exists(select 1 from public.connections where id::text=p_input->>'id' and provider in('meta','facebook_comments','facebook_messages'));end if;
 if protected then raise exception 'facebook_lifecycle_writer_not_integrated';end if;return jsonb_build_object('handled',false);
end$$;

create function public.fb_lifecycle_create_connection(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('create',p_input)$$;

create function public.fb_lifecycle_move_connection(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('move',p_input)$$;

create function public.fb_lifecycle_claim_connection(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('claim',p_input)$$;

create function public.fb_lifecycle_delete_connection(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('delete',p_input)$$;

create function public.fb_lifecycle_delete_provider_user(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('deleteProviderUser',p_input)$$;

create function public.fb_lifecycle_delete_connection_ids(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('deleteIds',p_input)$$;

create function public.fb_lifecycle_merge_credentials(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('mergeCredentials',p_input)$$;

create function public.fb_lifecycle_replace_oauth(p_input jsonb) returns jsonb language sql security definer set search_path=pg_catalog as $$select fb_lifecycle_private.uncovered_connection('replaceOAuth',p_input)$$;

alter table fb_lifecycle_private.config enable row level security;
alter table fb_lifecycle_private.owners enable row level security;
alter table fb_lifecycle_private.operations enable row level security;
alter table fb_lifecycle_private.write_tickets enable row level security;
revoke all on schema fb_lifecycle_private from public,anon,authenticated,service_role;
revoke all on all tables in schema fb_lifecycle_private from public,anon,authenticated,service_role;
revoke all on all functions in schema fb_lifecycle_private from public,anon,authenticated,service_role;
revoke all on function public.fb_lifecycle_readiness() from public,anon,authenticated;
grant execute on function public.fb_lifecycle_readiness() to service_role;
revoke all on function public.fb_lifecycle_revoke_key(text,uuid) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_revoke_key(text,uuid) to service_role;
revoke all on function public.fb_lifecycle_compare_billing(text,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_compare_billing(text,uuid,jsonb,jsonb) to service_role;
revoke all on function public.fb_lifecycle_compare_credentials(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_compare_credentials(jsonb) to service_role;
revoke all on function public.fb_lifecycle_create_connection(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_create_connection(jsonb) to service_role;
revoke all on function public.fb_lifecycle_move_connection(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_move_connection(jsonb) to service_role;
revoke all on function public.fb_lifecycle_claim_connection(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_claim_connection(jsonb) to service_role;
revoke all on function public.fb_lifecycle_delete_connection(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_delete_connection(jsonb) to service_role;
revoke all on function public.fb_lifecycle_delete_provider_user(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_delete_provider_user(jsonb) to service_role;
revoke all on function public.fb_lifecycle_delete_connection_ids(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_delete_connection_ids(jsonb) to service_role;
revoke all on function public.fb_lifecycle_merge_credentials(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_merge_credentials(jsonb) to service_role;
revoke all on function public.fb_lifecycle_replace_oauth(jsonb) from public,anon,authenticated;
grant execute on function public.fb_lifecycle_replace_oauth(jsonb) to service_role;
