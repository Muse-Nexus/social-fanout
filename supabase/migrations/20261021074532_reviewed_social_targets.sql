-- Enable reviewed Pinterest children in the existing durable one-attempt claim. No legacy jobs or keys are changed.
begin;
do $guard$
begin
 if (select encode(sha256(convert_to(prosrc,'UTF8')),'hex') from pg_proc where oid=to_regprocedure('public.guard_strict_publish_job()')) is distinct from '604284c4f90e059ddae6e538a5379be8b189511dfbfab41294d110105d383d67'
  or (select encode(sha256(convert_to(prosrc,'UTF8')),'hex') from pg_proc where oid=to_regprocedure('public.claim_strict_publish(text,text,text,text,jsonb,text,timestamptz,jsonb)')) is distinct from 'f123b6e50558bb1c50d4c3f5b284c4d52656e5e4541b5f44f27813347ee2c9d4' then
  raise exception 'Strict claim source changed; review before applying';
 end if;
end $guard$;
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
     or new.status not in ('action_required','queued','published','failed')
     or new.retry_count <> 0 or new.last_retried_at is not null) then
    raise exception 'Strict job cannot be scheduled, replayed or retain provider replay data';
  end if;
  return new;
end $$;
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
     or p_request->>'scheduledAt' is not null then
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
commit;
