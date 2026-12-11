-- LOCAL PREPARATION ONLY. Not a production migration. Requires reviewed media
-- fixture and actual publish_jobs owner/platform/provider/original_request fields.
create table public.media_dispatch_claims (
 job_id text primary key references public.publish_jobs(id) on delete restrict,
 owner_key_id text not null references public.api_keys(id) on delete restrict,
 claim uuid not null unique, state text not null check(state in ('admitted','sending','complete','uncertain','aborted')),
 expires_at timestamptz not null, created_at timestamptz not null default clock_timestamp()
);
create table public.media_dispatch_retired_jobs(job_hash text primary key check(length(job_hash)=64));
alter table public.media_dispatch_retired_jobs enable row level security;
revoke all on public.media_dispatch_retired_jobs from public,anon,authenticated;
revoke all on public.media_dispatch_retired_jobs from service_role;
grant select on public.media_dispatch_retired_jobs to service_role;
alter table public.media_dispatch_claims enable row level security;
revoke all on public.media_dispatch_claims from public,anon,authenticated;
revoke all on public.media_dispatch_claims from service_role;
grant select on public.media_dispatch_claims to service_role;

-- All admitted jobs preserve key -> connection -> sorted assets -> job lock order.
-- Caller never supplies asset metadata, owner, provider or platform assertions.
create function public.lock_media_dispatch_context(p_owner text,p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare j public.publish_jobs; ids uuid[]; actual uuid[]; assets jsonb; fingerprint text; connection_id text; connection_provider text;
begin
 select key_fingerprint into fingerprint from public.api_keys where id=p_owner and revoked_at is null for share;
 if not found or fingerprint is null then return null;end if;
 select account_id,provider into connection_id,connection_provider from public.publish_jobs where id=p_job and api_key_id=p_owner;
 if not found then return null;end if;
 perform 1 from public.connections where id::text=connection_id and api_key_id=fingerprint and status='active' and provider=connection_provider for share;
 if not found then return null;end if;
 select array_agg(asset_id order by asset_id) into ids from public.media_asset_job_refs where job_id=p_job;
 if ids is null or cardinality(ids)<1 or cardinality(ids)>9 then return null;end if;
 perform 1 from public.media_assets where id=any(ids) order by id for update;
 select * into j from public.publish_jobs where id=p_job and api_key_id=p_owner for update;
 if not found or j.account_id is distinct from connection_id or j.provider is distinct from connection_provider or j.status<>'queued' or j.provider is null or j.provider in ('pending','blotato') then return null;end if;
 select array_agg(asset_id order by asset_id) into actual from public.media_asset_job_refs where job_id=p_job;
 if actual is distinct from ids then return null;end if;
 if cardinality(j.media_urls)>0 or coalesce(j.original_request->'mediaUrls','[]'::jsonb)<>'[]'::jsonb then return null;end if;
 if jsonb_typeof(j.original_request->'mediaAssetIds') is distinct from 'array' then return null;end if;
 if jsonb_array_length(j.original_request->'mediaAssetIds')<>cardinality(ids) then return null;end if;
 if exists(select 1 from jsonb_array_elements_text(j.original_request->'mediaAssetIds') value where value !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')then return null;end if;
 select array_agg(value::uuid order by value::uuid) into actual from jsonb_array_elements_text(j.original_request->'mediaAssetIds') value;
 if actual is distinct from ids then return null;end if;
 if exists(select 1 from public.media_assets where id=any(ids) and (owner_key_id<>p_owner or status<>'verified' or cleaned_at is not null or cleanup_claim is not null))then return null;end if;
 select jsonb_agg(public.media_asset_json(a) order by x.position) into assets from jsonb_array_elements_text(j.original_request->'mediaAssetIds') with ordinality as x(value,position) join public.media_assets a on a.id=x.value::uuid;
 return jsonb_build_object('ownerKeyId',p_owner,'jobId',j.id,'provider',j.provider,'platform',j.platform,'accountId',j.account_id,'assets',assets);
end$$;
create function public.claim_media_dispatch(p_owner text,p_job text,p_claim uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare context jsonb;deadline timestamptz;
begin
 context:=public.lock_media_dispatch_context(p_owner,p_job);if context is null or exists(select 1 from public.media_dispatch_retired_jobs where job_hash=encode(sha256(convert_to(p_job,'UTF8')),'hex'))then return null;end if;
 deadline:=clock_timestamp()+interval '2 minutes';
 insert into public.media_dispatch_claims(job_id,owner_key_id,claim,state,expires_at)values(p_job,p_owner,p_claim,'admitted',deadline)on conflict do nothing;
 if not found then return null;end if;
 return context||jsonb_build_object('claim',p_claim,'expiresAt',floor(extract(epoch from deadline)*1000));
end$$;
create function public.begin_media_dispatch(p_owner text,p_job text,p_claim uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare context jsonb; frozen jsonb;
begin
 context:=public.lock_media_dispatch_context(p_owner,p_job);
 if context is null then return null;end if;
 -- The preceding owner-bound connection lock remains held in this transaction.
 -- Snapshot is returned only to the server; never persisted in jobs/claims.
 select credentials into frozen from public.connections where id::text=context->>'accountId';
 if jsonb_typeof(frozen) is distinct from 'object' or octet_length(frozen::text)>65536 then return null;end if;
 update public.media_dispatch_claims set state='sending' where job_id=p_job and owner_key_id=p_owner and claim=p_claim and state='admitted' and expires_at>clock_timestamp();
 if not found then return null;end if;
 return jsonb_build_object('credentials',frozen);
end$$;
create function public.finish_media_dispatch(p_owner text,p_job text,p_claim uuid,p_confirmed boolean) returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 update public.media_dispatch_claims set state=case when p_confirmed is true then 'complete' else 'uncertain' end where job_id=p_job and owner_key_id=p_owner and claim=p_claim and state='sending';
 return found;
end$$;
create function public.abort_media_dispatch(p_owner text,p_job text,p_claim uuid) returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 update public.media_dispatch_claims set state='aborted' where job_id=p_job and owner_key_id=p_owner and claim=p_claim and state='admitted';return found;
end$$;
-- Override asset cancellation only in this fixture. An admitted claim can be
-- aborted before begin_send; an in-flight/uncertain send cannot be called canceled.
create or replace function public.cancel_media_asset(p_owner text,p_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare a public.media_assets;
begin
 select * into a from public.media_assets where id=p_id and owner_key_id=p_owner and cleaned_at is null for update;
 if not found then return null;end if;
 if exists(select 1 from public.media_dispatch_claims c join public.media_asset_job_refs r on r.job_id=c.job_id where r.asset_id=p_id and c.state in ('sending','uncertain'))then return null;end if;
 update public.media_dispatch_claims c set state='aborted' where c.state='admitted' and exists(select 1 from public.media_asset_job_refs r where r.asset_id=p_id and r.job_id=c.job_id);
 update public.media_assets set status='canceled',verification_claim=null,verification_expires_at=null where id=p_id returning * into a;
 return public.media_asset_json(a);
end$$;
revoke all on function public.lock_media_dispatch_context(text,text),public.claim_media_dispatch(text,text,uuid),public.begin_media_dispatch(text,text,uuid),public.finish_media_dispatch(text,text,uuid,boolean),public.abort_media_dispatch(text,text,uuid) from public,anon,authenticated;
grant execute on function public.lock_media_dispatch_context(text,text),public.claim_media_dispatch(text,text,uuid),public.begin_media_dispatch(text,text,uuid),public.finish_media_dispatch(text,text,uuid,boolean),public.abort_media_dispatch(text,text,uuid) to service_role;
-- A dispatch claim freezes its asset set. Ambiguous sends retain all pins even
-- if another worker accidentally labels the job failed; cleanup cannot proceed.
create function public.guard_media_dispatch_reference() returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 if tg_op='UPDATE' then raise exception 'media_reference_identity_immutable';end if;
 if tg_op='INSERT' then
  if exists(select 1 from public.media_dispatch_claims where job_id=new.job_id)then raise exception 'media_dispatch_assets_frozen';end if;
  return new;
 end if;
 if exists(select 1 from public.media_dispatch_claims where job_id=old.job_id and state in ('admitted','sending','uncertain'))then raise exception 'media_dispatch_outcome_pending';end if;
 return old;
end$$;
create trigger media_dispatch_reference_guard before insert or update or delete on public.media_asset_job_refs for each row execute function public.guard_media_dispatch_reference();
revoke all on function public.guard_media_dispatch_reference() from public,anon,authenticated;
grant execute on function public.guard_media_dispatch_reference() to service_role;
-- Explicit local erasure preparation only. Uncertain outcomes cannot be purged;
-- they require a separately reviewed authoritative provider reconciliation path.
create function public.purge_terminal_media_dispatch(p_owner text,p_job text) returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 perform 1 from public.publish_jobs where id=p_job and api_key_id=p_owner and status in ('published','failed','canceled') and updated_at<clock_timestamp()-interval '7 days' for update;
 if not found or exists(select 1 from public.media_asset_job_refs where job_id=p_job)then return false;end if;
 perform 1 from public.media_dispatch_claims where job_id=p_job and owner_key_id=p_owner and state in ('complete','aborted') for update;
 if not found then return false;end if;
 insert into public.media_dispatch_retired_jobs(job_hash)values(encode(sha256(convert_to(p_job,'UTF8')),'hex'))on conflict do nothing;
 delete from public.media_dispatch_claims where job_id=p_job and owner_key_id=p_owner and state in ('complete','aborted');return found;
end$$;
revoke all on function public.purge_terminal_media_dispatch(text,text) from public,anon,authenticated;
grant execute on function public.purge_terminal_media_dispatch(text,text) to service_role;


-- Fixture owner is the verified disposable postgres role. Runtime roles cannot
-- replace these RPCs or directly mutate claims; all transitions go through CAS.
alter function public.lock_media_dispatch_context(text,text) owner to postgres;
alter function public.claim_media_dispatch(text,text,uuid) owner to postgres;
alter function public.begin_media_dispatch(text,text,uuid) owner to postgres;
alter function public.finish_media_dispatch(text,text,uuid,boolean) owner to postgres;
alter function public.abort_media_dispatch(text,text,uuid) owner to postgres;
alter function public.cancel_media_asset(text,uuid) owner to postgres;
alter function public.guard_media_dispatch_reference() owner to postgres;
alter function public.purge_terminal_media_dispatch(text,text) owner to postgres;
-- Consistency: runtime cannot bypass the cancellation/claim model by directly
-- modifying an asset status or reference row. Existing owner-scoped mutation
-- RPCs retain their signatures but execute under the fixed trusted fixture owner.
revoke insert,update,delete,truncate,references,trigger on public.media_assets,public.media_asset_job_refs,public.media_asset_retired_paths from service_role;
grant select on public.media_assets,public.media_asset_job_refs,public.media_asset_retired_paths to service_role;
do $$declare signature text;begin
 foreach signature in array array[
 'reserve_media_asset(jsonb,bigint,bigint,integer)',
 'claim_media_verification(text,uuid,uuid)',
 'finish_media_verification(text,uuid,uuid,boolean)',
 'recover_media_verification(text,uuid)',
 'pin_media_asset_job(text,uuid,text)',
 'release_media_asset_job(text,uuid,text)',
 'claim_media_cleanup(text,uuid,uuid)',
 'finish_media_cleanup(text,uuid,uuid,boolean)',
 'purge_cleaned_media_asset(text,uuid)'
 ]loop
 execute 'alter function public.'||signature||' owner to postgres';
 execute 'alter function public.'||signature||' security definer';
 execute 'alter function public.'||signature||' set search_path=pg_catalog,public';
 execute 'revoke all on function public.'||signature||' from public,anon,authenticated';
 execute 'grant execute on function public.'||signature||' to service_role';
 end loop;
end$$;

-- HTTP request admission outlives process/cache restarts and ambiguous dispatch.
-- Local retention design only: no production table/retention policy approved.
create table public.media_publish_request_admissions (
 owner_key_id text not null references public.api_keys(id) on delete restrict,
 request_key_hash text not null check(request_key_hash ~ '^[a-f0-9]{64}$'),
 body_hash text not null check(body_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 primary key(owner_key_id,request_key_hash)
);
alter table public.media_publish_request_admissions enable row level security;
revoke all on public.media_publish_request_admissions from public,anon,authenticated,service_role;
grant select on public.media_publish_request_admissions to service_role;
create function public.admit_media_publish_request(p_owner text,p_key_hash text,p_body_hash text) returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 if p_key_hash !~ '^[a-f0-9]{64}$' or p_body_hash !~ '^[a-f0-9]{64}$' then return false;end if;
 perform 1 from public.api_keys where id=p_owner and revoked_at is null for share;
 if not found then return false;end if;
 insert into public.media_publish_request_admissions(owner_key_id,request_key_hash,body_hash)values(p_owner,p_key_hash,p_body_hash)on conflict do nothing;
 return found;
end$$;
alter function public.admit_media_publish_request(text,text,text) owner to postgres;
revoke all on function public.admit_media_publish_request(text,text,text) from public,anon,authenticated;
grant execute on function public.admit_media_publish_request(text,text,text) to service_role;
