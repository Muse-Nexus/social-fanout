-- DISPOSABLE SOURCE INTEGRATION ONLY: one shared quota authority, no production migration.
-- Requires publish-quota.sql after the prior first-comment runtime preparation.
-- Owner/lineage/key locks always precede quota operations. No second usage writer.
create function first_comment_authority.quota_scope(r first_comment_authority.requests) returns jsonb language sql immutable set search_path=pg_catalog as $$
 select jsonb_build_object('keyId',r.key_id,'keyFingerprint',r.fingerprint,'ownerId',r.owner_id::text,'jobId',r.job_id,'kind','first_comment','commandKey',null,'platform','facebook')
$$;


create or replace function first_comment_authority.request_snapshot(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb,p_period timestamptz) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;c public.connections;pub public.connections;s jsonb;usage jsonb;e bigint;begin
 if p_request_key is null or p_request_key!~'^[!-~]{1,200}$' or jsonb_typeof(p_parent) is distinct from 'object' or p_parent->>'platform' is distinct from 'facebook' then return null;end if;
 -- Independently narrow this runtime lane before allocating any job/reservation.
 if octet_length(p_parent::text)>100000 or exists(select 1 from jsonb_object_keys(p_parent) f where f not in('accountId','connectionId','pageId','platform','provider','text','mediaUrls','scheduledAt','firstComment','connectorRetryPolicy'))
 or (p_parent ? 'mediaUrls' and (jsonb_typeof(p_parent->'mediaUrls') is distinct from 'array' or jsonb_array_length(p_parent->'mediaUrls')>1))
 or exists(select 1 from jsonb_array_elements(coalesce(p_parent->'mediaUrls','[]'::jsonb)) image where jsonb_typeof(image) is distinct from 'string' or length(image#>>'{}')>4096 or (image#>>'{}') !~* '^https://[^/?#@[:space:]]+/[^?#[:space:]]+\.(jpe?g|png|webp|gif)([?#][^[:space:]]*)?$' or (image#>>'{}') ~* '^https://([^/?#@[:space:]]+\.)?localhost(:[0-9]+)?(/|$)') then return null;end if;
 if first_comment_authority.lock_scope(p_owner,p_key,(p_parent#>>'{firstComment,commentsConnectionId}')::uuid,(p_parent->>'connectionId')::uuid,null) is not true then return null;end if;
 select * into k from public.api_keys where id=p_key;select * into c from public.connections where id=(p_parent#>>'{firstComment,commentsConnectionId}')::uuid;select * into pub from public.connections where id=(p_parent->>'connectionId')::uuid;
 s:=first_comment_authority.semantic(c.id);usage:=publish_quota_private.normalized_usage(k.usage,first_comment_authority.month_start(clock_timestamp()));select epoch into e from fb_lifecycle_private.owners where owner_id=p_owner;
 if k.key_fingerprint is distinct from p_fp or s is null or usage is null or pub.api_key_id is distinct from p_fp or pub.provider is distinct from 'meta' or pub.status is distinct from 'active' or c.api_key_id is distinct from p_fp or c.provider is distinct from 'facebook_comments' or c.status is distinct from 'active' then return null;end if;
 return jsonb_build_object('ownerId',p_owner,'keyId',p_key,'fingerprint',p_fp,'requestKey',p_request_key,'parent',p_parent,'billing',k.billing,'keyCreatedAt',publish_quota_private.iso(k.created_at),'policyHash',publish_quota_private.policy_for_locked_key(p_key)->>'policyHash','rawUsage',k.usage,'usage',usage,'period',p_period,'ownerEpoch',e,'semantic',s,'commentsHash',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),'publishingHash',fb_lifecycle_private.authority_hash('connections',to_jsonb(pub)),'reservations',publish_quota_private.reservation_summary(p_key));
end$$;

create or replace function first_comment_authority.request_inspect(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare prior jsonb;s jsonb;due timestamptz;period timestamptz;begin
 prior:=first_comment_authority.request_lookup(p_owner,p_key,p_fp,p_request_key,p_parent);if prior is not null then return prior;end if;
 due:=first_comment_authority.safe_time(p_parent->>'scheduledAt');period:=first_comment_authority.month_start(greatest(coalesce(due,clock_timestamp()),clock_timestamp()));
 s:=first_comment_authority.request_snapshot(p_owner,p_key,p_fp,p_request_key,p_parent,period);if s is null then return null;end if;
 return jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','billing',s->'billing','keyCreatedAt',s->'keyCreatedAt','policyHash',s->'policyHash','usage',s->'usage','observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'snapshotHash',first_comment_authority.digest(s),'reservationPeriod',period);
end$$;

create or replace function first_comment_authority.inspect_due(p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;s jsonb;period timestamptz:=first_comment_authority.month_start(clock_timestamp());begin
 if first_comment_authority.request_due(p_job) is null then return null;end if;select * into r from first_comment_authority.requests where job_id=p_job;
 if exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) then return jsonb_build_object('status','existing','receipt',first_comment_authority.request_receipt(p_job));end if;
 s:=first_comment_authority.request_snapshot(r.owner_id,r.key_id,r.fingerprint,r.request_key,r.parent_request,period);if s is null then return null;end if;
 return jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','billing',s->'billing','keyCreatedAt',s->'keyCreatedAt','policyHash',s->'policyHash','usage',s->'usage','observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'snapshotHash',first_comment_authority.digest(s),'reservationPeriod',period);
end$$;

drop function first_comment_authority.request_admit(uuid,text,text,text,jsonb,text,bigint,bigint,bigint);
drop function first_comment_authority.request_recheck(text,text,bigint,bigint,bigint);

create function first_comment_authority.request_admit(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb,p_snapshot_hash text,p_policy jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare prior jsonb;s jsonb;candidate jsonb;policy jsonb;qi jsonb;qa jsonb;r first_comment_authority.requests;period timestamptz;due timestamptz;job text:='fc_'||replace(gen_random_uuid()::text,'-','');intent text:='fci_'||replace(gen_random_uuid()::text,'-','');begin
 prior:=first_comment_authority.request_lookup(p_owner,p_key,p_fp,p_request_key,p_parent);if prior is not null then return prior;end if;
 due:=first_comment_authority.safe_time(p_parent->>'scheduledAt');period:=first_comment_authority.month_start(greatest(coalesce(due,clock_timestamp()),clock_timestamp()));
 s:=first_comment_authority.request_snapshot(p_owner,p_key,p_fp,p_request_key,p_parent,period);
 -- Recheck identity AFTER shared owner/key locks and BEFORE snapshot mismatch:
 -- another identical request may itself have changed the reservation snapshot.
 prior:=first_comment_authority.request_lookup(p_owner,p_key,p_fp,p_request_key,p_parent);if prior is not null then return prior;end if;
 if s is null or first_comment_authority.digest(s) is distinct from p_snapshot_hash then return jsonb_build_object('status','stale');end if;
 policy:=publish_quota_private.policy_for_locked_key(p_key);if publish_quota_private.policy_matches(p_policy,policy) is not true then return jsonb_build_object('status','capacity_denied');end if;
 if (due is null or due<=clock_timestamp()) and publish_quota_private.capacity_available(p_key,period,'facebook',policy) is not true then return jsonb_build_object('status','capacity_denied');end if;
 if publish_quota_private.admissions_open() is not true then return jsonb_build_object('status','unavailable','code','quota_hold');end if;
 insert into public.publish_jobs(id,api_key_id,account_id,platform,text,media_urls,scheduled_at,status,provider,original_request) values(job,p_key,p_parent->>'connectionId','facebook',p_parent->>'text',array(select jsonb_array_elements_text(coalesce(p_parent->'mediaUrls','[]'::jsonb))),due,'queued','pending',p_parent);
 candidate:=first_comment_authority.intent_candidate(p_owner,p_key,p_fp,intent,job,(p_parent->>'connectionId')::uuid,p_parent->>'pageId',(p_parent#>>'{firstComment,commentsConnectionId}')::uuid,p_parent#>>'{firstComment,text}',p_parent);
 if candidate is null then raise exception 'first_comment_request_invalid';end if;
 if first_comment_authority.admit_intent(p_owner,p_key,p_fp,intent,job,(p_parent->>'connectionId')::uuid,p_parent->>'pageId',(p_parent#>>'{firstComment,commentsConnectionId}')::uuid,p_parent#>>'{firstComment,text}',p_parent,first_comment_authority.digest(candidate)) is not true then raise exception 'first_comment_intent_not_admitted';end if;
 if due>clock_timestamp() then update public.publish_jobs set status='scheduled' where id=job;end if;
 insert into first_comment_authority.requests(owner_id,key_id,request_key,fingerprint,body_hash,parent_request,job_id,intent_id) values(p_owner,p_key,p_request_key,p_fp,first_comment_authority.digest(p_parent),p_parent,job,intent);
 if due is null or due<=clock_timestamp() then
 select * into r from first_comment_authority.requests where job_id=job;qi:=publish_quota_private.inspect_scope(first_comment_authority.quota_scope(r),p_parent);
 qa:=publish_quota_private.reserve(first_comment_authority.quota_scope(r),p_parent,qi->>'snapshotHash',p_policy);
 if qa->>'status' is distinct from 'reserved' then raise exception 'first_comment_quota_not_admitted';end if;end if;
 return jsonb_build_object('status','admitted','receipt',first_comment_authority.request_receipt(job));
end$$;

-- A due explicit command may be held without granting any publishing authority.
-- NULL token can decide only when no quota operation exists; never borrow another caller's token.
create function first_comment_authority.request_hold_due(p_job text,p_snapshot_hash text,p_reason text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r first_comment_authority.requests;s jsonb;decision jsonb;period timestamptz:=first_comment_authority.month_start(clock_timestamp());begin
 if p_reason is distinct from 'quota_billing_inactive' or first_comment_authority.request_due(p_job) is null then return jsonb_build_object('status','pending');end if;
 select * into r from first_comment_authority.requests where job_id=p_job;
 s:=first_comment_authority.request_snapshot(r.owner_id,r.key_id,r.fingerprint,r.request_key,r.parent_request,period);
 if s is null or first_comment_authority.digest(s) is distinct from p_snapshot_hash or exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) then return jsonb_build_object('status','pending');end if;
 decision:=publish_quota_private.reject_undispatched(first_comment_authority.quota_scope(r),r.parent_request,p_reason,null);
 return jsonb_build_object('status',case when decision->>'status'='rejected' then 'held' else 'pending' end);
end$$;

create function first_comment_authority.request_recheck(p_job text,p_snapshot_hash text,p_policy jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r first_comment_authority.requests;s jsonb;qi jsonb;qa jsonb;decision jsonb;op publish_quota_private.operations;period timestamptz:=first_comment_authority.month_start(clock_timestamp());begin
 if first_comment_authority.request_due(p_job) is null then return jsonb_build_object('status','not_due');end if;select * into r from first_comment_authority.requests where job_id=p_job;
 s:=first_comment_authority.request_snapshot(r.owner_id,r.key_id,r.fingerprint,r.request_key,r.parent_request,period);if s is null or first_comment_authority.digest(s) is distinct from p_snapshot_hash then return jsonb_build_object('status','stale');end if;
 if exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) then return jsonb_build_object('status','existing','receipt',first_comment_authority.request_receipt(p_job));end if;
 if publish_quota_private.policy_matches(p_policy,publish_quota_private.policy_for_locked_key(r.key_id)) is not true then return jsonb_build_object('status','capacity_denied');end if;
 qi:=publish_quota_private.inspect_scope(first_comment_authority.quota_scope(r),r.parent_request);if qi is null then return jsonb_build_object('status','stale');end if;
 qa:=publish_quota_private.reserve(first_comment_authority.quota_scope(r),r.parent_request,qi->>'snapshotHash',p_policy);
 if qa->>'status'='denied' and qa->>'code'='quota_capacity_exhausted' then
  decision:=publish_quota_private.reject_undispatched(first_comment_authority.quota_scope(r),r.parent_request,'quota_capacity_exhausted',null);
  return jsonb_build_object('status',case when decision->>'status'='rejected' then 'held' else 'pending' end);
 end if;
 op:=publish_quota_private.operation_for_job(r.key_id,r.job_id);
 if qa->>'status' not in('reserved','existing') or op.state is distinct from 'reserved' or op.ever_dispatched or op.expires_at<=clock_timestamp() then return jsonb_build_object('status','pending');end if;
 if publish_quota_private.capacity_available(r.key_id,period,'facebook',p_policy,op.operation_id) is not true then
  if qa->>'status' is distinct from 'reserved' then return jsonb_build_object('status','pending');end if;
  decision:=publish_quota_private.reject_undispatched(first_comment_authority.quota_scope(r),r.parent_request,'quota_capacity_exhausted',(qa->>'admissionToken')::uuid);
  return jsonb_build_object('status',case when decision->>'status'='rejected' then 'held' else 'pending' end);
 end if;
 update public.publish_jobs set status='queued' where id=p_job and status='scheduled';
 return jsonb_build_object('status','ready','receipt',first_comment_authority.request_receipt(p_job));end$$;
create or replace function first_comment_authority.request_dispatch_ready(p_job text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare r first_comment_authority.requests;op publish_quota_private.operations;policy jsonb;begin
 select * into r from first_comment_authority.requests where job_id=p_job;if not found or r.canceled_at is not null or first_comment_authority.request_due(p_job) is null then return false;end if;
 op:=publish_quota_private.operation_for_job(r.key_id,r.job_id);policy:=publish_quota_private.policy_for_locked_key(r.key_id);
 return op.state='reserved' and not op.ever_dispatched and op.expires_at>clock_timestamp() and policy->'allowed'='true'::jsonb and publish_quota_private.capacity_available(r.key_id,first_comment_authority.month_start(clock_timestamp()),'facebook',policy,op.operation_id);
end$$;
create or replace function first_comment_authority.admit_publication(p_owner uuid,p_key text,p_intent text,p_nonce uuid,p_snapshot_hash text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare v jsonb;r first_comment_authority.requests;op publish_quota_private.operations;qi jsonb;qd jsonb;policy jsonb;begin
 v:=first_comment_authority.inspect_publication_authority(p_owner,p_key,p_intent);select * into r from first_comment_authority.requests where owner_id=p_owner and key_id=p_key and intent_id=p_intent;
 if v is null or v->>'snapshotHash' is distinct from p_snapshot_hash or first_comment_authority.request_dispatch_ready(r.job_id) is not true then return null;end if;
 op:=publish_quota_private.operation_for_job(p_key,r.job_id);policy:=publish_quota_private.policy_for_locked_key(p_key);qi:=publish_quota_private.inspect_scope(first_comment_authority.quota_scope(r),r.parent_request);
 qd:=publish_quota_private.begin(op.operation_id,op.admission_token,qi->>'snapshotHash',policy);if qd->>'status' is distinct from 'dispatch' then return null;end if;
 v:=first_comment_authority.admit_publication_authority(p_owner,p_key,p_intent,p_nonce,p_snapshot_hash);
 if v is null then raise exception 'first_comment_authority_changed';end if;
 -- Shared quota lifetime may end sooner than the provider authority's lease.
 v:=jsonb_set(v,'{authority,admissionExpiresAt}',to_jsonb(least((v#>>'{authority,admissionExpiresAt}')::bigint,(qd->>'expiresAt')::bigint)));
 return v;
end$$;


create or replace function first_comment_authority.request_receipt(p_job text) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','ownerId',r.owner_id,'keyId',r.key_id,'keyFingerprint',r.fingerprint,'requestKey',r.request_key,'parentRequest',r.parent_request,'jobId',r.job_id,'intentId',r.intent_id,'reservationPeriod',c.period_start,'parentState',case when p.state='settled' then 'confirmed' when p.state in('dispatched','unknown') then 'unknown' else 'pending' end,'parentPostId',(select origin.post_id from first_comment_authority.publication_origins origin where origin.job_id=r.job_id and origin.owner_id=r.owner_id and origin.key_id=r.key_id),'canceled',r.canceled_at is not null,'commentState',case when r.canceled_at is not null then 'blocked' when a.state='confirmed' then 'confirmed' when a.state in('dispatched','unknown') then 'unknown' when a.state='canceled' then 'blocked' when p.state='settled' and not exists(select 1 from first_comment_authority.publication_origins origin where origin.job_id=r.job_id and origin.owner_id=r.owner_id and origin.key_id=r.key_id) then 'blocked' else 'pending' end,'accountingState',case when l.operation_id is not null then 'accounted' when o.operation_id is not null or exists(select 1 from first_comment_authority.accounting_obligations marker where marker.job_id=r.job_id) then 'pending' else 'unconfirmed' end)
 from first_comment_authority.requests r left join publish_quota_private.operations c on c.key_id=r.key_id and c.job_id=r.job_id and c.kind='first_comment' left join public.publish_jobs j on j.id=r.job_id left join first_comment_authority.publication_operations p on p.job_id=r.job_id left join first_comment_authority.attempts a on a.job_id=r.job_id left join publish_quota_private.operations o on o.operation_id=c.operation_id and o.state='accepted' left join publish_quota_private.accounting_entries l on l.operation_id=c.operation_id where r.job_id=p_job
$$;

create or replace function first_comment_authority.confirm_publication(p_owner uuid,p_key text,p_job text,p_nonce uuid,p_post text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare v jsonb;op publish_quota_private.operations;origin first_comment_authority.publication_origins;begin
 v:=first_comment_authority.confirm_publication_authority(p_owner,p_key,p_job,p_nonce,p_post);
 if v->>'publishOutcome'='confirmed' then insert into first_comment_authority.accounting_obligations(job_id,owner_id,key_id) select job_id,owner_id,key_id from first_comment_authority.requests where job_id=p_job and owner_id=p_owner and key_id=p_key on conflict do nothing;end if;
 op:=publish_quota_private.operation_for_job(p_key,p_job);
 -- Native/main publication truth commits independently of accounting failure.
 -- Never recreate erased receipt content through this accounting bridge.
 begin
 if v->>'publishOutcome'='unknown' and op.state in('dispatched','unknown') then perform publish_quota_private.unknown(op.operation_id,op.dispatch_token);
 elsif v->>'publishOutcome'='confirmed' then
 select * into origin from first_comment_authority.publication_origins where job_id=p_job and owner_id=p_owner and key_id=p_key and operation_id=p_nonce;
 if found and origin.post_id=p_post then perform publish_quota_private.accept(op.operation_id,op.dispatch_token,jsonb_build_object('provider','meta','providerPostId',origin.post_id,'status','published'));end if;
 end if;
 exception when others then null;end;
 return v;
end$$;
create or replace function first_comment_authority.request_account(p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r first_comment_authority.requests;i first_comment_authority.intents;op publish_quota_private.operations;origin first_comment_authority.publication_origins;settlement jsonb;begin
 select * into r from first_comment_authority.requests where job_id=p_job;if not found then return jsonb_build_object('status','scope_unavailable');end if;
 select * into i from first_comment_authority.intents where id=r.intent_id;if not found then return jsonb_build_object('status','scope_unavailable');end if;
 perform first_comment_authority.lock_settlement(i);op:=publish_quota_private.operation_for_job(r.key_id,r.job_id);
 if op.state='accounted' then return jsonb_build_object('status','accounted');end if;
 if not exists(select 1 from public.api_keys k join fb_lifecycle_private.owners o on o.owner_id=r.owner_id join auth.users u on u.id=o.owner_id where k.id=r.key_id and k.user_id=r.owner_id and k.key_fingerprint=r.fingerprint and o.phase='active' and u.deleted_at is null) then return jsonb_build_object('status','scope_unavailable');end if;
 select origin0.* into origin from first_comment_authority.publication_origins origin0 join first_comment_authority.publication_operations p on p.job_id=origin0.job_id and p.operation_id=origin0.operation_id and p.state='settled' where origin0.job_id=p_job and origin0.owner_id=r.owner_id and origin0.key_id=r.key_id and origin0.fingerprint=r.fingerprint;
 if not found then return jsonb_build_object('status','unconfirmed');end if;
 settlement:=publish_quota_private.accept(op.operation_id,op.dispatch_token,jsonb_build_object('provider','meta','providerPostId',origin.post_id,'status','published'));
 return jsonb_build_object('status',case when settlement->>'status'='accounted' then 'accounted' else 'pending' end);
end$$;
create or replace function first_comment_authority.request_account_due(p_limit integer,p_after_job text default null) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(job_id),'[]'::jsonb) from(select r.job_id from first_comment_authority.requests r join first_comment_authority.publication_origins origin on origin.job_id=r.job_id and origin.owner_id=r.owner_id and origin.key_id=r.key_id join publish_quota_private.operations op on op.job_id=r.job_id and op.key_id=r.key_id and op.kind='first_comment' and op.state in('dispatched','unknown','accepted') where p_after_job is null or r.job_id>p_after_job order by r.job_id limit case when p_limit between 1 and 100 then p_limit else 0 end) pending
$$;


create or replace function first_comment_authority.request_cancel(p_owner uuid,p_key text,p_fp text,p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;i first_comment_authority.intents;k public.api_keys;j public.publish_jobs;op publish_quota_private.operations;begin
 select * into r from first_comment_authority.requests where job_id=p_job and owner_id=p_owner and key_id=p_key and fingerprint=p_fp;if not found then return jsonb_build_object('status','unavailable');end if;
 select * into i from first_comment_authority.intents where id=r.intent_id;if not found then return jsonb_build_object('status','unavailable');end if;
 perform first_comment_authority.lock_settlement(i);select * into k from public.api_keys where id=p_key;select * into j from public.publish_jobs where id=p_job;
 if k.user_id is distinct from p_owner or k.key_fingerprint is distinct from p_fp or not exists(select 1 from fb_lifecycle_private.owners o join auth.users u on u.id=o.owner_id where o.owner_id=p_owner and o.phase='active' and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())) then return jsonb_build_object('status','unavailable');end if;
 select * into r from first_comment_authority.requests where job_id=p_job for update;
 if r.canceled_at is not null then return jsonb_build_object('status','canceled');end if;
 if j.api_key_id is distinct from p_key or first_comment_authority.request_hash(j) is distinct from i.request_hash or exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) or j.status not in('queued','scheduled') or j.status is null or j.provider_post_id is not null then return jsonb_build_object('status','pending');end if;
 update first_comment_authority.requests set canceled_at=clock_timestamp() where job_id=p_job;
 op:=publish_quota_private.operation_for_job(p_key,p_job);if op.operation_id is not null then
 if op.ever_dispatched or op.state not in('reserved','released') then raise exception 'first_comment_quota_already_dispatched';end if;perform publish_quota_private.cancel(op.operation_id,op.admission_token);end if;
 update public.publish_jobs set status='canceled',updated_at=clock_timestamp() where id=p_job;
 return jsonb_build_object('status','canceled');end$$;

-- Legacy capacity/usage tables remain empty historical fixture definitions only.
-- The content-free confirmed-parent obligation marker is retained; it is not a second
-- usage authority. No runtime function writes the old usage/capacity projections.
revoke all on all functions in schema first_comment_authority from public,anon,authenticated,service_role;
grant execute on function first_comment_authority.request_admit(uuid,text,text,text,jsonb,text,jsonb),first_comment_authority.request_recheck(text,text,jsonb),first_comment_authority.request_status_by_key(uuid,text,text,text),first_comment_authority.request_parent_due(integer,text),first_comment_authority.request_comment_due(integer,text),first_comment_authority.request_account_due(integer,text),first_comment_authority.request_cancel(uuid,text,text,text),first_comment_authority.request_status(uuid,text,text,text),first_comment_authority.request_inspect(uuid,text,text,text,jsonb),first_comment_authority.request_lookup(uuid,text,text,text,jsonb),first_comment_authority.request_due(text),first_comment_authority.inspect_due(text),first_comment_authority.request_account(text),first_comment_authority.request_capabilities(uuid,text,text),first_comment_authority.inspect_publication(uuid,text,text),first_comment_authority.admit_publication(uuid,text,text,uuid,text),first_comment_authority.confirm_publication(uuid,text,text,uuid,text),first_comment_authority.inspect_claim(uuid,text,text),first_comment_authority.claim(uuid,text,text,uuid,text),first_comment_authority.begin_dispatch(uuid,text,text,uuid),first_comment_authority.finish(uuid,text,text,uuid,text),first_comment_authority.cancel(uuid,text,text,uuid) to service_role;

-- Durable HOLD gates the existing authoritative comment operations after their
-- owner/resource locks, before any claim/dispatch mutation. Mode transitions take
-- only the private control row, never a lifecycle/key lock. Settlements stay allowed.
create or replace function first_comment_authority.claim(p_owner uuid,p_key text,p_intent text,p_nonce uuid,p_expected_hash text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$declare ctx jsonb;i first_comment_authority.intents;deadline timestamptz;begin
 ctx:=first_comment_authority.context(p_owner,p_key,p_intent,true);if ctx is null or p_expected_hash is distinct from first_comment_authority.digest(ctx) or p_nonce is null or first_comment_authority.unresolved((ctx#>>'{semanticBinding,lineageId}')::uuid) then return false;end if;
 if publish_quota_private.admissions_open() is not true then return false;end if;
 select * into i from first_comment_authority.intents where id=p_intent;deadline:=least(clock_timestamp()+interval '2 minutes',first_comment_authority.safe_time(ctx#>>'{connection,credentials,expiresAt}'));
 insert into first_comment_authority.attempts values(i.job_id,p_intent,p_owner,p_key,p_nonce,i.owner_epoch,p_expected_hash,'acquired',deadline,null) on conflict do nothing;if not found then return false;end if;
 insert into fb_lifecycle_private.operations values(p_nonce,p_owner,i.owner_epoch,'acquired',deadline);insert into fb_lifecycle_private.operation_resources values(p_nonce,i.connection_id,(i.semantic_binding->>'lineageId')::uuid,'first_comment');return true;
end$$;
create or replace function first_comment_authority.begin_dispatch(p_owner uuid,p_key text,p_intent text,p_nonce uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare ctx jsonb;a first_comment_authority.attempts;s jsonb;begin
 ctx:=first_comment_authority.context(p_owner,p_key,p_intent,true);if ctx is null then return null;end if;
 perform 1 from fb_lifecycle_private.operations where id=p_nonce for update;select * into a from first_comment_authority.attempts where nonce=p_nonce and owner_id=p_owner and key_id=p_key and intent_id=p_intent for update;
 if not found or a.state<>'acquired' or a.expires_at<=clock_timestamp() or not exists(select 1 from fb_lifecycle_private.operations where id=p_nonce and state='acquired') or first_comment_authority.unresolved((ctx#>>'{semanticBinding,lineageId}')::uuid,p_nonce) then return null;end if;
 if publish_quota_private.admissions_open() is not true then return null;end if;
 s:=fb_lifecycle_private.semantic_envelope((ctx#>>'{connection,id}')::uuid);
 update first_comment_authority.attempts set state='dispatched',dispatch_snapshot_hash=first_comment_authority.digest(ctx),expires_at=least(expires_at,first_comment_authority.safe_time(ctx#>>'{connection,credentials,expiresAt}')) where nonce=p_nonce returning * into a;update fb_lifecycle_private.operations set state='dispatched' where id=p_nonce;
 return jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','context',ctx,'billing',ctx#>'{key,billing}','observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'expiresAt',floor(extract(epoch from a.expires_at)*1000)::bigint,'authority',jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','customerOwnerId',p_owner,'providerFamily','facebook','epoch',a.epoch,'operationId',p_nonce,'keyRecordId',p_key,'keyFingerprint',ctx#>>'{key,fingerprint}','connectionId',ctx#>>'{connection,id}','grantVersion',ctx#>>'{connection,updatedAt}','authoritySnapshotHash',a.dispatch_snapshot_hash,'admissionExpiresAt',floor(extract(epoch from a.expires_at)*1000)::bigint,'semanticBinding',ctx->'semanticBinding','credentialRevision',s->'credentialRevision','lineageCredentialRevision',s->'lineageCredentialRevision'));
end$$;

revoke all on function first_comment_authority.request_hold_due(text,text,text) from public,anon,authenticated;
grant execute on function first_comment_authority.request_hold_due(text,text,text) to service_role;
