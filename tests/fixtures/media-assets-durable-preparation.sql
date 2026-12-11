-- LOCAL TEST/PREPARATION ONLY. Not a migration; never applied to a real project.
-- Requires existing api_keys(id text, revoked_at) and publish_jobs(id text,
-- api_key_id text, status text, updated_at timestamptz). Standard uploads only.
create table public.media_assets (
 id uuid primary key, owner_key_id text not null references public.api_keys(id) on delete restrict,
 object_path text not null unique, mime text not null check(mime in ('image/jpeg','image/png','video/mp4')),
 bytes bigint not null check(bytes between 1 and 52428800),
 status text not null check(status in ('reserved','verifying','verified','canceled','rejected')),
 authorization_expires_at bigint not null, reserved_bytes bigint not null check(reserved_bytes in (0,52428800)),
 verification_claim uuid, verification_expires_at timestamptz,
 cleanup_claim uuid, cleanup_expires_at timestamptz, cleaned_at timestamptz,
 retention_until timestamptz not null,
 check(object_path = 'assets/' || id::text || case mime when 'image/jpeg' then '.jpg' when 'image/png' then '.png' else '.mp4' end),
 check(mime='video/mp4' or bytes<=8388608),
 check((cleaned_at is null and reserved_bytes=52428800) or (cleaned_at is not null and reserved_bytes=0))
);
-- Local design candidate only: opaque retired path hashes, no owner/media data.
-- Production retention policy for this ledger still needs explicit approval.
create table public.media_asset_retired_paths(path_hash text primary key check(length(path_hash)=64));
alter table public.media_asset_retired_paths enable row level security;
revoke all on public.media_asset_retired_paths from public,anon,authenticated;
grant select,insert on public.media_asset_retired_paths to service_role;
create index media_assets_owner on public.media_assets(owner_key_id);
create table public.media_asset_job_refs (
 asset_id uuid not null references public.media_assets(id) on delete restrict,
 job_id text not null references public.publish_jobs(id) on delete restrict,
 primary key(asset_id,job_id)
);
alter table public.media_assets enable row level security;
alter table public.media_asset_job_refs enable row level security;
revoke all on public.media_assets,public.media_asset_job_refs from public,anon,authenticated;
grant select,insert,update,delete on public.media_assets,public.media_asset_job_refs to service_role;

create function public.media_asset_immutable() returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
 if (new.id,new.owner_key_id,new.object_path,new.mime,new.bytes,new.authorization_expires_at) is distinct from
    (old.id,old.owner_key_id,old.object_path,old.mime,old.bytes,old.authorization_expires_at) then raise exception 'media_asset_immutable'; end if;
 return new;
end $$;
create trigger media_asset_immutable before update on public.media_assets for each row execute function public.media_asset_immutable();
create function public.media_asset_json(a public.media_assets) returns jsonb language sql stable security invoker set search_path=pg_catalog,public as $$
 select case when a.id is null then null else jsonb_build_object('id',a.id,'ownerKeyId',a.owner_key_id,'objectPath',a.object_path,'mime',a.mime,'bytes',a.bytes,'status',a.status,'authorizationExpiresAt',a.authorization_expires_at,'reservedBytes',a.reserved_bytes,'verificationClaim',a.verification_claim) end
$$;
create function public.reserve_media_asset(p_asset jsonb,p_owner_bytes bigint,p_global_bytes bigint,p_pending integer) returns boolean language plpgsql security invoker set search_path=pg_catalog,public as $$
declare a public.media_assets; now_ms bigint:=floor(extract(epoch from clock_timestamp())*1000); total bigint; owned bigint; pending integer;
begin
 if p_owner_bytes<52428800 or p_global_bytes<p_owner_bytes or p_pending<1 or p_owner_bytes is null or p_global_bytes is null or p_pending is null then return false; end if;
 a.id:=(p_asset->>'id')::uuid; a.owner_key_id:=p_asset->>'ownerKeyId'; a.object_path:=p_asset->>'objectPath';a.mime:=p_asset->>'mime';a.bytes:=(p_asset->>'bytes')::bigint;
 a.authorization_expires_at:=(p_asset->>'authorizationExpiresAt')::bigint;
 if a.authorization_expires_at is null or a.authorization_expires_at<=now_ms or a.authorization_expires_at>now_ms+7260000 or (p_asset->>'reservedBytes')::bigint is distinct from 52428800 or p_asset->>'status' is distinct from 'reserved' then return false; end if;
 -- Serialize only quota reservation, not network I/O. Cleanup can only lower usage.
 perform pg_advisory_xact_lock(731201,1);
 perform 1 from public.api_keys where id=a.owner_key_id and revoked_at is null for share;
 if not found then return false; end if;
 if exists(select 1 from public.media_assets where id=a.id or object_path=a.object_path) or exists(select 1 from public.media_asset_retired_paths where path_hash=encode(sha256(convert_to(a.object_path,'UTF8')),'hex')) then return false; end if;
 select coalesce(sum(reserved_bytes),0) into total from public.media_assets;
 select coalesce(sum(reserved_bytes),0),count(*) filter(where status<>'verified' and cleaned_at is null) into owned,pending from public.media_assets where owner_key_id=a.owner_key_id;
 if total>p_global_bytes-52428800 or owned>p_owner_bytes-52428800 or pending>=p_pending then return false; end if;
 insert into public.media_assets(id,owner_key_id,object_path,mime,bytes,status,authorization_expires_at,reserved_bytes,retention_until)
 values(a.id,a.owner_key_id,a.object_path,a.mime,a.bytes,'reserved',a.authorization_expires_at,52428800,to_timestamp(a.authorization_expires_at/1000.0)+interval '24 hours');
 return true;
end $$;
create function public.get_media_asset(p_owner text,p_id uuid) returns jsonb language sql stable security invoker set search_path=pg_catalog,public as $$
 select public.media_asset_json(a) from public.media_assets a join public.api_keys k on k.id=a.owner_key_id where a.owner_key_id=p_owner and a.id=p_id and k.revoked_at is null and a.cleaned_at is null and a.cleanup_claim is null
$$;
create function public.claim_media_verification(p_owner text,p_id uuid,p_claim uuid) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare a public.media_assets;
begin
 perform 1 from public.api_keys where id=p_owner and revoked_at is null for share; if not found then return null; end if;
 update public.media_assets set status='verifying',verification_claim=p_claim,verification_expires_at=clock_timestamp()+interval '5 minutes'
 where id=p_id and owner_key_id=p_owner and status='reserved' and cleanup_claim is null and cleaned_at is null and authorization_expires_at>floor(extract(epoch from clock_timestamp())*1000) returning * into a;
 return public.media_asset_json(a);
end $$;
create function public.finish_media_verification(p_owner text,p_id uuid,p_claim uuid,p_verified boolean) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare a public.media_assets;
begin
 perform 1 from public.api_keys where id=p_owner and revoked_at is null for share; if not found then return null; end if;
 update public.media_assets set status=case when p_verified then 'verified' else 'rejected' end,
 verification_claim=null,verification_expires_at=null,retention_until=greatest(retention_until,case when p_verified then clock_timestamp()+interval '7 days' else retention_until end)
 where id=p_id and owner_key_id=p_owner and status='verifying' and verification_claim=p_claim and verification_expires_at>clock_timestamp() and cleaned_at is null and cleanup_claim is null returning * into a;
 return public.media_asset_json(a);
end $$;
create function public.cancel_media_asset(p_owner text,p_id uuid) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare a public.media_assets;
begin
 -- Tombstone only, including revoked keys for controlled erasure. No quota release.
 update public.media_assets set status='canceled',verification_claim=null,verification_expires_at=null where id=p_id and owner_key_id=p_owner and cleaned_at is null returning * into a;
 return public.media_asset_json(a);
end $$;
create function public.recover_media_verification(p_owner text,p_id uuid) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare a public.media_assets;
begin
 update public.media_assets set status=case when authorization_expires_at>floor(extract(epoch from clock_timestamp())*1000) then 'reserved' else 'rejected' end,verification_claim=null,verification_expires_at=null
 where id=p_id and owner_key_id=p_owner and status='verifying' and verification_expires_at<=clock_timestamp() and cleaned_at is null and cleanup_claim is null returning * into a;
 return public.media_asset_json(a);
end $$;
create function public.pin_media_asset_job(p_owner text,p_id uuid,p_job text) returns boolean language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
 perform 1 from public.api_keys where id=p_owner and revoked_at is null for share; if not found then return false; end if;
 perform 1 from public.media_assets where id=p_id and owner_key_id=p_owner and status='verified' and cleanup_claim is null and cleaned_at is null for update; if not found then return false; end if;
 perform 1 from public.publish_jobs where id=p_job and api_key_id=p_owner and status in ('queued','scheduled','action_required') for share; if not found then return false; end if;
 insert into public.media_asset_job_refs values(p_id,p_job) on conflict do nothing; return true;
end $$;
create function public.release_media_asset_job(p_owner text,p_id uuid,p_job text) returns boolean language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
 perform 1 from public.media_assets where id=p_id and owner_key_id=p_owner for update; if not found then return false; end if;
 -- Only known terminal statuses, with processing grace. Unknown states stay pinned.
 perform 1 from public.publish_jobs where id=p_job and api_key_id=p_owner and status in ('published','failed','canceled') and updated_at<=clock_timestamp()-interval '7 days' for update; if not found then return false; end if;
 delete from public.media_asset_job_refs where asset_id=p_id and job_id=p_job; return found;
end $$;
create function public.claim_media_cleanup(p_owner text,p_id uuid,p_claim uuid) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare a public.media_assets;
begin
 select * into a from public.media_assets where id=p_id and owner_key_id=p_owner for update;
 if not found or a.cleaned_at is not null or a.status='verifying' or a.authorization_expires_at>floor(extract(epoch from clock_timestamp())*1000) or a.retention_until>clock_timestamp() or (a.cleanup_claim is not null and a.cleanup_expires_at>clock_timestamp()) or exists(select 1 from public.media_asset_job_refs where asset_id=p_id) then return null; end if;
 update public.media_assets set cleanup_claim=p_claim,cleanup_expires_at=clock_timestamp()+interval '5 minutes' where id=p_id returning * into a;
 return public.media_asset_json(a);
end $$;
create function public.finish_media_cleanup(p_owner text,p_id uuid,p_claim uuid,p_deleted boolean) returns boolean language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
 if p_deleted is distinct from true then return false; end if;
 -- Trusted adapter must supply authoritative object-delete/not-found receipt.
 update public.media_assets set cleaned_at=clock_timestamp(),reserved_bytes=0,cleanup_claim=null,cleanup_expires_at=null
 where id=p_id and owner_key_id=p_owner and cleanup_claim=p_claim and cleanup_expires_at>clock_timestamp() and cleaned_at is null and authorization_expires_at<=floor(extract(epoch from clock_timestamp())*1000) and not exists(select 1 from public.media_asset_job_refs where asset_id=p_id);
 return found;
end $$;

revoke all on function public.media_asset_immutable(),public.media_asset_json(public.media_assets),public.reserve_media_asset(jsonb,bigint,bigint,integer),public.get_media_asset(text,uuid),public.claim_media_verification(text,uuid,uuid),public.finish_media_verification(text,uuid,uuid,boolean),public.cancel_media_asset(text,uuid),public.recover_media_verification(text,uuid),public.pin_media_asset_job(text,uuid,text),public.release_media_asset_job(text,uuid,text),public.claim_media_cleanup(text,uuid,uuid),public.finish_media_cleanup(text,uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.media_asset_immutable(),public.media_asset_json(public.media_assets),public.reserve_media_asset(jsonb,bigint,bigint,integer),public.get_media_asset(text,uuid),public.claim_media_verification(text,uuid,uuid),public.finish_media_verification(text,uuid,uuid,boolean),public.cancel_media_asset(text,uuid),public.recover_media_verification(text,uuid),public.pin_media_asset_job(text,uuid,text),public.release_media_asset_job(text,uuid,text),public.claim_media_cleanup(text,uuid,uuid),public.finish_media_cleanup(text,uuid,uuid,boolean) to service_role;

-- Explicit terminal erasure barrier; no caller, worker or production mount exists.
create function public.purge_cleaned_media_asset(p_owner text,p_id uuid) returns boolean language plpgsql security invoker set search_path=pg_catalog,public as $$
declare a public.media_assets;
begin
 select * into a from public.media_assets where id=p_id and owner_key_id=p_owner for update;
 if not found or a.cleaned_at is null or a.reserved_bytes<>0 or a.authorization_expires_at>floor(extract(epoch from clock_timestamp())*1000) or a.cleanup_claim is not null or exists(select 1 from public.media_asset_job_refs where asset_id=p_id) then return false; end if;
 insert into public.media_asset_retired_paths(path_hash) values(encode(sha256(convert_to(a.object_path,'UTF8')),'hex')) on conflict do nothing;
 delete from public.media_assets where id=p_id and owner_key_id=p_owner;
 return found;
end $$;
revoke all on function public.purge_cleaned_media_asset(text,uuid) from public,anon,authenticated;
grant execute on function public.purge_cleaned_media_asset(text,uuid) to service_role;
