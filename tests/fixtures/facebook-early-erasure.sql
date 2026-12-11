-- Source-only early local erasure composition; NO production migration or policy.
create schema fb_erasure_private;
revoke all on schema fb_erasure_private from public,anon,authenticated,service_role;
create table fb_erasure_private.policies(version text primary key,enabled boolean not null default false,evidence_retention_seconds bigint not null check(evidence_retention_seconds>0),evidence_fields jsonb not null,approval_reference text not null,access_handling text not null,unknown_resolution text not null);
create function fb_erasure_private.fields() returns jsonb language sql immutable set search_path=pg_catalog as $$select '{"postFinalize":{"fb_erasure_private.erasures":["id","identity_hash","scope_hash","input_hash","kind","policy_version","created_at","evidence_until","key_id","fingerprint","owner_id","providers","connection_ids","connection_bindings","job_ids","asset_ids","operation_ids","owner_ids","lineage_ids","future_scope_captured","local_complete","connections_count","jobs_count","events_count"],"fb_erasure_private.subject_fences":["app_id","provider","subject_digest","cutoff","erasure_id"],"fb_erasure_private.requests":["input_hash","erasure_id"],"fb_erasure_private.late_operations":["erasure_id","operation_id"],"fb_erasure_private.accounting_obligations":["operation_id","key_id","fingerprint","owner_id","period_start","trial_reserved","platform","accepted_at","accounted_at","erasure_id"],"fb_erasure_private.erased_commands":["command_id","erasure_id"],"fb_erasure_private.erased_first_comments":["identity_hash","owner_id","key_id","fingerprint","erasure_id"],"fb_erasure_private.future_provider_jobs":["erasure_id","job_identity_hash","scope_hash","key_hash","direct_binding"],"fb_lifecycle_private.operations":["id","owner_id","epoch","state","expires_at"],"fb_lifecycle_private.operation_resources":["operation_id","connection_id","coordination_lineage","kind"],"fb_lifecycle_private.refresh_operations":["id","owner_id","key_id","key_fingerprint","connection_id","lane","epoch","connection_version","source_hash","expires_at","state","sealed_children"],"fb_lifecycle_private.refresh_children":["operation_id","child_id","state","kind","semantic_outcome","ordinal"],"fb_lifecycle_private.oauth_operations":["id","state_hash","code_digest","owner_id","key_id","fingerprint","epoch","app_id","lane","connection_id","is_regrant","source_version","browser_hash","nonce","created_at","expires_at","lineage_id","lineage_generation","affected_owner_ids","affected_owner_epochs","sealed","state"],"fb_lifecycle_private.oauth_children":["operation_id","child_id","ordinal","kind","request_digest","state"],"fb_lifecycle_private.connection_authority":["connection_id","owner_id","key_id","lineage_id","consent_id","semantic_revision","credential_revision","credential_lineage_revision","lane","phase"],"fb_lifecycle_private.grant_lineages":["id","app_id","subject_id","phase","credential_generation"],"first_comment_authority.publication_operations":["job_id","intent_id","operation_id","owner_id","key_id","epoch","state"],"first_comment_authority.attempts":["job_id","intent_id","owner_id","key_id","nonce","epoch","state","expires_at"],"media_operations_private.dispatches":["job_id","operation_id","key_id","owner_id","fingerprint","epoch","connection_id","lineage_id","asset_ids","claim","expires_at","state","revision","affected_epochs","quota_operation","quota_token"],"media_operations_private.reads":["claim","job_id","operation_id","revision","state","expires_at"],"media_operations_private.signing":["operation_id","shared_operation_id","asset_id","state","expires_at"],"media_operations_private.upload_signing":["asset_id","operation_id","state","issued_expiry"],"publish_quota_private.operations":["operation_id","key_id","key_fingerprint","owner_id","job_id","kind","command_key","platform","state","admission_token","dispatch_token","expires_at","period_start","trial_reserved","ever_dispatched","x_confirmed","created_at","dispatched_at","accepted_at","accounted_at"],"publish_quota_private.accounting_entries":["operation_id","key_id","period_start","trial_counted","platform","accounted_at"],"publish_quota_private.no_send_decisions":["operation_id","reason","disposition","admission_token","decided_at"],"publish_quota_private.commands":["command_id","key_id","key_fingerprint","owner_id","request_key","created_at"]},"pendingLocalPurge":{"fb_erasure_private.erasures":["legacy_ids"]}}'::jsonb$$;
create table fb_erasure_private.erasures(id uuid primary key,identity_hash text not null unique,scope_hash text not null,input_hash text not null,kind text not null,policy_version text not null,created_at timestamptz not null,evidence_until timestamptz not null,key_id text,fingerprint text,owner_id uuid,providers text[] not null,connection_ids uuid[] not null,connection_bindings jsonb not null,job_ids text[] not null,asset_ids uuid[] not null,operation_ids uuid[] not null,owner_ids uuid[] not null,lineage_ids uuid[] not null,legacy_ids text[] not null,future_scope_captured boolean not null default false,local_complete boolean not null default false,connections_count integer not null default 0,jobs_count integer not null default 0,events_count integer not null default 0);
create table fb_erasure_private.late_operations(erasure_id uuid not null references fb_erasure_private.erasures,operation_id uuid not null,primary key(erasure_id,operation_id));
create table fb_erasure_private.subject_fences(app_id text not null,provider text not null,subject_digest text not null,cutoff timestamptz not null,erasure_id uuid not null references fb_erasure_private.erasures,primary key(app_id,provider,subject_digest,erasure_id));
create table fb_erasure_private.delete_tickets(transaction_id bigint not null,backend_pid integer not null,resource text not null,id text not null,primary key(transaction_id,backend_pid,resource,id));
create table fb_erasure_private.accounting_obligations(operation_id text primary key,key_id text not null,fingerprint text not null,owner_id text,period_start timestamptz not null,trial_reserved boolean not null,platform text not null,accepted_at timestamptz,accounted_at timestamptz,erasure_id uuid not null references fb_erasure_private.erasures);
create table fb_erasure_private.erased_first_comments(identity_hash text primary key,owner_id uuid not null,key_id text not null,fingerprint text not null,erasure_id uuid not null references fb_erasure_private.erasures);
create table fb_erasure_private.erased_commands(command_id text primary key,erasure_id uuid not null references fb_erasure_private.erasures);
create table fb_erasure_private.future_provider_jobs(erasure_id uuid not null references fb_erasure_private.erasures,job_identity_hash text not null,scope_hash text not null,key_hash text not null,direct_binding boolean not null,primary key(erasure_id,job_identity_hash));
create function fb_erasure_private.hash(p text) returns text language sql immutable set search_path=pg_catalog as $$select encode(sha256(convert_to(p,'UTF8')),'hex')$$;
create function fb_erasure_private.policy(p text) returns boolean language sql stable security definer set search_path=pg_catalog as $$select exists(select 1 from fb_erasure_private.policies where version=p and enabled and evidence_fields=fb_erasure_private.fields() and length(approval_reference)>0 and access_handling='approved-access-review' and unknown_resolution='approved-manual-resolution') and exists(select 1 from fb_lifecycle_private.config where singleton and strict_guards)$$;
create function public.fb_erase_readiness(p_policy_version text) returns jsonb language sql stable security definer set search_path=pg_catalog as $$select jsonb_build_object('protocolVersion',1,'ready',fb_erasure_private.policy(p_policy_version),'policyVersion',case when fb_erasure_private.policy(p_policy_version) then p_policy_version end)$$;
create function fb_erasure_private.valid(p jsonb) returns boolean language sql immutable set search_path=pg_catalog as $$select jsonb_typeof(p)='object' and octet_length(p::text)<8192 and jsonb_typeof(p->'policyVersion')='string' and length(p->>'policyVersion') between 1 and 128 and case p->>'kind' when 'disconnect' then (select count(*)=4 from jsonb_object_keys(p)) and p->>'connectionId'~'^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' and p->>'keyFingerprint'~'^[a-f0-9]{64}$' when 'provider_deletion' then (select count(*)=7 from jsonb_object_keys(p)) and p->>'appId'~'^[0-9]{1,40}$' and p->>'providerUserId'~'^[0-9]{1,128}$' and p->>'requestDigest'~'^[a-f0-9]{64}$' and jsonb_typeof(p->'includePlatformAccountIds')='boolean' and jsonb_typeof(p->'providers')='array' and jsonb_array_length(p->'providers') between 1 and 4 and p->'providers'=fb_lifecycle_private.canonical_strings(p->'providers') and not exists(select 1 from jsonb_array_elements_text(p->'providers') x where x not in('meta','facebook','facebook_comments','facebook_messages')) else false end$$;
create function fb_erasure_private.input_hash(p jsonb) returns text language sql immutable set search_path=pg_catalog as $$select fb_erasure_private.hash((p-'policyVersion')::text)$$;
create function fb_erasure_private.platform_ids(p jsonb) returns text[] language sql immutable set search_path=pg_catalog as $$
 select coalesce(array_agg(distinct v order by v),'{}') from(
 select btrim(value#>>'{}') v from jsonb_each(p) where key=any(array['accountId','account_id','pageId','page_id','defaultPageId','default_page_id','igAccountId','ig_account_id','instagramBusinessAccountId','instagram_business_account_id','businessId','business_id']) and jsonb_typeof(value)='string'
 union all select btrim(x->>'id') from jsonb_array_elements(case when jsonb_typeof(p->'pages')='array' then p->'pages' else '[]' end) x where jsonb_typeof(x->'id')='string'
 union all select btrim(y->>'id') from jsonb_array_elements(case when jsonb_typeof(p->'pages')='array' then p->'pages' else '[]' end) x cross join lateral jsonb_each(case when jsonb_typeof(x)='object' then x else '{}' end) n(key,y) where key in('instagramBusinessAccount','instagram_business_account') and jsonb_typeof(y->'id')='string'
 ) a where length(v)>0$$;
-- Capture only authoritative current rows. Full source snapshot is transient, not persisted.
create function fb_erasure_private.capture(p jsonb) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'provider',c.provider,'keyId',k.id,'ownerId',k.user_id,'fingerprint',c.api_key_id,'source',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),'authority',to_jsonb(a),'lineage',l.id,'appId',l.app_id,'subjectId',l.subject_id,'legacyIds',case when p->>'kind'='disconnect' or p->'includePlatformAccountIds'='true' then to_jsonb(fb_erasure_private.platform_ids(c.credentials)) else '[]' end) order by c.id),'[]')
 from public.connections c left join public.api_keys k on k.key_fingerprint=c.api_key_id left join fb_lifecycle_private.connection_authority a on a.connection_id=c.id left join fb_lifecycle_private.grant_lineages l on l.id=a.lineage_id
 where case when p->>'kind'='disconnect' then c.id::text=p->>'connectionId' and c.api_key_id=p->>'keyFingerprint' else c.provider in(select jsonb_array_elements_text(p->'providers')) and c.credentials->>'userId'=p->>'providerUserId' end
$$;
create function fb_erasure_private.result(p uuid) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('protocolVersion',1,'handled',true,'operationId',e.id,'state',case when e.evidence_until>clock_timestamp() and e.local_complete and not exists(select 1 from fb_lifecycle_private.operations o where (o.id=any(e.operation_ids) or o.id in(select operation_id from fb_erasure_private.late_operations where erasure_id=e.id)) and o.state<>'settled') then 'completed' else 'pending' end,'policyStatus',case when e.evidence_until<=clock_timestamp() then 'requires_resolution' else 'within_window' end,'localErasureComplete',e.local_complete,'externalOutcomeUnknown',exists(select 1 from fb_lifecycle_private.operations o where (o.id=any(e.operation_ids) or o.id in(select operation_id from fb_erasure_private.late_operations where erasure_id=e.id)) and o.state<>'settled'),'counts',jsonb_build_object('connections',e.connections_count,'jobs',e.jobs_count,'engagementEvents',e.events_count)) from fb_erasure_private.erasures e where id=p
$$;
create table fb_erasure_private.requests(input_hash text primary key,erasure_id uuid not null references fb_erasure_private.erasures);
create function fb_erasure_private.expanded(p jsonb,s jsonb) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 with cs as(select (x->>'id')::uuid id from jsonb_array_elements(s) x),native as(select distinct jsonb_array_elements_text(x->'legacyIds') id from jsonb_array_elements(s) x),
 js as(select j.id from public.publish_jobs j where j.account_id in(select id::text from cs) or j.original_request->>'connectionId' in(select id::text from cs) or (p->>'kind'='provider_deletion' and j.account_id in(select id from native) and j.platform in('facebook','instagram') and j.original_request->>'connectionId' is null)),
 assets as(select asset_id id from public.media_asset_job_refs where job_id in(select id from js)),
 ops as(select operation_id id from fb_lifecycle_private.operation_resources where connection_id in(select id from cs)
 union select id from fb_lifecycle_private.refresh_operations where connection_id in(select id from cs)
 union select id from fb_lifecycle_private.oauth_operations where connection_id in(select id from cs)
 union select operation_id from first_comment_authority.publication_operations where job_id in(select job_id from first_comment_authority.intents where publishing_connection in(select id from cs) or connection_id in(select id from cs))
 union select nonce from first_comment_authority.attempts where job_id in(select job_id from first_comment_authority.intents where publishing_connection in(select id from cs) or connection_id in(select id from cs))
 union select operation_id from media_operations_private.dispatches where connection_id in(select id from cs) or job_id in(select id from js)
 union select operation_id from media_operations_private.reads where job_id in(select id from js)
 union select shared_operation_id from media_operations_private.signing where asset_id in(select id from assets)
 union select operation_id from media_operations_private.upload_signing where asset_id in(select id from assets)),
 ls as(select lineage_id id from fb_lifecycle_private.connection_authority where connection_id in(select id from cs)
 union select coordination_lineage from fb_lifecycle_private.operation_resources where operation_id in(select id from ops)
 union select (semantic_authority->>'lineageId')::uuid from fb_lifecycle_private.refresh_operations where id in(select id from ops) and semantic_authority is not null),
 owners as(select (x->>'ownerId')::uuid id from jsonb_array_elements(s) x union select owner_id from fb_lifecycle_private.operations where id in(select id from ops) union select owner_id from fb_lifecycle_private.connection_authority where lineage_id in(select id from ls) union select unnest(affected_owner_ids) from fb_lifecycle_private.oauth_operations where id in(select id from ops))
 select jsonb_build_object('jobs',coalesce((select jsonb_agg(id order by id) from js),'[]'),'assets',coalesce((select jsonb_agg(distinct id order by id) from assets),'[]'),'operations',coalesce((select jsonb_agg(id order by id) from ops),'[]'),'lineages',coalesce((select jsonb_agg(id order by id) from ls where id is not null),'[]'),'owners',coalesce((select jsonb_agg(id order by id) from owners where id is not null),'[]'),'membership',coalesce((select jsonb_agg(to_jsonb(a) order by connection_id) from fb_lifecycle_private.connection_authority a where lineage_id in(select id from ls)),'[]'))
$$;

create function fb_erasure_private.job_key_hash(j public.publish_jobs) returns text language sql stable security definer set search_path=pg_catalog as $$select fb_erasure_private.hash(jsonb_build_array(j.api_key_id,k.key_fingerprint,k.user_id)::text) from (select 1) seed left join public.api_keys k on k.id=j.api_key_id$$;
create function fb_erasure_private.future_jobs(s jsonb) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 with cs as(select x->>'id' id from jsonb_array_elements(s) x),native as(select distinct jsonb_array_elements_text(x->'legacyIds') id from jsonb_array_elements(s) x)
 select coalesce(jsonb_agg(jsonb_build_object('id',j.id,'identity',fb_erasure_private.hash(j.id),'scope',publish_quota_private.request_digest(j),'key',fb_erasure_private.job_key_hash(j),'direct',j.account_id in(select id from cs) or j.original_request->>'connectionId' in(select id from cs)) order by j.id),'[]') from public.publish_jobs j where j.account_id in(select id from cs) or j.original_request->>'connectionId' in(select id from cs) or (j.account_id in(select id from native) and j.platform in('facebook','instagram') and j.original_request->>'connectionId' is null)
$$;
create function fb_erasure_private.history(p jsonb) returns uuid[] language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(array_agg(distinct e.id order by e.id),'{}') from fb_erasure_private.subject_fences f join fb_erasure_private.erasures e on e.id=f.erasure_id where p->>'kind'='provider_deletion' and f.app_id=p->>'appId' and f.provider in(select jsonb_array_elements_text(p->'providers')) and f.subject_digest=fb_erasure_private.hash(f.app_id||':'||f.provider||':'||(p->>'providerUserId')) and e.providers <@ array(select jsonb_array_elements_text(p->'providers'))
$$;
create function fb_erasure_private.historical_jobs(p jsonb,hs uuid[]) returns text[] language plpgsql stable security definer set search_path=pg_catalog as $$begin
 if exists(select 1 from fb_erasure_private.erasures where id=any(hs) and not future_scope_captured and (kind='disconnect' or p->'includePlatformAccountIds'='true')) then raise exception 'facebook_erasure_historical_scope_unavailable';end if;
 if exists(select 1 from fb_erasure_private.future_provider_jobs b join public.publish_jobs j on fb_erasure_private.hash(j.id)=b.job_identity_hash where b.erasure_id=any(hs) and (b.direct_binding or p->'includePlatformAccountIds'='true') and (b.scope_hash is distinct from publish_quota_private.request_digest(j) or b.key_hash is distinct from fb_erasure_private.job_key_hash(j))) then raise exception 'facebook_erasure_historical_scope_changed';end if;
 return array(select distinct id from(
 select j.id from fb_erasure_private.future_provider_jobs b join public.publish_jobs j on fb_erasure_private.hash(j.id)=b.job_identity_hash where b.erasure_id=any(hs) and (b.direct_binding or p->'includePlatformAccountIds'='true')
 ) q order by id);
end$$;
create function fb_erasure_private.job_resources(ids text[]) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 with assets as(select distinct asset_id id from public.media_asset_job_refs where job_id=any(ids)),ops as(
 select operation_id id from first_comment_authority.publication_operations where job_id=any(ids)
 union select nonce from first_comment_authority.attempts where job_id=any(ids)
 union select operation_id from media_operations_private.dispatches where job_id=any(ids)
 union select operation_id from media_operations_private.reads where job_id=any(ids)
 union select shared_operation_id from media_operations_private.signing where asset_id in(select id from assets)
 union select operation_id from media_operations_private.upload_signing where asset_id in(select id from assets)),ls as(
 select coordination_lineage id from fb_lifecycle_private.operation_resources where operation_id in(select id from ops)
 union select lineage_id from media_operations_private.dispatches where job_id=any(ids)),owners as(
 select owner_id id from fb_lifecycle_private.operations where id in(select id from ops)
 union select owner_id from fb_lifecycle_private.connection_authority where lineage_id in(select id from ls))
 select jsonb_build_object('assets',coalesce((select jsonb_agg(id order by id) from assets),'[]'),'operations',coalesce((select jsonb_agg(id order by id) from ops),'[]'),'lineages',coalesce((select jsonb_agg(id order by id) from ls),'[]'),'owners',coalesce((select jsonb_agg(id order by id) from owners),'[]'))
$$;
create function fb_erasure_private.lock_scope(e fb_erasure_private.erasures) returns void language plpgsql security definer set search_path=pg_catalog as $$begin
 perform 1 from fb_lifecycle_private.owners where owner_id=any(e.owner_ids) order by owner_id for update;
 perform 1 from fb_lifecycle_private.grant_lineages where id=any(e.lineage_ids) order by id for update;
 perform 1 from public.api_keys where id=e.key_id or id in(select z->>'keyId' from jsonb_array_elements(e.connection_bindings) z) or id in(select api_key_id from public.publish_jobs where id=any(e.job_ids)) order by id for update;
 perform 1 from public.connections where id=any(e.connection_ids) order by id for update;
 perform 1 from public.publish_jobs where id=any(e.job_ids) order by id for update;
 perform 1 from fb_lifecycle_private.operations where id=any(e.operation_ids) order by id for update;
end$$;
create function public.fb_erase_begin(p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare s jsonb;x jsonb;e fb_erasure_private.erasures;h text;v uuid;pr text;c public.connections;k public.api_keys;deadline timestamptz;hs uuid[];hj text[];fs jsonb;jrx jsonb;old_e fb_erasure_private.erasures;lock_e fb_erasure_private.erasures;nc integer:=0;begin
 if fb_erasure_private.valid(p_input) is not true or not fb_erasure_private.policy(p_input->>'policyVersion') then raise exception 'facebook_erasure_policy_unavailable';end if;
 h:=fb_erasure_private.input_hash(p_input);
 perform pg_advisory_xact_lock(hashtextextended('fb-erase:'||(case when p_input->>'kind'='disconnect' then (p_input->>'connectionId') else (p_input->>'appId')||':'||(p_input->>'providerUserId') end),0));
 select erasure_id into v from fb_erasure_private.requests where input_hash=h;
 if v is not null then e:=fb_erasure_private.authorize(v,p_input);perform fb_erasure_private.lock_scope(e);e:=fb_erasure_private.authorize(v,p_input);return fb_erasure_private.result(v);end if;
 if p_input->>'kind'='provider_deletion' then
 select f.erasure_id into v from fb_erasure_private.subject_fences f join fb_erasure_private.erasures old on old.id=f.erasure_id where f.app_id=p_input->>'appId' and f.provider in(select jsonb_array_elements_text(p_input->'providers')) and f.subject_digest=fb_erasure_private.hash(f.app_id||':'||f.provider||':'||(p_input->>'providerUserId')) and (not old.local_complete or old.evidence_until<=clock_timestamp()) order by (old.scope_hash=fb_erasure_private.hash((p_input-'policyVersion'-'requestDigest')::text)) desc,old.created_at limit 1;
 if v is null then select f.erasure_id into v from fb_erasure_private.subject_fences f join fb_erasure_private.erasures old on old.id=f.erasure_id where f.app_id=p_input->>'appId' and f.provider in(select jsonb_array_elements_text(p_input->'providers')) and f.subject_digest=fb_erasure_private.hash(f.app_id||':'||f.provider||':'||(p_input->>'providerUserId')) and exists(select 1 from fb_lifecycle_private.operations o where (o.id=any(old.operation_ids) or o.id in(select operation_id from fb_erasure_private.late_operations where erasure_id=old.id)) and o.state<>'settled') order by (old.scope_hash=fb_erasure_private.hash((p_input-'policyVersion'-'requestDigest')::text)) desc,old.created_at limit 1;end if;
 if v is not null and exists(select 1 from fb_erasure_private.erasures where id=v and scope_hash=fb_erasure_private.hash((p_input-'policyVersion'-'requestDigest')::text)) then insert into fb_erasure_private.requests values(h,v);e:=fb_erasure_private.authorize(v,p_input);perform fb_erasure_private.lock_scope(e);e:=fb_erasure_private.authorize(v,p_input);return fb_erasure_private.result(v);end if;
 end if;
 s:=fb_erasure_private.capture(p_input);
 if p_input->>'kind'='disconnect' then
 select * into k from public.api_keys where key_fingerprint=p_input->>'keyFingerprint';
 if k.id is null or k.user_id is null or k.revoked_at is not null or (select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 then raise exception 'facebook_erasure_scope_unavailable';end if;
 if jsonb_array_length(s)=0 then raise exception 'facebook_erasure_scope_unavailable';end if;
 if s#>>'{0,provider}' not in('meta','facebook','facebook_comments','facebook_messages') then return jsonb_build_object('protocolVersion',1,'handled',false);end if;
 end if;
 if exists(select 1 from jsonb_array_elements(s) z where z->>'ownerId' is null or z->>'keyId' is null or (z->>'appId' is not null and p_input->>'kind'='provider_deletion' and z->>'appId' is distinct from p_input->>'appId')) or (select count(distinct z->>'id') from jsonb_array_elements(s) z)<>jsonb_array_length(s) then raise exception 'facebook_erasure_scope_unavailable';end if;
 if p_input->>'kind'='disconnect' and s#>>'{0,appId}' is not null and s#>>'{0,subjectId}' is not null then perform pg_advisory_xact_lock(hashtextextended('fb-erase:'||(s#>>'{0,appId}')||':'||(s#>>'{0,subjectId}'),0));end if;
 if p_input->>'kind'='provider_deletion' and exists(select 1 from fb_erasure_private.subject_fences f join fb_erasure_private.erasures old on old.id=f.erasure_id where f.app_id=p_input->>'appId' and f.provider in(select jsonb_array_elements_text(p_input->'providers')) and f.subject_digest=fb_erasure_private.hash(f.app_id||':'||f.provider||':'||(p_input->>'providerUserId')) and not(old.providers <@ array(select jsonb_array_elements_text(p_input->'providers')))) then raise exception 'facebook_erasure_pending_scope_conflict';end if;
 hs:=fb_erasure_private.history(p_input);if exists(select 1 from fb_erasure_private.erasures where id=any(hs) and evidence_until<=clock_timestamp()) then raise exception 'facebook_erasure_policy_resolution_required';end if;hj:=fb_erasure_private.historical_jobs(p_input,hs);fs:=case when p_input->>'kind'='disconnect' or p_input->'includePlatformAccountIds'='true' then fb_erasure_private.future_jobs(s) else (select coalesce(jsonb_agg(z order by z->>'id'),'[]') from jsonb_array_elements(fb_erasure_private.future_jobs(s)) z where z->'direct'='true') end;
 x:=fb_erasure_private.expanded(p_input,s);
 e.id:=gen_random_uuid();e.connection_ids:=array(select (z->>'id')::uuid from jsonb_array_elements(s) z);e.connection_bindings:=(select coalesce(jsonb_agg(jsonb_build_object('id',z->'id','keyId',z->'keyId','ownerId',z->'ownerId','fingerprint',z->'fingerprint')),'[]') from jsonb_array_elements(s) z);e.job_ids:=array(select jsonb_array_elements_text(x->'jobs'));e.asset_ids:=array(select jsonb_array_elements_text(x->'assets')::uuid);e.operation_ids:=array(select jsonb_array_elements_text(x->'operations')::uuid);e.owner_ids:=array(select jsonb_array_elements_text(x->'owners')::uuid);e.lineage_ids:=array(select jsonb_array_elements_text(x->'lineages')::uuid);e.key_id:=k.id;
 for old_e in select * from fb_erasure_private.erasures where id=any(hs) order by id loop
 e.connection_ids:=array(select distinct z from unnest(e.connection_ids||old_e.connection_ids) z order by z);
 e.connection_bindings:=(select jsonb_agg(z order by z->>'id') from(select distinct z from jsonb_array_elements(e.connection_bindings||old_e.connection_bindings) z) q);
 e.asset_ids:=array(select distinct z from unnest(e.asset_ids||old_e.asset_ids) z order by z);
 e.operation_ids:=array(select distinct z from unnest(e.operation_ids||old_e.operation_ids||array(select operation_id from fb_erasure_private.late_operations where erasure_id=old_e.id)) z order by z);
 e.owner_ids:=array(select distinct z from unnest(e.owner_ids||old_e.owner_ids) z order by z);
 e.lineage_ids:=array(select distinct z from unnest(e.lineage_ids||old_e.lineage_ids) z order by z);
 end loop;
 e.job_ids:=array(select distinct z from unnest(e.job_ids||hj) z order by z);
 jrx:=fb_erasure_private.job_resources(e.job_ids);
 e.asset_ids:=array(select distinct z from unnest(e.asset_ids||array(select jsonb_array_elements_text(jrx->'assets')::uuid)) z order by z);
 e.operation_ids:=array(select distinct z from unnest(e.operation_ids||array(select jsonb_array_elements_text(jrx->'operations')::uuid)) z order by z);
 e.lineage_ids:=array(select distinct z from unnest(e.lineage_ids||array(select jsonb_array_elements_text(jrx->'lineages')::uuid)) z order by z);
 e.owner_ids:=array(select distinct z from unnest(e.owner_ids||array(select jsonb_array_elements_text(jrx->'owners')::uuid)) z order by z);
 lock_e:=e;lock_e.job_ids:=array(select distinct z from unnest(e.job_ids||array(select z->>'id' from jsonb_array_elements(fs) z)) z order by z);
 e.owner_ids:=array(select distinct z from unnest(e.owner_ids||array(select ak.user_id from public.api_keys ak join public.publish_jobs j on j.api_key_id=ak.id where j.id=any(lock_e.job_ids) and ak.user_id is not null)) z order by z);lock_e.owner_ids:=e.owner_ids;
 -- Extra future rows participate only in ordered immutable capture, not cancellation/purge.
 perform fb_erasure_private.lock_scope(lock_e);
 if jrx is distinct from fb_erasure_private.job_resources(e.job_ids) or hs is distinct from fb_erasure_private.history(p_input) or hj is distinct from fb_erasure_private.historical_jobs(p_input,hs) or fs is distinct from (case when p_input->>'kind'='disconnect' or p_input->'includePlatformAccountIds'='true' then fb_erasure_private.future_jobs(s) else (select coalesce(jsonb_agg(z order by z->>'id'),'[]') from jsonb_array_elements(fb_erasure_private.future_jobs(s)) z where z->'direct'='true') end) then raise exception 'facebook_erasure_scope_changed';end if;
 if exists(select 1 from jsonb_array_elements(e.connection_bindings) b left join public.api_keys ak on ak.id=b->>'keyId' where ak.key_fingerprint is distinct from b->>'fingerprint' or ak.user_id::text is distinct from b->>'ownerId') then raise exception 'facebook_erasure_scope_changed';end if;
 if s is distinct from fb_erasure_private.capture(p_input) or x is distinct from fb_erasure_private.expanded(p_input,s) then raise exception 'facebook_erasure_scope_changed';end if;
 if p_input->>'kind'='disconnect' and exists(select 1 from unnest(e.owner_ids) o left join auth.users u on u.id=o where u.id is null) then raise exception 'facebook_erasure_scope_unavailable';end if;
 deadline:=clock_timestamp()+(select evidence_retention_seconds from fb_erasure_private.policies where version=p_input->>'policyVersion')*interval '1 second';if not isfinite(deadline) then raise exception 'facebook_erasure_policy_unavailable';end if;
 e.providers:=case when p_input->>'kind'='disconnect' then array[s#>>'{0,provider}'] else array(select jsonb_array_elements_text(p_input->'providers')) end;e.legacy_ids:=array(select distinct jsonb_array_elements_text(z->'legacyIds') from jsonb_array_elements(s) z);
 insert into fb_erasure_private.erasures(id,identity_hash,scope_hash,input_hash,kind,policy_version,created_at,evidence_until,key_id,fingerprint,owner_id,providers,connection_ids,connection_bindings,job_ids,asset_ids,operation_ids,owner_ids,lineage_ids,legacy_ids) values(e.id,h,fb_erasure_private.hash((p_input-'policyVersion'-'requestDigest')::text),h,p_input->>'kind',p_input->>'policyVersion',clock_timestamp(),deadline,k.id,k.key_fingerprint,k.user_id,e.providers,e.connection_ids,e.connection_bindings,e.job_ids,e.asset_ids,e.operation_ids,e.owner_ids,e.lineage_ids,e.legacy_ids);
 insert into fb_erasure_private.future_provider_jobs select e.id,z->>'identity',z->>'scope',z->>'key',coalesce((z->>'direct')::boolean,false) from jsonb_array_elements(fs) z;
 insert into fb_erasure_private.future_provider_jobs select e.id,fb_erasure_private.hash(j.id),publish_quota_private.request_digest(j),fb_erasure_private.job_key_hash(j),coalesce(j.account_id=any(e.connection_ids::text[]) or j.original_request->>'connectionId'=any(e.connection_ids::text[]),false) from public.publish_jobs j where j.id=any(e.job_ids) on conflict do nothing;
 if p_input->>'kind'='disconnect' or p_input->'includePlatformAccountIds'='true' then update fb_erasure_private.erasures set future_scope_captured=true where id=e.id;end if;
 insert into fb_erasure_private.requests values(h,e.id);
 if p_input->>'kind'='provider_deletion' then for pr in select jsonb_array_elements_text(p_input->'providers') loop insert into fb_erasure_private.subject_fences values(p_input->>'appId',pr,fb_erasure_private.hash((p_input->>'appId')||':'||pr||':'||(p_input->>'providerUserId')),clock_timestamp(),e.id) on conflict(app_id,provider,subject_digest,erasure_id) do nothing;end loop;end if;
 if p_input->>'kind'='disconnect' and s#>>'{0,appId}' is not null and s#>>'{0,subjectId}' is not null then insert into fb_erasure_private.subject_fences values(s#>>'{0,appId}',s#>>'{0,provider}',fb_erasure_private.hash((s#>>'{0,appId}')||':'||(s#>>'{0,provider}')||':'||(s#>>'{0,subjectId}')),clock_timestamp(),e.id);end if;
 for c in select * from public.connections where id=any(e.connection_ids) order by id loop
 if c.status<>'revoked' then if c.provider<>'facebook' then perform fb_lifecycle_private.ticket('connections',c.id::text,'credentials_cas',to_jsonb(c),to_jsonb(c)||jsonb_build_object('status','revoked'));end if;update public.connections set status='revoked' where id=c.id;end if;end loop;
 update publish_quota_private.operations set state='released' where job_id=any(e.job_ids) and state='reserved' and not ever_dispatched;
 update fb_lifecycle_private.connection_authority set phase='draining' where connection_id=any(e.connection_ids) and phase<>'erased';
 -- Existing dispatch is never converted to known cancellation or quiescence.
 update fb_lifecycle_private.operations set state='settled' where id=any(e.operation_ids) and state='acquired';
 update fb_lifecycle_private.refresh_operations set state=case when exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=refresh_operations.id) then 'unknown' else 'blocked' end where connection_id=any(e.connection_ids) and state='open';
 update fb_lifecycle_private.oauth_operations set state=case when exists(select 1 from fb_lifecycle_private.oauth_children where operation_id=oauth_operations.id) then 'unknown' else 'blocked' end where connection_id=any(e.connection_ids) and state='open';
 update first_comment_authority.requests set canceled_at=coalesce(canceled_at,clock_timestamp()) where job_id in(select job_id from first_comment_authority.intents where connection_id=any(e.connection_ids) or publishing_connection=any(e.connection_ids)) and not exists(select 1 from first_comment_authority.publication_operations po where po.job_id=first_comment_authority.requests.job_id)
 and not exists(select 1 from media_operations_private.dispatches md where md.job_id=first_comment_authority.requests.job_id)
 and not exists(select 1 from publish_quota_private.operations qo where qo.job_id=first_comment_authority.requests.job_id and qo.ever_dispatched)
 and exists(select 1 from public.publish_jobs pj where pj.id=first_comment_authority.requests.job_id and pj.status in('queued','scheduled') and pj.provider_post_id is null);
 return fb_erasure_private.result(e.id);
end$$;
create function fb_erasure_private.authorize(p uuid,i jsonb) returns fb_erasure_private.erasures language plpgsql security definer set search_path=pg_catalog as $$declare e fb_erasure_private.erasures;k public.api_keys;begin
 if fb_erasure_private.valid(i) is not true or not fb_erasure_private.policy(i->>'policyVersion') then raise exception 'facebook_erasure_policy_unavailable';end if;
 select * into e from fb_erasure_private.erasures where id=p and exists(select 1 from fb_erasure_private.requests where erasure_id=p and input_hash=fb_erasure_private.input_hash(i));
 if e.id is null or e.policy_version is distinct from i->>'policyVersion' then raise exception 'facebook_erasure_scope_unavailable';end if;
 if e.kind='disconnect' then select * into k from public.api_keys where id=e.key_id;if k.id is null or k.key_fingerprint is distinct from e.fingerprint or k.user_id is distinct from e.owner_id or k.revoked_at is not null then raise exception 'facebook_erasure_scope_unavailable';end if;end if;return e;
end$$;
create function public.fb_erase_status(p_operation_id uuid,p_input jsonb) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$declare e fb_erasure_private.erasures;begin e:=fb_erasure_private.authorize(p_operation_id,p_input);return fb_erasure_private.result(e.id);end$$;
create function fb_erasure_private.delete_allowed(p_resource text,p_id text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$begin delete from fb_erasure_private.delete_tickets where transaction_id=txid_current() and backend_pid=pg_backend_pid() and resource=p_resource and id=p_id;return found;end$$;
-- Preserve original immutable guards; only exact private transaction tickets add a path.
create or replace function first_comment_authority.immutable_record() returns trigger language plpgsql security definer set search_path=pg_catalog as $$begin
 if tg_op='DELETE' and tg_table_schema='first_comment_authority' and tg_table_name in('intents','publication_origins') then
 if fb_erasure_private.delete_allowed('fc_'||tg_table_name,old.job_id) then return old;end if;end if;
 raise exception 'immutable_first_comment_record';
end$$;
create or replace function publish_quota_private.immutable_job_binding() returns trigger language plpgsql security definer set search_path=pg_catalog as $$begin
 if TG_OP='DELETE' and fb_erasure_private.delete_allowed('job',old.id) then return old;end if;
 if exists(select 1 from publish_quota_private.operations where job_id=old.id) or exists(select 1 from publish_quota_private.command_targets where job_id=old.id) then
  if TG_OP='DELETE' then raise exception 'publish_quota_immutable_job';end if;
  if publish_quota_private.request_digest(new) is distinct from publish_quota_private.request_digest(old) then raise exception 'publish_quota_immutable_job';end if;
 end if;if TG_OP='DELETE' then return old;end if;return new;
end$$;
create or replace function public.guard_media_dispatch_reference() returns trigger language plpgsql security definer set search_path=pg_catalog as $$begin
 if tg_op='DELETE' and fb_erasure_private.delete_allowed('asset_ref',old.job_id||':'||old.asset_id::text) then return old;end if;
 if tg_op='UPDATE' then raise exception 'media_reference_identity_immutable';end if;
 if tg_op='INSERT' then
 if exists(select 1 from media_operations_private.dispatches where job_id=new.job_id) or exists(select 1 from public.media_dispatch_claims where job_id=new.job_id) then raise exception 'media_dispatch_assets_frozen';end if;return new;
 end if;
 if exists(select 1 from public.media_dispatch_claims where job_id=old.job_id and state in('admitted','sending','uncertain')) or exists(select 1 from media_operations_private.dispatches where job_id=old.job_id and state not in('published','aborted')) then raise exception 'media_dispatch_outcome_pending';end if;return old;
end$$;
create function public.fb_erase_finalize(p_operation_id uuid,p_input jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare e fb_erasure_private.erasures;c public.connections;n integer;nc integer:=0;begin
 e:=fb_erasure_private.authorize(p_operation_id,p_input);perform fb_erasure_private.lock_scope(e);e:=fb_erasure_private.authorize(p_operation_id,p_input);select * into e from fb_erasure_private.erasures where id=e.id for update;
 if e.local_complete or e.evidence_until<=clock_timestamp() then return fb_erasure_private.result(e.id);end if;
 if exists(select 1 from fb_erasure_private.future_provider_jobs b join public.publish_jobs j on fb_erasure_private.hash(j.id)=b.job_identity_hash where b.erasure_id=e.id and j.id=any(e.job_ids) and (b.scope_hash is distinct from publish_quota_private.request_digest(j) or b.key_hash is distinct from fb_erasure_private.job_key_hash(j))) then raise exception 'facebook_erasure_historical_scope_changed';end if;
 if exists(select 1 from jsonb_array_elements(e.connection_bindings) b join public.connections conn on conn.id::text=b->>'id' left join public.api_keys k on k.id=b->>'keyId' where conn.api_key_id is distinct from b->>'fingerprint' or k.key_fingerprint is distinct from b->>'fingerprint' or k.user_id::text is distinct from b->>'ownerId') then raise exception 'facebook_erasure_scope_changed';end if;
 -- Exact captured connection set cannot be replaced by a later inventory scan.
 if exists(select 1 from public.connections conn where conn.id=any(e.connection_ids) and conn.status is distinct from 'revoked') then raise exception 'facebook_erasure_scope_changed';end if;
 delete from public.engagement_events where connection_id=any(e.connection_ids) or (connection_id is null and provider=any(e.providers) and page_id=any(e.legacy_ids));get diagnostics n=row_count;update fb_erasure_private.erasures set events_count=n where id=e.id;
 if e.kind='provider_deletion' then
 -- Only previously accepted evidence can survive as a minimal accounting obligation.
 insert into fb_erasure_private.accounting_obligations select operation_id,key_id,key_fingerprint,owner_id,period_start,trial_reserved,platform,accepted_at,accounted_at,e.id from publish_quota_private.operations where job_id=any(e.job_ids) and state in('accepted','accounted') and receipt_digest is not null and provider_receipt is not null on conflict do nothing;
 update publish_quota_private.operations set provider_receipt=null,receipt_digest=null,request_digest=repeat('0',64),state=case when not ever_dispatched then 'released' else state end where job_id=any(e.job_ids);
 insert into fb_erasure_private.erased_commands
 select distinct t.command_id,e.id from publish_quota_private.command_targets t where t.job_id=any(e.job_ids) and not exists(select 1 from publish_quota_private.command_targets survivor where survivor.command_id=t.command_id and not(survivor.job_id=any(e.job_ids))) on conflict do nothing;
 delete from publish_quota_private.command_targets where job_id=any(e.job_ids);
 update publish_quota_private.commands cmd set request_key=chr(1)||cmd.command_id,command_digest=repeat('0',64),targets_digest=repeat('0',64) where cmd.command_id in(select command_id from fb_erasure_private.erased_commands where erasure_id=e.id);
 update publish_quota_private.operations set command_key=chr(1)||operation_id where job_id=any(e.job_ids) and kind='replay';
 -- Remove authored replicas in the exact deleted-job scope, not an owner-wide purge.
 insert into fb_erasure_private.erased_first_comments select fb_erasure_private.hash(jsonb_build_array(owner_id,key_id,request_key)::text),owner_id,key_id,fingerprint,e.id from first_comment_authority.requests where job_id=any(e.job_ids) on conflict do nothing;
 delete from first_comment_authority.requests where job_id=any(e.job_ids);
 insert into fb_erasure_private.delete_tickets select txid_current(),pg_backend_pid(),'fc_intents',job_id from first_comment_authority.intents where job_id=any(e.job_ids);
 delete from first_comment_authority.intents where job_id=any(e.job_ids);
 insert into fb_erasure_private.delete_tickets select txid_current(),pg_backend_pid(),'fc_publication_origins',job_id from first_comment_authority.publication_origins where job_id=any(e.job_ids);
 delete from first_comment_authority.publication_origins where job_id=any(e.job_ids);
 update first_comment_authority.publication_operations set state=case when state='settled' then state else 'unknown' end,receipt_hash=null,grant_hash='',request_hash='' where job_id=any(e.job_ids);
 update first_comment_authority.attempts set state=case when state in('confirmed','settled') then state else 'unknown' end,receipt_hash=null,snapshot_hash='',dispatch_snapshot_hash=null where job_id=any(e.job_ids);
 update media_operations_private.dispatches set receipt_id=null,page_id='',semantic='{}',authority_hash='',request_hash='',state=case when state in('published','aborted') then state else 'unknown' end,revision=revision+1 where job_id=any(e.job_ids);
 insert into fb_erasure_private.delete_tickets select txid_current(),pg_backend_pid(),'asset_ref',job_id||':'||asset_id::text from public.media_asset_job_refs where job_id=any(e.job_ids);
 delete from public.media_asset_job_refs where job_id=any(e.job_ids);
 delete from public.media_dispatch_claims where job_id=any(e.job_ids);
 insert into fb_erasure_private.delete_tickets select txid_current(),pg_backend_pid(),'job',id from public.publish_jobs where id=any(e.job_ids);
 delete from public.publish_jobs where id=any(e.job_ids);get diagnostics n=row_count;update fb_erasure_private.erasures set jobs_count=n where id=e.id;
 end if;
 -- Credential-derived snapshots are not retained as an undocumented archive.
 update fb_lifecycle_private.refresh_children set evidence=null,binding_hash=null where operation_id in(select id from fb_lifecycle_private.refresh_operations where connection_id=any(e.connection_ids));
 update fb_lifecycle_private.refresh_operations set semantic_authority=null,key_hash='',source_hash=fb_erasure_private.hash('erased:'||id::text) where connection_id=any(e.connection_ids);
 update fb_lifecycle_private.oauth_children set evidence=null,request_digest=fb_erasure_private.hash('erased:'||child_id::text) where operation_id in(select id from fb_lifecycle_private.oauth_operations where connection_id=any(e.connection_ids));
 update fb_lifecycle_private.oauth_operations set source_hash=null,source_semantic=null,subject_id=null,key_hash='' where connection_id=any(e.connection_ids);
 delete from fb_lifecycle_private.oauth_starts where connection_id=any(e.connection_ids);
 delete from fb_lifecycle_private.oauth_enrollment_proofs where connection_id=any(e.connection_ids);
 update fb_lifecycle_private.connection_authority set page_ids='[]',scopes='[]',phase='erased' where connection_id=any(e.connection_ids);
 -- A shared lineage serving an out-of-scope active connection is not erased.
 -- For exclusively erased members, replace raw subject with opaque scope identity;
 -- the policy-bound subject cutoff still prevents unresolved-lineage bypass.
 update fb_lifecycle_private.grant_lineages l set subject_id='erased-'||fb_erasure_private.hash(l.app_id||':'||l.subject_id),phase='erased' where l.id=any(e.lineage_ids) and l.phase<>'erased' and not exists(select 1 from fb_lifecycle_private.connection_authority a where a.lineage_id=l.id and a.phase<>'erased');

 for c in select * from public.connections where id=any(e.connection_ids) order by id loop if c.provider<>'facebook' then perform fb_lifecycle_private.ticket('connections',c.id::text,'credentials_cas',to_jsonb(c),'{}');end if;delete from public.connections where id=c.id;get diagnostics n=row_count;nc:=nc+n;end loop;
 if exists(select 1 from fb_erasure_private.delete_tickets where transaction_id=txid_current() and backend_pid=pg_backend_pid()) or exists(select 1 from fb_lifecycle_private.write_tickets where tx=txid_current() and pid=pg_backend_pid()) then raise exception 'facebook_erasure_ticket_unconsumed';end if;
 update fb_erasure_private.erasures set local_complete=true,connections_count=nc,legacy_ids='{}' where id=e.id;
 return fb_erasure_private.result(e.id);
end$$;
-- Subject cutoff is consulted only after the existing typed evidence validator.
create function fb_erasure_private.oauth_cutoff(p uuid) returns boolean language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fb_lifecycle_private.oauth_operations r join fb_lifecycle_private.oauth_children ch on ch.operation_id=r.id and ch.kind='inspect_short' and ch.state='validated' join fb_erasure_private.subject_fences f on f.app_id=r.app_id and f.provider in(fb_lifecycle_private.oauth_provider(r.lane),case when r.lane='publishing' then 'facebook' else fb_lifecycle_private.oauth_provider(r.lane) end) and f.subject_digest=fb_erasure_private.hash(r.app_id||':'||f.provider||':'||(ch.evidence->>'subjectId')) where r.id=p and ((r.created_at<=f.cutoff and exists(select 1 from fb_erasure_private.erasures de where de.id=f.erasure_id and de.kind='provider_deletion')) or exists(select 1 from fb_erasure_private.erasures e join fb_lifecycle_private.operations o on (o.id=any(e.operation_ids) or o.id in(select operation_id from fb_erasure_private.late_operations where erasure_id=e.id)) where e.id=f.erasure_id and o.state<>'settled')))
$$;
alter function public.fb_oauth_record_child(uuid,uuid,text,jsonb) rename to oauth_record_child_before_erase;
alter function public.oauth_record_child_before_erase(uuid,uuid,text,jsonb) set schema fb_erasure_private;
create function public.fb_oauth_record_child(p_operation_id uuid,p_child_id uuid,p_outcome text,p_evidence jsonb default null) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare result jsonb;r fb_lifecycle_private.oauth_operations;subject text;begin
 result:=fb_erasure_private.oauth_record_child_before_erase(p_operation_id,p_child_id,p_outcome,p_evidence);
 select * into r from fb_lifecycle_private.oauth_operations where id=p_operation_id;
 select evidence->>'subjectId' into subject from fb_lifecycle_private.oauth_children where operation_id=p_operation_id and kind='inspect_short' and state='validated';
 if subject is not null and not pg_try_advisory_xact_lock(hashtextextended('fb-erase:'||r.app_id||':'||subject,0)) then raise exception 'facebook_erasure_scope_busy';end if;
 if fb_erasure_private.oauth_cutoff(p_operation_id) then
 insert into fb_erasure_private.late_operations select f.erasure_id,r.id from fb_erasure_private.subject_fences f where f.app_id=r.app_id and f.provider in(fb_lifecycle_private.oauth_provider(r.lane),case when r.lane='publishing' then 'facebook' else fb_lifecycle_private.oauth_provider(r.lane) end) and f.subject_digest=fb_erasure_private.hash(r.app_id||':'||f.provider||':'||subject) and ((r.created_at<=f.cutoff and exists(select 1 from fb_erasure_private.erasures de where de.id=f.erasure_id and de.kind='provider_deletion')) or exists(select 1 from fb_erasure_private.erasures de join fb_lifecycle_private.operations pin on (pin.id=any(de.operation_ids) or pin.id in(select operation_id from fb_erasure_private.late_operations where erasure_id=de.id)) where de.id=f.erasure_id and pin.state<>'settled')) on conflict do nothing;
 update fb_lifecycle_private.oauth_children set evidence=null,request_digest=fb_erasure_private.hash('erased:'||child_id::text),state='unknown' where operation_id=p_operation_id;
 update fb_lifecycle_private.oauth_operations set state='unknown',subject_id=null,source_semantic=null,source_hash=null,key_hash='' where id=p_operation_id;
 update fb_lifecycle_private.operations set state='unknown' where id=p_operation_id and state<>'settled';return jsonb_build_object('status','blocked');end if;return result;
end$$;
alter function public.fb_oauth_attach_identity(uuid) rename to oauth_attach_identity_before_erase;
alter function public.oauth_attach_identity_before_erase(uuid) set schema fb_erasure_private;
create function public.fb_oauth_attach_identity(p_operation_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r fb_lifecycle_private.oauth_operations;subject text;begin
 select * into r from fb_lifecycle_private.oauth_operations where id=p_operation_id;
 select evidence->>'subjectId' into subject from fb_lifecycle_private.oauth_children where operation_id=p_operation_id and kind='inspect_short' and state='validated';
 if subject is not null then perform pg_advisory_xact_lock(hashtextextended('fb-erase:'||r.app_id||':'||subject,0));end if;
 if fb_erasure_private.oauth_cutoff(p_operation_id) then return jsonb_build_object('status','blocked');end if;
 return fb_erasure_private.oauth_attach_identity_before_erase(p_operation_id);
end$$;
-- No receipt/body reconstruction: only the private pre-erasure accepted disposition
-- can replace the deleted-job lookup for historical accounting.
create function fb_erasure_private.accounting_operation(p_operation_id text) returns publish_quota_private.operations language plpgsql security definer set search_path=pg_catalog as $$declare b fb_erasure_private.accounting_obligations;k public.api_keys;o publish_quota_private.operations;begin
 select * into b from fb_erasure_private.accounting_obligations where operation_id=p_operation_id;if not found then return null;end if;
 select * into k from public.api_keys where id=b.key_id for update;
 if k.id is null or k.key_fingerprint is distinct from b.fingerprint or k.user_id::text is distinct from b.owner_id then return null;end if;
 select * into o from publish_quota_private.operations where operation_id=b.operation_id for update;
 if o.key_id is distinct from b.key_id or o.key_fingerprint is distinct from b.fingerprint or o.owner_id is distinct from b.owner_id or o.period_start is distinct from b.period_start or o.trial_reserved is distinct from b.trial_reserved or o.platform is distinct from b.platform or o.accepted_at is distinct from b.accepted_at or o.state not in('accepted','accounted') then return null;end if;return o;
end$$;

create or replace function publish_quota_private.account(p_operation_id text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare o publish_quota_private.operations;k public.api_keys;u jsonb;next_usage jsonb;period timestamptz:=publish_quota_private.month_start(clock_timestamp());platforms jsonb;begin
 if exists(select 1 from fb_erasure_private.accounting_obligations where operation_id=p_operation_id) then o:=fb_erasure_private.accounting_operation(p_operation_id);else o:=publish_quota_private.lock_operation(p_operation_id);end if;
 if o.operation_id is null then return null;end if;
 if o.state='accounted' then return jsonb_build_object('status','accounted','receipt',publish_quota_private.receipt(p_operation_id));end if;
 if o.state<>'accepted' or ((o.receipt_digest is null or o.provider_receipt is null) and not exists(select 1 from fb_erasure_private.accounting_obligations where operation_id=o.operation_id)) then return jsonb_build_object('status','pending','receipt',publish_quota_private.receipt(p_operation_id));end if;
 select * into k from public.api_keys where id=o.key_id;
 u:=publish_quota_private.normalized_usage(k.usage,period);
 if u is null or (u->>'publishAttempts')::numeric>=9007199254740991 or (u->>'trialPublishAttempts')::numeric>=9007199254740991 then return jsonb_build_object('status','pending','receipt',publish_quota_private.receipt(p_operation_id));end if;
 if exists(select 1 from publish_quota_private.accounting_entries where operation_id=p_operation_id) then raise exception 'publish_quota_ledger_inconsistent';end if;
 next_usage:=u||jsonb_build_object('updatedAt',publish_quota_private.iso(clock_timestamp()));
 if o.period_start=period then
  select jsonb_agg(p order by p) into platforms from(select distinct jsonb_array_elements_text((u->'platformTypes')||jsonb_build_array(o.platform)) p) q;
  next_usage:=next_usage||jsonb_build_object('publishAttempts',(u->>'publishAttempts')::numeric+1,'platformTypes',platforms);
 end if;
 if o.trial_reserved then next_usage:=next_usage||jsonb_build_object('trialPublishAttempts',(u->>'trialPublishAttempts')::numeric+1);end if;
 -- Private tx+backend+exact old/new ticket is consumed by trigger. Service callers
 -- cannot mint it, and a caller-controlled GUC cannot authorize any usage write.
 insert into publish_quota_private.usage_tickets(transaction_id,backend_pid,key_id,old_usage,new_usage) values(txid_current(),pg_backend_pid(),k.id,k.usage,next_usage);
 update public.api_keys set usage=next_usage where id=k.id;
 insert into publish_quota_private.accounting_entries(operation_id,key_id,period_start,trial_counted,platform) values(o.operation_id,o.key_id,o.period_start,o.trial_reserved,o.platform);
 update public.publish_jobs set strict_usage_state='recorded' where id=o.job_id and strict_publish and o.kind='strict';
 update publish_quota_private.operations set state='accounted',accounted_at=clock_timestamp() where operation_id=o.operation_id;
 return jsonb_build_object('status','accounted','receipt',publish_quota_private.receipt(p_operation_id));
end$$;

-- Original command identity remains a policy-bound tombstone, never a new command.
alter function publish_quota_private.command_lookup(jsonb,text,jsonb) rename to command_lookup_before_erase;
create function publish_quota_private.command_lookup(p_actor jsonb,p_request_key text,p_command jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare prior jsonb;begin
 prior:=publish_quota_private.command_lookup_before_erase(p_actor,p_request_key,p_command);
 if prior is not null then return prior;end if;
 if exists(select 1 from fb_erasure_private.erased_commands where command_id='pqc_'||publish_quota_private.digest(jsonb_build_array(p_actor->>'keyId',p_request_key))) then return jsonb_build_object('status','conflict','code','quota_command_erased');end if;
 return null;
end$$;
alter function publish_quota_private.command_status(jsonb,text) rename to command_status_before_erase;
create function publish_quota_private.command_status(p_actor jsonb,p_request_key text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare prior jsonb;begin
 prior:=publish_quota_private.command_status_before_erase(p_actor,p_request_key);
 if exists(select 1 from publish_quota_private.commands c join fb_erasure_private.erased_commands d on d.command_id=c.command_id where c.key_id=p_actor->>'keyId' and c.request_key=p_request_key) then return null;end if;
 return prior;
end$$;
revoke all on function publish_quota_private.command_lookup_before_erase(jsonb,text,jsonb),publish_quota_private.command_status_before_erase(jsonb,text) from public,anon,authenticated,service_role;

alter function first_comment_authority.request_lookup(uuid,text,text,text,jsonb) rename to request_lookup_before_erase;
create function first_comment_authority.request_lookup(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 if exists(select 1 from fb_erasure_private.erased_first_comments d join public.api_keys k on k.id=d.key_id and k.user_id=d.owner_id and k.key_fingerprint=d.fingerprint and k.revoked_at is null where d.identity_hash=fb_erasure_private.hash(jsonb_build_array(p_owner,p_key,p_request_key)::text) and d.owner_id=p_owner and d.key_id=p_key and d.fingerprint=p_fp) then return jsonb_build_object('status','conflict');end if;
 return first_comment_authority.request_lookup_before_erase(p_owner,p_key,p_fp,p_request_key,p_parent);
end$$;
revoke all on function first_comment_authority.request_lookup_before_erase(uuid,text,text,text,jsonb) from public,anon,authenticated,service_role;
revoke all on function first_comment_authority.request_lookup(uuid,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function first_comment_authority.request_lookup(uuid,text,text,text,jsonb) to service_role;
revoke all on function publish_quota_private.command_lookup(jsonb,text,jsonb),publish_quota_private.command_status(jsonb,text) from public,anon,authenticated,service_role;
-- Erased-only acknowledgment of an already durable terminal disposition. The
-- supplied native receipt is NOT compared or retained; this is not receipt equality.
alter function first_comment_authority.confirm_publication(uuid,text,text,uuid,text) rename to confirm_publication_before_erase;
create function first_comment_authority.confirm_publication(p_owner uuid,p_key text,p_job text,p_nonce uuid,p_post text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare erased fb_erasure_private.erasures;op first_comment_authority.publication_operations;begin
 select * into erased from fb_erasure_private.erasures er where er.kind='provider_deletion' and er.local_complete and p_job=any(er.job_ids) order by er.created_at desc limit 1;
 if erased.id is null then return first_comment_authority.confirm_publication_before_erase(p_owner,p_key,p_job,p_nonce,p_post);end if;
 select * into op from first_comment_authority.publication_operations po where po.job_id=p_job and po.owner_id=p_owner and po.key_id=p_key and po.operation_id=p_nonce;
 if op.job_id is null or not(p_nonce=any(erased.operation_ids)) then return jsonb_build_object('status','unavailable','publishOutcome','unconfirmed','retryAllowed',false);end if;
 if op.state<>'settled' then return first_comment_authority.confirm_publication_before_erase(p_owner,p_key,p_job,p_nonce,p_post);end if;
 perform 1 from fb_lifecycle_private.owners where owner_id=p_owner for update;
 perform 1 from fb_lifecycle_private.operations where id=p_nonce for update;
 select * into op from first_comment_authority.publication_operations po where po.job_id=p_job and po.owner_id=p_owner and po.key_id=p_key and po.operation_id=p_nonce for update;
 if not fb_erasure_private.policy(erased.policy_version) or erased.evidence_until<=clock_timestamp() or op.state is distinct from 'settled' or not exists(select 1 from fb_lifecycle_private.operations pin where pin.id=p_nonce and pin.owner_id=p_owner and pin.state='settled') then return jsonb_build_object('status','unavailable','publishOutcome','unconfirmed','retryAllowed',false);end if;
 return jsonb_build_object('status','already_settled','publishOutcome','confirmed','retryAllowed',false);
end$$;
revoke all on function first_comment_authority.confirm_publication_before_erase(uuid,text,text,uuid,text) from public,anon,authenticated,service_role;
revoke all on function first_comment_authority.confirm_publication(uuid,text,text,uuid,text) from public,anon,authenticated;
grant execute on function first_comment_authority.confirm_publication(uuid,text,text,uuid,text) to service_role;
revoke all on all tables in schema fb_erasure_private from public,anon,authenticated,service_role;
revoke all on all functions in schema fb_erasure_private from public,anon,authenticated,service_role;
revoke all on function public.fb_erase_readiness(text),public.fb_erase_begin(jsonb),public.fb_erase_finalize(uuid,jsonb),public.fb_erase_status(uuid,jsonb),public.fb_oauth_record_child(uuid,uuid,text,jsonb),public.fb_oauth_attach_identity(uuid) from public,anon,authenticated;
grant execute on function public.fb_erase_readiness(text),public.fb_erase_begin(jsonb),public.fb_erase_finalize(uuid,jsonb),public.fb_erase_status(uuid,jsonb),public.fb_oauth_record_child(uuid,uuid,text,jsonb),public.fb_oauth_attach_identity(uuid) to service_role;
