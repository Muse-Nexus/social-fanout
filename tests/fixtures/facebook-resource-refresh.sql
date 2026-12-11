-- DISPOSABLE L2b. Explicit synthetic OAuth proof enrollment only; NO production migration.
create table fb_lifecycle_private.grant_lineages(id uuid primary key,app_id text not null,subject_id text not null,phase text not null default 'active',credential_generation bigint not null default 1,unique(app_id,subject_id));
create table fb_lifecycle_private.key_authority(key_id text primary key,owner_id uuid not null,revision bigint not null default 1);
create table fb_lifecycle_private.connection_authority(connection_id uuid primary key,owner_id uuid not null,key_id text not null,lineage_id uuid not null,consent_id uuid not null,semantic_revision bigint not null default 1,credential_revision bigint not null default 1,credential_lineage_revision bigint not null default 1,lane text not null,page_ids jsonb not null,scopes jsonb not null,phase text not null default 'active');
-- Only synthetic fixture administrator may seed/consume this proof; future OAuth writers are NOT integrated.
create table fb_lifecycle_private.oauth_enrollment_proofs(id uuid primary key,connection_id uuid not null,owner_id uuid not null,key_id text not null,app_id text not null,subject_id text not null,consent_id uuid not null,page_ids jsonb not null,scopes jsonb not null,lane text not null,expected_lineage_generation bigint not null,validated_at timestamptz not null,expires_at timestamptz not null,source_hash text not null,source_version timestamptz not null,consumed boolean not null default false);
alter table fb_lifecycle_private.refresh_operations add column semantic_authority jsonb,add column sealed_children uuid[];
alter table fb_lifecycle_private.refresh_operations drop constraint refresh_operations_state_check;
alter table fb_lifecycle_private.refresh_operations add check(state in('open','committed','failed','blocked','unknown','obsolete_known'));
alter table fb_lifecycle_private.refresh_children add column kind text,add column binding_hash text,add column semantic_outcome text not null default 'pending' check(semantic_outcome in('pending','validated_success','unknown'));
create function fb_lifecycle_private.canonical_strings(p jsonb) returns jsonb language sql immutable set search_path=pg_catalog as $$select coalesce(jsonb_agg(v order by v),'[]') from(select distinct value as v from jsonb_array_elements_text(p)) s$$;
-- Derive all owners from private membership, never from the requesting service caller.
create function fb_lifecycle_private.lock_lineage(p_lineage uuid,p_extra_owner uuid default null) returns void language plpgsql security definer set search_path=pg_catalog as $$
declare before_set uuid[];after_set uuid[];owner uuid;begin
 select coalesce(array_agg(distinct owner_id order by owner_id),'{}'::uuid[]) into before_set from fb_lifecycle_private.connection_authority where lineage_id=p_lineage;
 for owner in select distinct x from unnest(before_set||case when p_extra_owner is null then '{}'::uuid[] else array[p_extra_owner] end) x order by x loop
 perform 1 from fb_lifecycle_private.owners where owner_id=owner for update;if not found then raise exception 'facebook_lineage_owner_missing';end if;
 end loop;
 perform 1 from fb_lifecycle_private.grant_lineages where id=p_lineage for update;if not found then raise exception 'facebook_lineage_missing';end if;
 select coalesce(array_agg(distinct owner_id order by owner_id),'{}'::uuid[]) into after_set from fb_lifecycle_private.connection_authority where lineage_id=p_lineage;
 if before_set is distinct from after_set then raise exception 'facebook_lineage_membership_changed';end if;
end$$;
create function fb_lifecycle_private.enroll_fixture_proof(p_proof uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$
declare p fb_lifecycle_private.oauth_enrollment_proofs;l uuid;k public.api_keys;c public.connections;begin
 select * into p from fb_lifecycle_private.oauth_enrollment_proofs where id=p_proof;if not found or p.consumed then raise exception 'facebook_enrollment_proof_required';end if;
 if p.expected_lineage_generation<1 or not isfinite(p.validated_at) or not isfinite(p.expires_at) or p.validated_at>clock_timestamp() or p.expires_at<=clock_timestamp() or p.expires_at>p.validated_at+interval '2 minutes' or p.validated_at<clock_timestamp()-interval '2 minutes' then raise exception 'facebook_enrollment_proof_stale';end if;
 -- App+subject advisory lock precedes owners and lineage, only this enrollment path takes it.
 perform pg_advisory_xact_lock(hashtextextended('fb-lineage:'||p.app_id||':'||p.subject_id,0));
 select id into l from fb_lifecycle_private.grant_lineages where app_id=p.app_id and subject_id=p.subject_id;
 if l is null then
 perform 1 from fb_lifecycle_private.owners where owner_id=p.owner_id for update;if not found then raise exception 'facebook_enrollment_owner_missing';end if;
 l:=gen_random_uuid();insert into fb_lifecycle_private.grant_lineages(id,app_id,subject_id) values(l,p.app_id,p.subject_id);
 end if;
 perform fb_lifecycle_private.lock_lineage(l,p.owner_id);
 select * into k from public.api_keys where id=p.key_id for update;
 select * into c from public.connections where id=p.connection_id for update;
 select * into p from fb_lifecycle_private.oauth_enrollment_proofs where id=p_proof for update;
 if p.consumed or p.expected_lineage_generation is distinct from (select credential_generation from fb_lifecycle_private.grant_lineages where id=l) or p.expires_at<=clock_timestamp() or p.validated_at<clock_timestamp()-interval '2 minutes' or c.updated_at is distinct from p.source_version or fb_lifecycle_private.authority_hash('connections',to_jsonb(c)) is distinct from p.source_hash
 or exists(select 1 from fb_lifecycle_private.refresh_operations r join fb_lifecycle_private.operations pin on pin.id=r.id where r.semantic_authority->>'lineageId'=l::text and (r.state='unknown' or pin.state in('dispatched','unknown')))
 or nullif(p.app_id,'') is null or nullif(p.subject_id,'') is null or length(p.app_id)>255 or length(p.subject_id)>255
 or not exists(select 1 from fb_lifecycle_private.grant_lineages where id=l and phase='active')
 or not exists(select 1 from fb_lifecycle_private.owners o join auth.users u on u.id=o.owner_id where o.owner_id=p.owner_id and o.phase='active' and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp()))
 or k.user_id is distinct from p.owner_id or k.revoked_at is not null or c.api_key_id is distinct from k.key_fingerprint or c.status is distinct from 'active' or c.provider is distinct from 'facebook_'||p.lane or c.credentials->>'userId' is distinct from p.subject_id
 or exists(select 1 from fb_lifecycle_private.connection_authority where connection_id=c.id)
 or exists(select 1 from fb_lifecycle_private.refresh_operations r join fb_lifecycle_private.operations pin on pin.id=r.id where r.connection_id=c.id and (r.state='unknown' or pin.state in('dispatched','unknown')))
 or fb_lifecycle_private.canonical_strings(p.page_ids) is distinct from (select fb_lifecycle_private.canonical_strings(jsonb_agg(v->>'id')) from jsonb_array_elements(c.credentials->'pages') v)
 or fb_lifecycle_private.canonical_strings(p.scopes) is distinct from fb_lifecycle_private.canonical_strings(c.credentials->'scopes')
 then raise exception 'facebook_enrollment_binding_invalid';end if;
 insert into fb_lifecycle_private.key_authority(key_id,owner_id) values(k.id,p.owner_id) on conflict do nothing;
 if not exists(select 1 from fb_lifecycle_private.key_authority where key_id=k.id and owner_id=p.owner_id) then raise exception 'facebook_enrollment_key_changed';end if;
 insert into fb_lifecycle_private.connection_authority(connection_id,owner_id,key_id,lineage_id,consent_id,credential_lineage_revision,lane,page_ids,scopes) values(c.id,p.owner_id,k.id,l,p.consent_id,(select credential_generation from fb_lifecycle_private.grant_lineages where id=l),p.lane,fb_lifecycle_private.canonical_strings(p.page_ids),fb_lifecycle_private.canonical_strings(p.scopes));
 update fb_lifecycle_private.oauth_enrollment_proofs set consumed=true where id=p_proof;
end$$;
create function fb_lifecycle_private.semantic_envelope(p_connection uuid) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('lineageId',l.id,'consentId',a.consent_id,'semanticRevision',a.semantic_revision,'credentialRevision',a.credential_revision,'lineageCredentialRevision',l.credential_generation,'keyRevision',k.revision,'appId',l.app_id,'subjectId',l.subject_id,'pageIds',a.page_ids,'scopes',a.scopes,'lane',a.lane)
 from fb_lifecycle_private.connection_authority a join fb_lifecycle_private.grant_lineages l on l.id=a.lineage_id join fb_lifecycle_private.key_authority k on k.key_id=a.key_id and k.owner_id=a.owner_id where a.connection_id=p_connection and a.phase='active' and l.phase='active' and a.credential_lineage_revision=l.credential_generation
$$;
create function fb_lifecycle_private.lock_resource_refresh(p_operation uuid) returns void language plpgsql security definer set search_path=pg_catalog as $$
declare r fb_lifecycle_private.refresh_operations;begin
 select * into r from fb_lifecycle_private.refresh_operations where id=p_operation;if not found or r.semantic_authority is null then raise exception 'facebook_semantic_operation_missing';end if;
 perform fb_lifecycle_private.lock_lineage((r.semantic_authority->>'lineageId')::uuid);
 -- Captured owner must remain in authoritative membership. No late owner lock.
 if not exists(select 1 from fb_lifecycle_private.connection_authority where connection_id=r.connection_id and lineage_id=(r.semantic_authority->>'lineageId')::uuid and owner_id=r.owner_id and key_id=r.key_id) then raise exception 'facebook_semantic_membership_changed';end if;
 perform 1 from public.api_keys where id=r.key_id for update;
 perform 1 from public.connections where id=r.connection_id for update;
 perform 1 from fb_lifecycle_private.connection_authority where connection_id=r.connection_id for update;
 perform 1 from fb_lifecycle_private.operations where id=r.id for update;
 perform 1 from fb_lifecycle_private.refresh_operations where id=r.id for update;
end$$;
create function fb_lifecycle_private.resource_refresh_current(p_operation uuid) returns boolean language sql stable security definer set search_path=pg_catalog as $$
 select r.state='open' and r.expires_at>clock_timestamp() and o.phase='active' and o.epoch=r.epoch and a.owner_id=r.owner_id and a.key_id=r.key_id
 and k.user_id=r.owner_id and k.key_fingerprint=r.key_fingerprint and k.revoked_at is null and c.api_key_id=r.key_fingerprint and c.provider='facebook_'||r.lane and c.status='active'
 and r.semantic_authority=fb_lifecycle_private.semantic_envelope(c.id)
 and fb_lifecycle_private.authority_hash('api_keys',to_jsonb(k))=r.key_hash and fb_lifecycle_private.authority_hash('connections',to_jsonb(c))=r.source_hash
 and exists(select 1 from auth.users where id=r.owner_id and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))
 from fb_lifecycle_private.refresh_operations r join fb_lifecycle_private.owners o on o.owner_id=r.owner_id join public.api_keys k on k.id=r.key_id join public.connections c on c.id=r.connection_id join fb_lifecycle_private.connection_authority a on a.connection_id=c.id where r.id=p_operation
$$;
alter function public.fb_refresh_capture(uuid,text,text,text,uuid) rename to fb_refresh_capture_legacy;
alter function public.fb_refresh_capture_legacy(uuid,text,text,text,uuid) set schema fb_lifecycle_private;
create function public.fb_refresh_capture(p_connection_id uuid,p_lane text,p_expected_key_id text,p_expected_fingerprint text,p_expected_owner_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare a fb_lifecycle_private.connection_authority;c public.connections;k public.api_keys;o fb_lifecycle_private.owners;op uuid:=gen_random_uuid();deadline timestamptz:=clock_timestamp()+interval '2 minutes';semantic jsonb;initial_lineage uuid;initial_owner uuid;initial_key text;begin
 select * into a from fb_lifecycle_private.connection_authority where connection_id=p_connection_id;
 if not found then return fb_lifecycle_private.fb_refresh_capture_legacy(p_connection_id,p_lane,p_expected_key_id,p_expected_fingerprint,p_expected_owner_id);end if;
 if a.owner_id is distinct from p_expected_owner_id or a.key_id is distinct from p_expected_key_id or a.lane is distinct from p_lane then return null;end if;
 initial_lineage:=a.lineage_id;initial_owner:=a.owner_id;initial_key:=a.key_id;
 perform fb_lifecycle_private.lock_lineage(initial_lineage);
 select * into k from public.api_keys where id=a.key_id for update;select * into c from public.connections where id=a.connection_id for update;
 select * into a from fb_lifecycle_private.connection_authority where connection_id=p_connection_id for update;
 if not found or a.lineage_id is distinct from initial_lineage or a.owner_id is distinct from initial_owner or a.key_id is distinct from initial_key then raise exception 'facebook_capture_scope_changed';end if;
 select * into o from fb_lifecycle_private.owners where owner_id=a.owner_id;
 semantic:=fb_lifecycle_private.semantic_envelope(c.id);
 if semantic is null or o.phase is distinct from 'active' or k.user_id is distinct from p_expected_owner_id or k.id is distinct from p_expected_key_id or k.key_fingerprint is distinct from p_expected_fingerprint or k.revoked_at is not null or c.api_key_id is distinct from p_expected_fingerprint or c.provider is distinct from 'facebook_'||p_lane or c.status is distinct from 'active' or c.credentials->>'userId' is distinct from semantic->>'subjectId' or c.credentials->>'grantState' is distinct from 'active' or c.credentials->>'useCase' is distinct from p_lane
 or fb_lifecycle_private.canonical_strings(c.credentials->'scopes') is distinct from semantic->'scopes'
 or (select fb_lifecycle_private.canonical_strings(jsonb_agg(v->>'id')) from jsonb_array_elements(c.credentials->'pages') v) is distinct from semantic->'pageIds'
 or not exists(select 1 from auth.users where id=a.owner_id and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))
 or exists(select 1 from fb_lifecycle_private.refresh_operations r left join fb_lifecycle_private.connection_authority m on r.connection_id=m.connection_id join fb_lifecycle_private.operations pin on pin.id=r.id where (r.semantic_authority->>'lineageId'=a.lineage_id::text or (r.semantic_authority is null and m.lineage_id=a.lineage_id)) and (r.state='unknown' or pin.state in('dispatched','unknown')))
 then return null;end if;
 insert into fb_lifecycle_private.refresh_operations(id,owner_id,key_id,key_fingerprint,connection_id,lane,epoch,connection_version,key_hash,source_hash,expires_at,state,semantic_authority) values(op,a.owner_id,k.id,k.key_fingerprint,c.id,p_lane,o.epoch,c.updated_at,fb_lifecycle_private.authority_hash('api_keys',to_jsonb(k)),fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),deadline,'open',semantic) on conflict do nothing;
 if not found then return null;end if;insert into fb_lifecycle_private.operations values(op,a.owner_id,o.epoch,'acquired',deadline);
 return jsonb_build_object('operationId',op,'ownerId',a.owner_id,'keyId',k.id,'keyFingerprint',k.key_fingerprint,'connectionId',c.id,'epoch',o.epoch,'connectionVersion',c.updated_at,'credentials',c.credentials,'expiresAt',deadline,'semanticAuthority',semantic);
end$$;
alter function public.fb_refresh_begin_child(uuid,uuid) rename to fb_refresh_begin_child_legacy;
alter function public.fb_refresh_begin_child_legacy(uuid,uuid) set schema fb_lifecycle_private;
create function public.fb_refresh_begin_child(p_operation_id uuid,p_child_id uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 if exists(select 1 from fb_lifecycle_private.refresh_operations where id=p_operation_id and semantic_authority is not null) then return jsonb_build_object('allowed',false);end if;
 return fb_lifecycle_private.fb_refresh_begin_child_legacy(p_operation_id,p_child_id);end$$;
alter table fb_lifecycle_private.refresh_children add column ordinal integer,add column evidence jsonb;
create function public.fb_refresh_begin_child(p_operation_id uuid,p_child_id uuid,p_kind text,p_binding_hash text,p_ordinal integer) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r fb_lifecycle_private.refresh_operations;begin
 if p_kind not in('exchange','identity','permissions_page','accounts_page','debug_grant','page_detail') or p_kind is null or p_binding_hash !~ '^[a-f0-9]{64}$' or p_binding_hash is null or p_ordinal is null or p_ordinal<1 or p_ordinal>128 then return jsonb_build_object('allowed',false);end if;
 perform fb_lifecycle_private.lock_resource_refresh(p_operation_id);
 select * into r from fb_lifecycle_private.refresh_operations where id=p_operation_id;
 if fb_lifecycle_private.resource_refresh_current(r.id) is not true or r.sealed_children is not null
 or exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and (state='unknown' or ordinal=p_ordinal))
 or exists(select 1 from fb_lifecycle_private.refresh_operations other join fb_lifecycle_private.operations pin on pin.id=other.id where other.id<>r.id and other.semantic_authority->>'lineageId'=r.semantic_authority->>'lineageId' and (other.state='unknown' or pin.state in('dispatched','unknown')))
 or (select count(*) from fb_lifecycle_private.refresh_children where operation_id=r.id)>=128 then return jsonb_build_object('allowed',false);end if;
 insert into fb_lifecycle_private.refresh_children(operation_id,child_id,state,kind,binding_hash,ordinal) values(r.id,p_child_id,'dispatched',p_kind,p_binding_hash,p_ordinal) on conflict do nothing;
 if not found then return jsonb_build_object('allowed',false);end if;
 update fb_lifecycle_private.operations set state='dispatched' where id=r.id;
 return jsonb_build_object('allowed',true,'expiresAt',r.expires_at);
end$$;
alter function public.fb_refresh_settle_child(uuid,uuid,text) rename to fb_refresh_settle_child_legacy;
alter function public.fb_refresh_settle_child_legacy(uuid,uuid,text) set schema fb_lifecycle_private;
create function public.fb_refresh_settle_child(p_operation_id uuid,p_child_id uuid,p_outcome text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 if exists(select 1 from fb_lifecycle_private.refresh_operations where id=p_operation_id and semantic_authority is not null) then perform fb_lifecycle_private.lock_resource_refresh(p_operation_id);end if;
 return fb_lifecycle_private.fb_refresh_settle_child_legacy(p_operation_id,p_child_id,p_outcome);
end$$;
create function public.fb_refresh_record_semantic_child(p_operation_id uuid,p_child_id uuid,p_kind text,p_binding_hash text,p_ordinal integer,p_evidence jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r fb_lifecycle_private.refresh_operations;ch fb_lifecycle_private.refresh_children;s jsonb;begin
 perform fb_lifecycle_private.lock_resource_refresh(p_operation_id);
 select * into r from fb_lifecycle_private.refresh_operations where id=p_operation_id;
 select * into ch from fb_lifecycle_private.refresh_children where operation_id=r.id and child_id=p_child_id for update;s:=r.semantic_authority;
 if r.state<>'open' or r.sealed_children is not null or ch.state is distinct from 'received' or ch.kind is distinct from p_kind or ch.binding_hash is distinct from p_binding_hash or ch.ordinal is distinct from p_ordinal
 or exists(select 1 from fb_lifecycle_private.connection_authority a join fb_lifecycle_private.owners o on o.owner_id=a.owner_id where a.lineage_id=(s->>'lineageId')::uuid and (o.phase<>'active' or not exists(select 1 from auth.users u where u.id=a.owner_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())))) then return jsonb_build_object('status','blocked');end if;
 if jsonb_typeof(p_evidence) is distinct from 'object' or octet_length(p_evidence::text)>32768
 or p_evidence->>'kind' is distinct from p_kind or p_evidence->>'requestDigest' is distinct from p_binding_hash or p_evidence->'ordinal' is distinct from to_jsonb(p_ordinal)
 or p_evidence->>'appId' is distinct from s->>'appId' or p_evidence->>'subjectId' is distinct from s->>'subjectId'
 or p_evidence->>'responseDigest' is null or (p_evidence->>'responseDigest') !~ '^[a-f0-9]{64}$'
 or exists(select 1 from jsonb_object_keys(p_evidence) k where k not in('kind','ordinal','requestDigest','appId','subjectId','scopes','pageIds','pageComplete','responseDigest','expiresAt','isValid','tokenDigest','refreshedAt','pageCredentials'))
 then return jsonb_build_object('status','blocked');end if;
 if p_kind='exchange' then
 if p_ordinal<>1 or p_evidence->>'tokenDigest' is null or (p_evidence->>'tokenDigest') !~ '^[a-f0-9]{64}$' or jsonb_typeof(p_evidence->'refreshedAt') is distinct from 'number' or (p_evidence->>'refreshedAt')::numeric<>trunc((p_evidence->>'refreshedAt')::numeric) or (p_evidence->>'refreshedAt')::numeric<extract(epoch from (r.expires_at-interval '2 minutes 30 seconds'))*1000 or (p_evidence->>'refreshedAt')::numeric>extract(epoch from clock_timestamp())*1000+5000 or nullif(p_evidence->>'expiresAt','') is null or not isfinite((p_evidence->>'expiresAt')::timestamptz) or (p_evidence->>'expiresAt')::timestamptz<=clock_timestamp() or extract(epoch from (p_evidence->>'expiresAt')::timestamptz)*1000>(p_evidence->>'refreshedAt')::numeric+366::numeric*86400000 then return jsonb_build_object('status','blocked');end if;
 elsif p_kind='identity' then if p_ordinal<=1 then return jsonb_build_object('status','blocked');end if;
 elsif p_kind='debug_grant' then if p_evidence->'isValid' is distinct from 'true'::jsonb then return jsonb_build_object('status','blocked');end if;
 end if;
 if p_kind='permissions_page' then
 if p_ordinal<=1 or jsonb_typeof(p_evidence->'scopes') is distinct from 'array' or jsonb_typeof(p_evidence->'pageComplete') is distinct from 'boolean' or exists(select 1 from jsonb_array_elements(p_evidence->'scopes') v where jsonb_typeof(v)<>'string') or not(s->'scopes' @> fb_lifecycle_private.canonical_strings(p_evidence->'scopes')) then return jsonb_build_object('status','blocked');end if;
 end if;
 if p_kind in('accounts_page','page_detail') then
 if p_ordinal<=1 or jsonb_typeof(p_evidence->'pageIds') is distinct from 'array' or jsonb_typeof(p_evidence->'pageComplete') is distinct from 'boolean' or exists(select 1 from jsonb_array_elements(p_evidence->'pageIds') v where jsonb_typeof(v)<>'string') or not(s->'pageIds' @> fb_lifecycle_private.canonical_strings(p_evidence->'pageIds')) then return jsonb_build_object('status','blocked');end if;
 end if;
 if p_kind in('accounts_page','page_detail') then
 if jsonb_typeof(p_evidence->'pageCredentials') is distinct from 'array'
 or (select fb_lifecycle_private.canonical_strings(jsonb_agg(v->>'pageId')) from jsonb_array_elements(p_evidence->'pageCredentials') v) is distinct from fb_lifecycle_private.canonical_strings(p_evidence->'pageIds')
 or exists(select 1 from jsonb_array_elements(p_evidence->'pageCredentials') v where jsonb_typeof(v) is distinct from 'object' or jsonb_typeof(v->'pageId') is distinct from 'string' or v->>'tokenDigest' is null or (v->>'tokenDigest') !~ '^[a-f0-9]{64}$' or v->>'nameDigest' is null or (v->>'nameDigest') !~ '^[a-f0-9]{64}$' or exists(select 1 from jsonb_object_keys(v) k where k not in('pageId','tokenDigest','nameDigest')))
 then return jsonb_build_object('status','blocked');end if;
 end if;
 if ch.semantic_outcome='validated_success' then return jsonb_build_object('status',case when ch.evidence=p_evidence then 'validated_success' else 'blocked' end);end if;
 if ch.semantic_outcome<>'pending' then return jsonb_build_object('status','unknown');end if;
 update fb_lifecycle_private.refresh_children set semantic_outcome='validated_success',evidence=p_evidence where operation_id=r.id and child_id=ch.child_id;
 return jsonb_build_object('status','validated_success');
end$$;
create function public.fb_refresh_seal_children(p_operation_id uuid,p_child_ids uuid[]) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r fb_lifecycle_private.refresh_operations;actual uuid[];scopes jsonb;pages jsonb;v_kind text;n integer;terminal integer;maxord integer;begin
 perform fb_lifecycle_private.lock_resource_refresh(p_operation_id);select * into r from fb_lifecycle_private.refresh_operations where id=p_operation_id;
 select array_agg(child_id order by child_id) into actual from fb_lifecycle_private.refresh_children where operation_id=r.id;
 if r.state<>'open' or actual is null or actual is distinct from (select array_agg(v order by v) from unnest(p_child_ids) v)
 or exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and (state<>'received' or semantic_outcome<>'validated_success')) then return jsonb_build_object('sealed',false);end if;
 if r.sealed_children is not null then return jsonb_build_object('sealed',r.sealed_children=actual);end if;
 if (select count(*) from fb_lifecycle_private.refresh_children where operation_id=r.id and kind='exchange')<>1 or (select count(*) from fb_lifecycle_private.refresh_children where operation_id=r.id and kind='identity')<>1 then return jsonb_build_object('sealed',false);end if;
 -- Global child ordinal is contiguous; each pagination kind ends exactly once at its last response.
 if (select min(ordinal)<>1 or max(ordinal)<>count(*) or count(distinct ordinal)<>count(*) from fb_lifecycle_private.refresh_children where operation_id=r.id) then return jsonb_build_object('sealed',false);end if;
 foreach v_kind in array array['permissions_page','accounts_page'] loop
 select count(*),max(ordinal),count(*) filter(where evidence->'pageComplete'='true'::jsonb) into n,maxord,terminal from fb_lifecycle_private.refresh_children where operation_id=r.id and refresh_children.kind=v_kind;
 if n=0 or (n>0 and (terminal<>1 or not exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and refresh_children.kind=v_kind and ordinal=maxord and evidence->'pageComplete'='true'::jsonb))) then return jsonb_build_object('sealed',false);end if;
 end loop;
 select fb_lifecycle_private.canonical_strings(jsonb_agg(v)) into scopes from fb_lifecycle_private.refresh_children c cross join lateral jsonb_array_elements(c.evidence->'scopes') v where c.operation_id=r.id and c.kind='permissions_page';
 select fb_lifecycle_private.canonical_strings(jsonb_agg(v)) into pages from fb_lifecycle_private.refresh_children c cross join lateral jsonb_array_elements(c.evidence->'pageIds') v where c.operation_id=r.id and c.kind in('accounts_page','page_detail');
 if scopes is distinct from r.semantic_authority->'scopes' or pages is distinct from r.semantic_authority->'pageIds' then return jsonb_build_object('sealed',false);end if;
 if exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and kind='page_detail') and ((select count(*) from fb_lifecycle_private.refresh_children where operation_id=r.id and kind='debug_grant')<>1 or exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and kind='page_detail' and evidence->'pageComplete' is distinct from 'true'::jsonb)) then return jsonb_build_object('sealed',false);end if;
 if (select count(*)<>jsonb_array_length(r.semantic_authority->'pageIds') or count(*)<>count(distinct v->>'pageId') from fb_lifecycle_private.refresh_children c cross join lateral jsonb_array_elements(c.evidence->'pageCredentials') v where c.operation_id=r.id and c.kind in('accounts_page','page_detail')) then return jsonb_build_object('sealed',false);end if;
 update fb_lifecycle_private.refresh_operations set sealed_children=actual where id=r.id;return jsonb_build_object('sealed',true);
end$$;
alter function public.fb_refresh_finish(uuid,jsonb,text) rename to fb_refresh_finish_legacy;
alter function public.fb_refresh_finish_legacy(uuid,jsonb,text) set schema fb_lifecycle_private;
create function public.fb_refresh_finish(p_operation_id uuid,p_patch jsonb,p_outcome text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r fb_lifecycle_private.refresh_operations;c public.connections;merged jsonb;nextrow jsonb;known boolean;current_scope boolean;begin
 if p_outcome is null or p_outcome not in('commit','failed') then raise exception 'facebook_refresh_invalid_outcome';end if;
 select * into r from fb_lifecycle_private.refresh_operations where id=p_operation_id;
 if r.semantic_authority is null then return fb_lifecycle_private.fb_refresh_finish_legacy(p_operation_id,p_patch,p_outcome);end if;
 perform fb_lifecycle_private.lock_resource_refresh(r.id);select * into r from fb_lifecycle_private.refresh_operations where id=r.id;
 if r.state in('committed','obsolete_known','failed','blocked') then return jsonb_build_object('status',r.state);end if;
 known:=r.sealed_children is not null and not exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id and (state<>'received' or semantic_outcome<>'validated_success'));
 if r.state='unknown' or not known or exists(select 1 from fb_lifecycle_private.connection_authority a join fb_lifecycle_private.owners o on o.owner_id=a.owner_id where a.lineage_id=(r.semantic_authority->>'lineageId')::uuid and (o.phase<>'active' or not exists(select 1 from auth.users u where u.id=a.owner_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())))) then
 if not exists(select 1 from fb_lifecycle_private.refresh_children where operation_id=r.id) and p_outcome='failed' then update fb_lifecycle_private.refresh_operations set state='failed' where id=r.id;update fb_lifecycle_private.operations set state='settled' where id=r.id;return jsonb_build_object('status','failed');end if;
 update fb_lifecycle_private.refresh_operations set state='unknown' where id=r.id;update fb_lifecycle_private.operations set state='unknown' where id=r.id;return jsonb_build_object('status','unknown');end if;
 current_scope:=fb_lifecycle_private.resource_refresh_current(r.id);
 if current_scope is not true or p_outcome<>'commit' then
 update fb_lifecycle_private.refresh_operations set state='obsolete_known' where id=r.id;update fb_lifecycle_private.operations set state='settled' where id=r.id;return jsonb_build_object('status','obsolete_known');end if;
 select * into c from public.connections where id=r.connection_id;
 if jsonb_typeof(p_patch) is distinct from 'object' or octet_length(p_patch::text)>65536 or exists(select 1 from jsonb_object_keys(p_patch) k where k not in('userAccessToken','expiresAt','scopes','pages','refreshedAt')) or jsonb_typeof(p_patch->'userAccessToken') is distinct from 'string' or nullif(p_patch->>'userAccessToken','') is null or length(p_patch->>'userAccessToken')>16384 or jsonb_typeof(p_patch->'pages') is distinct from 'array' or jsonb_typeof(p_patch->'scopes') is distinct from 'array' or nullif(p_patch->>'expiresAt','') is null or not isfinite((p_patch->>'expiresAt')::timestamptz) or (p_patch->>'expiresAt')::timestamptz<=clock_timestamp() or jsonb_typeof(p_patch->'refreshedAt') is distinct from 'number' or (p_patch->>'refreshedAt')::numeric<0 or (p_patch->>'refreshedAt')::numeric>extract(epoch from clock_timestamp())*1000+300000 or exists(select 1 from jsonb_array_elements(p_patch->'scopes') v where jsonb_typeof(v) is distinct from 'string') then raise exception 'facebook_resource_refresh_invalid_patch';end if;
 if fb_lifecycle_private.canonical_strings(p_patch->'scopes') is distinct from r.semantic_authority->'scopes' or (select fb_lifecycle_private.canonical_strings(jsonb_agg(p->>'id')) from jsonb_array_elements(p_patch->'pages') p) is distinct from r.semantic_authority->'pageIds' or (select count(*)<>count(distinct p->>'id') from jsonb_array_elements(p_patch->'pages') p) or exists(select 1 from jsonb_array_elements(p_patch->'pages') p where jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p->'id') is distinct from 'string' or nullif(p->>'id','') is null or jsonb_typeof(p->'name') is distinct from 'string' or length(p->>'accessToken')>16384 or exists(select 1 from jsonb_object_keys(p) k where k not in('id','name','accessToken')) or nullif(p->>'accessToken','') is null or nullif(p->>'name','') is null or jsonb_typeof(p->'accessToken') is distinct from 'string') then raise exception 'facebook_resource_refresh_semantics_changed';end if;
 -- Semantic receipts bind the exact credential output, not just a generic successful exchange.
 if not exists(select 1 from fb_lifecycle_private.refresh_children ch where ch.operation_id=r.id and ch.kind='exchange' and ch.evidence->>'tokenDigest'=encode(sha256(convert_to(p_patch->>'userAccessToken','UTF8')),'hex') and ch.evidence->>'expiresAt'=p_patch->>'expiresAt' and ch.evidence->'refreshedAt'=p_patch->'refreshedAt')
 or exists(select 1 from jsonb_array_elements(p_patch->'pages') page where not exists(select 1 from fb_lifecycle_private.refresh_children ch cross join lateral jsonb_array_elements(ch.evidence->'pageCredentials') proof where ch.operation_id=r.id and ch.kind in('accounts_page','page_detail') and proof->>'pageId'=page->>'id' and proof->>'tokenDigest'=encode(sha256(convert_to(page->>'accessToken','UTF8')),'hex') and proof->>'nameDigest'=encode(sha256(convert_to(page->>'name','UTF8')),'hex')))
 then raise exception 'facebook_resource_refresh_output_unbound';end if;
 merged:=c.credentials||p_patch;nextrow:=to_jsonb(c)||jsonb_build_object('credentials',merged);
 if fb_lifecycle_private.authority_hash('connections',to_jsonb(c)) is distinct from fb_lifecycle_private.authority_hash('connections',nextrow) then
 -- Only this fixed renewal entrypoint can emit this exact existing row-guard ticket.
 perform fb_lifecycle_private.ticket('connections',c.id::text,'credentials_cas',to_jsonb(c),nextrow);
 update public.connections set credentials=merged,updated_at=clock_timestamp() where id=c.id;
 update fb_lifecycle_private.grant_lineages set credential_generation=credential_generation+1 where id=(r.semantic_authority->>'lineageId')::uuid;
 update fb_lifecycle_private.connection_authority set credential_revision=credential_revision+1,credential_lineage_revision=(select credential_generation from fb_lifecycle_private.grant_lineages where id=(r.semantic_authority->>'lineageId')::uuid) where connection_id=c.id;
 end if;
 update fb_lifecycle_private.refresh_operations set state='committed' where id=r.id;update fb_lifecycle_private.operations set state='settled' where id=r.id;
 return jsonb_build_object('status','committed','credentials',merged);
end$$;
-- No automatic enrollment, public ticket issuer, or readiness change.
alter table fb_lifecycle_private.grant_lineages enable row level security;
alter table fb_lifecycle_private.key_authority enable row level security;
alter table fb_lifecycle_private.connection_authority enable row level security;
alter table fb_lifecycle_private.oauth_enrollment_proofs enable row level security;
revoke all on all tables in schema fb_lifecycle_private from public,anon,authenticated,service_role;
revoke all on all functions in schema fb_lifecycle_private from public,anon,authenticated,service_role;
revoke all on function public.fb_refresh_settle_child(uuid,uuid,text),public.fb_refresh_capture(uuid,text,text,text,uuid),public.fb_refresh_begin_child(uuid,uuid),public.fb_refresh_begin_child(uuid,uuid,text,text,integer),public.fb_refresh_record_semantic_child(uuid,uuid,text,text,integer,jsonb),public.fb_refresh_seal_children(uuid,uuid[]),public.fb_refresh_finish(uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.fb_refresh_settle_child(uuid,uuid,text),public.fb_refresh_capture(uuid,text,text,text,uuid),public.fb_refresh_begin_child(uuid,uuid),public.fb_refresh_begin_child(uuid,uuid,text,text,integer),public.fb_refresh_record_semantic_child(uuid,uuid,text,text,integer,jsonb),public.fb_refresh_seal_children(uuid,uuid[]),public.fb_refresh_finish(uuid,jsonb,text) to service_role;
