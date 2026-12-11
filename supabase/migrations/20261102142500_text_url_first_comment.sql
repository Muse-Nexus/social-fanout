-- Immediate text/image-URL first comments. Reuses the existing strict NEW-publication claim.
-- Dormant; no policy seeds, native calls, bucket dependency or new global ledger.
begin;
-- Installed after the live canary while the app polls controls. Stay under the 1s
-- deadlock check so this migration gives up instead of a concurrent write, and take
-- the shared-table locks before controls, in application order.
set local lock_timeout='500ms';
set local statement_timeout='60s';
lock table auth.users, public.api_keys, public.connections, public.publish_jobs in share row exclusive mode;
alter table ordinary_owned_private.controls add column first_comment_text_enabled boolean not null default false, add column first_comment_text_generation bigint not null default 0;
create table ordinary_owned_private.strict_comments(
 job_id text primary key, owner_id uuid,key_id text,key_fingerprint text,key_generation bigint,
 publishing_connection uuid,publishing_generation bigint,comments_connection uuid,comments_generation bigint,
 page_id text,request jsonb,body_hash text,policy_generation bigint,
 parent_state text not null check(parent_state in('begun','published','unknown','erased')),
 parent_token uuid not null,parent_expires_at timestamptz not null,parent_receipt text,
 comment_state text not null default 'pending' check(comment_state in('pending','begun','confirmed','unknown','blocked','erased')),
 comment_token uuid,comment_expires_at timestamptz,comment_receipt_hash text
);
create index strict_comments_due on ordinary_owned_private.strict_comments(job_id) where parent_state='published' and comment_state='pending';
alter table ordinary_owned_private.strict_comments enable row level security;
revoke all on ordinary_owned_private.strict_comments from public,anon,authenticated,service_role;
create or replace function ordinary_owned_private.control_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare ignored text[]:=array['epoch','state','security_generation','policy_generation','refresh_transition','rate_window','rate_count','first_comment_enabled','first_comment_generation','first_comment_text_enabled','first_comment_text_generation'];
begin
 if NEW.owner_id is distinct from OLD.owner_id or NEW.scope is distinct from OLD.scope then raise exception 'owned_control_identity_immutable';end if;
 if (to_jsonb(NEW)-ignored) is distinct from (to_jsonb(OLD)-ignored) then NEW.state:='hold';end if;
 if NEW.state is distinct from OLD.state or (to_jsonb(NEW)-ignored) is distinct from (to_jsonb(OLD)-ignored) then
  NEW.policy_generation:=OLD.policy_generation+1;
  if NEW.scope='owner' then NEW.security_generation:=greatest(NEW.security_generation,OLD.security_generation+1);end if;
 else NEW.policy_generation:=OLD.policy_generation;end if;
 NEW.security_generation:=greatest(OLD.security_generation,NEW.security_generation);
 if NEW.state is distinct from OLD.state or (to_jsonb(NEW)-array['epoch','refresh_transition','rate_window','rate_count','first_comment_enabled','first_comment_generation','first_comment_text_enabled','first_comment_text_generation']) is distinct from (to_jsonb(OLD)-array['epoch','refresh_transition','rate_window','rate_count','first_comment_enabled','first_comment_generation','first_comment_text_enabled','first_comment_text_generation']) then NEW.epoch:=OLD.epoch+1;else NEW.epoch:=greatest(OLD.epoch,NEW.epoch);end if;
 return NEW;
end$$;

create function ordinary_owned_private.text_comment_policy_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin NEW.first_comment_text_generation:=OLD.first_comment_text_generation;if NEW.first_comment_text_enabled is distinct from OLD.first_comment_text_enabled then NEW.first_comment_text_generation:=OLD.first_comment_text_generation+1;end if;return NEW;end$$;
create trigger ordinary_text_comment_policy_fence before update on ordinary_owned_private.controls for each row execute function ordinary_owned_private.text_comment_policy_fence();

create function ordinary_owned_private.strict_comment_scrub(p_job text) returns void language sql security definer set search_path=pg_catalog as $$
 update ordinary_owned_private.strict_comments set owner_id=null,key_id=null,key_fingerprint=null,key_generation=null,publishing_connection=null,publishing_generation=null,comments_connection=null,comments_generation=null,page_id=null,request=null,body_hash=null,policy_generation=null,parent_state='erased',parent_receipt=null,comment_state='erased',comment_receipt_hash=null where job_id=p_job
$$;
create function ordinary_owned_private.strict_comment_erase() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare job text;
begin
 if TG_TABLE_NAME='publish_jobs' then perform ordinary_owned_private.strict_comment_scrub(OLD.id);return OLD;end if;
 -- Branch on the trigger relation BEFORE resolving its record fields. SQL
 -- boolean short-circuiting does not make other relations' NEW fields valid.
 if TG_TABLE_SCHEMA='auth' then
  if TG_OP='UPDATE' then
   if NEW.id=OLD.id and NEW.deleted_at is null then
    if NEW.banned_until is distinct from OLD.banned_until then update ordinary_owned_private.strict_comments set comment_state='blocked' where owner_id=OLD.id and comment_state='pending';end if;return NEW;
   end if;
  end if;
 elsif TG_TABLE_NAME='api_keys' then
  if TG_OP='UPDATE' then
   if jsonb_build_array(NEW.id,NEW.user_id,NEW.key_fingerprint) is not distinct from jsonb_build_array(OLD.id,OLD.user_id,OLD.key_fingerprint) then return NEW;end if;
  end if;
 end if;
 -- Never acquire auth/key/connection/control locks from these downstream purges.
 -- Parent job precedes sidecar, matching settlement and comment begin.
 if TG_TABLE_SCHEMA='auth' then
  for job in select job_id from ordinary_owned_private.strict_comments where owner_id=OLD.id order by job_id loop delete from public.publish_jobs where id=job;perform ordinary_owned_private.strict_comment_scrub(job);end loop;
 elsif TG_TABLE_NAME='api_keys' then
  for job in select job_id from ordinary_owned_private.strict_comments where key_id=OLD.id order by job_id loop delete from public.publish_jobs where id=job;perform ordinary_owned_private.strict_comment_scrub(job);end loop;
 else
  for job in select job_id from ordinary_owned_private.strict_comments where publishing_connection=OLD.id order by job_id loop delete from public.publish_jobs where id=job;perform ordinary_owned_private.strict_comment_scrub(job);end loop;
  -- Dedicated comments deletion preserves parent and never seeks a job upstream.
  update ordinary_owned_private.strict_comments set comments_connection=null,comments_generation=null,request=request-'firstComment',comment_state='erased',comment_receipt_hash=null where comments_connection=OLD.id;
 end if;
 if TG_OP='DELETE' then return OLD;else return NEW;end if;
end$$;
create trigger ordinary_strict_comment_auth after update or delete on auth.users for each row execute function ordinary_owned_private.strict_comment_erase();
create trigger ordinary_strict_comment_key after update or delete on public.api_keys for each row execute function ordinary_owned_private.strict_comment_erase();
create trigger ordinary_strict_comment_connection after delete on public.connections for each row execute function ordinary_owned_private.strict_comment_erase();
create trigger ordinary_strict_comment_job after delete on public.publish_jobs for each row execute function ordinary_owned_private.strict_comment_erase();

create function ordinary_owned_private.strict_comment_json(s ordinary_owned_private.strict_comments) returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('jobId',s.job_id,'parentOutcome',case when s.parent_state='begun' then 'unknown' else s.parent_state end,'retryAllowed',false)||case when s.parent_receipt is not null then jsonb_build_object('providerPostId',s.parent_receipt) else '{}'::jsonb end||case when s.comment_state<>'erased' then jsonb_build_object('firstComment',jsonb_build_object('state',case s.comment_state when 'begun' then 'unknown' else s.comment_state end)) else '{}'::jsonb end
$$;
create function ordinary_owned_private.strict_comment_publisher(c public.connections,p_page text) returns jsonb language plpgsql stable set search_path=pg_catalog as $$
declare expiry timestamptz;
begin
 if jsonb_typeof(c.credentials->'expiresAt')='string' then
  if (c.credentials->>'expiresAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' then raise exception 'comment_publisher_expired';end if;
  expiry:=(c.credentials->>'expiresAt')::timestamptz;
 elsif jsonb_typeof(c.credentials->'userAccessTokenExpiresAt')='number' then expiry:=to_timestamp((c.credentials->>'userAccessTokenExpiresAt')::numeric/1000);
 end if;
 if expiry is null or not isfinite(expiry) or expiry<=clock_timestamp()+interval '15 seconds' then raise exception 'comment_publisher_expired';end if;
 perform ordinary_owned_private.v2_target(c,jsonb_build_object('provider','meta','platform','facebook','targetKind','page','nativeTargetId',p_page),15);
 return jsonb_build_object('expiresAt',expiry);
end$$;
create function ordinary_owned_private.strict_comment_subject(actor jsonb) returns public.api_keys language plpgsql security definer set search_path=pg_catalog as $$
declare u auth.users;k public.api_keys;
begin
 if jsonb_typeof(actor) is distinct from 'object' or actor->>'keyFingerprint' is null or actor->>'keyFingerprint'!~'^[a-f0-9]{64}$' then raise exception 'comment_authority';end if;
 select * into u from auth.users where id=(actor->>'ownerId')::uuid for update;
 if not found or u.deleted_at is not null or u.banned_until>clock_timestamp() then raise exception 'comment_authority';end if;
 select * into k from public.api_keys where id=actor->>'keyId' for update;
 if not found or k.user_id is distinct from u.id or k.revoked_at is not null or k.key_fingerprint is distinct from actor->>'keyFingerprint' or(select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then raise exception 'comment_authority';end if;
 return k;
end$$;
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
  -- Prelock existing authority before the binding insert, matching the scoped
  -- comment wrapper; prevents a same-key binding/key lock inversion.
  perform 1 from public.api_keys where id=p_owner for share;
  perform 1 from public.connections where id::text=p_request->>'connectionId' for share;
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
create function public.ordinary_first_comment_v1(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare op text:=p_input->>'action';actor jsonb:=p_input->'actor';req jsonb:=p_input->'request';k public.api_keys;g ordinary_owned_private.controls;pub public.connections;eng public.connections;s ordinary_owned_private.strict_comments;
 claim jsonb;page jsonb;grant_data jsonb;publisher_data jsonb;stamp timestamptz;deadline timestamptz;job text;nonce uuid;v_key_hash text:=p_input->>'keyHash';v_body_hash text:=p_input->>'bodyHash';items jsonb:='[]'::jsonb;pair jsonb;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or octet_length(p_input::text)>131072 then raise exception 'comment_shape';end if;
 if op='readiness' then select * into g from ordinary_owned_private.controls where scope='global';return jsonb_build_object('schemaVersion',1,'available',coalesce(g.first_comment_text_enabled,false));end if;
 if op='account_due' then return jsonb_build_object('items',coalesce((select jsonb_agg(job_id) from(select sc.job_id from ordinary_owned_private.strict_comments sc join public.publish_jobs j on j.id=sc.job_id join public.api_keys ak on ak.id=sc.key_id and ak.user_id=sc.owner_id and ak.key_fingerprint=sc.key_fingerprint and ak.revoked_at is null join auth.users au on au.id=ak.user_id and au.deleted_at is null where sc.parent_state='published' and j.api_key_id=ak.id and not j.ordinary_usage_recorded order by sc.job_id limit 12) q),'[]'::jsonb));end if;
 if op='accounted' then
  -- The existing accounting helper locks auth/key/job in its established order.
  -- Never take a sidecar lock upstream of those locks. Erasure removes the job.
  select * into s from ordinary_owned_private.strict_comments where job_id=p_input->>'jobId' and parent_state='published';
  if not found then return jsonb_build_object('accounted',false);end if;
  return ordinary_owned_private.ordinary_account(s.key_id,'facebook',s.job_id);
 end if;
 if op='due' then return jsonb_build_object('items',coalesce((select jsonb_agg(job_id) from(select sc.job_id from ordinary_owned_private.strict_comments sc where sc.parent_state='published' and sc.comment_state='pending' order by sc.job_id limit 12) q),'[]'::jsonb));end if;
 if op in('parent_settle','comment_settle') then
  -- Generic job PATCHes never create this typed parent provenance.
  perform 1 from public.publish_jobs where id=p_input->>'jobId' for update;
  select * into s from ordinary_owned_private.strict_comments where job_id=p_input->>'jobId' for update;
  if not found or s.parent_state='erased' then return jsonb_build_object('settled',false);end if;
  if op='parent_settle' then
   if s.parent_state<>'begun' or s.parent_token is distinct from(p_input->>'dispatchToken')::uuid then return jsonb_build_object('settled',false);end if;
   if p_input->>'postId' is not null and (p_input->>'postId'!~'^[0-9]+_[0-9]+$' or split_part(p_input->>'postId','_',1)<>s.page_id) then raise exception 'comment_parent_receipt';end if;
   update ordinary_owned_private.strict_comments set parent_state=case when p_input->>'postId' is not null and parent_expires_at>clock_timestamp() then 'published' else 'unknown' end,parent_receipt=case when parent_expires_at>clock_timestamp() then p_input->>'postId' end,comment_state=case when p_input->>'postId' is null or parent_expires_at<=clock_timestamp() then case when comment_state='pending' then 'blocked' else comment_state end else comment_state end where job_id=s.job_id returning * into s;
   update public.publish_jobs set status=case when s.parent_state='published' then 'published' else 'action_required' end,provider_post_id=s.parent_receipt,error_message=case when s.parent_state='published' then null else 'strict_outcome_unknown' end,updated_at=clock_timestamp() where id=s.job_id and strict_publish;
  else
   if s.comment_state<>'begun' or s.comment_token is distinct from(p_input->>'dispatchToken')::uuid then return jsonb_build_object('settled',false);end if;
   if p_input->>'receiptHash' is not null and p_input->>'receiptHash'!~'^[a-f0-9]{64}$' then raise exception 'comment_receipt';end if;
   update ordinary_owned_private.strict_comments set comment_state=case when p_input->>'receiptHash' is not null and comment_expires_at>clock_timestamp() then 'confirmed' else 'unknown' end,comment_receipt_hash=p_input->>'receiptHash' where job_id=s.job_id;
  end if;return jsonb_build_object('settled',true);
 end if;
 if op='comment_begin' then
  select * into s from ordinary_owned_private.strict_comments where job_id=p_input->>'jobId';
  if not found or s.parent_state<>'published' or s.comment_state<>'pending' then return jsonb_build_object('allowed',false);end if;
  actor:=jsonb_build_object('ownerId',s.owner_id,'keyId',s.key_id,'keyFingerprint',s.key_fingerprint);
 end if;
 if op not in('config','lookup','admit','history','comment_begin') then raise exception 'comment_action';end if;
 k:=ordinary_owned_private.strict_comment_subject(actor);
 if op='history' then
  if jsonb_typeof(p_input->'jobIds') is distinct from 'array' or jsonb_array_length(p_input->'jobIds')>100 then raise exception 'comment_history';end if;
  return jsonb_build_object('items',coalesce((select jsonb_agg(jsonb_build_object('jobId',sc.job_id,'firstComment',ordinary_owned_private.strict_comment_json(sc)->'firstComment')) from ordinary_owned_private.strict_comments sc where sc.owner_id=k.user_id and sc.key_id=k.id and sc.key_fingerprint=k.key_fingerprint and sc.parent_state<>'erased' and sc.comment_state<>'erased' and sc.job_id in(select jsonb_array_elements_text(p_input->'jobIds'))),'[]'::jsonb));
 end if;
 if op='lookup' then
  select sc.* into s from ordinary_owned_private.strict_comments sc join public.strict_publish_keys sk on sk.job_id=sc.job_id where sk.owner_id=k.id and sk.key_hash=v_key_hash and sc.owner_id=k.user_id and sc.key_id=k.id and sc.key_fingerprint=k.key_fingerprint and sc.parent_state<>'erased';
  if not found then return null;end if;if v_body_hash is not null and s.body_hash is distinct from v_body_hash then return jsonb_build_object('status','conflict');end if;return ordinary_owned_private.strict_comment_json(s);
 end if;
 if op='config' then
  select * into g from ordinary_owned_private.controls where scope='global';
  if not coalesce(g.first_comment_text_enabled,false) or not ordinary_owned_private.comment_entitled(k.billing) then return jsonb_build_object('available',false,'targets',items);end if;
  for pub in select * from public.connections where api_key_id=k.key_fingerprint and provider='meta' and status='active' order by id limit 100 loop
   if jsonb_typeof(pub.credentials->'pages')='array' then for page in select x from jsonb_array_elements(pub.credentials->'pages') x loop
    for eng in select * from public.connections where api_key_id=k.key_fingerprint and provider='facebook_comments' and status='active' order by id limit 100 loop
     begin
      perform ordinary_owned_private.strict_comment_publisher(pub,page->>'id');
      perform ordinary_owned_private.comment_grant(eng,k.key_fingerprint,page->>'id');
      items:=items||jsonb_build_array(jsonb_build_object('publishingConnectionId',pub.id,'commentsConnectionId',eng.id,'pageId',page->>'id'));
      if jsonb_array_length(items)>=100 then return jsonb_build_object('available',true,'targets',items);end if;
     exception when others then null;end;
    end loop;
   end loop;end if;
  end loop;return jsonb_build_object('available',true,'targets',items);
 end if;
 if op='admit' then
  if jsonb_typeof(req) is distinct from 'object' or exists(select 1 from jsonb_object_keys(req) x where x not in('connectionId','pageId','text','mediaUrls','firstComment')) or jsonb_typeof(req->'text') is distinct from 'string' or length(req->>'text')>63206 or jsonb_typeof(req->'mediaUrls') is distinct from 'array' or jsonb_array_length(req->'mediaUrls')>1 or (btrim(req->>'text')='' and jsonb_array_length(req->'mediaUrls')=0) or req->>'pageId' is null or req->>'pageId'!~'^[0-9]{1,40}$' or jsonb_typeof(req->'firstComment') is distinct from 'object' or (select array_agg(x order by x) from jsonb_object_keys(req->'firstComment') x) is distinct from array['commentsConnectionId','text'] or jsonb_typeof(req#>'{firstComment,text}') is distinct from 'string' or length(btrim(req#>>'{firstComment,text}'))=0 or length(req#>>'{firstComment,text}')>2000 or (req#>>'{firstComment,text}')~'[\x01-\x08\x0B\x0C\x0E-\x1F]' or v_key_hash is null or v_key_hash!~'^[a-f0-9]{64}$' or v_body_hash is distinct from encode(sha256(convert_to(ordinary_owned_private.canonical(req),'UTF8')),'hex') then raise exception 'comment_shape';end if;
  if jsonb_array_length(req->'mediaUrls')=1 and (jsonb_typeof(req#>'{mediaUrls,0}') is distinct from 'string' or length(req#>>'{mediaUrls,0}')>4096 or (req#>>'{mediaUrls,0}')!~'^https://[^/@[:space:]]+/' ) then raise exception 'comment_media';end if;
  -- Existing key binding is checked BEFORE any intent creation; never retrofit.
  select sk.job_id into job from public.strict_publish_keys sk where sk.owner_id=k.id and sk.key_hash=v_key_hash;
  if found then
   if (select sk.body_hash from public.strict_publish_keys sk where sk.owner_id=k.id and sk.key_hash=v_key_hash) is distinct from v_body_hash then return jsonb_build_object('status','conflict');end if;
   select * into s from ordinary_owned_private.strict_comments where job_id=job and owner_id=k.user_id and key_id=k.id and key_fingerprint=k.key_fingerprint;
   return jsonb_build_object('status','existing','receipt',case when s.job_id is null or s.parent_state='erased' then null else ordinary_owned_private.strict_comment_json(s) end);
  end if;
  perform 1 from public.connections where id in((req->>'connectionId')::uuid,(req#>>'{firstComment,commentsConnectionId}')::uuid) order by id for update;
 else
  perform 1 from public.connections where id in(s.publishing_connection,s.comments_connection) order by id for update;
 end if;
 select * into g from ordinary_owned_private.controls where scope='global' for update;
 if not coalesce(g.first_comment_text_enabled,false) or not ordinary_owned_private.comment_entitled(k.billing) then raise exception 'comment_entitlement';end if;
 if op='admit' then
  select * into pub from public.connections where id=(req->>'connectionId')::uuid;
  select * into eng from public.connections where id=(req#>>'{firstComment,commentsConnectionId}')::uuid;
 else
  perform 1 from public.publish_jobs where id=s.job_id for update;
  select * into s from ordinary_owned_private.strict_comments where job_id=s.job_id for update;
  if s.parent_state<>'published' or s.comment_state<>'pending' then return jsonb_build_object('allowed',false);end if;
  if s.key_generation is distinct from k.ordinary_owned_security_generation or s.policy_generation is distinct from g.first_comment_text_generation then raise exception 'comment_authority';end if;
  select * into pub from public.connections where id=s.publishing_connection;
  select * into eng from public.connections where id=s.comments_connection;
  if pub.ordinary_owned_security_generation is distinct from s.publishing_generation or eng.ordinary_owned_security_generation is distinct from s.comments_generation then raise exception 'comment_authority';end if;
  req:=s.request;
 end if;
 if pub.api_key_id is distinct from k.key_fingerprint then raise exception 'comment_authority';end if;
 publisher_data:=ordinary_owned_private.strict_comment_publisher(pub,req->>'pageId');
 grant_data:=ordinary_owned_private.comment_grant(eng,k.key_fingerprint,req->>'pageId');
 stamp:=clock_timestamp();deadline:=least(stamp+interval '15 seconds',(grant_data->>'expiresAt')::timestamptz,(publisher_data->>'expiresAt')::timestamptz);nonce:=gen_random_uuid();
 if op='comment_begin' then
  if s.parent_receipt is null or s.parent_receipt!~'^[0-9]+_[0-9]+$' or split_part(s.parent_receipt,'_',1) is distinct from s.page_id then raise exception 'comment_provenance';end if;
  update ordinary_owned_private.strict_comments set comment_state='begun',comment_token=nonce,comment_expires_at=deadline where job_id=s.job_id;
  return jsonb_build_object('allowed',true,'jobId',s.job_id,'dispatchToken',nonce,'postId',s.parent_receipt,'pageId',s.page_id,'text',s.request#>>'{firstComment,text}','pageAccessToken',grant_data->>'token','expiresAt',floor(extract(epoch from deadline)*1000));
 end if;
 job:='job_'||gen_random_uuid()::text;
 claim:=public.claim_strict_publish(k.id,v_key_hash,v_body_hash,job,(req-'firstComment')||jsonb_build_object('accountId',pub.id,'connectionId',pub.id,'platform','facebook','provider','meta','scheduledAt',null),k.key_fingerprint,pub.updated_at,pub.credentials);
 if (claim->>'claimed')::boolean is not true then return jsonb_build_object('status',case when claim->>'body_hash'=v_body_hash then 'existing' else 'conflict' end);end if;
 insert into ordinary_owned_private.strict_comments(job_id,owner_id,key_id,key_fingerprint,key_generation,publishing_connection,publishing_generation,comments_connection,comments_generation,page_id,request,body_hash,policy_generation,parent_state,parent_token,parent_expires_at)
 values(job,k.user_id,k.id,k.key_fingerprint,k.ordinary_owned_security_generation,pub.id,pub.ordinary_owned_security_generation,eng.id,eng.ordinary_owned_security_generation,req->>'pageId',req,v_body_hash,g.first_comment_text_generation,'begun',nonce,deadline);
 select x into page from jsonb_array_elements(pub.credentials->'pages') x where x->>'id'=req->>'pageId';
 return jsonb_build_object('status','claimed','jobId',job,'dispatchToken',nonce,'pageId',req->>'pageId','request',req,'pageAccessToken',page->>'accessToken','expiresAt',floor(extract(epoch from deadline)*1000));
exception when others then
 if op='comment_begin' then update ordinary_owned_private.strict_comments set comment_state='blocked' where job_id=p_input->>'jobId' and comment_state='pending';return jsonb_build_object('allowed',false);end if;
 raise;
end$$;
revoke all on function ordinary_owned_private.strict_comment_publisher(public.connections,text),ordinary_owned_private.text_comment_policy_fence(),ordinary_owned_private.strict_comment_scrub(text),ordinary_owned_private.strict_comment_erase(),ordinary_owned_private.strict_comment_json(ordinary_owned_private.strict_comments),ordinary_owned_private.strict_comment_subject(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.ordinary_first_comment_v1(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_first_comment_v1(jsonb) to service_role;
commit;
