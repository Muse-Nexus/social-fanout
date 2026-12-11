-- Follow-on REVIEW CANDIDATE. No policy enrollment, storage, activation or provider call.
begin;
alter table public.publish_jobs add column ordinary_usage_recorded boolean not null default false;
alter table public.api_keys add column ordinary_owned_security_generation bigint not null default 1;
alter table public.connections add column ordinary_owned_security_generation bigint not null default 1, add column ordinary_owned_credential_revision bigint not null default 1;
alter table ordinary_owned_private.controls
 add column scope text not null default 'owner' check(scope in('global','owner')),
 add column security_generation bigint not null default 1,
 add column policy_generation bigint not null default 1,
 add column capabilities jsonb not null default '[]'::jsonb check(jsonb_typeof(capabilities)='array'),
 add column dispatch_global_limit integer not null default 12 check(dispatch_global_limit between 1 and 12),
 add column dispatch_owner_limit integer not null default 3 check(dispatch_owner_limit between 1 and 3),
 add column upload_rate_limit integer not null default 60 check(upload_rate_limit between 1 and 1000),
 add column rate_window timestamptz,
 add column rate_count integer not null default 0,
 add column refresh_transition jsonb,
 add constraint ordinary_owned_control_scope check((scope='global')=(owner_id='00000000-0000-0000-0000-000000000000'::uuid));
alter table ordinary_owned_private.assets
 add column protocol_version integer not null default 1 check(protocol_version in(1,2)),
 add column key_security_generation bigint,
 add column global_policy_generation bigint,
 add column consumed_command uuid,
 add column verified_sha256 text,
 add column width integer,
 add column height integer;
create table ordinary_owned_private.commands(
 id uuid primary key default gen_random_uuid(),owner_id uuid,key_id text,key_fingerprint text,
 identity_digest text,command_digest text,asset_id uuid not null references ordinary_owned_private.assets(id),
 owner_security_generation bigint not null,key_security_generation bigint not null,global_policy_generation bigint not null,
 created_at timestamptz not null default clock_timestamp(),deadline timestamptz not null,
 history_partial boolean not null default false,unique(key_id,identity_digest)
);
alter table ordinary_owned_private.commands enable row level security;
revoke all on ordinary_owned_private.commands from public,anon,authenticated,service_role;
alter table ordinary_owned_private.attempts drop constraint attempts_state_check;
alter table ordinary_owned_private.attempts
 add constraint attempts_state_check check(state in('admitted','read_claimed','ready','preparing','begun','accepted','published','rejected','not_attempted','unknown','erased')),
 add column protocol_version integer not null default 1 check(protocol_version in(1,2)),
 add column command_id uuid references ordinary_owned_private.commands(id),
 add column provider text,add column platform text,add column target_kind text,add column native_target_id text,
 add column connection_security_generation bigint,add column credential_revision bigint,
 add column lease_token uuid,add column lease_expires_at timestamptz,
 add column native_budget_seconds integer,add column error_code text,
 add constraint ordinary_owned_native_target_unique unique(command_id,platform,target_kind,native_target_id);

-- Internal counters and the exact transient refresh ticket are not policy edits.
create or replace function ordinary_owned_private.control_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare ignored text[]:=array['epoch','state','security_generation','policy_generation','refresh_transition','rate_window','rate_count'];
begin
 if NEW.owner_id is distinct from OLD.owner_id or NEW.scope is distinct from OLD.scope then raise exception 'owned_control_identity_immutable';end if;
 if (to_jsonb(NEW)-ignored) is distinct from (to_jsonb(OLD)-ignored) then NEW.state:='hold';end if;
 if NEW.state is distinct from OLD.state or (to_jsonb(NEW)-ignored) is distinct from (to_jsonb(OLD)-ignored) then
  NEW.policy_generation:=OLD.policy_generation+1;
  if NEW.scope='owner' then NEW.security_generation:=greatest(NEW.security_generation,OLD.security_generation+1);end if;
 else NEW.policy_generation:=OLD.policy_generation;end if;
 NEW.security_generation:=greatest(OLD.security_generation,NEW.security_generation);
 if NEW.state is distinct from OLD.state or (to_jsonb(NEW)-array['epoch','refresh_transition','rate_window','rate_count']) is distinct from (to_jsonb(OLD)-array['epoch','refresh_transition','rate_window','rate_count']) then NEW.epoch:=OLD.epoch+1;else NEW.epoch:=greatest(OLD.epoch,NEW.epoch);end if;
 return NEW;
end$$;
create function ordinary_owned_private.v2_generations() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare o uuid;ticket jsonb;oldhash text;newhash text;
begin
 if TG_TABLE_SCHEMA='auth' then
  if NEW.id is distinct from OLD.id or NEW.deleted_at is distinct from OLD.deleted_at or NEW.banned_until is distinct from OLD.banned_until then update ordinary_owned_private.controls set security_generation=security_generation+1 where owner_id in(OLD.id,NEW.id);end if;return NEW;
 elsif TG_TABLE_NAME='api_keys' then
  NEW.ordinary_owned_security_generation:=OLD.ordinary_owned_security_generation;
  if jsonb_build_array(NEW.id,NEW.user_id,NEW.key_fingerprint,NEW.revoked_at) is distinct from jsonb_build_array(OLD.id,OLD.user_id,OLD.key_fingerprint,OLD.revoked_at) then NEW.ordinary_owned_security_generation:=OLD.ordinary_owned_security_generation+1;end if;
  return NEW;
 end if;
 NEW.ordinary_owned_security_generation:=OLD.ordinary_owned_security_generation;NEW.ordinary_owned_credential_revision:=OLD.ordinary_owned_credential_revision;
 if jsonb_build_array(NEW.id,NEW.api_key_id,NEW.provider,NEW.status,NEW.credentials) is not distinct from jsonb_build_array(OLD.id,OLD.api_key_id,OLD.provider,OLD.status,OLD.credentials) then return NEW;end if;
 select user_id into o from public.api_keys where key_fingerprint=OLD.api_key_id;
 select refresh_transition into ticket from ordinary_owned_private.controls where owner_id=o for update;
 oldhash:=encode(sha256(convert_to(OLD.credentials::text,'UTF8')),'hex');newhash:=encode(sha256(convert_to(NEW.credentials::text,'UTF8')),'hex');
 if ticket is not null and ticket->>'connectionId'=OLD.id::text and ticket->>'transactionId'=txid_current()::text and ticket->>'oldHash'=oldhash and ticket->>'newHash'=newhash and ticket->>'securityGeneration'=OLD.ordinary_owned_security_generation::text and ticket->>'credentialRevision'=OLD.ordinary_owned_credential_revision::text and jsonb_build_array(NEW.id,NEW.api_key_id,NEW.provider,NEW.status) is not distinct from jsonb_build_array(OLD.id,OLD.api_key_id,OLD.provider,OLD.status) then
  update ordinary_owned_private.controls set refresh_transition=null where owner_id=o;
 else NEW.ordinary_owned_security_generation:=OLD.ordinary_owned_security_generation+1;end if;
 if NEW.credentials is distinct from OLD.credentials then NEW.ordinary_owned_credential_revision:=OLD.ordinary_owned_credential_revision+1;end if;
 return NEW;
end$$;
create trigger ordinary_owned_v2_owner_generation before update on auth.users for each row execute function ordinary_owned_private.v2_generations();
create trigger ordinary_owned_v2_key_generation before update on public.api_keys for each row execute function ordinary_owned_private.v2_generations();
create trigger ordinary_owned_v2_connection_generation before update on public.connections for each row execute function ordinary_owned_private.v2_generations();

create function ordinary_owned_private.usage_marker_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
 if OLD.ordinary_usage_recorded and not NEW.ordinary_usage_recorded then raise exception 'ordinary_usage_receipt_immutable';end if;return NEW;
end$$;
create trigger ordinary_owned_usage_marker_fence before update on public.publish_jobs for each row execute function ordinary_owned_private.usage_marker_fence();

create function ordinary_owned_private.v2_subject(actor jsonb,p_enroll boolean default false,p_entitled boolean default true) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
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
 if p_enroll then
  insert into ordinary_owned_private.controls(owner_id,state,policy_version,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified,late_write_seconds,capabilities,dispatch_global_limit,dispatch_owner_limit,upload_rate_limit)
  values(u.id,'active',g.policy_version,g.bucket,g.owner_bytes,g.global_bytes,g.pending_limit,g.read_seconds,g.retention_seconds,g.storage_immutable_verified,g.late_write_seconds,g.capabilities,g.dispatch_global_limit,g.dispatch_owner_limit,g.upload_rate_limit) on conflict(owner_id) do nothing;
 end if;
 select * into o from ordinary_owned_private.controls where owner_id=u.id and scope='owner' for update;
 if not found or o.state<>'active' then raise exception 'owned_v2_hold';end if;
 return jsonb_build_object('ownerGeneration',o.security_generation,'keyGeneration',k.ordinary_owned_security_generation,'policyGeneration',g.policy_generation);
end$$;

-- Credential-native identity checks complement the trusted strict server resolver.
-- Bluesky DID comes from its fresh authenticated session; the exact credential CAS
-- is the trust boundary because ordinary Bluesky rows do not persist a DID.
create function ordinary_owned_private.v2_target(c public.connections,t jsonb,p_budget integer) returns jsonb language plpgsql stable set search_path=pg_catalog as $$
declare native text:=t->>'nativeTargetId';platform text:=t->>'platform';kind text:=t->>'targetKind';exp timestamptz;p jsonb;actual text;
begin
 if c.provider is distinct from t->>'provider' or c.status<>'active' or native is null or length(native) not between 1 and 500 or native~'[[:cntrl:]]' then raise exception 'owned_v2_target';end if;
 if c.provider='meta' and platform='facebook' and kind='page' then
  if jsonb_typeof(c.credentials->'pages') is distinct from 'array' or (select count(*) from jsonb_array_elements(c.credentials->'pages') x where x->>'id'=native)<>1 or native!~'^[0-9]{1,40}$' then raise exception 'owned_v2_target';end if;
  select x into p from jsonb_array_elements(c.credentials->'pages') x where x->>'id'=native;
  if nullif(btrim(p->>'accessToken'),'') is null then raise exception 'owned_v2_target';end if;
  exp:=greatest(case when jsonb_typeof(c.credentials->'expiresAt')='string' then (c.credentials->>'expiresAt')::timestamptz end,case when jsonb_typeof(c.credentials->'userAccessTokenExpiresAt')='number' then to_timestamp((c.credentials->>'userAccessTokenExpiresAt')::numeric/1000) end);
 elsif c.provider='instagram' and platform='instagram' and kind='account' then
  -- Standalone canonical professional account; app-scoped userId is not a fallback.
  actual:=c.credentials->>'instagramUserId';
  if native is distinct from actual or native!~'^[0-9]{1,40}$' or nullif(c.credentials->>'accessToken','') is null or not coalesce((c.credentials->'publishingGrantedViaOAuth'='true'::jsonb or (not c.credentials?'publishingGrantedViaOAuth' and c.credentials->>'useCase'='publishing')) and coalesce(c.credentials->>'publishingGrantState','active')='active' and c.credentials->'scopes' ?& array['instagram_business_basic','instagram_business_content_publish'],false) then raise exception 'owned_v2_target';end if;
  exp:=to_timestamp((c.credentials->>'expiresAt')::numeric/1000);
 elsif c.provider='threads' and platform='threads' and kind='account' then
  actual:=coalesce(c.credentials->>'userId',c.credentials#>>'{user,id}');if native is distinct from actual or native!~'^[0-9]{1,40}$' or nullif(c.credentials->>'accessToken','') is null then raise exception 'owned_v2_target';end if;exp:=to_timestamp((c.credentials->>'expiresAt')::numeric/1000);
 elsif c.provider in('linkedin','linkedin-pages') and platform='linkedin' and kind in('member','organization') then
  actual:=coalesce(c.credentials->>'organizationUrn',c.credentials#>>'{organization,urn}');
  if actual is null then actual:='urn:li:person:'||coalesce(c.credentials->>'memberId',c.credentials#>>'{user,sub}');end if;
  if native is distinct from actual or (kind='member' and native!~'^urn:li:person:[A-Za-z0-9_-]+$') or(kind='organization' and native!~'^urn:li:organization(Brand)?:[0-9]+$') or nullif(c.credentials->>'accessToken','') is null then raise exception 'owned_v2_target';end if;exp:=to_timestamp((c.credentials->>'expiresAt')::numeric/1000);
 elsif c.provider='bluesky' and platform='bluesky' and kind='account' then
  if native!~'^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$' or nullif(c.credentials->>'identifier','') is null or nullif(c.credentials->>'appPassword','') is null then raise exception 'owned_v2_target';end if;
  exp:=clock_timestamp()+interval '1 day';
 else raise exception 'owned_v2_target';end if;
 if exp is null or exp<=clock_timestamp()+make_interval(secs=>p_budget) then raise exception 'owned_v2_credentials_expired';end if;
 return jsonb_build_object('expiresAt',floor(extract(epoch from exp)*1000));
end$$;

create function ordinary_owned_private.v2_asset_json(a ordinary_owned_private.assets) returns jsonb language sql stable set search_path=pg_catalog as $$
 select ordinary_owned_private.asset_json(a)||jsonb_strip_nulls(jsonb_build_object('width',a.width,'height',a.height,'sha256',a.verified_sha256,'retentionExpiresAt',floor(extract(epoch from a.retention_at)*1000)))
$$;
create function ordinary_owned_private.v2_attempt_json(t ordinary_owned_private.attempts,p_internal boolean default false) returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',t.id,'jobId',t.job_id,'assetId',t.asset_id,'commandId',t.command_id,'provider',t.provider,'platform',t.platform,'connectionId',t.connection_id,'targetKind',t.target_kind,'nativeTargetId',t.native_target_id,'state',t.state,'mediaKind',t.media_kind,'errorCode',t.error_code)||case when p_internal then jsonb_build_object('ownerId',t.owner_id,'keyId',t.key_id,'keyFingerprint',t.key_fingerprint) else '{}'::jsonb end||case when t.native_receipt_id is not null then jsonb_build_object('receipt',jsonb_build_object('outcome',t.state,'nativeReceiptId',t.native_receipt_id)) else '{}'::jsonb end
$$;
create function ordinary_owned_private.v2_command_json(c ordinary_owned_private.commands) returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',c.id,'assetId',c.asset_id,'deadline',floor(extract(epoch from c.deadline)*1000),'historyPartial',c.history_partial,'children',coalesce((select jsonb_agg(ordinary_owned_private.v2_attempt_json(t) order by t.id) from ordinary_owned_private.attempts t where t.command_id=c.id and t.state<>'erased'),'[]'::jsonb))
$$;

create function ordinary_owned_private.v2_erase_child(p_id uuid,p_delete_job boolean default true) returns void language plpgsql security definer set search_path=pg_catalog as $$
declare t ordinary_owned_private.attempts;a ordinary_owned_private.assets;c ordinary_owned_private.commands;
begin
 select * into t from ordinary_owned_private.attempts where id=p_id and protocol_version=2;
 if not found or t.state='erased' then return;end if;
 select * into a from ordinary_owned_private.assets where id=t.asset_id for update;
 select * into c from ordinary_owned_private.commands where id=t.command_id for update;
 select * into t from ordinary_owned_private.attempts where id=p_id for update;
 if t.state='erased' then return;end if;
 -- Preserve union exposure BEFORE severing the child authority/identity.
 update ordinary_owned_private.assets set read_horizon=greatest(read_horizon,t.read_expires_at) where id=a.id;
 update ordinary_owned_private.commands set identity_digest=null,command_digest=null,history_partial=true where id=c.id;
 if p_delete_job and t.job_id is not null then delete from public.publish_jobs where id=t.job_id;end if;
 update ordinary_owned_private.attempts set owner_id=null,key_id=null,key_fingerprint=null,identity_digest=null,command_digest=null,connection_id=null,page_id=null,authority_digest=null,job_id=null,media_kind=null,provider=null,platform=null,target_kind=null,native_target_id=null,connection_security_generation=null,credential_revision=null,lease_token=null,lease_expires_at=null,state='erased',native_receipt_id=null,error_code=null where id=t.id;
 if not exists(select 1 from ordinary_owned_private.attempts where command_id=c.id and state<>'erased') then
  update ordinary_owned_private.commands set owner_id=null,key_id=null,key_fingerprint=null where id=c.id;
  update ordinary_owned_private.assets set owner_id=null,key_id=null,key_fingerprint=null,connection_id=null,page_id=null,authority_digest=null,mime=null,bytes=null,verified_sha256=null,width=null,height=null,state='erased',verify_claim=null,cleanup_due_at=least(cleanup_due_at,clock_timestamp()) where id=a.id;
 end if;
end$$;
create or replace function ordinary_owned_private.erase_scope(p_owner uuid,p_key text,p_connection uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$
declare x uuid;
begin
 for x in select id from ordinary_owned_private.attempts where protocol_version=2 and state<>'erased' and(p_owner is null or owner_id=p_owner) and(p_key is null or key_id=p_key) and(p_connection is null or connection_id=p_connection) order by asset_id,command_id,id loop perform ordinary_owned_private.v2_erase_child(x);end loop;
 -- V1 semantics are untouched for V1 assets/attempts only.
 delete from public.publish_jobs j using ordinary_owned_private.attempts t where t.protocol_version=1 and j.id=t.job_id and(p_owner is null or t.owner_id=p_owner) and(p_key is null or t.key_id=p_key) and(p_connection is null or t.connection_id=p_connection);
 update ordinary_owned_private.attempts set owner_id=null,key_id=null,key_fingerprint=null,identity_digest=null,command_digest=null,connection_id=null,page_id=null,authority_digest=null,job_id=null,media_kind=null,state='erased',native_receipt_id=null where protocol_version=1 and(p_owner is null or owner_id=p_owner) and(p_key is null or key_id=p_key) and(p_connection is null or connection_id=p_connection);
 update ordinary_owned_private.assets set owner_id=null,key_id=null,key_fingerprint=null,connection_id=null,page_id=null,authority_digest=null,mime=null,bytes=null,verified_sha256=null,width=null,height=null,state='erased',verify_claim=null,cleanup_due_at=least(cleanup_due_at,clock_timestamp()) where(p_owner is null or owner_id=p_owner) and(p_key is null or key_id=p_key) and(p_connection is null or (protocol_version=1 and connection_id=p_connection));
 -- Unspent V2 assets are owner/key scoped, never connection scoped.
 update ordinary_owned_private.commands set owner_id=null,key_id=null,key_fingerprint=null,identity_digest=null,command_digest=null,history_partial=true where p_connection is null and(p_owner is null or owner_id=p_owner) and(p_key is null or key_id=p_key);
end$$;
create function ordinary_owned_private.v2_job_fence() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare t ordinary_owned_private.attempts;expected text;
begin
 if TG_OP='DELETE' then
  if left(OLD.id,5)='oow2_' then select * into t from ordinary_owned_private.attempts where job_id=OLD.id; if found then perform ordinary_owned_private.v2_erase_child(t.id,false);end if;end if;return OLD;
 end if;
 if TG_OP='UPDATE' and (left(OLD.id,5)='oow2_' or left(NEW.id,5)='oow2_') and OLD.id is distinct from NEW.id then raise exception 'owned_v2_job_immutable';end if;
 if left(NEW.id,5)<>'oow2_' then return NEW;end if;
 select * into t from ordinary_owned_private.attempts where job_id=NEW.id and protocol_version=2;
 if t.id is null or t.state='erased' or NEW.api_key_id is distinct from t.key_id or NEW.account_id is distinct from t.connection_id::text or NEW.provider is distinct from t.provider or NEW.platform is distinct from t.platform or NEW.scheduled_at is not null or cardinality(NEW.media_urls)<>0 or NEW.original_request->'mediaAssetIds' is distinct from jsonb_build_array(t.asset_id) or NEW.original_request#>>'{reviewedTarget,id}' is distinct from t.native_target_id or NEW.original_request#>>'{reviewedTarget,kind}' is distinct from t.target_kind or NEW.original_request ?| array['targets','firstComment'] then raise exception 'owned_v2_job_immutable';end if;
 expected:=case t.state when 'published' then 'published' when 'accepted' then 'queued' else 'action_required' end;
 if NEW.status<>expected or NEW.provider_post_id is distinct from t.native_receipt_id then raise exception 'owned_v2_projection_only';end if;
 if TG_OP='UPDATE' and jsonb_build_array(NEW.text,NEW.original_request,NEW.publish_use_receipt,NEW.created_at,NEW.retry_count,NEW.last_retried_at) is distinct from jsonb_build_array(OLD.text,OLD.original_request,OLD.publish_use_receipt,OLD.created_at,OLD.retry_count,OLD.last_retried_at) then raise exception 'owned_v2_job_immutable';end if;return NEW;
end$$;
create trigger ordinary_owned_v2_job_fence before insert or update or delete on public.publish_jobs for each row execute function ordinary_owned_private.v2_job_fence();

-- Shared-provider refresh is owner/key authorization, not upload entitlement.
create function ordinary_owned_private.v2_refresh_authority(actor jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare u auth.users;k public.api_keys;o ordinary_owned_private.controls;
begin
 if jsonb_typeof(actor) is distinct from 'object' or actor->>'ownerId' is null or actor->>'keyId' is null or actor->>'keyFingerprint' is null or actor->>'keyFingerprint'!~'^[a-f0-9]{64}$' then raise exception 'owned_v2_authority';end if;
 select * into u from auth.users where id=(actor->>'ownerId')::uuid for update;
 if not found or u.deleted_at is not null or u.banned_until>clock_timestamp() then raise exception 'owned_v2_authority';end if;
 select * into k from public.api_keys where id=actor->>'keyId' for update;
 if not found or k.user_id is distinct from u.id or k.revoked_at is not null or k.key_fingerprint is distinct from actor->>'keyFingerprint' or(select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then raise exception 'owned_v2_authority';end if;
 select * into o from ordinary_owned_private.controls where owner_id=u.id and scope='owner' for update;
 if not found or o.state='erasing' then raise exception 'owned_v2_authority';end if;
 return jsonb_build_object('ownerGeneration',o.security_generation,'keyGeneration',k.ordinary_owned_security_generation);
end$$;
create function ordinary_owned_private.v2_refresh(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare actor jsonb:=p_input->'actor';c public.connections;patch jsonb:=p_input->'patch';nextcred jsonb;allowed text[];oldidentity jsonb;newidentity jsonb;subject jsonb;
begin
 -- Actual row-first CAS; no browser-controlled "verified" boolean exists.
 perform 1 from auth.users where id=(actor->>'ownerId')::uuid for update;
 perform 1 from public.api_keys where id=actor->>'keyId' for update;
 select * into c from public.connections where id=(p_input->>'connectionId')::uuid for update;
 if not found or jsonb_typeof(actor) is distinct from 'object' or actor->>'ownerId' is null or actor->>'keyId' is null or actor->>'keyFingerprint' is null or c.provider is distinct from p_input->>'provider' or c.api_key_id is distinct from actor->>'keyFingerprint' or c.status<>'active' or c.ordinary_owned_security_generation is distinct from (p_input->>'expectedSecurityGeneration')::bigint or c.ordinary_owned_credential_revision is distinct from (p_input->>'expectedCredentialRevision')::bigint or c.credentials is distinct from p_input->'expectedCredentials' or jsonb_typeof(patch) is distinct from 'object' or patch='{}'::jsonb then return jsonb_build_object('changed',false);end if;
 subject:=ordinary_owned_private.v2_refresh_authority(actor);
 if (subject->>'ownerGeneration')::bigint is distinct from(p_input->>'expectedOwnerSecurityGeneration')::bigint or(subject->>'keyGeneration')::bigint is distinct from(p_input->>'expectedKeySecurityGeneration')::bigint then return jsonb_build_object('changed',false);end if;
 allowed:=case c.provider when 'meta' then array['userAccessToken','userAccessTokenExpiresAt','accessToken','expiresAt','expiresIn','tokenType','refreshedAt','pages'] when 'instagram' then array['accessToken','expiresAt','expiresIn','tokenType','refreshedAt'] when 'threads' then array['accessToken','expiresAt','expiresIn','tokenType','refreshedAt'] when 'linkedin' then array['accessToken','expiresAt','expiresIn','tokenType','refreshToken','refreshTokenExpiresAt','refreshedAt'] when 'linkedin-pages' then array['accessToken','expiresAt','expiresIn','tokenType','refreshToken','refreshTokenExpiresAt','refreshedAt'] else null end;
 if allowed is null or exists(select 1 from jsonb_object_keys(patch) f where not(f=any(allowed))) then return jsonb_build_object('changed',false);end if;
 nextcred:=c.credentials||patch;
 if nextcred is not distinct from c.credentials then return jsonb_build_object('changed',false);end if;
 if c.provider='meta' and patch?'pages' then
  if jsonb_typeof(patch->'pages') is distinct from 'array' then return jsonb_build_object('changed',false);end if;
  select jsonb_agg(v-'accessToken' order by v->>'id') into oldidentity from jsonb_array_elements(c.credentials->'pages') v;
  select jsonb_agg(v-'accessToken' order by v->>'id') into newidentity from jsonb_array_elements(nextcred->'pages') v;
  if oldidentity is distinct from newidentity or exists(select 1 from jsonb_array_elements(nextcred->'pages') v where nullif(btrim(v->>'accessToken'),'') is null) then return jsonb_build_object('changed',false);end if;
 end if;
 -- The reviewed provider HTTPS verifier must establish unchanged target/grants
 -- before this internal RPC. SQL enforces exact identity/grant field immutability.
 if(c.credentials-allowed) is distinct from(nextcred-allowed) then return jsonb_build_object('changed',false);end if;
 update ordinary_owned_private.controls set refresh_transition=jsonb_build_object('connectionId',c.id,'transactionId',txid_current()::text,'oldHash',encode(sha256(convert_to(c.credentials::text,'UTF8')),'hex'),'newHash',encode(sha256(convert_to(nextcred::text,'UTF8')),'hex'),'securityGeneration',c.ordinary_owned_security_generation,'credentialRevision',c.ordinary_owned_credential_revision) where owner_id=(actor->>'ownerId')::uuid;
 update public.connections set credentials=nextcred,updated_at=clock_timestamp() where id=c.id returning * into c;
 if exists(select 1 from ordinary_owned_private.controls where owner_id=(actor->>'ownerId')::uuid and refresh_transition is not null) then raise exception 'owned_v2_refresh_not_consumed';end if;
 return jsonb_build_object('changed',true,'securityGeneration',c.ordinary_owned_security_generation,'credentialRevision',c.ordinary_owned_credential_revision);
end$$;
create function ordinary_owned_private.v2_project(p_id uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
 update public.publish_jobs j set status=case t.state when 'published' then 'published' when 'accepted' then 'queued' else 'action_required' end,provider_post_id=t.native_receipt_id,error_message=case when t.state in('published','accepted') then null else coalesce(t.error_code,'owned_media_'||t.state) end,updated_at=clock_timestamp() from ordinary_owned_private.attempts t where t.id=p_id and t.protocol_version=2 and t.state<>'erased' and j.id=t.job_id;
end$$;
-- One accepted child updates the existing ordinary usage object and its receipt
-- atomically. This is not a new financial ledger or a native-retry authority.
create function ordinary_owned_private.increment_usage(p_key text,p_platform text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;usage_value jsonb;next_usage jsonb;platforms jsonb;month_start text;stamp timestamptz;monthly numeric;trial_count numeric;in_trial boolean:=false;trial_end timestamptz;
begin
 if p_platform is null or p_platform not in('facebook','instagram','threads','twitter','linkedin','tiktok','youtube','pinterest','reddit','discord','bluesky','email','sms') then raise exception 'owned_usage_platform';end if;
 select * into k from public.api_keys where id=p_key and revoked_at is null for update;
 if not found then raise exception 'owned_usage_key_unavailable';end if;
 stamp:=clock_timestamp();month_start:=to_char(date_trunc('month',stamp at time zone 'UTC'),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
 usage_value:=case when jsonb_typeof(k.usage)='object' then k.usage else '{}'::jsonb end;
 monthly:=case when usage_value->>'periodStart'=month_start and jsonb_typeof(usage_value->'publishAttempts')='number' then greatest(0,trunc((usage_value->>'publishAttempts')::numeric)) else 0 end;
 trial_count:=case when jsonb_typeof(usage_value->'trialPublishAttempts')='number' then greatest(0,trunc((usage_value->>'trialPublishAttempts')::numeric)) else 0 end;
 begin
  trial_end:=(k.billing->>'trialExpiresAt')::timestamptz;
  in_trial:=coalesce(isfinite(trial_end) and trial_end>stamp,false);
 exception when invalid_datetime_format or datetime_field_overflow then in_trial:=false;
 end;
 if in_trial then trial_count:=trial_count+1;end if;
 select coalesce(jsonb_agg(p order by p collate "C"),'[]'::jsonb) into platforms from(
  select distinct x#>>'{}' as p from jsonb_array_elements(case when usage_value->>'periodStart'=month_start and jsonb_typeof(usage_value->'platformTypes')='array' then usage_value->'platformTypes' else '[]'::jsonb end||jsonb_build_array(p_platform))x where jsonb_typeof(x)='string'
 )q;
 next_usage:=(usage_value-array['periodStart','publishAttempts','platformTypes','trialPublishAttempts','updatedAt'])||jsonb_build_object('periodStart',month_start,'publishAttempts',monthly+1,'platformTypes',platforms,'updatedAt',to_char(stamp at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))||case when trial_count>0 then jsonb_build_object('trialPublishAttempts',trial_count) else '{}'::jsonb end;
 update public.api_keys set usage=next_usage where id=k.id;
 return next_usage;
end$$;
create function ordinary_owned_private.v2_account(p_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare t ordinary_owned_private.attempts;k public.api_keys;u auth.users;usage_value jsonb;next_usage jsonb;platforms jsonb;month_start text;stamp timestamptz;monthly numeric;trial_count numeric;in_trial boolean:=false;trial_end timestamptz;
begin
 select * into t from ordinary_owned_private.attempts where id=p_id and protocol_version=2;
 if not found or t.state not in('accepted','published') or t.owner_id is null or t.key_id is null then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 select * into u from auth.users where id=t.owner_id for update;
 if not found or u.deleted_at is not null then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 select * into k from public.api_keys where id=t.key_id for update;
 if not found or k.revoked_at is not null or k.user_id is distinct from t.owner_id or k.key_fingerprint is distinct from t.key_fingerprint then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 select * into t from ordinary_owned_private.attempts where id=p_id for update;
 if t.state not in('accepted','published') or t.owner_id is distinct from u.id or t.key_id is distinct from k.id or t.key_fingerprint is distinct from k.key_fingerprint or t.job_id is null then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 if t.accounting_recorded then return jsonb_build_object('accounted',true,'status','existing');end if;
 usage_value:=ordinary_owned_private.increment_usage(k.id,t.platform);
 update ordinary_owned_private.attempts set accounting_recorded=true where id=t.id;
 return jsonb_build_object('accounted',true,'status','recorded');
end$$;
create function ordinary_owned_private.ordinary_account(p_key text,p_platform text,p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;j public.publish_jobs;owner_id uuid;usage_value jsonb;
begin
 if p_key is null or p_job is null or left(p_job,5)='oow2_' then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 select user_id into owner_id from public.api_keys where id=p_key and revoked_at is null;
 if not found then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 if owner_id is not null then
  perform 1 from auth.users where id=owner_id and deleted_at is null for update;
  if not found then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 end if;
 select * into k from public.api_keys where id=p_key and revoked_at is null for update;
 if not found or k.user_id is distinct from owner_id then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 select * into j from public.publish_jobs where id=p_job for update;
 if not found or j.api_key_id is distinct from k.id or j.platform is distinct from p_platform then return jsonb_build_object('accounted',false,'status','unavailable');end if;
 if j.ordinary_usage_recorded then return jsonb_build_object('accounted',true,'status','existing','usage',k.usage);end if;
 usage_value:=ordinary_owned_private.increment_usage(k.id,p_platform);
 update public.publish_jobs set ordinary_usage_recorded=true where id=j.id;
 return jsonb_build_object('accounted',true,'status','recorded','usage',usage_value);
end$$;
create function ordinary_owned_private.reap_reservations(p_owner uuid default null) returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
 with due as(
  select id from ordinary_owned_private.assets where protocol_version=2 and state in('reserved','verifying') and authorization_expires_at<=clock_timestamp() and(p_owner is null or owner_id=p_owner) order by authorization_expires_at,id limit 100 for update skip locked
 ) update ordinary_owned_private.assets a set state='canceled',verify_claim=null,cleanup_due_at=least(a.cleanup_due_at,clock_timestamp()) from due where a.id=due.id;
 -- reserved_bytes deliberately remains charged until reviewed API-removal proof.
end$$;
create function public.ordinary_owned_media_v2(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare action text:=p_input->>'action';actor jsonb:=p_input->'actor';subject jsonb;g ordinary_owned_private.controls;o ordinary_owned_private.controls;k public.api_keys;u auth.users;
 a ordinary_owned_private.assets;c ordinary_owned_private.commands;t ordinary_owned_private.attempts;conn public.connections;
 req jsonb;target jsonb;resolved jsonb;childreq jsonb;v jsonb;candidate uuid;rid uuid;lease uuid;stamp timestamptz;deadline timestamptz;expiry timestamptz;total bigint;pending integer;budget integer;outcome text;receipt text;failure text;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or octet_length(p_input::text)>1048576 then raise exception 'owned_v2_invalid';end if;
 stamp:=clock_timestamp();
 if action='readiness' then
  select * into g from ordinary_owned_private.controls where scope='global' and owner_id='00000000-0000-0000-0000-000000000000';
  return jsonb_build_object('schemaVersion',2,'available',coalesce(g.state='active' and g.storage_immutable_verified and g.bucket=p_input->>'bucket' and g.read_seconds=(p_input->>'readLifetimeSeconds')::integer and g.policy_version=p_input->>'policyVersion' and(select count(*)=10 from pg_trigger where tgname in('ordinary_owned_owner_fence','ordinary_owned_key_fence','ordinary_owned_connection_fence','ordinary_owned_job_fence','ordinary_owned_control_fence','ordinary_owned_v2_owner_generation','ordinary_owned_v2_key_generation','ordinary_owned_v2_connection_generation','ordinary_owned_v2_job_fence','ordinary_owned_usage_marker_fence') and tgenabled='O'),false),'bucket',g.bucket,'readLifetimeSeconds',g.read_seconds,'policyVersion',g.policy_version,'capabilities',coalesce(g.capabilities,'[]'::jsonb));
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
  for candidate in select x.id from ordinary_owned_private.attempts x join ordinary_owned_private.commands q on q.id=x.command_id where x.protocol_version=2 and (p_input->>'attemptId' is null or x.id=(p_input->>'attemptId')::uuid) and (x.state='ready' or (x.state='preparing' and x.lease_expires_at<=clock_timestamp())) and q.deadline>clock_timestamp() and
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
    if a.state<>'verified' or a.cleanup_state<>'pending' or a.retention_at<=stamp or a.consumed_command is distinct from c.id or c.deadline<=stamp or c.key_security_generation is distinct from(subject->>'keyGeneration')::bigint or c.owner_security_generation is distinct from(subject->>'ownerGeneration')::bigint or c.global_policy_generation is distinct from(subject->>'policyGeneration')::bigint or conn.id is null or conn.api_key_id is distinct from t.key_fingerprint or conn.ordinary_owned_security_generation is distinct from t.connection_security_generation then failure:='authority_changed';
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
   if outcome is null or outcome not in('published','accepted','rejected','unknown') or(outcome='accepted' and not(t.platform='facebook' and t.media_kind='video')) or(outcome='published' and t.media_kind='video') then raise exception 'owned_v2_receipt';end if;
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
  if t.state<>'preparing' or t.lease_token is distinct from(p_input->>'leaseToken')::uuid or t.lease_expires_at<=stamp or c.deadline<=stamp or a.state<>'verified' or a.cleanup_state<>'pending' or a.retention_at<=stamp+make_interval(secs=>t.native_budget_seconds) or a.consumed_command is distinct from c.id or c.key_security_generation is distinct from(subject->>'keyGeneration')::bigint or c.owner_security_generation is distinct from(subject->>'ownerGeneration')::bigint or c.global_policy_generation is distinct from(subject->>'policyGeneration')::bigint or conn.id is null or conn.api_key_id is distinct from t.key_fingerprint or conn.ordinary_owned_security_generation is distinct from t.connection_security_generation or expiry is null or expiry<=stamp+make_interval(secs=>t.native_budget_seconds) or expiry>t.read_expires_at then return jsonb_build_object('allowed',false);end if;
  target:=jsonb_build_object('provider',t.provider,'platform',t.platform,'targetKind',t.target_kind,'nativeTargetId',t.native_target_id);perform ordinary_owned_private.v2_target(conn,target,t.native_budget_seconds);
  select original_request into childreq from public.publish_jobs where id=t.job_id for update;stamp:=clock_timestamp();
  if childreq is null or t.lease_expires_at<=stamp or c.deadline<=stamp or expiry<=stamp+make_interval(secs=>t.native_budget_seconds) or a.retention_at<=stamp+make_interval(secs=>t.native_budget_seconds) then return jsonb_build_object('allowed',false);end if;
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
  if jsonb_typeof(req) is distinct from 'object' or exists(select 1 from jsonb_object_keys(req) f where f not in('assetId','text','targets')) or jsonb_typeof(req->'text') is distinct from 'string' or length(req->>'text')>63206 or jsonb_typeof(req->'targets') is distinct from 'array' or jsonb_array_length(req->'targets') not between 1 and 12 or jsonb_typeof(p_input->'resolvedTargets') is distinct from 'array' or jsonb_array_length(p_input->'resolvedTargets')<>jsonb_array_length(req->'targets') or p_input->>'commandDigest' is distinct from encode(sha256(convert_to(ordinary_owned_private.canonical(req),'UTF8')),'hex') or nullif(p_input->>'publishUseReceipt','') is null or length(p_input->>'publishUseReceipt')>200 then raise exception 'owned_v2_shape';end if;
  if exists(select 1 from jsonb_array_elements(req->'targets') x group by x->>'platform',x->>'targetKind',x->>'nativeTargetId' having count(*)>1) then raise exception 'owned_v2_duplicate_destination';end if;
  -- Lock the canonical connection set before global/owner controls.
  perform 1 from public.connections where id in(select (x->>'connectionId')::uuid from jsonb_array_elements(req->'targets') x) order by id for update;
  subject:=ordinary_owned_private.v2_subject(actor,false,true);select * into g from ordinary_owned_private.controls where scope='global';
  select * into a from ordinary_owned_private.assets where id=(req->>'assetId')::uuid and protocol_version=2 for update;stamp:=clock_timestamp();
  if not found or a.key_id is distinct from k.id or a.owner_id is distinct from u.id or a.state<>'verified' or a.cleanup_state<>'pending' or a.retention_at<=stamp or a.consumed_command is not null or a.key_security_generation is distinct from k.ordinary_owned_security_generation or a.epoch is distinct from(subject->>'ownerGeneration')::bigint or a.global_policy_generation is distinct from(subject->>'policyGeneration')::bigint or a.verified_sha256 is null then raise exception 'owned_v2_asset';end if;
  if a.mime<>'video/mp4' and(a.width is null or a.height is null or a.width<1 or a.height<1) then raise exception 'owned_v2_image_geometry';end if;
  -- Validate WHOLE selection before making any durable child or spending asset.
  for target in select x from jsonb_array_elements(req->'targets') x loop
   if exists(select 1 from jsonb_object_keys(target) f where f not in('provider','platform','connectionId','targetKind','nativeTargetId')) then raise exception 'owned_v2_target';end if;
   select * into conn from public.connections where id=(target->>'connectionId')::uuid;
   select x into resolved from jsonb_array_elements(p_input->'resolvedTargets') x where x-'expectedCredentials'=target;
   if not found or conn.id is null or conn.api_key_id is distinct from k.key_fingerprint or conn.credentials is distinct from resolved->'expectedCredentials' or not(g.capabilities ? ((target->>'provider')||':'||(target->>'platform')||':'||case when a.mime='video/mp4' then 'video' else 'image' end)) then raise exception 'owned_v2_target';end if;
   budget:=case target->>'platform' when 'facebook' then 20 when 'instagram' then 60 when 'threads' then 30 when 'linkedin' then 45 when 'bluesky' then 45 else null end;
   if target->>'platform'='linkedin' and btrim(req->>'text')='' then raise exception 'owned_v2_linkedin_text_required';end if;
   if budget is null or(a.mime='video/mp4' and target->>'platform'<>'facebook') or(target->>'platform'='instagram' and a.mime<>'image/jpeg') or(target->>'platform'='linkedin' and a.mime<>'video/mp4' and a.width::bigint*a.height::bigint>=36152320) or(target->>'platform'='bluesky' and a.bytes>1000000) then raise exception 'owned_v2_media_unsupported';end if;
   perform ordinary_owned_private.v2_target(conn,target,budget);
  end loop;
  rid:=gen_random_uuid();
  insert into ordinary_owned_private.commands(id,owner_id,key_id,key_fingerprint,identity_digest,command_digest,asset_id,owner_security_generation,key_security_generation,global_policy_generation,deadline)
  values(rid,u.id,k.id,k.key_fingerprint,p_input->>'identityDigest',p_input->>'commandDigest',a.id,(subject->>'ownerGeneration')::bigint,k.ordinary_owned_security_generation,(subject->>'policyGeneration')::bigint,least(clock_timestamp()+interval '10 minutes',a.retention_at)) returning * into c;
  update ordinary_owned_private.assets set consumed_command=c.id where id=a.id;
  for target in select x from jsonb_array_elements(req->'targets') x order by x->>'platform',x->>'targetKind',x->>'nativeTargetId' loop
   select * into conn from public.connections where id=(target->>'connectionId')::uuid;
   budget:=case target->>'platform' when 'facebook' then 20 when 'instagram' then 60 when 'threads' then 30 else 45 end;
   rid:=gen_random_uuid();
   insert into ordinary_owned_private.attempts(id,job_id,owner_id,key_id,key_fingerprint,asset_id,connection_id,epoch,media_kind,state,protocol_version,command_id,provider,platform,target_kind,native_target_id,connection_security_generation,credential_revision,native_budget_seconds)
   values(rid,'oow2_'||rid::text,u.id,k.id,k.key_fingerprint,a.id,conn.id,(subject->>'ownerGeneration')::bigint,case when a.mime='video/mp4' then 'video' else 'image' end,'ready',2,c.id,conn.provider,target->>'platform',target->>'targetKind',target->>'nativeTargetId',conn.ordinary_owned_security_generation,conn.ordinary_owned_credential_revision,budget) returning * into t;
   childreq:=jsonb_build_object('provider',t.provider,'platform',t.platform,'accountId',conn.id,'connectionId',conn.id,'text',req->>'text','mediaAssetIds',jsonb_build_array(a.id),'reviewedTarget',jsonb_build_object('kind',t.target_kind,'id',t.native_target_id))||case when t.platform='facebook' then jsonb_build_object('pageId',t.native_target_id) else '{}'::jsonb end;
   insert into public.publish_jobs(id,account_id,platform,text,media_urls,scheduled_at,status,provider,provider_post_id,error_message,api_key_id,publish_use_receipt,created_at,updated_at,original_request,retry_count,last_retried_at)
   values(t.job_id,conn.id::text,t.platform,req->>'text','{}',null,'action_required',t.provider,null,'owned_media_ready',k.id,'sfu_'||encode(sha256(convert_to(jsonb_build_array('ordinary-owned-v2-child-use',p_input->>'publishUseReceipt',t.id::text)::text,'UTF8')),'hex'),clock_timestamp(),clock_timestamp(),childreq,0,null);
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
-- Close inherited RPC cross-protocol paths without editing the historical migration.
alter function public.ordinary_owned_media_v1(jsonb) set schema ordinary_owned_private;
alter function ordinary_owned_private.ordinary_owned_media_v1(jsonb) rename to legacy_media_v1;
revoke all on function ordinary_owned_private.legacy_media_v1(jsonb) from public,anon,authenticated,service_role;
create function public.ordinary_owned_media_v1(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare action text:=p_input->>'action';v jsonb;refs uuid[]:='{}';raw_ref text;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or octet_length(p_input::text)>1048576 then raise exception 'owned_media_unavailable';end if;
 if action in('cleanup_due','cleanup_begin','cleanup_finish') then return ordinary_owned_private.legacy_media_v1(p_input);end if;
 if action='readiness' then
  v:=ordinary_owned_private.legacy_media_v1(p_input);
  if exists(select 1 from ordinary_owned_private.controls where scope='global' and bucket=p_input->>'bucket') then v:=v||jsonb_build_object('available',false);end if;return v;
 end if;
 -- Serialize the gate with same-key v2 asset/attempt creation before delegating.
 perform 1 from auth.users where id=(p_input#>>'{actor,ownerId}')::uuid for update;
 perform 1 from public.api_keys where id=p_input#>>'{actor,keyId}' for update;
 for raw_ref in select value#>>'{}' from(
  select jsonb_path_query(p_input,'$.**.assetId') as value union all
  select jsonb_path_query(p_input,'$.**.attemptId') union all
  select jsonb_path_query(p_input,'$.**.mediaAssetIds[*]')
 )q where jsonb_typeof(value)='string' loop
  begin refs:=array_append(refs,raw_ref::uuid);exception when invalid_text_representation then null;end;
 end loop;
 if exists(select 1 from ordinary_owned_private.assets where protocol_version=2 and id=any(refs)) or exists(select 1 from ordinary_owned_private.attempts where protocol_version=2 and id=any(refs)) then raise exception 'owned_media_protocol_mismatch';end if;
 if action='reserve' and exists(select 1 from ordinary_owned_private.controls g join ordinary_owned_private.controls o on o.bucket=g.bucket where g.scope='global' and o.owner_id=(p_input#>>'{actor,ownerId}')::uuid) then raise exception 'owned_media_protocol_mismatch';end if;
 return ordinary_owned_private.legacy_media_v1(p_input);
end$$;
revoke all on function public.ordinary_owned_media_v1(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_owned_media_v1(jsonb) to service_role;
revoke all on all functions in schema ordinary_owned_private from public,anon,authenticated,service_role;
revoke all on function public.ordinary_owned_media_v2(jsonb) from public,anon,authenticated;
grant execute on function public.ordinary_owned_media_v2(jsonb) to service_role;
commit;
