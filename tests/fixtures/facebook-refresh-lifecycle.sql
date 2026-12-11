-- DISPOSABLE L2a protocol layered on L1. NOT a production migration or activation.
create table fb_lifecycle_private.refresh_operations(
 id uuid primary key, owner_id uuid not null, key_id text not null,key_fingerprint text not null,
 connection_id uuid not null, lane text not null check(lane in('comments','messages')),epoch bigint not null,
 connection_version timestamptz not null,key_hash text not null,source_hash text not null,
 expires_at timestamptz not null,state text not null check(state in('open','committed','failed','blocked','unknown')),
 unique(connection_id,source_hash)
);
create table fb_lifecycle_private.refresh_children(
 operation_id uuid not null,child_id uuid not null,state text not null check(state in('dispatched','received','unknown')),
 primary key(operation_id,child_id)
);
-- This helper takes no reverse resource->owner lock. Nonlocking lookup first; identity never mutates.
create function fb_lifecycle_private.refresh_lock(p_id uuid) returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare r fb_lifecycle_private.refresh_operations;k public.api_keys;c public.connections;e bigint;phase text;begin
 select * into r from fb_lifecycle_private.refresh_operations where id=p_id;if not found then return false;end if;
 select owners.epoch,owners.phase into e,phase from fb_lifecycle_private.owners where owner_id=r.owner_id for update;
 if not found then return false;end if;
 select * into k from public.api_keys where id=r.key_id for update;
 select * into c from public.connections where id=r.connection_id for update;
 perform 1 from fb_lifecycle_private.operations where id=r.id for update;
 select * into r from fb_lifecycle_private.refresh_operations where id=p_id for update;
 return phase='active' and e=r.epoch and r.state='open' and r.expires_at>clock_timestamp()
 and k.user_id is not distinct from r.owner_id and k.revoked_at is null and k.key_fingerprint is not distinct from r.key_fingerprint
 and c.api_key_id is not distinct from r.key_fingerprint and c.provider is not distinct from ('facebook_'||r.lane) and c.status is not distinct from 'active'
 and c.updated_at is not distinct from r.connection_version
 and fb_lifecycle_private.authority_hash('api_keys',to_jsonb(k))=r.key_hash
 and fb_lifecycle_private.authority_hash('connections',to_jsonb(c))=r.source_hash
 and exists(select 1 from auth.users where id=r.owner_id and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))
 and exists(select 1 from fb_lifecycle_private.operations where id=r.id and state in('acquired','dispatched'));
end$$;
create function public.fb_refresh_capture(p_connection_id uuid,p_lane text,p_expected_key_id text,p_expected_fingerprint text,p_expected_owner_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare c public.connections;k public.api_keys;o uuid;e bigint;op uuid:=gen_random_uuid();deadline timestamptz:=clock_timestamp()+interval '2 minutes';begin
 if p_lane not in('comments','messages') or p_lane is null or nullif(p_expected_key_id,'') is null or nullif(p_expected_fingerprint,'') is null or p_expected_owner_id is null then return null;end if;
 select * into c from public.connections where id=p_connection_id;
 select * into k from public.api_keys where key_fingerprint=c.api_key_id;o:=k.user_id;
 if k.id is distinct from p_expected_key_id or k.key_fingerprint is distinct from p_expected_fingerprint or o is distinct from p_expected_owner_id then return null;end if;
 perform fb_lifecycle_private.lock_owner(o);
 select epoch into e from fb_lifecycle_private.owners where owner_id=o;
 select * into k from public.api_keys where id=k.id for update;
 select * into c from public.connections where id=p_connection_id for update;
 if k.user_id is distinct from o or k.id is distinct from p_expected_key_id or k.key_fingerprint is distinct from p_expected_fingerprint or k.revoked_at is not null or c.api_key_id is distinct from k.key_fingerprint
 or c.provider is distinct from ('facebook_'||p_lane) or c.status is distinct from 'active'
 or c.credentials->>'useCase' is distinct from p_lane or c.credentials->>'grantState' is distinct from 'active'
 or jsonb_typeof(c.credentials->'pages') is distinct from 'array' or jsonb_array_length(c.credentials->'pages')=0
 or nullif(c.credentials->>'userId','') is null or nullif(c.credentials->>'userAccessToken','') is null then return null;end if;
 -- Neither a metadata bump nor a replacement grant resolves an earlier external request.
 if exists(select 1 from fb_lifecycle_private.refresh_operations r join fb_lifecycle_private.operations pin on pin.id=r.id where r.connection_id=c.id and (r.state='unknown' or pin.state in('dispatched','unknown'))) then return null;end if;
 insert into fb_lifecycle_private.refresh_operations values(op,o,k.id,k.key_fingerprint,c.id,p_lane,e,c.updated_at,fb_lifecycle_private.authority_hash('api_keys',to_jsonb(k)),fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),deadline,'open') on conflict do nothing;
 if not found then return null;end if;
 insert into fb_lifecycle_private.operations values(op,o,e,'acquired',deadline);
 return jsonb_build_object('operationId',op,'ownerId',o,'keyId',k.id,'keyFingerprint',k.key_fingerprint,'connectionId',c.id,'epoch',e,'connectionVersion',c.updated_at,'credentials',c.credentials,'expiresAt',deadline);
end$$;
create function public.fb_refresh_begin_child(p_operation_id uuid,p_child_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare valid boolean;deadline timestamptz;begin
 valid:=fb_lifecycle_private.refresh_lock(p_operation_id);
 if valid is not true or p_child_id is null or exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=p_operation_id and state='unknown') then return jsonb_build_object('allowed',false);end if;
 insert into fb_lifecycle_private.refresh_children values(p_operation_id,p_child_id,'dispatched') on conflict do nothing;
 if not found then return jsonb_build_object('allowed',false);end if;
 update fb_lifecycle_private.operations set state='dispatched' where id=p_operation_id;
 select expires_at into deadline from fb_lifecycle_private.refresh_operations where id=p_operation_id;
 return jsonb_build_object('allowed',true,'expiresAt',deadline);
end$$;
create function public.fb_refresh_settle_child(p_operation_id uuid,p_child_id uuid,p_outcome text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r fb_lifecycle_private.refresh_operations;s text;begin
 if p_outcome not in('received','unknown') or p_outcome is null then raise exception 'facebook_refresh_invalid_outcome';end if;
 select * into r from fb_lifecycle_private.refresh_operations where id=p_operation_id;if not found then return jsonb_build_object('status','blocked');end if;
 perform 1 from fb_lifecycle_private.owners where owner_id=r.owner_id for update;
 perform 1 from fb_lifecycle_private.operations where id=r.id for update;
 perform 1 from fb_lifecycle_private.refresh_operations where id=r.id for update;
 select state into s from fb_lifecycle_private.refresh_children where operation_id=r.id and child_id=p_child_id for update;
 if not found then return jsonb_build_object('status','blocked');end if;
 if s='dispatched' then update fb_lifecycle_private.refresh_children set state=p_outcome where operation_id=r.id and child_id=p_child_id;s:=p_outcome;end if;
 if s='unknown' then update fb_lifecycle_private.refresh_operations set state='unknown' where id=r.id;update fb_lifecycle_private.operations set state='unknown' where id=r.id;end if;
 return jsonb_build_object('status',s);
end$$;
create function public.fb_refresh_finish(p_operation_id uuid,p_patch jsonb,p_outcome text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare valid boolean;r fb_lifecycle_private.refresh_operations;c public.connections;nextrow jsonb;merged jsonb;begin
 if p_outcome not in('commit','failed') or p_outcome is null then raise exception 'facebook_refresh_invalid_outcome';end if;
 valid:=fb_lifecycle_private.refresh_lock(p_operation_id);
 select * into r from fb_lifecycle_private.refresh_operations where id=p_operation_id;if not found then return jsonb_build_object('status','blocked');end if;
 if r.state in('committed','failed','blocked') then return jsonb_build_object('status','blocked');end if;
 if r.state='unknown' or exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and state in('dispatched','unknown'))
 or ((p_outcome='failed' or valid is not true) and exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id)) then
 update fb_lifecycle_private.refresh_operations set state='unknown' where id=r.id;update fb_lifecycle_private.operations set state='unknown' where id=r.id;return jsonb_build_object('status','unknown');end if;
 if r.state<>'open' then return jsonb_build_object('status','blocked');end if;
 if p_outcome='failed' or valid is not true then
 update fb_lifecycle_private.refresh_operations set state=case when valid is true then 'failed' else 'blocked' end where id=r.id;
 update fb_lifecycle_private.operations set state='settled' where id=r.id;
 return jsonb_build_object('status',case when valid is true then 'failed' else 'blocked' end);end if;
 if not exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and state='received') then raise exception 'facebook_refresh_no_received_child';end if;
 select * into c from public.connections where id=r.connection_id;
 if jsonb_typeof(p_patch) is distinct from 'object' or octet_length(p_patch::text)>65536 or exists(select 1 from jsonb_object_keys(p_patch) k where k not in('userAccessToken','expiresAt','scopes','pages','refreshedAt'))
 or jsonb_typeof(p_patch->'userAccessToken') is distinct from 'string' or nullif(p_patch->>'userAccessToken','') is null or length(p_patch->>'userAccessToken')>16384
 or jsonb_typeof(p_patch->'pages') is distinct from 'array' or jsonb_typeof(p_patch->'scopes') is distinct from 'array'
 or nullif(p_patch->>'expiresAt','') is null or not isfinite((p_patch->>'expiresAt')::timestamptz) or (p_patch->>'expiresAt')::timestamptz<=clock_timestamp()
 or jsonb_typeof(p_patch->'refreshedAt') is distinct from 'number'
 or (p_patch->>'refreshedAt')::numeric<0 or (p_patch->>'refreshedAt')::numeric>extract(epoch from clock_timestamp())*1000+300000
 or exists(select 1 from jsonb_array_elements(p_patch->'scopes') s where jsonb_typeof(s) is distinct from 'string')
 then raise exception 'facebook_refresh_invalid_patch';end if;
 if (select jsonb_agg(p->>'id' order by p->>'id') from jsonb_array_elements(p_patch->'pages') p) is distinct from (select jsonb_agg(p->>'id' order by p->>'id') from jsonb_array_elements(c.credentials->'pages') p)
 or exists(select 1 from jsonb_array_elements(p_patch->'pages') p where jsonb_typeof(p) is distinct from 'object' or nullif(p->>'id','') is null or nullif(p->>'name','') is null or nullif(p->>'accessToken','') is null or length(p->>'accessToken')>16384 or jsonb_typeof(p->'id') is distinct from 'string' or jsonb_typeof(p->'name') is distinct from 'string' or jsonb_typeof(p->'accessToken') is distinct from 'string' or exists(select 1 from jsonb_object_keys(p) k where k not in('id','name','accessToken')))
 or not(p_patch->'scopes' @> case when r.lane='comments' then '["pages_show_list","pages_read_engagement","pages_read_user_content","pages_manage_metadata","pages_manage_engagement"]'::jsonb else '["pages_show_list","pages_read_engagement","pages_manage_metadata","pages_messaging"]'::jsonb end)
 then raise exception 'facebook_refresh_invalid_grant';end if;
 merged:=c.credentials||p_patch;nextrow:=to_jsonb(c)||jsonb_build_object('credentials',merged);
 if fb_lifecycle_private.authority_hash('connections',to_jsonb(c)) is distinct from fb_lifecycle_private.authority_hash('connections',nextrow) then
 perform fb_lifecycle_private.ticket('connections',c.id::text,'credentials_cas',to_jsonb(c),nextrow);
 perform fb_lifecycle_private.advance(r.owner_id);
 update public.connections set credentials=merged,updated_at=clock_timestamp() where id=c.id;
 end if;
 update fb_lifecycle_private.refresh_operations set state='committed' where id=r.id;
 update fb_lifecycle_private.operations set state='settled' where id=r.id;
 return jsonb_build_object('status','committed','credentials',merged);
end$$;
alter table fb_lifecycle_private.refresh_operations enable row level security;
alter table fb_lifecycle_private.refresh_children enable row level security;
revoke all on fb_lifecycle_private.refresh_operations,fb_lifecycle_private.refresh_children from public,anon,authenticated,service_role;
revoke all on function fb_lifecycle_private.refresh_lock(uuid) from public,anon,authenticated,service_role;
revoke all on function public.fb_refresh_capture(uuid,text,text,text,uuid),public.fb_refresh_begin_child(uuid,uuid),public.fb_refresh_settle_child(uuid,uuid,text),public.fb_refresh_finish(uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.fb_refresh_capture(uuid,text,text,text,uuid),public.fb_refresh_begin_child(uuid,uuid),public.fb_refresh_settle_child(uuid,uuid,text),public.fb_refresh_finish(uuid,jsonb,text) to service_role;
