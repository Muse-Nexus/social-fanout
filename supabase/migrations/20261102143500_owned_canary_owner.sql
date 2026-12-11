-- Owner-restricted ordinary canary, disabled by default. No enrollment or activation.
-- Additive after installed marker schema; compatible with the separate first-comment slice.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
do $$begin
 if to_regprocedure('ordinary_owned_private.media_v2_before_marker(jsonb)') is null or not exists(select 1 from pg_attribute where attrelid=to_regclass('ordinary_owned_private.assets') and attname='cleanup_strategy' and attnum>0 and not attisdropped) then raise exception 'owned_canary_prerequisite';end if;
end$$;
alter table ordinary_owned_private.controls
 add column canary_enabled boolean not null default false,
 add column canary_owner_id uuid,
 add constraint owned_canary_global_only check(scope='global' or (not canary_enabled and canary_owner_id is null));
-- Existing control_fence includes these new fields: each enable/disable/owner
-- change causes HOLD and monotonic global policy generation, fencing old commands.

create or replace function ordinary_owned_private.v2_subject(actor jsonb,p_enroll boolean default false,p_entitled boolean default true) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare u auth.users;k public.api_keys;g ordinary_owned_private.controls;o ordinary_owned_private.controls;b jsonb;stamp timestamptz;
begin
 if jsonb_typeof(actor) is distinct from 'object' or actor->>'ownerId' is null or actor->>'keyId' is null or actor->>'keyFingerprint' is null or actor->>'keyFingerprint'!~'^[a-f0-9]{64}$' then raise exception 'owned_v2_authority';end if;
 select * into u from auth.users where id=(actor->>'ownerId')::uuid for update;
 if not found or u.deleted_at is not null or u.banned_until>clock_timestamp() then raise exception 'owned_v2_authority';end if;
 select * into k from public.api_keys where id=actor->>'keyId' for update;
 if not found or k.user_id is distinct from u.id or k.revoked_at is not null or k.key_fingerprint is distinct from actor->>'keyFingerprint' or(select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then raise exception 'owned_v2_authority';end if;
 b:=k.billing;stamp:=clock_timestamp();
 if p_entitled and not coalesce(((b->>'plan' in('starter','builder','pro','scale') and (b->>'status' in('active','trialing') or (b->>'status'='past_due' and (b->>'graceUntil')::timestamptz>stamp))) or (b->>'plan'='free' and b->>'status' in('active','trialing') and (b->>'source'='internal' or (b->>'trialExpiresAt')::timestamptz>stamp))),false) then raise exception 'owned_v2_entitlement';end if;
 select * into g from ordinary_owned_private.controls where scope='global' and owner_id='00000000-0000-0000-0000-000000000000' for update;
 if not found or g.state<>'active' or not g.storage_immutable_verified then raise exception 'owned_v2_hold';end if;
 -- The same locked authority boundary precedes enrollment, reservation and dispatch.
 if g.canary_enabled and g.canary_owner_id is distinct from u.id then raise exception 'owned_v2_hold';end if;
 if p_enroll then
  insert into ordinary_owned_private.controls(owner_id,state,policy_version,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified,late_write_seconds,capabilities,dispatch_global_limit,dispatch_owner_limit,upload_rate_limit)
  values(u.id,'active',g.policy_version,g.bucket,g.owner_bytes,g.global_bytes,g.pending_limit,g.read_seconds,g.retention_seconds,g.storage_immutable_verified,g.late_write_seconds,g.capabilities,g.dispatch_global_limit,g.dispatch_owner_limit,g.upload_rate_limit) on conflict(owner_id) do nothing;
 end if;
 select * into o from ordinary_owned_private.controls where owner_id=u.id and scope='owner' for update;
 if not found or o.state<>'active' then raise exception 'owned_v2_hold';end if;
 return jsonb_build_object('ownerGeneration',o.security_generation,'keyGeneration',k.ordinary_owned_security_generation,'policyGeneration',g.policy_generation);
end$$;

create or replace function ordinary_owned_private.invalidate() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare old_owner uuid;new_owner uuid;old_key text;new_key text;
begin
 if TG_TABLE_SCHEMA='auth' then
  -- Reuse the existing owner privacy hook. Auth row is already locked; take
  -- global policy BEFORE owner controls/children. No reverse auth lock is added.
  if TG_OP='DELETE' then
   update ordinary_owned_private.controls set canary_owner_id=null where scope='global' and canary_owner_id=OLD.id;
  elsif NEW.id is distinct from OLD.id or (NEW.deleted_at is not null and NEW.deleted_at is distinct from OLD.deleted_at) then
   update ordinary_owned_private.controls set canary_owner_id=null where scope='global' and canary_owner_id=OLD.id;
  end if;
  old_owner:=OLD.id;
  if TG_OP='DELETE' then perform ordinary_owned_private.erase_scope(old_owner,null,null);delete from ordinary_owned_private.controls where owner_id=old_owner;return OLD;end if;
  if NEW.id is distinct from OLD.id then update ordinary_owned_private.controls set epoch=epoch+1 where owner_id in(OLD.id,NEW.id);end if;
  if NEW.deleted_at is distinct from OLD.deleted_at or NEW.banned_until is distinct from OLD.banned_until then
   update ordinary_owned_private.controls set epoch=epoch+1 where owner_id=old_owner;
   if NEW.deleted_at is not null then perform ordinary_owned_private.erase_scope(old_owner,null,null);delete from ordinary_owned_private.controls where owner_id=old_owner;end if;
  end if;return NEW;
 elsif TG_TABLE_NAME='api_keys' then
  if TG_OP<>'INSERT' then old_owner:=OLD.user_id;old_key:=OLD.id;end if;
  if TG_OP<>'DELETE' then new_owner:=NEW.user_id;new_key:=NEW.id;end if;
  if TG_OP='UPDATE' and jsonb_build_array(OLD.user_id,OLD.key_fingerprint,OLD.revoked_at,OLD.billing) is not distinct from jsonb_build_array(NEW.user_id,NEW.key_fingerprint,NEW.revoked_at,NEW.billing) then return NEW;end if;
  update ordinary_owned_private.controls set epoch=epoch+1 where owner_id in(old_owner,new_owner);
  if TG_OP='DELETE' then perform ordinary_owned_private.erase_scope(old_owner,old_key,null);return OLD;end if;
  return NEW;
 else
  if TG_OP<>'INSERT' then select user_id,id into old_owner,old_key from public.api_keys where key_fingerprint=OLD.api_key_id;end if;
  if TG_OP<>'DELETE' then select user_id,id into new_owner,new_key from public.api_keys where key_fingerprint=NEW.api_key_id;end if;
  if TG_OP='UPDATE' and jsonb_build_array(OLD.api_key_id,OLD.provider,OLD.status,OLD.credentials) is not distinct from jsonb_build_array(NEW.api_key_id,NEW.provider,NEW.status,NEW.credentials) then return NEW;end if;
  update ordinary_owned_private.controls set epoch=epoch+1 where owner_id in(old_owner,new_owner);
  if TG_OP='DELETE' then perform ordinary_owned_private.erase_scope(null,null,OLD.id);return OLD;end if;
  return NEW;
 end if;
end$$;

create or replace function public.ordinary_owned_media_v2(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare v jsonb;g ordinary_owned_private.controls;
begin
 v:=ordinary_owned_private.media_v2_before_marker(p_input);
 if p_input->>'action'='readiness' then
  v:=v||jsonb_build_object('markerCleanupSupported',true);
  select * into g from ordinary_owned_private.controls where scope='global';
  if g.canary_enabled and (g.canary_owner_id is null or not exists(select 1 from auth.users u where u.id=g.canary_owner_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp()))) then v:=v||jsonb_build_object('available',false);end if;
  if g.cleanup_strategy='marker' and(not g.marker_contract_verified or g.marker_count_limit is null or g.marker_hourly_limit is null) then v:=v||jsonb_build_object('available',false);end if;
 end if;
 return v;
end$$;

-- Replacements preserve the existing sole service-role public RPC boundary.
revoke all on function ordinary_owned_private.v2_subject(jsonb,boolean,boolean),ordinary_owned_private.invalidate() from public,anon,authenticated,service_role;
revoke all on function public.ordinary_owned_media_v2(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_owned_media_v2(jsonb) to service_role;
commit;
