-- REVIEW CANDIDATE ONLY. Never automatically applied by application startup.
-- Prerequisites: existing api_keys billing/fingerprint, connections, publish_jobs
-- replay/accounting columns, auth.users. No bucket, policy enrollment or storage grants.
begin;
create schema ordinary_owned_private;
revoke all on schema ordinary_owned_private from public,anon,authenticated,service_role;
create table ordinary_owned_private.controls(
 owner_id uuid primary key, state text not null default 'hold' check(state in('hold','active','erasing')),
 epoch bigint not null default 0, policy_version text not null default 'ordinary-owned-v1', bucket text not null check(bucket ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
 owner_bytes bigint not null check(owner_bytes>=52428800), global_bytes bigint not null check(global_bytes>=owner_bytes),
 pending_limit integer not null check(pending_limit between 1 and 1000),
 read_seconds integer not null check(read_seconds between 120 and 86400),
 retention_seconds integer not null check(retention_seconds between 7260 and 2592000),
 storage_immutable_verified boolean not null default false,
 -- Optional independently verified provider bound; null means ongoing cleanup exception.
 late_write_seconds integer check(late_write_seconds between 0 and 2592000)
);
create table ordinary_owned_private.assets(
 id uuid primary key default gen_random_uuid(), owner_id uuid, key_id text, key_fingerprint text,
 connection_id uuid, page_id text, epoch bigint not null, authority_digest text,
 bucket text not null, object_path text not null unique, mime text, bytes bigint,
 reserved_bytes bigint not null check(reserved_bytes>0),
 state text not null check(state in('reserved','verifying','verified','canceled','erased')),
 upload_claimed boolean not null default false, upload_issued boolean not null default false,
 authorization_expires_at timestamptz not null, issuance_deadline timestamptz not null,
 verify_claim uuid, retention_at timestamptz not null, read_horizon timestamptz,
 cleanup_state text not null default 'pending' check(cleanup_state in('pending','deleting','absent_observed','removed')),
 cleanup_claim uuid, cleanup_started_at timestamptz, cleanup_due_at timestamptz not null, late_write_seconds integer, policy_version text not null,
 check((owner_id is null)=(key_id is null)), check(bytes is null or bytes between 1 and 52428800)
);
create table ordinary_owned_private.attempts(
 id uuid primary key default gen_random_uuid(), job_id text unique,
 owner_id uuid,key_id text,key_fingerprint text,identity_digest text,command_digest text,
 asset_id uuid not null references ordinary_owned_private.assets(id),
 connection_id uuid,page_id text,epoch bigint not null,authority_digest text,
 media_kind text check(media_kind in('image','video')),
 state text not null check(state in('admitted','read_claimed','begun','accepted','published','unknown','erased')),
 read_deadline timestamptz,read_expires_at timestamptz,begin_expires_at timestamptz,
 native_receipt_id text, accounting_recorded boolean not null default false,
 unique(key_id,identity_digest)
);
-- No cascades to customer rows: cleanup remains possible after privacy erasure.
alter table ordinary_owned_private.controls enable row level security;
alter table ordinary_owned_private.assets enable row level security;
alter table ordinary_owned_private.attempts enable row level security;
revoke all on all tables in schema ordinary_owned_private from public,anon,authenticated,service_role;

create function ordinary_owned_private.asset_json(a ordinary_owned_private.assets) returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',a.id,'ownerKeyId',a.key_id,'objectPath',a.object_path,'mime',a.mime,'bytes',a.bytes,'status',a.state,'authorizationExpiresAt',floor(extract(epoch from a.authorization_expires_at)*1000),'reservedBytes',a.reserved_bytes)
$$;
create function ordinary_owned_private.attempt_json(a ordinary_owned_private.attempts) returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',a.id,'jobId',a.job_id,'assetId',a.asset_id,'status',a.state,'mediaKind',a.media_kind)||case when a.native_receipt_id is not null then jsonb_build_object('receipt',jsonb_build_object('outcome',a.state,'nativeReceiptId',a.native_receipt_id)) else '{}'::jsonb end
$$;
-- Same bounded JSON canonicalization used by the ordinary request binding (no numbers
-- in supported publish bodies). JSONB object keys are explicitly C-sorted.
create function ordinary_owned_private.canonical(v jsonb) returns text language plpgsql immutable set search_path=pg_catalog as $$
declare result text;
begin
 case jsonb_typeof(v)
 when 'object' then select '{'||coalesce(string_agg(to_jsonb(key)::text||':'||ordinary_owned_private.canonical(value),',' order by key collate "C"),'')||'}' into result from jsonb_each(v);
 when 'array' then select '['||coalesce(string_agg(ordinary_owned_private.canonical(value),',' order by ordinal),'')||']' into result from jsonb_array_elements(v) with ordinality e(value,ordinal);
 else result:=v::text;
 end case;return result;
end$$;
create function ordinary_owned_private.authority(actor jsonb,target jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;c public.connections;ctl ordinary_owned_private.controls;u auth.users;p jsonb;exp timestamptz;b jsonb;
begin
 -- Claims lock owner -> key -> connection -> local control. Writer trigger reverse
 -- acquisition can deadlock: PostgreSQL aborts a transaction BEFORE any external call.
 select * into u from auth.users where id=(actor->>'ownerId')::uuid for update;
 if not found or u.deleted_at is not null or u.banned_until>clock_timestamp() then raise exception 'owned_media_unavailable';end if;
 select * into k from public.api_keys where id=actor->>'keyId' for update;
 if not found or k.user_id is distinct from u.id or k.key_fingerprint is distinct from actor->>'keyFingerprint' or k.revoked_at is not null or k.key_fingerprint!~'^[a-f0-9]{64}$' or (select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then raise exception 'owned_media_unavailable';end if;
 b:=k.billing;
 if not coalesce(((b->>'plan' in('starter','builder','pro','scale') and (b->>'status' in('active','trialing') or (b->>'status'='past_due' and (b->>'graceUntil')::timestamptz>clock_timestamp()))) or (b->>'plan'='free' and b->>'status' in('active','trialing') and (b->>'trialExpiresAt')::timestamptz>clock_timestamp())),false) then raise exception 'owned_media_unavailable';end if;
 select * into c from public.connections where id=(target->>'connectionId')::uuid for update;
 if not found or c.api_key_id is distinct from k.key_fingerprint or c.provider<>'meta' or c.status<>'active' or target->>'pageId'!~'^[0-9]{1,40}$' then raise exception 'owned_media_unavailable';end if;
 select * into ctl from ordinary_owned_private.controls where owner_id=u.id for update;
 if not found or ctl.state<>'active' or not ctl.storage_immutable_verified then raise exception 'owned_media_unavailable';end if;
 if jsonb_typeof(c.credentials->'pages') is distinct from 'array'  then raise exception 'owned_media_unavailable';end if;
 if (select count(*) from jsonb_array_elements(c.credentials->'pages') v where v->>'id'=target->>'pageId')<>1 then raise exception 'owned_media_unavailable';end if;
 select v into p from jsonb_array_elements(c.credentials->'pages') v where v->>'id'=target->>'pageId';
 if jsonb_typeof(p->'accessToken') is distinct from 'string' or length(p->>'accessToken') not between 1 and 16384 or btrim(p->>'accessToken')='' or p->>'accessToken' ~ '[[:cntrl:]]' then raise exception 'owned_media_unavailable';end if;
 -- Match actual ordinary OAuth (expiresAt ISO) and refresh (epoch-ms) shape.
 exp:=greatest(case when jsonb_typeof(c.credentials->'expiresAt')='string' then (c.credentials->>'expiresAt')::timestamptz else null end,case when jsonb_typeof(c.credentials->'userAccessTokenExpiresAt')='number' then to_timestamp((c.credentials->>'userAccessTokenExpiresAt')::numeric/1000) else null end);
 if exp is null or exp<=clock_timestamp() then raise exception 'owned_media_unavailable';end if;
 return jsonb_build_object('epoch',ctl.epoch,'digest',encode(sha256(convert_to(jsonb_build_array(k.id,k.user_id,k.key_fingerprint,k.revoked_at,k.billing,c.id,c.api_key_id,c.provider,c.status,c.credentials)::text,'UTF8')),'hex'),'credentials',jsonb_build_object('pageAccessToken',p->>'accessToken'),'expiresAt',floor(extract(epoch from least(exp,clock_timestamp()+interval '2 minutes'))*1000));
end$$;

-- Operator policy changes are a local HOLD, never silent configuration drift.
create function ordinary_owned_private.control_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
 if NEW.owner_id is distinct from OLD.owner_id then raise exception 'owned_control_identity_immutable';end if;
 if (to_jsonb(NEW)-array['epoch','state']) is distinct from (to_jsonb(OLD)-array['epoch','state']) then NEW.state:='hold';end if;
 if NEW.state is distinct from OLD.state or (to_jsonb(NEW)-'epoch') is distinct from (to_jsonb(OLD)-'epoch') then NEW.epoch:=OLD.epoch+1;else NEW.epoch:=greatest(NEW.epoch,OLD.epoch);end if;
 return NEW;
end$$;
create trigger ordinary_owned_control_fence before update on ordinary_owned_private.controls for each row execute function ordinary_owned_private.control_fence();

-- Scrub a narrow scope BEFORE parent deletion loses ownership resolution.
create function ordinary_owned_private.erase_scope(p_owner uuid,p_key text,p_connection uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
 -- Existing signed privacy purge still deletes jobs/history/tokens immediately.
 -- This additional purge also covers direct database owner/key/connection deletion.
 delete from public.publish_jobs j using ordinary_owned_private.attempts t where j.id=t.job_id and (p_owner is null or t.owner_id=p_owner) and(p_key is null or t.key_id=p_key) and(p_connection is null or t.connection_id=p_connection);
 update ordinary_owned_private.attempts set owner_id=null,key_id=null,key_fingerprint=null,identity_digest=null,command_digest=null,connection_id=null,page_id=null,authority_digest=null,job_id=null,media_kind=null,state='erased',native_receipt_id=null where (p_owner is null or owner_id=p_owner) and(p_key is null or key_id=p_key) and(p_connection is null or connection_id=p_connection);
 update ordinary_owned_private.assets set owner_id=null,key_id=null,key_fingerprint=null,connection_id=null,page_id=null,authority_digest=null,mime=null,bytes=null,state='erased',verify_claim=null,cleanup_due_at=least(cleanup_due_at,clock_timestamp()) where(p_owner is null or owner_id=p_owner) and(p_key is null or key_id=p_key) and(p_connection is null or connection_id=p_connection);
end$$;
create function ordinary_owned_private.invalidate() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare old_owner uuid;new_owner uuid;old_key text;new_key text;
begin
 if TG_TABLE_SCHEMA='auth' then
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
create trigger ordinary_owned_owner_fence before update or delete on auth.users for each row execute function ordinary_owned_private.invalidate();
create trigger ordinary_owned_key_fence before insert or update or delete on public.api_keys for each row execute function ordinary_owned_private.invalidate();
create trigger ordinary_owned_connection_fence before insert or update or delete on public.connections for each row execute function ordinary_owned_private.invalidate();

-- Prefix is server-owned durable provenance independent of mutable original_request.
create function ordinary_owned_private.job_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare t ordinary_owned_private.attempts;a ordinary_owned_private.assets;expected text;
begin
 if TG_OP='DELETE' then
  if left(OLD.id,5)='oow1_' then
   select * into t from ordinary_owned_private.attempts where job_id=OLD.id for update;
   if found then
    update ordinary_owned_private.attempts set owner_id=null,key_id=null,key_fingerprint=null,identity_digest=null,command_digest=null,connection_id=null,page_id=null,authority_digest=null,job_id=null,media_kind=null,state='erased',native_receipt_id=null where id=t.id;
    update ordinary_owned_private.assets set owner_id=null,key_id=null,key_fingerprint=null,connection_id=null,page_id=null,authority_digest=null,mime=null,bytes=null,state='erased',verify_claim=null,cleanup_due_at=least(cleanup_due_at,clock_timestamp()) where id=t.asset_id;
   end if;
  end if;return OLD;
 end if;
 if TG_OP='UPDATE' and (left(OLD.id,5)='oow1_' or left(NEW.id,5)='oow1_') and OLD.id is distinct from NEW.id then raise exception 'owned_job_immutable';end if;
 if left(NEW.id,5)<>'oow1_' then return NEW;end if;
 select * into t from ordinary_owned_private.attempts where job_id=NEW.id;
 select * into a from ordinary_owned_private.assets where id=t.asset_id;
 if t.id is null or t.state='erased' or NEW.api_key_id is distinct from t.key_id or NEW.account_id is distinct from t.connection_id::text or NEW.provider<>'meta' or NEW.platform<>'facebook' or NEW.scheduled_at is not null or cardinality(NEW.media_urls)<>0 or NEW.original_request->'mediaAssetIds' is distinct from jsonb_build_array(t.asset_id) or NEW.original_request->>'pageId' is distinct from t.page_id then raise exception 'owned_job_immutable';end if;
 expected:=case t.state when 'published' then 'published' when 'accepted' then 'queued' else 'action_required' end;
 if NEW.status<>expected or NEW.provider_post_id is distinct from t.native_receipt_id then raise exception 'owned_job_projection_only';end if;
 if TG_OP='UPDATE' and jsonb_build_array(NEW.text,NEW.original_request,NEW.publish_use_receipt,NEW.created_at,NEW.retry_count,NEW.last_retried_at) is distinct from jsonb_build_array(OLD.text,OLD.original_request,OLD.publish_use_receipt,OLD.created_at,OLD.retry_count,OLD.last_retried_at) then raise exception 'owned_job_immutable';end if;
 return NEW;
end$$;
create trigger ordinary_owned_job_fence before insert or update or delete on public.publish_jobs for each row execute function ordinary_owned_private.job_fence();

create function public.ordinary_owned_media_v1(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare action text:=p_input->>'action';actor jsonb:=p_input->'actor';target jsonb;authz jsonb;
 k public.api_keys;u auth.users;ctl ordinary_owned_private.controls;a ordinary_owned_private.assets;t ordinary_owned_private.attempts;
 req jsonb;rid uuid;stamp timestamptz:=clock_timestamp();deadline timestamptz;total bigint;pending integer;outcome text;receipt text;v jsonb;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or octet_length(p_input::text)>1048576 then raise exception 'owned_media_unavailable';end if;
 if action='readiness' then
  select * into ctl from ordinary_owned_private.controls where state='active' order by owner_id limit 1;
  return jsonb_build_object('schemaVersion',1,'available',coalesce(ctl.storage_immutable_verified and ctl.bucket=p_input->>'bucket' and ctl.read_seconds=(p_input->>'readLifetimeSeconds')::integer and ctl.policy_version=p_input->>'policyVersion' and not exists(select 1 from ordinary_owned_private.controls c where c.state='active' and (c.bucket<>ctl.bucket or c.read_seconds<>ctl.read_seconds or c.policy_version<>ctl.policy_version or c.global_bytes<>ctl.global_bytes or not c.storage_immutable_verified)) and (select count(*)=5 from pg_trigger where tgname in('ordinary_owned_owner_fence','ordinary_owned_key_fence','ordinary_owned_connection_fence','ordinary_owned_job_fence','ordinary_owned_control_fence') and tgenabled='O'),false),'bucket',ctl.bucket,'readLifetimeSeconds',ctl.read_seconds,'policyVersion',ctl.policy_version);
 end if;
 if action in('cleanup_due','cleanup_begin','cleanup_finish') then
  if action='cleanup_due' then
   select coalesce(jsonb_agg(jsonb_build_object('id',q.id,'bucket',q.bucket,'objectPath',q.object_path)),'[]'::jsonb) into v from(select * from ordinary_owned_private.assets where cleanup_state<>'removed' and cleanup_due_at<=stamp and (state in('canceled','erased') or retention_at<=stamp) order by cleanup_due_at,id limit 20)q;
   return jsonb_build_object('items',v,'nextCursor',null);
  end if;
  select * into a from ordinary_owned_private.assets where id=(p_input->>'assetId')::uuid for update;
  if not found or a.cleanup_state='removed' then return null;end if;stamp:=clock_timestamp();
  if action='cleanup_begin' then
   if a.cleanup_due_at>stamp or not(a.state in('canceled','erased') or a.retention_at<=stamp) then return null;end if;
   -- Close future authorization first. Even an unknown native outcome is not a retention pin.
   update ordinary_owned_private.assets set state=case when state='erased' then state else 'canceled' end,cleanup_state='deleting',cleanup_claim=(p_input->>'claim')::uuid,cleanup_started_at=stamp,cleanup_due_at=stamp+interval '5 minutes' where id=a.id;
   -- Narrow read-only metadata fallback for an optional REST response field.
   -- Never mutate storage schema; never infer disabled from a missing column.
   receipt:=null;
   if to_regclass('storage.buckets') is not null then
    select to_jsonb(b)->>'versioning_status' into receipt from storage.buckets b where b.id=a.bucket and b.public=false;
   end if;
   v:=case when receipt='DISABLED' and p_input->>'projectRef' ~ '^[a-z0-9]{20}$' and p_input->>'policyVersion'=a.policy_version then jsonb_build_object('source','storage-bucket-metadata','projectRef',p_input->>'projectRef','policyVersion',a.policy_version,'bucket',a.bucket,'versioningStatus','DISABLED') else null end;
   return jsonb_build_object('assetId',a.id,'bucket',a.bucket,'objectPath',a.object_path,'claim',p_input->>'claim','versioningEvidence',v,'expiresAt',floor(extract(epoch from stamp+interval '2 minutes')*1000));
  end if;
  if a.cleanup_claim is distinct from (p_input->>'claim')::uuid then return jsonb_build_object('state','pending');end if;
  -- API removal is not physical backend erasure or billing relief. Admission
  -- capacity is logical reservation; uncertain late writes retain their exposure.
  -- Adapter supplies reviewed typed exact-path evidence; not arbitrary absence.
  v:=p_input->'evidence';
  -- Optional REST metadata fallback must still hold at settlement. Lock only
  -- this exact bucket row until commit, after the asset lock; no Storage writes.
  receipt:=null;
  if v->>'versioningMode'='metadata_disabled' and to_regclass('storage.buckets') is not null then
   select to_jsonb(b)->>'versioning_status' into receipt from storage.buckets b where b.id=a.bucket and b.public=false for share;
  end if;
  if v->>'outcome'='api_absent' and v->>'protocolVersion'='1' and v->>'bucket'=a.bucket and v->>'objectPath'=a.object_path and v->>'cleanupClaim'=a.cleanup_claim::text and jsonb_typeof(v->'deleteAcknowledged')='boolean' and v->'apiAbsenceConfirmed'='true'::jsonb and v->'privateBucketVerified'='true'::jsonb and v->'accessScopeVerified'='true'::jsonb and (v->>'versioningMode'='reported_disabled' or (v->>'versioningMode'='metadata_disabled' and receipt='DISABLED')) then
   -- A pre-horizon absence cannot become terminal merely by settling late.
   outcome:=case when a.late_write_seconds is not null and a.cleanup_started_at>greatest(a.authorization_expires_at,coalesce(a.read_horizon,a.authorization_expires_at))+make_interval(secs=>a.late_write_seconds) then 'removed' else 'absent_observed' end;
   update ordinary_owned_private.assets set cleanup_state=outcome,cleanup_claim=null,cleanup_due_at=stamp+interval '1 day' where id=a.id;
  else outcome:='pending';update ordinary_owned_private.assets set cleanup_state='pending',cleanup_claim=null,cleanup_due_at=stamp+interval '5 minutes' where id=a.id;end if;
  return jsonb_build_object('state',outcome);
 end if;
 if action not in('reserve','get','sign_upload','finish_upload_sign','claim_verify','finish_verify','cancel','lookup','status','admit','sign_read','begin','settle') then raise exception 'owned_media_unavailable';end if;
 -- Every caller-scope action verifies current owner/key; cleanup is subject-independent.
 if jsonb_typeof(actor) is distinct from 'object' or actor->>'ownerId' is null or actor->>'keyId' is null or actor->>'keyFingerprint' is null or actor->>'keyFingerprint'!~'^[a-f0-9]{64}$' then raise exception 'owned_media_unavailable';end if;
 select * into u from auth.users where id=(actor->>'ownerId')::uuid for update;
 if not found or u.deleted_at is not null or u.banned_until>stamp then raise exception 'owned_media_unavailable';end if;
 select * into k from public.api_keys where id=actor->>'keyId' for update;
 if not found or k.user_id is distinct from u.id or k.revoked_at is not null or k.key_fingerprint is distinct from actor->>'keyFingerprint' or (select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then raise exception 'owned_media_unavailable';end if;
 if action='reserve' then
  target:=p_input->'target';authz:=ordinary_owned_private.authority(actor,target);
  select * into ctl from ordinary_owned_private.controls where owner_id=u.id;
  if jsonb_typeof(p_input->'mime') is distinct from 'string' or jsonb_typeof(p_input->'bytes') is distinct from 'number' or p_input->>'mime' not in('image/jpeg','image/png','video/mp4') or (p_input->>'bytes')::bigint not between 1 and (case when p_input->>'mime'='video/mp4' then 52428800 else 8388608 end) then raise exception 'owned_media_unavailable';end if;
  -- A single capacity advisory lock, not a global owner/lifecycle chain.
  perform pg_advisory_xact_lock(904621317);stamp:=clock_timestamp();
  select coalesce(sum(reserved_bytes),0),count(*) filter(where state in('reserved','verifying')) into total,pending from ordinary_owned_private.assets where owner_id=u.id and cleanup_state<>'removed';
  if total+52428800>ctl.owner_bytes or pending>=ctl.pending_limit or (select coalesce(sum(reserved_bytes),0)+52428800 from ordinary_owned_private.assets where cleanup_state<>'removed')>ctl.global_bytes then raise exception 'owned_media_capacity';end if;
  rid:=gen_random_uuid();
  insert into ordinary_owned_private.assets(id,owner_id,key_id,key_fingerprint,connection_id,page_id,epoch,authority_digest,bucket,object_path,mime,bytes,reserved_bytes,state,authorization_expires_at,issuance_deadline,retention_at,cleanup_due_at,late_write_seconds,policy_version)
  values(rid,u.id,k.id,k.key_fingerprint,(target->>'connectionId')::uuid,target->>'pageId',(authz->>'epoch')::bigint,authz->>'digest',ctl.bucket,'assets/'||rid::text||case p_input->>'mime' when 'image/jpeg' then '.jpg' when 'image/png' then '.png' else '.mp4' end,p_input->>'mime',(p_input->>'bytes')::bigint,52428800,'reserved',stamp+interval '121 minutes',stamp+interval '1 minute',stamp+make_interval(secs=>ctl.retention_seconds),stamp+make_interval(secs=>ctl.retention_seconds),ctl.late_write_seconds,ctl.policy_version) returning * into a;
  return jsonb_build_object('asset',ordinary_owned_private.asset_json(a));
 end if;
 if action in('lookup','status','admit') then
  if p_input->>'identityDigest' is null or p_input->>'identityDigest'!~'^[a-f0-9]{64}$' or (action<>'status' and (p_input->>'commandDigest' is null or p_input->>'commandDigest'!~'^[a-f0-9]{64}$')) then raise exception 'owned_media_unavailable';end if;
  -- Per-key serialization uses the already-held actual key row; no success-only cache.
  select * into t from ordinary_owned_private.attempts where key_id=k.id and identity_digest=p_input->>'identityDigest';
  if found then return jsonb_build_object('status',case when action='status' or t.command_digest=p_input->>'commandDigest' then 'existing' else 'conflict' end,'attempt',ordinary_owned_private.attempt_json(t));end if;
  if action in('lookup','status') then return jsonb_build_object('status','absent');end if;
  req:=p_input->'request';
  if encode(sha256(convert_to(ordinary_owned_private.canonical(req),'UTF8')),'hex') is distinct from p_input->>'commandDigest' then raise exception 'owned_media_unavailable';end if;
  if jsonb_typeof(req) is distinct from 'object' or exists(select 1 from jsonb_object_keys(req) f where f not in('accountId','connectionId','provider','platform','pageId','text','mediaAssetIds','mediaUrls','scheduledAt','dryRun')) or req->>'provider' is distinct from 'meta' or req->>'platform' is distinct from 'facebook' or req->>'accountId' is distinct from req->>'connectionId' or jsonb_typeof(req->'text') is distinct from 'string' or length(req->>'text')>63206 or (req ?| array['firstComment','targets']) or (req ? 'dryRun' and req->'dryRun'<>'false'::jsonb) or coalesce(req->'scheduledAt','null'::jsonb)<>'null'::jsonb or coalesce(req->'mediaUrls','[]'::jsonb)<>'[]'::jsonb or jsonb_typeof(req->'mediaAssetIds') is distinct from 'array' or jsonb_array_length(req->'mediaAssetIds')<>1 or jsonb_typeof(p_input->'publishUseReceipt') is distinct from 'string' or length(p_input->>'publishUseReceipt') not between 1 and 200 then raise exception 'owned_media_unavailable';end if;
  target:=jsonb_build_object('connectionId',req->>'connectionId','pageId',req->>'pageId');authz:=ordinary_owned_private.authority(actor,target);
  select * into a from ordinary_owned_private.assets where id=(req#>>'{mediaAssetIds,0}')::uuid for update;stamp:=clock_timestamp();
  if not found or a.state<>'verified' or a.key_id is distinct from k.id or a.connection_id::text is distinct from req->>'connectionId' or a.page_id is distinct from req->>'pageId' or a.authority_digest is distinct from authz->>'digest' or a.epoch is distinct from (authz->>'epoch')::bigint or a.retention_at<=stamp or a.cleanup_state<>'pending' or exists(select 1 from ordinary_owned_private.attempts where asset_id=a.id) then raise exception 'owned_media_unavailable';end if;
  rid:=gen_random_uuid();
  insert into ordinary_owned_private.attempts(id,job_id,owner_id,key_id,key_fingerprint,identity_digest,command_digest,asset_id,connection_id,page_id,epoch,authority_digest,media_kind,state)
  values(rid,'oow1_'||rid::text,u.id,k.id,k.key_fingerprint,p_input->>'identityDigest',p_input->>'commandDigest',a.id,a.connection_id,a.page_id,a.epoch,a.authority_digest,case when a.mime='video/mp4' then 'video' else 'image' end,'admitted')returning * into t;
  insert into public.publish_jobs(id,account_id,platform,text,media_urls,scheduled_at,status,provider,provider_post_id,error_message,api_key_id,publish_use_receipt,created_at,updated_at,original_request,retry_count,last_retried_at)
  values(t.job_id,t.connection_id::text,'facebook',req->>'text','{}',null,'action_required','meta',null,'owned_media_pending',k.id,p_input->>'publishUseReceipt',stamp,stamp,req,0,null);
  return jsonb_build_object('status','admitted','attempt',ordinary_owned_private.attempt_json(t));
 end if;
 if action in('sign_read','begin','settle') then
  select * into t from ordinary_owned_private.attempts where id=(p_input->>'attemptId')::uuid and key_id=k.id;
  if not found then return null;end if;
  if action='settle' then
   select * into t from ordinary_owned_private.attempts where id=t.id for update;stamp:=clock_timestamp();
   outcome:=p_input->>'outcome';receipt:=p_input->>'nativeReceiptId';
   if t.state not in('begun','unknown') then return jsonb_build_object('attempt',ordinary_owned_private.attempt_json(t));end if;
   if outcome not in('published','accepted','unknown') or (t.media_kind='video' and outcome='published') or (outcome<>'unknown' and (receipt is null or (t.media_kind='video' and receipt!~'^[0-9]{1,100}$') or (t.media_kind='image' and (receipt!~'^[0-9]{1,100}_[0-9]{1,100}$' or split_part(receipt,'_',1)<>t.page_id)))) then raise exception 'owned_media_unavailable';end if;
   -- Unknown cannot be promoted by retrying send/settlement; a future GET-only observer is separate.
   if t.state='unknown' then return jsonb_build_object('attempt',ordinary_owned_private.attempt_json(t));end if;
   update ordinary_owned_private.attempts set state=outcome,native_receipt_id=case when outcome='unknown' then null else receipt end where id=t.id returning * into t;
   update public.publish_jobs set status=case outcome when 'published' then 'published' when 'accepted' then 'queued' else 'action_required' end,provider_post_id=t.native_receipt_id,error_message=case when outcome='unknown' then 'owned_media_outcome_unknown' else null end,updated_at=stamp where id=t.job_id;
   return jsonb_build_object('attempt',ordinary_owned_private.attempt_json(t));
  end if;
  target:=jsonb_build_object('connectionId',t.connection_id,'pageId',t.page_id);authz:=ordinary_owned_private.authority(actor,target);
  select * into a from ordinary_owned_private.assets where id=t.asset_id for update;
  select * into t from ordinary_owned_private.attempts where id=t.id for update;stamp:=clock_timestamp();
  if a.state<>'verified' or a.key_id is distinct from k.id or t.authority_digest is distinct from authz->>'digest' or t.epoch is distinct from (authz->>'epoch')::bigint or a.retention_at<=stamp or a.cleanup_state<>'pending' then return null;end if;
  if action='sign_read' then
   if t.state<>'admitted' then return null;end if;
   select * into ctl from ordinary_owned_private.controls where owner_id=u.id;
   deadline:=stamp+make_interval(secs=>ctl.read_seconds+30);
   update ordinary_owned_private.attempts set state='read_claimed',read_deadline=stamp+interval '30 seconds',read_expires_at=deadline where id=t.id returning * into t;
   update ordinary_owned_private.assets set read_horizon=greatest(coalesce(read_horizon,deadline),deadline) where id=a.id;
   return jsonb_build_object('attempt',ordinary_owned_private.attempt_json(t),'asset',ordinary_owned_private.asset_json(a),'expiresAt',floor(extract(epoch from deadline)*1000));
  end if;
  deadline:=to_timestamp((p_input->>'readExpiresAt')::numeric/1000);
  if t.state<>'read_claimed' or t.read_deadline<=stamp or deadline is null or deadline<=stamp+interval '60 seconds' or deadline>t.read_expires_at then return jsonb_build_object('allowed',false);end if;
  select original_request into req from public.publish_jobs where id=t.job_id and api_key_id=k.id for update;
  stamp:=clock_timestamp();
  if req is null or t.read_deadline<=stamp or deadline<=stamp+interval '60 seconds' or (authz->>'expiresAt')::numeric<=extract(epoch from stamp)*1000 then return jsonb_build_object('allowed',false);end if;
  update ordinary_owned_private.attempts set state='begun',read_expires_at=deadline,begin_expires_at=to_timestamp((authz->>'expiresAt')::numeric/1000) where id=t.id returning * into t;
  return jsonb_build_object('allowed',true,'attempt',ordinary_owned_private.attempt_json(t),'asset',ordinary_owned_private.asset_json(a),'request',req,'credentials',authz->'credentials','expiresAt',authz->'expiresAt');
 end if;
 -- Existing asset: target comes only from its immutable persisted binding.
 select * into a from ordinary_owned_private.assets where id=(p_input->>'assetId')::uuid and key_id=k.id;
 if not found then return jsonb_build_object('asset',null);end if;
 if action='cancel' then
  select * into a from ordinary_owned_private.assets where id=a.id and key_id=k.id for update;stamp:=clock_timestamp();
  if not found then return jsonb_build_object('asset',null);end if;
  update ordinary_owned_private.assets set state='canceled',verify_claim=null,cleanup_due_at=stamp where id=a.id returning * into a;
  return jsonb_build_object('asset',ordinary_owned_private.asset_json(a));
 end if;
 target:=jsonb_build_object('connectionId',a.connection_id,'pageId',a.page_id);authz:=ordinary_owned_private.authority(actor,target);
 select * into a from ordinary_owned_private.assets where id=a.id and key_id=k.id for update;stamp:=clock_timestamp();
 if not found or a.authority_digest is distinct from authz->>'digest' or a.epoch is distinct from (authz->>'epoch')::bigint or a.state in('canceled','erased') then return jsonb_build_object('asset',null);end if;
 if action='get' then return jsonb_build_object('asset',ordinary_owned_private.asset_json(a));end if;
 if action='sign_upload' then
  if a.state<>'reserved' or a.upload_claimed or a.issuance_deadline<=stamp then return jsonb_build_object('asset',null);end if;
  update ordinary_owned_private.assets set upload_claimed=true where id=a.id returning * into a;
  return jsonb_build_object('asset',ordinary_owned_private.asset_json(a));
 elsif action='finish_upload_sign' then
  deadline:=to_timestamp((p_input->>'expiresAt')::numeric/1000);
  if p_input->>'outcome'='issued' and a.upload_claimed and not a.upload_issued and a.state='reserved' and a.issuance_deadline>stamp and deadline>stamp and deadline<=a.authorization_expires_at then
   update ordinary_owned_private.assets set upload_issued=true where id=a.id;
   return jsonb_build_object('state','issued','expiresAt',p_input->'expiresAt');
  end if;
  update ordinary_owned_private.assets set state='canceled',cleanup_due_at=stamp where id=a.id;
  return jsonb_build_object('state','unknown');
 elsif action='claim_verify' then
  if a.state<>'reserved' or not a.upload_issued or a.authorization_expires_at<=stamp then return jsonb_build_object('asset',null);end if;
  update ordinary_owned_private.assets set state='verifying',verify_claim=(p_input->>'claim')::uuid where id=a.id returning * into a;
  return jsonb_build_object('asset',ordinary_owned_private.asset_json(a));
 elsif action='finish_verify' then
  if a.state<>'verifying' or a.verify_claim is distinct from (p_input->>'claim')::uuid or jsonb_typeof(p_input->'verified') is distinct from 'boolean' then return jsonb_build_object('asset',null);end if;
  update ordinary_owned_private.assets set state=case when (p_input->>'verified')::boolean then 'verified' else 'canceled' end,verify_claim=null where id=a.id returning * into a;
  return jsonb_build_object('asset',ordinary_owned_private.asset_json(a));
 end if;
 raise exception 'owned_media_unavailable';
end$$;
revoke all on all functions in schema ordinary_owned_private from public,anon,authenticated,service_role;
revoke all on function public.ordinary_owned_media_v1(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_owned_media_v1(jsonb) to service_role;
commit;
