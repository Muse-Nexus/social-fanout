-- Marker cleanup candidate only. No enrollment, cap values, activation or Storage mutation.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
do $$begin
 if not exists(select 1 from pg_attribute where attrelid=to_regclass('ordinary_owned_private.commands') and attname='not_before' and attnum>0 and not attisdropped) then raise exception 'owned_marker_schedule_prerequisite';end if;
end$$;
alter table ordinary_owned_private.controls
 add column cleanup_strategy text not null default 'delete' check(cleanup_strategy in('delete','marker')),
 add column marker_count_limit bigint check(marker_count_limit>0),
 add column marker_hourly_limit integer check(marker_hourly_limit>0),
 add column marker_contract_verified boolean not null default false;
alter table ordinary_owned_private.assets
 add column cleanup_strategy text not null default 'delete' check(cleanup_strategy in('delete','marker')),
 add column marker_id uuid,
 add column marker_reserved_at timestamptz,
 add column marker_mime text,
 add column marker_policy_version text,
 add constraint owned_marker_identity check((cleanup_strategy='delete' and marker_id is null and marker_mime is null and marker_policy_version is null and marker_reserved_at is null) or(cleanup_strategy='marker' and marker_id is not null and marker_mime in('image/jpeg','image/png','video/mp4') and marker_policy_version is not null and marker_reserved_at is not null));
alter table ordinary_owned_private.assets drop constraint assets_reserved_bytes_check;
alter table ordinary_owned_private.assets add constraint assets_reserved_bytes_check check(reserved_bytes>0 or(reserved_bytes=0 and cleanup_strategy='marker' and cleanup_state='content_replaced'));
alter table ordinary_owned_private.assets drop constraint assets_cleanup_state_check;
alter table ordinary_owned_private.assets add constraint assets_cleanup_state_check check(cleanup_state in('pending','deleting','absent_observed','removed','replacing','content_replaced'));

create function ordinary_owned_private.marker_asset_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare g ordinary_owned_private.controls;
begin
 if TG_OP='DELETE' then
  if OLD.cleanup_strategy='marker' then raise exception 'owned_marker_slot_retained';end if;return OLD;
 end if;
 if TG_OP='UPDATE' then
  if jsonb_build_array(NEW.cleanup_strategy,NEW.marker_id,NEW.marker_mime,NEW.marker_policy_version,NEW.marker_reserved_at) is distinct from jsonb_build_array(OLD.cleanup_strategy,OLD.marker_id,OLD.marker_mime,OLD.marker_policy_version,OLD.marker_reserved_at) then raise exception 'owned_marker_identity_immutable';end if;
  if OLD.cleanup_strategy='marker' and (NEW.bucket is distinct from OLD.bucket or NEW.object_path is distinct from OLD.object_path or NEW.cleanup_state in('deleting','absent_observed','removed') or (OLD.cleanup_state='content_replaced' and(NEW.cleanup_state<>'content_replaced' or NEW.reserved_bytes<>0 or NEW.state not in('canceled','erased')))) then raise exception 'owned_marker_no_reopen';end if;
  return NEW;
 end if;
 select * into g from ordinary_owned_private.controls where scope='global';
 if g.cleanup_strategy='marker' and NEW.bucket=g.bucket then
  perform pg_advisory_xact_lock(904621317);
  select * into g from ordinary_owned_private.controls where scope='global' for update;
  if NEW.protocol_version<>2 or g.state<>'active' or not g.marker_contract_verified or g.marker_count_limit is null or g.marker_hourly_limit is null then raise exception 'owned_marker_policy_unavailable';end if;
  if(select count(*) from ordinary_owned_private.assets where cleanup_strategy='marker')>=g.marker_count_limit then raise exception 'owned_marker_capacity';end if;
  if(select count(*) from ordinary_owned_private.assets where cleanup_strategy='marker' and marker_reserved_at>clock_timestamp()-interval '1 hour')>=g.marker_hourly_limit then raise exception 'owned_marker_rate';end if;
  NEW.cleanup_strategy:='marker';NEW.marker_id:=gen_random_uuid();NEW.marker_mime:=NEW.mime;NEW.marker_policy_version:=g.policy_version;NEW.marker_reserved_at:=clock_timestamp();
 elsif NEW.cleanup_strategy<>'delete' or NEW.marker_id is not null then raise exception 'owned_marker_policy_unavailable';end if;
 return NEW;
end$$;
create trigger ordinary_owned_marker_asset_fence before insert or update or delete on ordinary_owned_private.assets for each row execute function ordinary_owned_private.marker_asset_fence();

-- Both public protocol versions delegate delete cleanup here; interpose once.
alter function ordinary_owned_private.legacy_media_v1(jsonb) rename to legacy_media_before_marker;
revoke all on function ordinary_owned_private.legacy_media_before_marker(jsonb) from public,anon,authenticated,service_role;
create function ordinary_owned_private.legacy_media_v1(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare action text:=p_input->>'action';a ordinary_owned_private.assets;v jsonb;
begin
 if action='cleanup_due' then
  select coalesce(jsonb_agg(jsonb_build_object('id',q.id,'bucket',q.bucket,'objectPath',q.object_path)),'[]'::jsonb) into v from(select * from ordinary_owned_private.assets where cleanup_strategy='delete' and cleanup_state<>'removed' and cleanup_due_at<=clock_timestamp() and(state in('canceled','erased') or retention_at<=clock_timestamp()) order by cleanup_due_at,id limit 20)q;
  return jsonb_build_object('items',v,'nextCursor',null);
 end if;
 if action in('cleanup_begin','cleanup_finish') then
  select * into a from ordinary_owned_private.assets where id=(p_input->>'assetId')::uuid for update;
  if not found or a.cleanup_strategy='marker' then return null;end if;
 end if;
 return ordinary_owned_private.legacy_media_before_marker(p_input);
end$$;
revoke all on function ordinary_owned_private.legacy_media_v1(jsonb) from public,anon,authenticated,service_role;

create function public.ordinary_owned_marker_v1(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare action text:=p_input->>'action';a ordinary_owned_private.assets;g ordinary_owned_private.controls;v jsonb;stamp timestamptz;versioning text;valid boolean;obj jsonb;horizon timestamptz;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or octet_length(p_input::text)>16384 then raise exception 'owned_marker_shape';end if;
 if action='readiness' then
  select * into g from ordinary_owned_private.controls where scope='global';
  return jsonb_build_object('schemaVersion',1,'schemaSupported',true,'available',coalesce(g.state='active' and g.cleanup_strategy='marker' and g.marker_contract_verified and g.marker_count_limit is not null and g.marker_hourly_limit is not null and g.bucket=p_input->>'bucket' and g.policy_version=p_input->>'policyVersion',false),'bucket',g.bucket,'policyVersion',g.policy_version);
 end if;
 if action='due' then
  perform ordinary_owned_private.reap_reservations();
  select coalesce(jsonb_agg(jsonb_build_object('id',q.id,'bucket',q.bucket,'objectPath',q.object_path,'policyVersion',q.marker_policy_version)),'[]'::jsonb) into v from(select * from ordinary_owned_private.assets where cleanup_strategy='marker' and cleanup_state<>'content_replaced' and cleanup_due_at<=clock_timestamp() and(state in('canceled','erased') or retention_at<=clock_timestamp()) order by cleanup_due_at,id limit 20)q;
  return jsonb_build_object('items',v,'nextCursor',null);
 end if;
 if action not in('begin','finish') or p_input->>'claim' is null then raise exception 'owned_marker_action';end if;
 select * into a from ordinary_owned_private.assets where id=(p_input->>'assetId')::uuid for update;stamp:=clock_timestamp();
 if not found or a.cleanup_strategy<>'marker' or a.cleanup_state='content_replaced' then return null;end if;
 if action='begin' then
  if a.cleanup_due_at>stamp or not(a.state in('canceled','erased') or a.retention_at<=stamp) or p_input->>'policyVersion' is distinct from a.marker_policy_version then return null;end if;
  -- Replacement waits for admitted readers/native calls, not old upload PUTs.
  select greatest(a.read_horizon,max(t.read_expires_at),max(t.begin_expires_at)) into horizon from ordinary_owned_private.attempts t where t.asset_id=a.id;
  if horizon>stamp then
   update ordinary_owned_private.assets set cleanup_due_at=horizon where id=a.id;
   return null;
  end if;
  update ordinary_owned_private.assets set state=case when state='erased' then state else 'canceled' end,verify_claim=null,cleanup_state='replacing',cleanup_claim=(p_input->>'claim')::uuid,cleanup_started_at=stamp,cleanup_due_at=stamp+interval '5 minutes' where id=a.id;
  versioning:=null;
  if to_regclass('storage.buckets') is not null then select to_jsonb(b)->>'versioning_status' into versioning from storage.buckets b where b.id=a.bucket and b.public=false;end if;
  v:=case when versioning='DISABLED' and p_input->>'projectRef'~'^[a-z0-9]{20}$' then jsonb_build_object('source','storage-bucket-metadata','projectRef',p_input->>'projectRef','policyVersion',a.marker_policy_version,'bucket',a.bucket,'versioningStatus','DISABLED') else null end;
  return jsonb_build_object('versioningEvidence',v,'assetId',a.id,'bucket',a.bucket,'objectPath',a.object_path,'markerId',a.marker_id,'mime',a.marker_mime,'claim',p_input->>'claim','policyVersion',a.marker_policy_version,'expiresAt',floor(extract(epoch from stamp+interval '2 minutes')*1000));
 end if;
 if a.cleanup_state<>'replacing' or a.cleanup_claim is distinct from(p_input->>'claim')::uuid then return jsonb_build_object('state','pending');end if;
 v:=p_input->'evidence';versioning:=null;
 if to_regclass('storage.buckets') is not null then
  select to_jsonb(b)->>'versioning_status' into versioning from storage.buckets b where b.id=a.bucket and b.public=false for share;
 end if;
 obj:=null;
 if to_regclass('storage.objects') is not null then select to_jsonb(s) into obj from storage.objects s where s.bucket_id=a.bucket and s.name=a.object_path for share;end if;
 valid:=coalesce(v->>'protocolVersion'='1' and v->>'outcome'='content_replaced' and v->>'bucket'=a.bucket and v->>'objectPath'=a.object_path and v->>'markerId'=a.marker_id::text and v->>'cleanupClaim'=a.cleanup_claim::text and v->>'policyVersion'=a.marker_policy_version and v->'bytes'='0'::jsonb and nullif(v->>'objectId','') is not null and nullif(v->>'objectVersion','') is not null and obj->>'id'=v->>'objectId' and obj->>'version'=v->>'objectVersion' and obj->'owner'='null'::jsonb and obj->'owner_id'='null'::jsonb and obj#>'{metadata,size}'='0'::jsonb and obj->'user_metadata'=jsonb_build_object('ordinaryOwnedMarker',a.marker_id::text) and v->'metadata'=jsonb_build_object('ordinaryOwnedMarker',a.marker_id::text) and v->'privateBucketVerified'='true'::jsonb and v->'currentOriginVerified'='true'::jsonb and v->'accessScopeVerified'='true'::jsonb and versioning='DISABLED' and v->>'versioningMode' in('reported_disabled','metadata_disabled'),false);
 if valid then
  update ordinary_owned_private.assets set cleanup_state='content_replaced',reserved_bytes=0,cleanup_claim=null,cleanup_due_at='infinity'::timestamptz where id=a.id;
  return jsonb_build_object('state','content_replaced');
 end if;
 update ordinary_owned_private.assets set cleanup_state='replacing',cleanup_claim=null,cleanup_due_at=stamp+interval '5 minutes' where id=a.id;
 return jsonb_build_object('state','pending');
end$$;
revoke all on function ordinary_owned_private.marker_asset_fence() from public,anon,authenticated,service_role;
revoke all on function public.ordinary_owned_marker_v1(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_owned_marker_v1(jsonb) to service_role;

-- Preserve current scheduled/native implementation; change only upload readiness.
alter function public.ordinary_owned_media_v2(jsonb) set schema ordinary_owned_private;
alter function ordinary_owned_private.ordinary_owned_media_v2(jsonb) rename to media_v2_before_marker;
revoke all on function ordinary_owned_private.media_v2_before_marker(jsonb) from public,anon,authenticated,service_role;
create function public.ordinary_owned_media_v2(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare v jsonb;g ordinary_owned_private.controls;
begin
 v:=ordinary_owned_private.media_v2_before_marker(p_input);
 if p_input->>'action'='readiness' then
  v:=v||jsonb_build_object('markerCleanupSupported',true);
  select * into g from ordinary_owned_private.controls where scope='global';
  if g.cleanup_strategy='marker' and(not g.marker_contract_verified or g.marker_count_limit is null or g.marker_hourly_limit is null) then v:=v||jsonb_build_object('available',false);end if;
 end if;
 return v;
end$$;
revoke all on function public.ordinary_owned_media_v2(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_owned_media_v2(jsonb) to service_role;

commit;
