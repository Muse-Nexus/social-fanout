-- AUTHORITY JOIN PREPARATION ONLY. Not a migration; real public rows, but shared writer fences remain unintegrated. No production activation.
create schema first_comment_authority;
create table first_comment_authority.owners(owner_id text primary key, family text not null default 'facebook' check(family='facebook'),epoch bigint not null default 0,phase text not null default 'active' check(phase in('active','draining','sealed')));
-- New reviewed intent, not a synthetic context blob. No production table exists yet.
create table first_comment_authority.intents(id text primary key,owner_id text not null references first_comment_authority.owners,key_id text not null,job_id text not null,connection_id uuid not null,comment_text text not null,reviewed_at timestamptz not null,authority_hash text not null);
create table first_comment_authority.attempts(owner_id text not null references first_comment_authority.owners,job_id text not null,intent_id text not null,key_id text not null,nonce uuid not null unique,epoch bigint not null,snapshot_hash text not null,state text not null check(state in('acquired','dispatched','unknown','confirmed','canceled','settled')),expires_at timestamptz not null,receipt_hash text check(receipt_hash is null or receipt_hash~'^[a-f0-9]{64}$'),primary key(owner_id,job_id),unique(job_id));
create table first_comment_authority.fences(owner_id text not null,epoch bigint not null,primary key(owner_id,epoch));
create function first_comment_authority.immutable_fence() returns trigger language plpgsql as $$begin raise exception 'immutable_fence'; end$$;
create trigger immutable_fence before update or delete on first_comment_authority.fences for each row execute function first_comment_authority.immutable_fence();
create trigger immutable_fence_truncate before truncate on first_comment_authority.fences for each statement execute function first_comment_authority.immutable_fence();

-- Candidate publication provenance protocol. Only future integrated native publish admission may call it.
create table first_comment_authority.publication_operations(job_id text primary key,owner_id text not null,epoch bigint not null,key_id text not null,key_fingerprint text not null,connection_id uuid not null,page_id text not null,nonce uuid not null unique,request_hash text not null,grant_hash text not null,state text not null check(state in('dispatched','unknown','settled')),terminal_receipt_hash text check(terminal_receipt_hash is null or terminal_receipt_hash~'^[a-f0-9]{64}$'));
create table first_comment_authority.publication_origins(job_id text primary key,owner_id text not null,key_id text not null,key_fingerprint text not null,page_id text not null,post_id text not null,operation_id uuid not null unique,epoch bigint not null,confirmed_at timestamptz not null);
create function first_comment_authority.immutable_origin() returns trigger language plpgsql as $$begin raise exception 'immutable_publication_origin';end$$;
create trigger immutable_origin before update or delete on first_comment_authority.publication_origins for each row execute function first_comment_authority.immutable_origin();
create trigger immutable_origin_truncate before truncate on first_comment_authority.publication_origins for each statement execute function first_comment_authority.immutable_origin();
create function first_comment_authority.admit_publication(p_owner text,p_key text,p_job text,p_connection uuid,p_nonce uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare o first_comment_authority.owners;k public.api_keys;j public.publish_jobs;c public.connections;page text;n integer;begin
 select * into o from first_comment_authority.owners where owner_id=p_owner and phase='active' for update;if not found then return null;end if;
 select * into k from public.api_keys where id=p_key and user_id::text=p_owner and revoked_at is null for update;
 if not found or nullif(btrim(k.key_fingerprint),'') is null then return null;end if;
 select * into j from public.publish_jobs where id=p_job and api_key_id=p_key for update;
 if not found or j.platform is distinct from 'facebook' or j.status is distinct from 'queued' or j.provider_post_id is not null or (j.provider is distinct from 'pending' and j.provider is distinct from 'meta') or j.account_id is distinct from p_connection::text or j.original_request->>'connectionId' is distinct from p_connection::text then return null;end if;
 page:=j.original_request->>'pageId';if page is null or page!~'^[0-9]+$' then return null;end if;
 select * into c from public.connections where id=p_connection and api_key_id=k.key_fingerprint and provider='meta' and status='active' for update;
 if not found or jsonb_typeof(c.credentials->'pages') is distinct from 'array' then return null;end if;
 if (select count(*) from jsonb_array_elements(c.credentials->'pages') p where p->>'id'=page and nullif(btrim(p->>'accessToken'),'') is not null)<>1 then return null;end if;
 insert into first_comment_authority.publication_operations values(p_job,p_owner,o.epoch,p_key,k.key_fingerprint,p_connection,page,p_nonce,encode(sha256(convert_to(jsonb_build_object('createdAt',j.created_at,'request',j.original_request)::text,'UTF8')),'hex'),encode(sha256(convert_to(jsonb_build_object('credentials',c.credentials,'version',c.updated_at)::text,'UTF8')),'hex'),'dispatched',null) on conflict do nothing;
 get diagnostics n=row_count;if n<>1 then return null;end if;
 return jsonb_build_object('jobId',p_job,'authority',jsonb_build_object('customerOwnerId',p_owner,'providerFamily','facebook','epoch',o.epoch,'operationId',p_nonce,'keyRecordId',p_key,'keyFingerprint',k.key_fingerprint,'connectionId',p_connection,'grantVersion',c.updated_at,'authoritySnapshotHash',encode(sha256(convert_to(jsonb_build_object('request',j.original_request,'credentials',c.credentials,'version',c.updated_at)::text,'UTF8')),'hex'),'admissionExpiresAt',floor(extract(epoch from clock_timestamp()+interval '2 minutes')*1000)::bigint),'request',j.original_request,'pageId',page,'pageAccessToken',(select p->>'accessToken' from jsonb_array_elements(c.credentials->'pages') p where p->>'id'=page));
 -- Only this frozen Page token/target/request may be sent. No mutable credential lookup or refresh after return.
 -- Commit BEFORE the actual native publishing call. This function is not permission to skip normal publishing/usage checks.
end$$;
create function first_comment_authority.confirm_publication(p_owner text,p_key text,p_job text,p_nonce uuid,p_post text) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare o first_comment_authority.owners;k public.api_keys;j public.publish_jobs;c public.connections;a first_comment_authority.publication_operations;receipt_hash text;eligible boolean;begin
 select * into o from first_comment_authority.owners where owner_id=p_owner for update;
 if not found then return jsonb_build_object('status','unavailable','publishOutcome','unconfirmed','retryAllowed',false);end if;
 select * into k from public.api_keys where id=p_key for update;
 select * into j from public.publish_jobs where id=p_job for update;
 select * into a from first_comment_authority.publication_operations where job_id=p_job and owner_id=p_owner and key_id=p_key and nonce=p_nonce for update;
 if not found then return jsonb_build_object('status','unavailable','publishOutcome','unconfirmed','retryAllowed',false);end if;
 if p_post is null then
  if a.state<>'settled' then update first_comment_authority.publication_operations set state='unknown' where job_id=p_job;end if;
  return jsonb_build_object('status',case when a.state='settled' then 'already_settled' else 'outcome_unknown' end,'publishOutcome',case when a.state='settled' then 'confirmed' else 'unknown' end,'retryAllowed',false);
 end if;
 if p_post!~'^[0-9]+_[0-9]+$' or split_part(p_post,'_',1) is distinct from a.page_id then return jsonb_build_object('status','receipt_conflict','publishOutcome','unknown','retryAllowed',false);end if;
 receipt_hash:=encode(sha256(convert_to(p_post,'UTF8')),'hex');
 if a.state='settled' then return jsonb_build_object('status',case when a.terminal_receipt_hash=receipt_hash then 'already_settled' else 'receipt_conflict' end,'publishOutcome',case when a.terminal_receipt_hash=receipt_hash then 'confirmed' else 'unknown' end,'retryAllowed',false);end if;
 -- Positive terminal completion means all children/callbacks under this operation are quiescent.
 -- Epoch loss blocks new payloads, NOT acknowledgement that the provider already succeeded.
 eligible:=o.phase='active' and o.epoch=a.epoch and k.user_id::text is not distinct from p_owner and k.key_fingerprint is not distinct from a.key_fingerprint and k.revoked_at is null and j.api_key_id is not distinct from p_key and j.status is not distinct from 'queued' and j.provider_post_id is null and a.request_hash is not distinct from encode(sha256(convert_to(jsonb_build_object('createdAt',j.created_at,'request',j.original_request)::text,'UTF8')),'hex');
 if eligible then
  select * into c from public.connections where id=a.connection_id and api_key_id=a.key_fingerprint and provider='meta' and status='active' for update;
  eligible:=found and a.grant_hash is not distinct from encode(sha256(convert_to(jsonb_build_object('credentials',c.credentials,'version',c.updated_at)::text,'UTF8')),'hex');
 end if;
 if eligible then
  -- Successful job receipt and immutable pre-dispatch ownership provenance commit in ONE transaction.
  update public.publish_jobs set status='published',provider='meta',provider_post_id=p_post,error_message=null,updated_at=clock_timestamp() where id=p_job;
  insert into first_comment_authority.publication_origins values(p_job,p_owner,p_key,a.key_fingerprint,a.page_id,p_post,p_nonce,a.epoch,clock_timestamp());
 end if;
 update first_comment_authority.publication_operations set state='settled',terminal_receipt_hash=receipt_hash where job_id=p_job;
 return jsonb_build_object('status',case when eligible then 'provenance_eligible' else 'provenance_ineligible' end,'publishOutcome','confirmed','retryAllowed',false,'receiptPersistence',case when eligible then 'recorded' else 'separate_historical_path_required' end);
 -- Ineligible completion writes NO job/origin/API payload; historical receipt handling remains separate and scope-fenced.
end$$;
create function first_comment_authority.safe_time(value text) returns timestamptz language plpgsql stable set search_path=pg_catalog as $$declare t timestamptz;begin
 if value is null then return null;end if;t:=value::timestamptz;if not isfinite(t) then return null;end if;return t;
 exception when others then return null;end$$;
-- Private helper: no context supplied by callers; exact authority rows locked under stable owner scope.
create function first_comment_authority.read_source(p_owner text,p_key text,p_job text,p_connection uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare k public.api_keys;j public.publish_jobs;c public.connections;page text;expiry timestamptz;begin
 perform 1 from first_comment_authority.owners where owner_id=p_owner and family='facebook' and phase='active' for update;
 if not found then return null;end if;
 select * into k from public.api_keys where id=p_key and user_id::text=p_owner for update;
 if not found or k.user_id is null or k.revoked_at is not null or nullif(btrim(k.key_fingerprint),'') is null then return null;end if;
 if (select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then return null;end if;
 select * into j from public.publish_jobs where id=p_job and api_key_id=k.id for update;
 if not found or j.provider is distinct from 'meta' or j.platform is distinct from 'facebook' or j.status is distinct from 'published' or j.provider_post_id is null or j.provider_post_id!~'^[0-9]+_[0-9]+$' then return null;end if;
 page:=j.original_request->>'pageId';
 if page is null or page!~'^[0-9]+$' or split_part(j.provider_post_id,'_',1) is distinct from page then return null;end if;
 if not exists(select 1 from first_comment_authority.publication_origins origin where origin.job_id=j.id and origin.owner_id=p_owner and origin.key_id=k.id and origin.key_fingerprint=k.key_fingerprint and origin.page_id=page and origin.post_id=j.provider_post_id) then return null;end if;
 select * into c from public.connections where id=p_connection and api_key_id=k.key_fingerprint for update;
 if not found or c.provider is distinct from 'facebook_comments' or c.status is distinct from 'active' or c.credentials->>'useCase' is distinct from 'comments' or c.credentials->>'grantState' is distinct from 'active' then return null;end if;
 expiry:=first_comment_authority.safe_time(c.credentials->>'expiresAt');
 if expiry is null or expiry<=clock_timestamp() or nullif(btrim(c.credentials->>'userId'),'') is null or nullif(btrim(c.credentials->>'userAccessToken'),'') is null then return null;end if;
 if jsonb_typeof(c.credentials->'scopes') is distinct from 'array' or not (c.credentials->'scopes' @> '["pages_show_list","pages_read_engagement","pages_read_user_content","pages_manage_metadata","pages_manage_engagement"]'::jsonb) or jsonb_typeof(c.credentials->'pages') is distinct from 'array' then return null;end if;
 if (select count(*) from jsonb_array_elements(c.credentials->'pages') p where p->>'id'=page)<>1 or not exists(select 1 from jsonb_array_elements(c.credentials->'pages') p where p->>'id'=page and nullif(btrim(p->>'name'),'') is not null and nullif(btrim(p->>'accessToken'),'') is not null) then return null;end if;
 return jsonb_build_object('key',jsonb_build_object('id',k.id,'fingerprint',k.key_fingerprint,'active',true,'engagementAllowed',false,'billing',k.billing,'stableOwnerId',k.user_id),
 'job',jsonb_build_object('id',j.id,'apiKeyId',j.api_key_id,'accountId',j.account_id,'platform',j.platform,'provider',j.provider,'text',j.text,'mediaUrls',j.media_urls,'scheduledAt',j.scheduled_at,'status',j.status,'providerPostId',j.provider_post_id,'errorMessage',j.error_message,'createdAt',j.created_at,'updatedAt',j.updated_at,'originalRequest',j.original_request),
 'connection',jsonb_build_object('id',c.id,'apiKeyId',c.api_key_id,'provider',c.provider,'handle',c.handle,'status',c.status,'credentials',c.credentials,'createdAt',c.created_at,'updatedAt',c.updated_at));
end$$;
-- Trusted explicit-review boundary only. No HTTP route or user permission is inferred by this function.
create function first_comment_authority.review_intent(p_owner text,p_key text,p_intent text,p_job text,p_connection uuid,p_text text) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare c jsonb;n integer;begin
 if p_text is null or btrim(p_text)='' or char_length(p_text)>2000 or p_text~'[\x01-\x08\x0B\x0C\x0E-\x1F]' or p_intent is null or p_intent!~'^[A-Za-z0-9_-]{1,160}$' then return false;end if;
 c:=first_comment_authority.read_source(p_owner,p_key,p_job,p_connection);if c is null then return false;end if;
 insert into first_comment_authority.intents values(p_intent,p_owner,p_key,p_job,p_connection,p_text,clock_timestamp(),encode(sha256(convert_to(c::text,'UTF8')),'hex')) on conflict do nothing;
 get diagnostics n=row_count;return n=1;
end$$;
create function first_comment_authority.immutable_intent() returns trigger language plpgsql as $$begin raise exception 'immutable_review';end$$;
create trigger immutable_intent before update or delete on first_comment_authority.intents for each row execute function first_comment_authority.immutable_intent();
create trigger immutable_intent_truncate before truncate on first_comment_authority.intents for each statement execute function first_comment_authority.immutable_intent();
create function first_comment_authority.lock_context(p_owner text,p_key text,p_intent text) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare i first_comment_authority.intents;c jsonb;begin
 perform 1 from first_comment_authority.owners where owner_id=p_owner and phase='active' for update;if not found then return null;end if;
 select * into i from first_comment_authority.intents where id=p_intent and owner_id=p_owner and key_id=p_key for update;
 if not found or i.reviewed_at>clock_timestamp() then return null;end if;
 c:=first_comment_authority.read_source(p_owner,p_key,i.job_id,i.connection_id);
 if c is null or encode(sha256(convert_to(c::text,'UTF8')),'hex') is distinct from i.authority_hash then return null;end if;
 return c||jsonb_build_object('intent',jsonb_build_object('id',i.id,'apiKeyRecordId',i.key_id,'jobId',i.job_id,'commentsConnectionId',i.connection_id,'text',i.comment_text,'reviewedAt',i.reviewed_at));
end$$;
-- Minimal preflight response never contains credential material. Hash binds the canonical billing decision to exact rows.
create function first_comment_authority.inspect_claim(p_owner text,p_key text,p_intent text) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$declare c jsonb;begin
 c:=first_comment_authority.lock_context(p_owner,p_key,p_intent);if c is null then return null;end if;
 return jsonb_build_object('billing',c#>'{key,billing}','observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'snapshotHash',encode(sha256(convert_to(c::text,'UTF8')),'hex'));
end$$;

create function first_comment_authority.claim(p_owner text,p_key text,p_intent text,p_nonce uuid,p_expected_hash text) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare o first_comment_authority.owners;c jsonb;n integer;begin
 select * into o from first_comment_authority.owners where owner_id=p_owner for update;
 if not found or o.phase<>'active' then return false;end if;
 c:=first_comment_authority.lock_context(p_owner,p_key,p_intent);if c is null then return false;end if;
 if p_expected_hash is null or p_expected_hash is distinct from encode(sha256(convert_to(c::text,'UTF8')),'hex') then return false;end if;
 insert into first_comment_authority.attempts values(p_owner,c#>>'{job,id}',p_intent,p_key,p_nonce,o.epoch,encode(sha256(convert_to(c::text,'UTF8')),'hex'),'acquired',clock_timestamp()+interval '2 minutes',null) on conflict do nothing;
 get diagnostics n=row_count;return n=1;
end$$;
create function first_comment_authority.begin_dispatch(p_owner text,p_key text,p_intent text,p_nonce uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare o first_comment_authority.owners;a first_comment_authority.attempts;c jsonb;begin
 select * into o from first_comment_authority.owners where owner_id=p_owner for update;
 if not found or o.phase<>'active' then return null;end if;
 c:=first_comment_authority.lock_context(p_owner,p_key,p_intent);if c is null then return null;end if;
 select * into a from first_comment_authority.attempts where owner_id=p_owner and key_id=p_key and intent_id=p_intent and nonce=p_nonce for update;
 if not found or a.state<>'acquired' or a.epoch<>o.epoch or a.expires_at<=clock_timestamp() or a.snapshot_hash<>encode(sha256(convert_to(c::text,'UTF8')),'hex') then return null;end if;
 update first_comment_authority.attempts set state='dispatched' where nonce=p_nonce;
 return jsonb_build_object('context',c,'authority',jsonb_build_object('customerOwnerId',p_owner,'providerFamily','facebook','epoch',o.epoch,'operationId',p_nonce,'keyRecordId',p_key,'keyFingerprint',c#>>'{key,fingerprint}','connectionId',c#>>'{connection,id}','grantVersion',c#>>'{connection,updatedAt}','authoritySnapshotHash',a.snapshot_hash,'admissionExpiresAt',floor(extract(epoch from least(a.expires_at,first_comment_authority.safe_time(c#>>'{connection,credentials,expiresAt}')))*1000)::bigint),'billing',c#>'{key,billing}','observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'expiresAt',floor(extract(epoch from least(a.expires_at,first_comment_authority.safe_time(c#>>'{connection,credentials,expiresAt}')))*1000)::bigint); -- transaction MUST commit before transport. Revocation after here is pending, not retroactive cancellation.
end$$;
create function first_comment_authority.finish(p_owner text,p_key text,p_intent text,p_nonce uuid,p_receipt text) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare o first_comment_authority.owners;a first_comment_authority.attempts;accepted boolean;begin
 select * into o from first_comment_authority.owners where owner_id=p_owner for update;
 if not found then return false;end if;
 select * into a from first_comment_authority.attempts where owner_id=p_owner and key_id=p_key and intent_id=p_intent and nonce=p_nonce for update;
 if not found or a.state not in('dispatched','unknown') then return false;end if;
 if p_receipt is null then update first_comment_authority.attempts set state='unknown' where nonce=p_nonce;return false;end if;
 if p_receipt!~'^[a-f0-9]{64}$' then raise exception 'invalid_receipt';end if;
 accepted:=o.phase='active' and o.epoch=a.epoch;
 update first_comment_authority.attempts set state=case when accepted then 'confirmed' else 'settled' end,receipt_hash=case when accepted then p_receipt else null end where nonce=p_nonce;
 return accepted;
end$$;
create function first_comment_authority.cancel(p_owner text,p_key text,p_intent text,p_nonce uuid) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare n integer;begin
 perform 1 from first_comment_authority.owners where owner_id=p_owner for update;
 update first_comment_authority.attempts set state='canceled' where owner_id=p_owner and key_id=p_key and intent_id=p_intent and nonce=p_nonce and state='acquired';
 get diagnostics n=row_count;return n=1;
end$$;
create function first_comment_authority.fence(p_owner text) returns void language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$
declare e bigint;begin
 update first_comment_authority.owners set epoch=epoch+1,phase='draining' where owner_id=p_owner and phase='active' returning epoch into e;
 if not found then raise exception 'scope_unavailable';end if;
 insert into first_comment_authority.fences values(p_owner,e);
 update first_comment_authority.attempts set state='canceled' where owner_id=p_owner and state='acquired';
end$$;
create function first_comment_authority.seal(p_owner text) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_authority as $$begin
 perform 1 from first_comment_authority.owners where owner_id=p_owner and phase='draining' for update;
 if not found or exists(select 1 from first_comment_authority.attempts where owner_id=p_owner and state in('acquired','dispatched','unknown')) or exists(select 1 from first_comment_authority.publication_operations where owner_id=p_owner and state in('dispatched','unknown')) then return false;end if;
 update first_comment_authority.owners set phase='sealed' where owner_id=p_owner;return true;
end$$;
revoke all on schema first_comment_authority from public;
revoke all on all tables in schema first_comment_authority from public,anon,authenticated,service_role;
revoke all on all functions in schema first_comment_authority from public,anon,authenticated,service_role;
grant usage on schema first_comment_authority to service_role;
grant execute on function first_comment_authority.claim(text,text,text,uuid,text),first_comment_authority.begin_dispatch(text,text,text,uuid),first_comment_authority.finish(text,text,text,uuid,text),first_comment_authority.cancel(text,text,text,uuid),first_comment_authority.fence(text),first_comment_authority.seal(text) to service_role;

grant execute on function first_comment_authority.inspect_claim(text,text,text),first_comment_authority.review_intent(text,text,text,text,uuid,text) to service_role;

grant execute on function first_comment_authority.admit_publication(text,text,text,uuid,uuid),first_comment_authority.confirm_publication(text,text,text,uuid,text) to service_role;
