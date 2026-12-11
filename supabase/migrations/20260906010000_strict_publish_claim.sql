-- Additive strict-v1 contract. Apply only to a verified target with release approval.
begin;
alter table public.publish_jobs add column if not exists strict_publish boolean not null default false;
alter table public.publish_jobs add column if not exists strict_usage_state text
  check (strict_usage_state in ('manual_review','recorded'));

-- A client-visible version must change even for two writes in one millisecond.
-- Preserve the existing updated_at API while making it strictly monotonic in DB.
create or replace function public.advance_connection_version() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 microsecond');
  return new;
end $$;
drop trigger if exists advance_connection_version on public.connections;
create trigger advance_connection_version before update on public.connections
for each row execute function public.advance_connection_version();

-- No FK/cascade/TTL: deleting authored content must never permit request-key reuse.
-- Owners and keys are stable IDs/hashes, never credentials. Store no raw body here.
create table if not exists public.strict_publish_keys (
  owner_id text not null,
  key_hash text not null check (key_hash ~ '^[a-f0-9]{64}$'),
  body_hash text not null check (body_hash ~ '^[a-f0-9]{64}$'),
  job_id text not null unique,
  primary key (owner_id, key_hash)
);
alter table public.strict_publish_keys enable row level security;
revoke all on public.strict_publish_keys from public, anon, authenticated, service_role;
grant select on public.strict_publish_keys to service_role;

create or replace function public.guard_strict_publish_job() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and old.strict_publish then
    if not new.strict_publish or
       row(new.id,new.account_id,new.platform,new.text,new.media_urls,new.provider,new.created_at)
       is distinct from row(old.id,old.account_id,old.platform,old.text,old.media_urls,old.provider,old.created_at)
       or (new.api_key_id is distinct from old.api_key_id and new.api_key_id is not null) then
      raise exception 'Strict publish identity is immutable';
    end if;
  end if;
  if new.strict_publish and (new.scheduled_at is not null or new.original_request is not null
     or new.status not in ('action_required','queued','published','failed') or new.platform = 'pinterest'
     or new.retry_count <> 0 or new.last_retried_at is not null) then
    raise exception 'Strict job cannot be scheduled, replayed or retain provider replay data';
  end if;
  return new;
end $$;
drop trigger if exists guard_strict_publish_job on public.publish_jobs;
create trigger guard_strict_publish_job before insert or update on public.publish_jobs
for each row execute function public.guard_strict_publish_job();

create or replace function public.claim_strict_publish(
  p_owner text, p_key_hash text, p_body_hash text, p_job_id text, p_request jsonb,
  p_connection_owner text, p_connection_updated_at timestamptz, p_connection_credentials jsonb
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  inserted_count integer;
  binding public.strict_publish_keys%rowtype;
  job public.publish_jobs%rowtype;
  connection public.connections%rowtype;
  api_key public.api_keys%rowtype;
begin
  if p_owner is null or length(p_owner) = 0 or p_request->>'connectionId' is distinct from p_request->>'accountId'
     or p_request->>'scheduledAt' is not null or p_request->>'platform' = 'pinterest' then
    raise exception 'Invalid strict request';
  end if;
  -- Unique index arbitrates concurrent processes. Insert and native job commit together.
  insert into public.strict_publish_keys(owner_id,key_hash,body_hash,job_id)
    values(p_owner,p_key_hash,p_body_hash,p_job_id)
    on conflict (owner_id,key_hash) do nothing;
  get diagnostics inserted_count = row_count;
  select * into strict binding from public.strict_publish_keys where owner_id=p_owner and key_hash=p_key_hash;
  if inserted_count = 1 then
    select * into api_key from public.api_keys where id=p_owner for share;
    if api_key.id is null or api_key.revoked_at is not null or api_key.key_fingerprint is distinct from p_connection_owner then
      raise exception 'Strict API key authorization changed';
    end if;
    -- Consume authorization at this transaction, serialized against rehome/revoke/delete.
    -- Compare the exact credential snapshot as well as the visible version; timestamps alone
    -- can collide. Snapshot stays in memory and is never written into the ledger/job.
    select * into connection from public.connections where id::text=p_request->>'connectionId' for share;
    if connection.id is null or connection.status <> 'active' or connection.api_key_id is distinct from p_connection_owner
       or connection.provider is distinct from p_request->>'provider'
       or connection.updated_at is distinct from p_connection_updated_at
       or connection.credentials is distinct from p_connection_credentials then
      raise exception 'Strict connection authorization changed';
    end if;
    insert into public.publish_jobs(id,account_id,platform,text,media_urls,status,provider,api_key_id,
      strict_publish,strict_usage_state,error_message,original_request,scheduled_at)
    values(p_job_id,p_request->>'accountId',p_request->>'platform',p_request->>'text',
      array(select jsonb_array_elements_text(p_request->'mediaUrls')),'action_required',p_request->>'provider',
      p_owner,true,'manual_review','strict_outcome_unknown',null,null)
    returning * into job;
  else
    select * into job from public.publish_jobs where id=binding.job_id and api_key_id=p_owner;
  end if;
  return jsonb_build_object('claimed',inserted_count=1,'job_id',binding.job_id,'body_hash',binding.body_hash,
    'job',case when job.id is null then null else to_jsonb(job) end);
end $$;
revoke all on function public.claim_strict_publish(text,text,text,text,jsonb,text,timestamptz,jsonb) from public, anon, authenticated;
grant execute on function public.claim_strict_publish(text,text,text,text,jsonb,text,timestamptz,jsonb) to service_role;
commit;
