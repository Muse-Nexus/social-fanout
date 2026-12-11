-- Additive scheduled-owned admission and Instagram MP4 contract; no activation or policy seeds.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
alter table ordinary_owned_private.commands add column not_before timestamptz;
create index ordinary_owned_commands_due_idx on ordinary_owned_private.commands(not_before,created_at) where not_before is not null;
create or replace function ordinary_owned_private.v2_command_json(c ordinary_owned_private.commands) returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',c.id,'assetId',c.asset_id,'deadline',floor(extract(epoch from c.deadline)*1000),'historyPartial',c.history_partial,'scheduledAt',case when c.not_before is null then null else to_char(c.not_before at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end,'children',coalesce((select jsonb_agg(ordinary_owned_private.v2_attempt_json(t) order by t.id) from ordinary_owned_private.attempts t where t.command_id=c.id and t.state<>'erased'),'[]'::jsonb))
$$;

create or replace function ordinary_owned_private.v2_job_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare t ordinary_owned_private.attempts;expected text;
begin
 if TG_OP='DELETE' then
  if left(OLD.id,5)='oow2_' then select * into t from ordinary_owned_private.attempts where job_id=OLD.id; if found then perform ordinary_owned_private.v2_erase_child(t.id,false);end if;end if;return OLD;
 end if;
 if TG_OP='UPDATE' and (left(OLD.id,5)='oow2_' or left(NEW.id,5)='oow2_') and OLD.id is distinct from NEW.id then raise exception 'owned_v2_job_immutable';end if;
 if left(NEW.id,5)<>'oow2_' then return NEW;end if;
 select * into t from ordinary_owned_private.attempts where job_id=NEW.id and protocol_version=2;
 if t.id is null or t.state='erased' or NEW.api_key_id is distinct from t.key_id or NEW.account_id is distinct from t.connection_id::text or NEW.provider is distinct from t.provider or NEW.platform is distinct from t.platform or NEW.scheduled_at is distinct from(select cx.not_before from ordinary_owned_private.commands cx where cx.id=t.command_id) or cardinality(NEW.media_urls)<>0 or NEW.original_request->'mediaAssetIds' is distinct from jsonb_build_array(t.asset_id) or NEW.original_request#>>'{reviewedTarget,id}' is distinct from t.native_target_id or NEW.original_request#>>'{reviewedTarget,kind}' is distinct from t.target_kind or NEW.original_request ?| array['targets','firstComment'] then raise exception 'owned_v2_job_immutable';end if;
 expected:=case t.state when 'published' then 'published' when 'accepted' then 'queued' when 'ready' then case when NEW.scheduled_at is not null then 'scheduled' else 'action_required' end else 'action_required' end;
 if NEW.status<>expected or NEW.provider_post_id is distinct from t.native_receipt_id then raise exception 'owned_v2_projection_only';end if;
 if TG_OP='UPDATE' and jsonb_build_array(NEW.text,NEW.original_request,NEW.publish_use_receipt,NEW.created_at,NEW.retry_count,NEW.last_retried_at) is distinct from jsonb_build_array(OLD.text,OLD.original_request,OLD.publish_use_receipt,OLD.created_at,OLD.retry_count,OLD.last_retried_at) then raise exception 'owned_v2_job_immutable';end if;return NEW;
end$$;

create or replace function ordinary_owned_private.v2_project(p_id uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
 update public.publish_jobs j set status=case t.state when 'published' then 'published' when 'accepted' then 'queued' when 'ready' then case when j.scheduled_at is not null then 'scheduled' else 'action_required' end else 'action_required' end,provider_post_id=t.native_receipt_id,error_message=case when t.state in('published','accepted') then null else coalesce(t.error_code,'owned_media_'||t.state) end,updated_at=clock_timestamp() from ordinary_owned_private.attempts t where t.id=p_id and t.protocol_version=2 and t.state<>'erased' and j.id=t.job_id;
end$$;

create or replace function public.ordinary_owned_media_v2(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare action text:=p_input->>'action';actor jsonb:=p_input->'actor';subject jsonb;g ordinary_owned_private.controls;o ordinary_owned_private.controls;k public.api_keys;u auth.users;
 a ordinary_owned_private.assets;c ordinary_owned_private.commands;t ordinary_owned_private.attempts;conn public.connections;
 req jsonb;target jsonb;resolved jsonb;childreq jsonb;v jsonb;candidate uuid;rid uuid;lease uuid;stamp timestamptz;deadline timestamptz;expiry timestamptz;total bigint;pending integer;budget integer;outcome text;receipt text;failure text;scheduled_time timestamptz;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or octet_length(p_input::text)>1048576 then raise exception 'owned_v2_invalid';end if;
 stamp:=clock_timestamp();
 if action='readiness' then
  select * into g from ordinary_owned_private.controls where scope='global' and owner_id='00000000-0000-0000-0000-000000000000';
  return jsonb_build_object('schemaVersion',2,'schedulingSupported',true,'instagramVideoSupported',true,'available',coalesce(g.state='active' and g.storage_immutable_verified and g.bucket=p_input->>'bucket' and g.read_seconds=(p_input->>'readLifetimeSeconds')::integer and g.policy_version=p_input->>'policyVersion' and(select count(*)=10 from pg_trigger where tgname in('ordinary_owned_owner_fence','ordinary_owned_key_fence','ordinary_owned_connection_fence','ordinary_owned_job_fence','ordinary_owned_control_fence','ordinary_owned_v2_owner_generation','ordinary_owned_v2_key_generation','ordinary_owned_v2_connection_generation','ordinary_owned_v2_job_fence','ordinary_owned_usage_marker_fence') and tgenabled='O'),false),'bucket',g.bucket,'readLifetimeSeconds',g.read_seconds,'policyVersion',g.policy_version,'capabilities',coalesce(g.capabilities,'[]'::jsonb));
 end if;
 if action in('cleanup_due','cleanup_begin','cleanup_finish') then
  if action='cleanup_due' then perform ordinary_owned_private.reap_reservations();end if;
  return public.ordinary_owned_media_v1(p_input);
 end if;
 if action='refresh_capture' then
  select * into conn from public.connections where id=(p_input->>'connectionId')::uuid and api_key_id=p_input->>'keyFingerprint';
  if not found or conn.status<>'active' then return jsonb_build_object('state','unavailable');end if;
  select * into k from public.api_keys where key_fingerprint=conn.api_key_id;
  if not found or k.user_id is null or k.revoked_at is not null or(select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then return jsonb_build_object('state','unavailable');end if;
  select * into u from auth.users where id=k.user_id for update;
  if not found or u.deleted_at is not null or u.banned_until>clock_timestamp() then return jsonb_build_object('state','unavailable');end if;
  select * into k from public.api_keys where id=k.id for update;
  select * into conn from public.connections where id=(p_input->>'connectionId')::uuid and api_key_id=p_input->>'keyFingerprint' for update;
  if not found or conn.status<>'active' or k.user_id is distinct from u.id or k.revoked_at is not null or k.key_fingerprint is distinct from conn.api_key_id then return jsonb_build_object('state','unavailable');end if;
  if not exists(select 1 from ordinary_owned_private.controls where owner_id=u.id and scope='owner') then return jsonb_build_object('state','not_owned');end if;
  actor:=jsonb_build_object('ownerId',k.user_id,'keyId',k.id,'keyFingerprint',k.key_fingerprint);
  begin subject:=ordinary_owned_private.v2_refresh_authority(actor);exception when raise_exception then return jsonb_build_object('state','unavailable');end;
  return jsonb_build_object('state','captured','actor',actor,'connectionId',conn.id,'provider',conn.provider,'expectedCredentials',conn.credentials,'expectedOwnerSecurityGeneration',subject->'ownerGeneration','expectedKeySecurityGeneration',subject->'keyGeneration','expectedSecurityGeneration',conn.ordinary_owned_security_generation,'expectedCredentialRevision',conn.ordinary_owned_credential_revision);
 end if;
 if action='refresh' then return ordinary_owned_private.v2_refresh(p_input);end if;
 if action='ordinary_accounted' then return ordinary_owned_private.ordinary_account(p_input->>'keyId',p_input->>'platform',p_input->>'jobId');end if;
 if action='accounted' then return ordinary_owned_private.v2_account((p_input->>'attemptId')::uuid);end if;
 if action='account_due' then
  select coalesce(jsonb_agg(jsonb_build_object('attemptId',q.id)),'[]'::jsonb) into v from(
   select ax.id from ordinary_owned_private.attempts ax join public.api_keys ak on ak.id=ax.key_id and ak.user_id=ax.owner_id and ak.key_fingerprint=ax.key_fingerprint and ak.revoked_at is null join auth.users au on au.id=ax.owner_id and au.deleted_at is null where ax.protocol_version=2 and ax.state in('accepted','published') and not ax.accounting_recorded order by ax.id limit 12
  )q;return jsonb_build_object('items',v);
 end if;
 if action='claim' then
  -- Bounded terminal sweep never executes native work; unknown is not reclaimable.
  for candidate in select x.id from ordinary_owned_private.attempts x join ordinary_owned_private.commands q on q.id=x.command_id where x.protocol_version=2 and ((x.state in('ready','preparing') and q.deadline<=stamp) or (x.state='begun' and x.begin_expires_at<=stamp)) order by x.id limit 12 loop
   update ordinary_owned_private.attempts ax set state=case when ax.state='begun' then 'unknown' else 'not_attempted' end,error_code='dispatch_deadline' where ax.id=candidate and ((ax.state in('ready','preparing') and (select q.deadline from ordinary_owned_private.commands q where q.id=ax.command_id)<=clock_timestamp()) or(ax.state='begun' and ax.begin_expires_at<=clock_timestamp()));
   perform ordinary_owned_private.v2_project(candidate);
  end loop;
  for candidate in select x.id from ordinary_owned_private.attempts x join ordinary_owned_private.commands q on q.id=x.command_id where x.protocol_version=2 and (p_input->>'attemptId' is null or x.id=(p_input->>'attemptId')::uuid) and (x.state='ready' or (x.state='preparing' and x.lease_expires_at<=clock_timestamp())) and q.deadline>clock_timestamp() and (q.not_before is null or q.not_before<=clock_timestamp()) and
   (select count(*) from ordinary_owned_private.attempts busy where busy.protocol_version=2 and busy.owner_id=x.owner_id and((busy.state='preparing' and busy.lease_expires_at>clock_timestamp()) or(busy.state='begun' and busy.begin_expires_at>clock_timestamp()))) < coalesce((select least(gc.dispatch_owner_limit,oc.dispatch_owner_limit) from ordinary_owned_private.controls gc cross join ordinary_owned_private.controls oc where gc.scope='global' and oc.owner_id=x.owner_id),3)
   order by q.created_at,x.id limit 12 loop
   failure:=null;
   begin
    select * into t from ordinary_owned_private.attempts where id=candidate;
    actor:=jsonb_build_object('ownerId',t.owner_id,'keyId',t.key_id,'keyFingerprint',t.key_fingerprint);
    perform 1 from auth.users where id=t.owner_id for update;
    perform 1 from public.api_keys where id=t.key_id for update;
    select * into conn from public.connections where id=t.connection_id for update;
    subject:=ordinary_owned_private.v2_subject(actor,false,true);
    select * into g from ordinary_owned_private.controls where scope='global';select * into o from ordinary_owned_private.controls where owner_id=t.owner_id;
    select * into a from ordinary_owned_private.assets where id=t.asset_id for update;
    select * into c from ordinary_owned_private.commands where id=t.command_id for update;
    select * into t from ordinary_owned_private.attempts where id=candidate for update;stamp:=clock_timestamp();
    if t.state<>'ready' and not(t.state='preparing' and t.lease_expires_at<=stamp) then continue;end if;
    if c.not_before>stamp then continue;end if;
    if a.state<>'verified' or a.cleanup_state<>'pending' or a.retention_at<=stamp or a.consumed_command is distinct from c.id or c.not_before>stamp or c.deadline<=stamp or c.key_security_generation is distinct from(subject->>'keyGeneration')::bigint or c.owner_security_generation is distinct from(subject->>'ownerGeneration')::bigint or c.global_policy_generation is distinct from(subject->>'policyGeneration')::bigint or conn.id is null or conn.api_key_id is distinct from t.key_fingerprint or conn.ordinary_owned_security_generation is distinct from t.connection_security_generation then failure:='authority_changed';
    else
     target:=jsonb_build_object('provider',t.provider,'platform',t.platform,'targetKind',t.target_kind,'nativeTargetId',t.native_target_id);perform ordinary_owned_private.v2_target(conn,target,t.native_budget_seconds);
     if (select count(*) from ordinary_owned_private.attempts x where x.protocol_version=2 and ((x.state='preparing' and x.lease_expires_at>stamp) or (x.state='begun' and x.begin_expires_at>stamp)))>=g.dispatch_global_limit or(select count(*) from ordinary_owned_private.attempts x where x.protocol_version=2 and x.owner_id=t.owner_id and((x.state='preparing' and x.lease_expires_at>stamp) or(x.state='begun' and x.begin_expires_at>stamp)))>=least(g.dispatch_owner_limit,o.dispatch_owner_limit) or(select count(*) from ordinary_owned_private.attempts x where x.command_id=c.id and((x.state='preparing' and x.lease_expires_at>stamp) or(x.state='begun' and x.begin_expires_at>stamp)))>=3 then continue;end if;
     lease:=gen_random_uuid();deadline:=least(stamp+make_interval(secs=>g.read_seconds+30),a.retention_at);
     if deadline<stamp+make_interval(secs=>g.read_seconds+30) or deadline<=stamp+make_interval(secs=>t.native_budget_seconds+30) then failure:='retention_expired';else
      update ordinary_owned_private.attempts set state='preparing',lease_token=lease,lease_expires_at=least(stamp+interval '30 seconds',c.deadline),read_deadline=least(stamp+interval '30 seconds',c.deadline),read_expires_at=deadline where id=t.id returning * into t;
      update ordinary_owned_private.assets set read_horizon=greatest(read_horizon,deadline) where id=a.id;
      return jsonb_build_object('attempt',ordinary_owned_private.v2_attempt_json(t,true),'asset',ordinary_owned_private.v2_asset_json(a),'leaseToken',lease,'leaseExpiresAt',floor(extract(epoch from t.lease_expires_at)*1000),'readExpiresAt',floor(extract(epoch from deadline)*1000));
     end if;
    end if;
   exception when raise_exception then
    if SQLERRM='owned_v2_hold' then failure:='publishing_held';elsif SQLERRM='owned_v2_entitlement' then failure:='entitlement_unavailable';elsif SQLERRM in('owned_v2_authority','owned_v2_target','owned_v2_credentials_expired') then failure:='authority_unavailable';else raise;end if;
   end;
   if failure is not null then update ordinary_owned_private.attempts set state='not_attempted',error_code=failure,lease_token=null where id=candidate and state in('ready','preparing') and state=t.state and lease_token is not distinct from t.lease_token;perform ordinary_owned_private.v2_project(candidate);end if;
  end loop;return null;
 end if;
 if action in('begin','settle') then
  select * into t from ordinary_owned_private.attempts where id=(p_input->>'attemptId')::uuid and protocol_version=2;
  if not found or t.state='erased' or t.lease_token is distinct from(p_input->>'leaseToken')::uuid then return jsonb_build_object('allowed',false);end if;
  if action='settle' then
   select * into t from ordinary_owned_private.attempts where id=t.id for update;
   if t.state<>'begun' or t.lease_token is distinct from(p_input->>'leaseToken')::uuid then return jsonb_build_object('attempt',ordinary_owned_private.v2_attempt_json(t,true));end if;
   if t.begin_expires_at<=clock_timestamp() then update ordinary_owned_private.attempts set state='unknown',error_code='dispatch_deadline' where id=t.id returning * into t;perform ordinary_owned_private.v2_project(t.id);return jsonb_build_object('attempt',ordinary_owned_private.v2_attempt_json(t,true));end if;
   outcome:=p_input->>'outcome';receipt:=p_input->>'nativeReceiptId';
   if outcome is null or outcome not in('published','accepted','rejected','unknown') or(outcome='accepted' and not(t.platform='facebook' and t.media_kind='video')) or(outcome='published' and t.media_kind='video' and t.platform<>'instagram') then raise exception 'owned_v2_receipt';end if;
   if outcome in('published','accepted') then
    if receipt is null or length(receipt)>2000 or receipt~'[[:cntrl:]]' then raise exception 'owned_v2_receipt';end if;
    if(t.platform='facebook' and t.media_kind='image' and(receipt!~'^[0-9]{1,100}_[0-9]{1,100}$' or split_part(receipt,'_',1)<>t.native_target_id)) or(t.platform='facebook' and t.media_kind='video' and receipt!~'^[0-9]{1,100}$') or(t.platform in('instagram','threads') and receipt!~'^[0-9]{1,100}$') or(t.platform='linkedin' and receipt!~'^urn:li:(share|ugcPost):[0-9]+$') or(t.platform='bluesky' and(left(receipt,length('at://'||t.native_target_id||'/app.bsky.feed.post/')) is distinct from 'at://'||t.native_target_id||'/app.bsky.feed.post/' or substring(receipt from length('at://'||t.native_target_id||'/app.bsky.feed.post/')+1)!~'^[A-Za-z0-9_-]+$')) then raise exception 'owned_v2_receipt';end if;
   end if;
   update ordinary_owned_private.attempts set state=outcome,native_receipt_id=case when outcome in('published','accepted') then receipt end,error_code=case when outcome='unknown' then 'native_outcome_unknown' when outcome='rejected' then 'native_rejected' end where id=t.id returning * into t;perform ordinary_owned_private.v2_project(t.id);
   return jsonb_build_object('attempt',ordinary_owned_private.v2_attempt_json(t,true));
  end if;
  actor:=jsonb_build_object('ownerId',t.owner_id,'keyId',t.key_id,'keyFingerprint',t.key_fingerprint);
  perform 1 from auth.users where id=t.owner_id for update;perform 1 from public.api_keys where id=t.key_id for update;
  select * into conn from public.connections where id=t.connection_id for update;
  subject:=ordinary_owned_private.v2_subject(actor,false,true);
  select * into a from ordinary_owned_private.assets where id=t.asset_id for update;select * into c from ordinary_owned_private.commands where id=t.command_id for update;select * into t from ordinary_owned_private.attempts where id=t.id for update;stamp:=clock_timestamp();
  expiry:=to_timestamp((p_input->>'readExpiresAt')::numeric/1000);
  if t.state<>'preparing' or t.lease_token is distinct from(p_input->>'leaseToken')::uuid or t.lease_expires_at<=stamp or c.not_before>stamp or c.deadline<=stamp or a.state<>'verified' or a.cleanup_state<>'pending' or a.retention_at<=stamp+make_interval(secs=>t.native_budget_seconds) or a.consumed_command is distinct from c.id or c.key_security_generation is distinct from(subject->>'keyGeneration')::bigint or c.owner_security_generation is distinct from(subject->>'ownerGeneration')::bigint or c.global_policy_generation is distinct from(subject->>'policyGeneration')::bigint or conn.id is null or conn.api_key_id is distinct from t.key_fingerprint or conn.ordinary_owned_security_generation is distinct from t.connection_security_generation or expiry is null or expiry<=stamp+make_interval(secs=>t.native_budget_seconds) or expiry>t.read_expires_at then return jsonb_build_object('allowed',false);end if;
  target:=jsonb_build_object('provider',t.provider,'platform',t.platform,'targetKind',t.target_kind,'nativeTargetId',t.native_target_id);perform ordinary_owned_private.v2_target(conn,target,t.native_budget_seconds);
  select original_request into childreq from public.publish_jobs where id=t.job_id for update;stamp:=clock_timestamp();
  if childreq is null or t.lease_expires_at<=stamp or c.not_before>stamp or c.deadline<=stamp or expiry<=stamp+make_interval(secs=>t.native_budget_seconds) or a.retention_at<=stamp+make_interval(secs=>t.native_budget_seconds) then return jsonb_build_object('allowed',false);end if;
  perform ordinary_owned_private.v2_target(conn,target,t.native_budget_seconds);
  deadline:=stamp+make_interval(secs=>t.native_budget_seconds);
  update ordinary_owned_private.attempts set state='begun',read_expires_at=expiry,begin_expires_at=deadline,credential_revision=conn.ordinary_owned_credential_revision where id=t.id returning * into t;
  return jsonb_build_object('allowed',true,'attempt',ordinary_owned_private.v2_attempt_json(t,true),'asset',ordinary_owned_private.v2_asset_json(a),'request',childreq,'credentials',conn.credentials,'expiresAt',floor(extract(epoch from deadline)*1000));
 end if;
 if action not in('reserve','get','sign_upload','finish_upload_sign','claim_verify','finish_verify','cancel','lookup','status','admit','preview','history_media') then raise exception 'owned_v2_action';end if;
 if jsonb_typeof(actor) is distinct from 'object' or actor->>'ownerId' is null or actor->>'keyId' is null or actor->>'keyFingerprint' is null or actor->>'keyFingerprint'!~'^[a-f0-9]{64}$' then raise exception 'owned_v2_authority';end if;
 select * into u from auth.users where id=(actor->>'ownerId')::uuid for update;
 if not found or u.deleted_at is not null or u.banned_until>clock_timestamp() then raise exception 'owned_v2_authority';end if;
 select * into k from public.api_keys where id=actor->>'keyId' for update;
 if not found or k.user_id is distinct from u.id or k.revoked_at is not null or k.key_fingerprint is distinct from actor->>'keyFingerprint' or(select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then raise exception 'owned_v2_authority';end if;
 if action in('lookup','status','admit') then
  if action='status' and p_input->>'commandId' is not null then
   select * into c from ordinary_owned_private.commands where id=(p_input->>'commandId')::uuid and key_id=k.id and owner_id=u.id;
   if not found then return jsonb_build_object('status','absent');end if;
   return jsonb_build_object('status','existing','command',ordinary_owned_private.v2_command_json(c));
  end if;
  if p_input->>'identityDigest' is null or p_input->>'identityDigest'!~'^[a-f0-9]{64}$' or(action<>'status' and(p_input->>'commandDigest' is null or p_input->>'commandDigest'!~'^[a-f0-9]{64}$')) then raise exception 'owned_v2_identity';end if;
  select * into c from ordinary_owned_private.commands where key_id=k.id and identity_digest=p_input->>'identityDigest';
  if found then return jsonb_build_object('status',case when action='status' or c.command_digest=p_input->>'commandDigest' then 'existing' else 'conflict' end,'command',ordinary_owned_private.v2_command_json(c));end if;
  if action in('lookup','status') then return jsonb_build_object('status','absent');end if;
  req:=p_input->'request';
  if jsonb_typeof(req) is distinct from 'object' or exists(select 1 from jsonb_object_keys(req) f where f not in('assetId','text','targets','scheduledAt')) or jsonb_typeof(req->'text') is distinct from 'string' or length(req->>'text')>63206 or jsonb_typeof(req->'targets') is distinct from 'array' or jsonb_array_length(req->'targets') not between 1 and 12 or jsonb_typeof(p_input->'resolvedTargets') is distinct from 'array' or jsonb_array_length(p_input->'resolvedTargets')<>jsonb_array_length(req->'targets') or p_input->>'commandDigest' is distinct from encode(sha256(convert_to(ordinary_owned_private.canonical(req),'UTF8')),'hex') or nullif(p_input->>'publishUseReceipt','') is null or length(p_input->>'publishUseReceipt')>200 then raise exception 'owned_v2_shape';end if;
  if exists(select 1 from jsonb_array_elements(req->'targets') x group by x->>'platform',x->>'targetKind',x->>'nativeTargetId' having count(*)>1) then raise exception 'owned_v2_duplicate_destination';end if;
  -- Lock the canonical connection set before global/owner controls.
  perform 1 from public.connections where id in(select (x->>'connectionId')::uuid from jsonb_array_elements(req->'targets') x) order by id for update;
  subject:=ordinary_owned_private.v2_subject(actor,false,true);select * into g from ordinary_owned_private.controls where scope='global';
  select * into a from ordinary_owned_private.assets where id=(req->>'assetId')::uuid and protocol_version=2 for update;stamp:=clock_timestamp();
  if not found or a.key_id is distinct from k.id or a.owner_id is distinct from u.id or a.state<>'verified' or a.cleanup_state<>'pending' or a.retention_at<=stamp or a.consumed_command is not null or a.key_security_generation is distinct from k.ordinary_owned_security_generation or a.epoch is distinct from(subject->>'ownerGeneration')::bigint or a.global_policy_generation is distinct from(subject->>'policyGeneration')::bigint or a.verified_sha256 is null then raise exception 'owned_v2_asset';end if;
  if a.mime<>'video/mp4' and(a.width is null or a.height is null or a.width<1 or a.height<1) then raise exception 'owned_v2_image_geometry';end if;
  scheduled_time:=null;
  if req ? 'scheduledAt' then
   if jsonb_typeof(req->'scheduledAt') is distinct from 'string' or req->>'scheduledAt'!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' then raise exception 'owned_v2_schedule';end if;
   scheduled_time:=(req->>'scheduledAt')::timestamptz;
   if not isfinite(scheduled_time) or scheduled_time<stamp+interval '60 seconds' or scheduled_time>stamp+interval '30 days' or scheduled_time>a.retention_at-make_interval(secs=>g.read_seconds+90) then raise exception 'owned_v2_schedule';end if;
  end if;
  -- Validate WHOLE selection before making any durable child or spending asset.
  for target in select x from jsonb_array_elements(req->'targets') x loop
   if exists(select 1 from jsonb_object_keys(target) f where f not in('provider','platform','connectionId','targetKind','nativeTargetId')) then raise exception 'owned_v2_target';end if;
   select * into conn from public.connections where id=(target->>'connectionId')::uuid;
   select x into resolved from jsonb_array_elements(p_input->'resolvedTargets') x where x-'expectedCredentials'=target;
   if not found or conn.id is null or conn.api_key_id is distinct from k.key_fingerprint or conn.credentials is distinct from resolved->'expectedCredentials' or not(g.capabilities ? ((target->>'provider')||':'||(target->>'platform')||':'||case when a.mime='video/mp4' then 'video' else 'image' end)) then raise exception 'owned_v2_target';end if;
   budget:=case target->>'platform' when 'facebook' then 20 when 'instagram' then case when a.mime='video/mp4' then 180 else 60 end when 'threads' then 30 when 'linkedin' then 45 when 'bluesky' then 45 else null end;
   if target->>'platform'='linkedin' and btrim(req->>'text')='' then raise exception 'owned_v2_linkedin_text_required';end if;
   if budget is null or(a.mime='video/mp4' and target->>'platform' not in('facebook','instagram')) or(a.mime='video/mp4' and target->>'platform'='instagram' and g.read_seconds<210) or(target->>'platform'='instagram' and a.mime not in('image/jpeg','video/mp4')) or(target->>'platform'='linkedin' and a.mime<>'video/mp4' and a.width::bigint*a.height::bigint>=36152320) or(target->>'platform'='bluesky' and a.bytes>1000000) then raise exception 'owned_v2_media_unsupported';end if;
   perform ordinary_owned_private.v2_target(conn,target,budget);
  end loop;
  rid:=gen_random_uuid();
  insert into ordinary_owned_private.commands(id,owner_id,key_id,key_fingerprint,identity_digest,command_digest,asset_id,owner_security_generation,key_security_generation,global_policy_generation,deadline,not_before)
  values(rid,u.id,k.id,k.key_fingerprint,p_input->>'identityDigest',p_input->>'commandDigest',a.id,(subject->>'ownerGeneration')::bigint,k.ordinary_owned_security_generation,(subject->>'policyGeneration')::bigint,case when scheduled_time is null then least(clock_timestamp()+interval '10 minutes',a.retention_at) else least(scheduled_time+interval '10 minutes',a.retention_at-make_interval(secs=>g.read_seconds+30)) end,scheduled_time) returning * into c;
  update ordinary_owned_private.assets set consumed_command=c.id where id=a.id;
  for target in select x from jsonb_array_elements(req->'targets') x order by x->>'platform',x->>'targetKind',x->>'nativeTargetId' loop
   select * into conn from public.connections where id=(target->>'connectionId')::uuid;
   budget:=case target->>'platform' when 'facebook' then 20 when 'instagram' then case when a.mime='video/mp4' then 180 else 60 end when 'threads' then 30 else 45 end;
   rid:=gen_random_uuid();
   insert into ordinary_owned_private.attempts(id,job_id,owner_id,key_id,key_fingerprint,asset_id,connection_id,epoch,media_kind,state,protocol_version,command_id,provider,platform,target_kind,native_target_id,connection_security_generation,credential_revision,native_budget_seconds)
   values(rid,'oow2_'||rid::text,u.id,k.id,k.key_fingerprint,a.id,conn.id,(subject->>'ownerGeneration')::bigint,case when a.mime='video/mp4' then 'video' else 'image' end,'ready',2,c.id,conn.provider,target->>'platform',target->>'targetKind',target->>'nativeTargetId',conn.ordinary_owned_security_generation,conn.ordinary_owned_credential_revision,budget) returning * into t;
   childreq:=jsonb_build_object('provider',t.provider,'platform',t.platform,'accountId',conn.id,'connectionId',conn.id,'text',req->>'text','mediaAssetIds',jsonb_build_array(a.id),'reviewedTarget',jsonb_build_object('kind',t.target_kind,'id',t.native_target_id))||case when t.platform='facebook' then jsonb_build_object('pageId',t.native_target_id) else '{}'::jsonb end||case when scheduled_time is not null then jsonb_build_object('scheduledAt',req->>'scheduledAt') else '{}'::jsonb end;
   insert into public.publish_jobs(id,account_id,platform,text,media_urls,scheduled_at,status,provider,provider_post_id,error_message,api_key_id,publish_use_receipt,created_at,updated_at,original_request,retry_count,last_retried_at)
   values(t.job_id,conn.id::text,t.platform,req->>'text','{}',scheduled_time,case when scheduled_time is null then 'action_required' else 'scheduled' end,t.provider,null,'owned_media_ready',k.id,'sfu_'||encode(sha256(convert_to(jsonb_build_array('ordinary-owned-v2-child-use',p_input->>'publishUseReceipt',t.id::text)::text,'UTF8')),'hex'),clock_timestamp(),clock_timestamp(),childreq,0,null);
  end loop;
  return jsonb_build_object('status','admitted','command',ordinary_owned_private.v2_command_json(c));
 end if;
 if action='history_media' then
  if jsonb_typeof(p_input->'jobIds') is distinct from 'array' or jsonb_array_length(p_input->'jobIds')>100 then raise exception 'owned_v2_history_shape';end if;
  select coalesce(jsonb_agg(jsonb_build_object('jobId',hx.job_id,'ownedMedia',jsonb_build_array(jsonb_build_object('assetId',ha.id,'mime',ha.mime,'bytes',ha.bytes,'state',case when ha.state='verified' and ha.cleanup_state='pending' and ha.retention_at>clock_timestamp() then 'retained' else 'expired' end)))),'[]'::jsonb) into v from ordinary_owned_private.attempts hx join ordinary_owned_private.assets ha on ha.id=hx.asset_id where hx.protocol_version=2 and hx.key_id=k.id and hx.owner_id=u.id and hx.state<>'erased' and ha.key_id=k.id and ha.owner_id=u.id and hx.job_id in(select jsonb_array_elements_text(p_input->'jobIds'));
  return jsonb_build_object('items',v);
 end if;
 if action='reserve' then
  subject:=ordinary_owned_private.v2_subject(actor,true,true);select * into g from ordinary_owned_private.controls where scope='global';select * into o from ordinary_owned_private.controls where owner_id=u.id;
  if jsonb_typeof(p_input->'mime') is distinct from 'string' or jsonb_typeof(p_input->'bytes') is distinct from 'number' or p_input->>'mime' not in('image/jpeg','image/png','video/mp4') or(p_input->>'bytes')::bigint not between 1 and(case when p_input->>'mime'='video/mp4' then 52428800 else 8388608 end) then raise exception 'owned_v2_media';end if;
  perform pg_advisory_xact_lock(904621317);perform ordinary_owned_private.reap_reservations(u.id);stamp:=clock_timestamp();
  select coalesce(sum(reserved_bytes),0),count(*) filter(where state in('reserved','verifying') and authorization_expires_at>stamp) into total,pending from ordinary_owned_private.assets where owner_id=u.id and cleanup_state<>'removed';
  if total+52428800>least(o.owner_bytes,g.owner_bytes) or pending>=least(o.pending_limit,g.pending_limit) or(select coalesce(sum(reserved_bytes),0)+52428800 from ordinary_owned_private.assets where cleanup_state<>'removed')>g.global_bytes then raise exception 'owned_v2_capacity';end if;
  if o.rate_window is null or o.rate_window<=stamp-interval '1 hour' then update ordinary_owned_private.controls set rate_window=stamp,rate_count=1 where owner_id=u.id;elsif o.rate_count>=least(o.upload_rate_limit,g.upload_rate_limit) then raise exception 'owned_v2_rate';else update ordinary_owned_private.controls set rate_count=rate_count+1 where owner_id=u.id;end if;
  rid:=gen_random_uuid();
  insert into ordinary_owned_private.assets(id,owner_id,key_id,key_fingerprint,epoch,bucket,object_path,mime,bytes,reserved_bytes,state,authorization_expires_at,issuance_deadline,retention_at,cleanup_due_at,late_write_seconds,policy_version,protocol_version,key_security_generation,global_policy_generation)
  values(rid,u.id,k.id,k.key_fingerprint,(subject->>'ownerGeneration')::bigint,g.bucket,'assets/'||rid::text||case p_input->>'mime' when 'image/jpeg' then '.jpg' when 'image/png' then '.png' else '.mp4' end,p_input->>'mime',(p_input->>'bytes')::bigint,52428800,'reserved',stamp+interval '121 minutes',stamp+interval '1 minute',stamp+make_interval(secs=>g.retention_seconds),stamp+make_interval(secs=>g.retention_seconds),g.late_write_seconds,g.policy_version,2,k.ordinary_owned_security_generation,(subject->>'policyGeneration')::bigint) returning * into a;
  return jsonb_build_object('asset',ordinary_owned_private.v2_asset_json(a));
 end if;
 select * into a from ordinary_owned_private.assets where id=(p_input->>'assetId')::uuid and protocol_version=2 and owner_id=u.id and key_id=k.id;
 if not found then return case when action='preview' then jsonb_build_object('status','absent') else jsonb_build_object('asset',null) end;end if;
 if action='get' then return jsonb_build_object('asset',ordinary_owned_private.v2_asset_json(a));end if;
 if action='cancel' then
  select * into a from ordinary_owned_private.assets where id=a.id for update;
  update ordinary_owned_private.assets set state='canceled',verify_claim=null,cleanup_due_at=clock_timestamp() where id=a.id returning * into a;
  for candidate in select id from ordinary_owned_private.attempts where asset_id=a.id and protocol_version=2 and state in('ready','preparing') order by id loop update ordinary_owned_private.attempts set state='not_attempted',lease_token=null,error_code='asset_removed' where id=candidate;perform ordinary_owned_private.v2_project(candidate);end loop;
  return jsonb_build_object('asset',ordinary_owned_private.v2_asset_json(a));
 end if;
 subject:=ordinary_owned_private.v2_subject(actor,false,action<>'preview');
 select * into a from ordinary_owned_private.assets where id=a.id and key_id=k.id for update;stamp:=clock_timestamp();
 if not found then return case when action='preview' then jsonb_build_object('status','absent') else jsonb_build_object('asset',null) end;end if;
 if a.key_security_generation is distinct from k.ordinary_owned_security_generation or a.epoch is distinct from(subject->>'ownerGeneration')::bigint or a.global_policy_generation is distinct from(subject->>'policyGeneration')::bigint then return case when action='preview' then jsonb_build_object('status','absent') else jsonb_build_object('asset',null) end;end if;
 if action='preview' then
  if a.state<>'verified' or a.cleanup_state<>'pending' or a.retention_at<=stamp then return jsonb_build_object('status','expired');end if;
  if a.consumed_command is not null and not exists(select 1 from ordinary_owned_private.attempts where asset_id=a.id and protocol_version=2 and state<>'erased' and key_id=k.id) then return jsonb_build_object('status','absent');end if;
  deadline:=least(stamp+interval '30 seconds',a.retention_at);if deadline<=stamp then return jsonb_build_object('status','expired');end if;
  update ordinary_owned_private.assets set read_horizon=greatest(read_horizon,deadline) where id=a.id;
  return jsonb_build_object('status','available','asset',ordinary_owned_private.v2_asset_json(a),'sha256',a.verified_sha256,'expiresAt',floor(extract(epoch from deadline)*1000));
 end if;
 if a.state in('canceled','erased') or a.cleanup_state<>'pending' or a.retention_at<=stamp then return jsonb_build_object('asset',null);end if;
 if action='sign_upload' then
  if a.state<>'reserved' or a.upload_claimed or a.issuance_deadline<=stamp then return jsonb_build_object('asset',null);end if;
  update ordinary_owned_private.assets set upload_claimed=true where id=a.id returning * into a;return jsonb_build_object('asset',ordinary_owned_private.v2_asset_json(a));
 elsif action='finish_upload_sign' then
  expiry:=to_timestamp((p_input->>'expiresAt')::numeric/1000);
  if p_input->>'outcome'='issued' and a.upload_claimed and not a.upload_issued and a.state='reserved' and a.issuance_deadline>stamp and expiry>stamp and expiry<=a.authorization_expires_at then update ordinary_owned_private.assets set upload_issued=true where id=a.id;return jsonb_build_object('state','issued','expiresAt',p_input->'expiresAt');end if;
  update ordinary_owned_private.assets set state='canceled',cleanup_due_at=stamp where id=a.id;return jsonb_build_object('state','unknown');
 elsif action='claim_verify' then
  if a.state<>'reserved' or not a.upload_issued or a.authorization_expires_at<=stamp then return jsonb_build_object('asset',null);end if;
  update ordinary_owned_private.assets set state='verifying',verify_claim=(p_input->>'claim')::uuid where id=a.id returning * into a;return jsonb_build_object('asset',ordinary_owned_private.v2_asset_json(a));
 elsif action='finish_verify' then
  if a.authorization_expires_at<=stamp then update ordinary_owned_private.assets set state='canceled',verify_claim=null,cleanup_due_at=least(cleanup_due_at,stamp) where id=a.id and state in('reserved','verifying');return jsonb_build_object('asset',null);end if;
  if a.state<>'verifying' or a.verify_claim is distinct from(p_input->>'claim')::uuid or jsonb_typeof(p_input->'verified') is distinct from 'boolean' then return jsonb_build_object('asset',null);end if;
  if(p_input->>'verified')::boolean and(p_input->>'sha256' is null or p_input->>'sha256'!~'^[a-f0-9]{64}$' or(a.mime<>'video/mp4' and((p_input->>'width')::integer is null or(p_input->>'height')::integer is null or(p_input->>'width')::integer<1 or(p_input->>'height')::integer<1))) then raise exception 'owned_v2_inspection';end if;
  update ordinary_owned_private.assets set state=case when(p_input->>'verified')::boolean then 'verified' else 'canceled' end,verify_claim=null,verified_sha256=case when(p_input->>'verified')::boolean then p_input->>'sha256' end,width=case when(p_input->>'verified')::boolean then(p_input->>'width')::integer end,height=case when(p_input->>'verified')::boolean then(p_input->>'height')::integer end where id=a.id returning * into a;
  return jsonb_build_object('asset',ordinary_owned_private.v2_asset_json(a));
 end if;
 raise exception 'owned_v2_action';
end$$;
-- Preserve fixed server-only RPC/helper boundaries.
revoke all on all functions in schema ordinary_owned_private from public,anon,authenticated,service_role;
revoke all on function public.ordinary_owned_media_v2(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_owned_media_v2(jsonb) to service_role;
commit;
