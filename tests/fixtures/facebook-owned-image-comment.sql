-- Disposable composed source proof ONLY. Requires first-comment shared quota and SF01 media overlays.
-- One parent operation, one shared quota identity. No registry expansion or production activation.
create schema owned_image_comment_private;
revoke all on schema owned_image_comment_private from public,anon,authenticated,service_role;
create function owned_image_comment_private.is_image(p jsonb) returns boolean language sql immutable set search_path=pg_catalog as $$select jsonb_typeof(p)='object' and p ? 'mediaAssetIds'$$;
create function owned_image_comment_private.shape(p jsonb) returns boolean language sql immutable set search_path=pg_catalog as $$select coalesce(
 jsonb_typeof(p)='object' and jsonb_typeof(p->'mediaAssetIds')='array' and jsonb_array_length(p->'mediaAssetIds')=1 and jsonb_typeof(p#>'{mediaAssetIds,0}')='string' and p#>>'{mediaAssetIds,0}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' and p->'mediaUrls'='[]'::jsonb and coalesce(p->'scheduledAt','null'::jsonb)='null'::jsonb and jsonb_typeof(p->'firstComment')='object' and p->>'platform'='facebook' and p->>'provider'='meta',false)$$;
-- Capture complete membership before locking any owner; revalidate, never take late owner locks.
create function owned_image_comment_private.lock_scope(p_owner uuid,p_key text,p_parent jsonb,p_job text default null) returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare ids uuid[];lineages uuid[];owners uuid[];before_members jsonb;after_members jsonb;v uuid;intent first_comment_authority.intents;d media_operations_private.dispatches;begin
 if owned_image_comment_private.shape(p_parent) is not true then return false;end if;
 ids:=array[(p_parent->>'connectionId')::uuid,(p_parent#>>'{firstComment,commentsConnectionId}')::uuid];
 select * into intent from first_comment_authority.intents where job_id=p_job;select * into d from media_operations_private.dispatches where job_id=p_job;
 select array_agg(distinct l order by l) into lineages from (select lineage_id l from fb_lifecycle_private.connection_authority where connection_id=any(ids) union select d.lineage_id union select (intent.semantic_binding->>'lineageId')::uuid) q where l is not null;
 select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id),'[]'::jsonb) into before_members from fb_lifecycle_private.connection_authority a where a.lineage_id=any(lineages);
 select array_agg(distinct owner_id order by owner_id) into owners from (select owner_id from fb_lifecycle_private.connection_authority where lineage_id=any(lineages) union select p_owner union select (jsonb_object_keys(coalesce(d.affected_epochs,'{}'::jsonb)))::uuid) q;
 foreach v in array owners loop perform 1 from fb_lifecycle_private.owners where owner_id=v for update;end loop;
 foreach v in array lineages loop perform 1 from fb_lifecycle_private.grant_lineages where id=v for update;end loop;
 select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id),'[]'::jsonb) into after_members from fb_lifecycle_private.connection_authority a where a.lineage_id=any(lineages);
 if after_members is distinct from before_members or exists(select 1 from fb_lifecycle_private.connection_authority where connection_id=any(ids) and not(lineage_id=any(lineages))) then raise exception 'owned_image_comment_scope_changed';end if;
 perform 1 from public.api_keys where id=p_key for update;
 for v in select distinct x from unnest(ids) x order by x loop perform 1 from public.connections where id=v for update;end loop;
 perform 1 from public.media_assets where id=(p_parent#>>'{mediaAssetIds,0}')::uuid for update;
 perform 1 from public.publish_jobs where id=p_job for update;
 return true;
end$$;
create function owned_image_comment_private.lock_job(p_key text,p_job text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;begin
 select * into r from first_comment_authority.requests where key_id=p_key and job_id=p_job;
 if not found then return false;end if;return owned_image_comment_private.lock_scope(r.owner_id,p_key,r.parent_request,p_job);end$$;

-- Read-only capability hint; intake/begin still lock and revalidate independently.
create function owned_image_comment_private.publishing_pair(p_owner uuid,p_key text,p_fp text,p_connection uuid,p_page text) returns boolean language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(exists(select 1 from public.api_keys k join public.connections c on c.api_key_id=k.key_fingerprint join fb_lifecycle_private.connection_authority a on a.connection_id=c.id join fb_lifecycle_private.grant_lineages l on l.id=a.lineage_id where k.id=p_key and k.user_id=p_owner and k.key_fingerprint=p_fp and k.revoked_at is null and c.id=p_connection and c.provider='meta' and c.status='active' and a.owner_id=p_owner and a.key_id=p_key and a.lane='publishing' and a.phase='active' and l.phase='active' and a.credential_lineage_revision=l.credential_generation and c.credentials->>'userId'=l.subject_id and p_page~'^[0-9]{1,40}$' and a.page_ids ? p_page and a.scopes ? 'pages_manage_posts' and first_comment_authority.safe_time(c.credentials->>'expiresAt')>clock_timestamp() and fb_lifecycle_private.canonical_strings(c.credentials->'scopes')=a.scopes and (select fb_lifecycle_private.canonical_strings(jsonb_agg(p->>'id')) from jsonb_array_elements(c.credentials->'pages') p)=a.page_ids and (select count(*) from jsonb_array_elements(c.credentials->'pages'))=(select count(distinct p->>'id') from jsonb_array_elements(c.credentials->'pages') p) and (select count(*) from jsonb_array_elements(c.credentials->'pages') p where p->>'id'=p_page and jsonb_typeof(p->'accessToken')='string' and length(p->>'accessToken') between 1 and 16384 and btrim(p->>'accessToken')<>'' and p->>'accessToken'!~'[[:cntrl:]]')=1 and media_operations_private.live_owner(p_owner) and not exists(select 1 from fb_lifecycle_private.connection_authority x where x.lineage_id=l.id and not media_operations_private.live_owner(x.owner_id))),false)
$$;

alter function first_comment_authority.request_snapshot(uuid,text,text,text,jsonb,timestamptz) rename to request_snapshot_without_owned_image;
create function first_comment_authority.request_snapshot(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb,p_period timestamptz) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare s jsonb;a public.media_assets;o media_operations_private.asset_origins;begin
 if owned_image_comment_private.is_image(p_parent) is not true then return first_comment_authority.request_snapshot_without_owned_image(p_owner,p_key,p_fp,p_request_key,p_parent,p_period);end if;
 if owned_image_comment_private.lock_scope(p_owner,p_key,p_parent) is not true then return null;end if;
 s:=first_comment_authority.request_snapshot_without_owned_image(p_owner,p_key,p_fp,p_request_key,p_parent-'mediaAssetIds',p_period);if s is null then return null;end if;
 a:=media_operations_private.asset_lock(p_key,(p_parent#>>'{mediaAssetIds,0}')::uuid);select * into o from media_operations_private.asset_origins where asset_id=a.id;
 if a.id is null or a.status is distinct from 'verified' or a.mime not in('image/jpeg','image/png') or a.cleanup_claim is not null or a.cleaned_at is not null or o.owner_id is distinct from p_owner or o.fingerprint is distinct from p_fp then return null;end if;
 if owned_image_comment_private.publishing_pair(p_owner,p_key,p_fp,(p_parent->>'connectionId')::uuid,p_parent->>'pageId') is not true then return null;end if;
 return s||jsonb_build_object('parent',p_parent,'ownedAsset',to_jsonb(a),'ownedOrigin',to_jsonb(o));end$$;
alter function first_comment_authority.request_admit(uuid,text,text,text,jsonb,text,jsonb) rename to request_admit_without_owned_image;
create function first_comment_authority.request_admit(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb,p_snapshot_hash text,p_policy jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare v jsonb;job text;begin
 v:=first_comment_authority.request_admit_without_owned_image(p_owner,p_key,p_fp,p_request_key,p_parent,p_snapshot_hash,p_policy);
 if owned_image_comment_private.is_image(p_parent) and v->>'status'='admitted' then
 job:=v#>>'{receipt,jobId}';update public.publish_jobs set provider='meta' where id=job and provider='pending';
 if public.pin_media_asset_job(p_key,(p_parent#>>'{mediaAssetIds,0}')::uuid,job) is not true then raise exception 'owned_image_comment_pin_failed';end if;
 end if;return v;end$$;

create or replace function media_operations_private.context(p_key text,p_job text,p_terminal boolean default false) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare j public.publish_jobs;c public.connections;k public.api_keys;a fb_lifecycle_private.connection_authority;old_a fb_lifecycle_private.connection_authority;ids uuid[];actual uuid[];sem jsonb;page text;cred jsonb;deadline timestamptz;begin
 select * into j from public.publish_jobs where id=p_job and api_key_id=p_key;if not found or j.provider is distinct from 'meta' or j.platform is distinct from 'facebook' then return null;end if;
 if j.original_request ? 'firstComment' then if owned_image_comment_private.lock_job(p_key,p_job) is not true or not exists(select 1 from first_comment_authority.requests r join first_comment_authority.intents i on i.id=r.intent_id where r.job_id=p_job and r.key_id=p_key and r.parent_request=j.original_request and r.canceled_at is null and i.request_hash=first_comment_authority.request_hash(j)) then return null;end if;if not p_terminal and not exists(select 1 from first_comment_authority.requests r where r.job_id=p_job and first_comment_authority.context(r.owner_id,p_key,r.intent_id,false) is not null) then return null;end if;end if;
 select * into old_a from fb_lifecycle_private.connection_authority where connection_id::text=j.account_id;if not found or old_a.key_id is distinct from p_key or old_a.lane is distinct from 'publishing' then return null;end if;
 perform fb_lifecycle_private.lock_lineage(old_a.lineage_id);
 select * into a from fb_lifecycle_private.connection_authority where connection_id=old_a.connection_id;if a.owner_id is distinct from old_a.owner_id or a.key_id is distinct from old_a.key_id or a.lineage_id is distinct from old_a.lineage_id then raise exception 'media_scope_changed';end if;
 if exists(select 1 from fb_lifecycle_private.connection_authority m where m.lineage_id=a.lineage_id and not media_operations_private.live_owner(m.owner_id)) then return null;end if;
 select * into k from public.api_keys where id=p_key for update;
 select * into c from public.connections where id=a.connection_id for update;
 if k.key_fingerprint is null or k.key_fingerprint!~'^[a-f0-9]{64}$' or k.user_id is distinct from a.owner_id or k.revoked_at is not null or c.api_key_id is distinct from k.key_fingerprint or c.provider is distinct from 'meta' or c.status is distinct from 'active' or a.phase is distinct from 'active' or not media_operations_private.live_owner(a.owner_id) or (select count(*) from public.api_keys where key_fingerprint=k.key_fingerprint)<>1 or not coalesce((public.fb_lifecycle_readiness()->>'strictGuards')::boolean,false) then return null;end if;
 sem:=first_comment_authority.semantic(c.id);if sem is null or a.credential_lineage_revision is distinct from (select credential_generation from fb_lifecycle_private.grant_lineages where id=a.lineage_id and phase='active') or c.credentials->>'userId' is distinct from sem->>'subjectId' then return null;end if;
 select array_agg(asset_id order by asset_id) into ids from public.media_asset_job_refs where job_id=p_job;if cardinality(ids) is distinct from 1 then return null;end if;
 perform 1 from public.media_assets where id=any(ids) order by id for update;
 select * into j from public.publish_jobs where id=p_job for update;
 select array_agg(asset_id order by asset_id) into actual from public.media_asset_job_refs where job_id=p_job;
 if actual is distinct from ids or j.api_key_id is distinct from k.id or j.account_id is distinct from c.id::text or j.provider is distinct from 'meta' or j.platform is distinct from 'facebook' or (not p_terminal and j.status is distinct from 'queued') or cardinality(j.media_urls)>0 or coalesce(j.original_request->'mediaUrls','[]'::jsonb)<>'[]'::jsonb or jsonb_typeof(j.original_request->'mediaAssetIds') is distinct from 'array' or j.original_request->'mediaAssetIds' is distinct from to_jsonb(ids) then return null;end if;
 if j.original_request->>'connectionId' is distinct from c.id::text or j.original_request->>'accountId' is distinct from c.id::text or j.original_request->>'provider' is distinct from 'meta' or j.original_request->>'platform' is distinct from 'facebook' or j.original_request->>'text' is distinct from j.text then return null;end if;
 page:=j.original_request->>'pageId';if page is null or page!~'^[0-9]{1,40}$' or not a.page_ids ? page or not a.scopes ? 'pages_manage_posts' then return null;end if;
 if exists(select 1 from public.media_assets m left join media_operations_private.asset_origins o on o.asset_id=m.id where m.id=any(ids) and (o.asset_id is null or o.owner_id is distinct from k.user_id or o.key_id is distinct from k.id or o.fingerprint is distinct from k.key_fingerprint or not media_operations_private.asset_authority_current(o) or m.owner_key_id is distinct from k.id or m.mime not in('image/jpeg','image/png') or m.status is distinct from 'verified' or m.cleaned_at is not null or m.cleanup_claim is not null)) then return null;end if;
 if jsonb_typeof(c.credentials->'pages') is distinct from 'array' or jsonb_typeof(c.credentials->'scopes') is distinct from 'array' then return null;end if;
 if (select count(*) from jsonb_array_elements(c.credentials->'pages') value where value->>'id'=page)<>1 or fb_lifecycle_private.canonical_strings(c.credentials->'scopes') is distinct from fb_lifecycle_private.canonical_strings(a.scopes) then return null;end if;
 if (select count(*) from jsonb_array_elements(c.credentials->'pages'))<>(select count(distinct value->>'id') from jsonb_array_elements(c.credentials->'pages')) or fb_lifecycle_private.canonical_strings((select jsonb_agg(value->>'id') from jsonb_array_elements(c.credentials->'pages'))) is distinct from fb_lifecycle_private.canonical_strings(a.page_ids) then return null;end if;
 select value into cred from jsonb_array_elements(c.credentials->'pages') where value->>'id'=page;
 if cred is null or jsonb_typeof(cred->'accessToken') is distinct from 'string' or length(cred->>'accessToken') not between 1 and 16384 or btrim(cred->>'accessToken')='' or cred->>'accessToken' ~ '[[:cntrl:]]' then return null;end if;
 deadline:=first_comment_authority.safe_time(c.credentials->>'expiresAt');if deadline is null or deadline<=clock_timestamp() then return null;end if;deadline:=least(clock_timestamp()+interval '2 minutes',deadline);
 return jsonb_build_object('ownerKeyId',k.id,'customerOwnerId',k.user_id,'keyFingerprint',k.key_fingerprint,'jobId',j.id,'provider','meta','platform','facebook','connectionId',c.id,'accountId',c.id,'nativeTargetId',page,'requestDigest',first_comment_authority.request_hash(j),'authorityDigest',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),'assetIds',to_jsonb(ids),'assets',(select jsonb_agg(public.media_asset_json(m)) from public.media_assets m where m.id=any(ids)),'expiresAt',floor(extract(epoch from deadline)*1000),'epoch',(select epoch from fb_lifecycle_private.owners where owner_id=k.user_id),'lineageId',a.lineage_id,'semantic',sem,'affectedEpochs',(select jsonb_object_agg(o.owner_id::text,o.epoch) from fb_lifecycle_private.owners o where o.owner_id in(select owner_id from fb_lifecycle_private.connection_authority where lineage_id=a.lineage_id)),'credentials',jsonb_build_object('pageAccessToken',cred->>'accessToken'),'request',j.original_request);
end$$;

alter function public.begin_media_dispatch(text,text,uuid) set schema owned_image_comment_private;
alter function owned_image_comment_private.begin_media_dispatch(text,text,uuid) rename to begin_media_dispatch_base;
create function public.begin_media_dispatch(p_owner text,p_job text,p_claim uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 if exists(select 1 from public.publish_jobs where id=p_job and original_request ? 'firstComment') then return null;end if;
 return owned_image_comment_private.begin_media_dispatch_base(p_owner,p_job,p_claim);end$$;
alter function first_comment_authority.admit_publication(uuid,text,text,uuid,text) rename to admit_publication_without_owned_image;
create function first_comment_authority.admit_publication(p_owner uuid,p_key text,p_intent text,p_nonce uuid,p_snapshot_hash text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 if exists(select 1 from first_comment_authority.requests where intent_id=p_intent and parent_request ? 'mediaAssetIds') then return null;end if;
 return first_comment_authority.admit_publication_without_owned_image(p_owner,p_key,p_intent,p_nonce,p_snapshot_hash);end$$;
create function public.inspect_owned_image_comment(p_owner text,p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;ctx jsonb;media jsonb;begin
 if owned_image_comment_private.lock_job(p_owner,p_job) is not true then return null;end if;
 select * into r from first_comment_authority.requests where key_id=p_owner and job_id=p_job and canceled_at is null;if not found then return null;end if;
 ctx:=first_comment_authority.context(r.owner_id,p_owner,r.intent_id,false);media:=media_operations_private.context(p_owner,p_job);
 if ctx is null or media is null or exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) then return null;end if;
 return jsonb_build_object('protocolVersion',2,'billing',ctx#>'{key,billing}','observedAt',floor(extract(epoch from clock_timestamp())*1000),'snapshotHash',first_comment_authority.digest(jsonb_build_object('context',ctx,'media',media-'expiresAt')));end$$;
create function public.begin_owned_image_comment(p_owner text,p_job text,p_claim uuid,p_snapshot_hash text,p_entitlement_expires_at bigint) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare deadline bigint;billing jsonb;bound timestamptz;v jsonb;r first_comment_authority.requests;i first_comment_authority.intents;q publish_quota_private.operations;qi jsonb;qd jsonb;d media_operations_private.dispatches;begin
 v:=public.inspect_owned_image_comment(p_owner,p_job);if v is null or v->>'snapshotHash' is distinct from p_snapshot_hash then return null;end if;
 billing:=v->'billing';deadline:=least(p_entitlement_expires_at,floor(extract(epoch from clock_timestamp())*1000)::bigint+120000);
 if billing->>'plan'='free' and billing->>'source'<>'internal' and billing ? 'trialExpiresAt' then bound:=first_comment_authority.safe_time(billing->>'trialExpiresAt');if bound is null then return null;end if;deadline:=least(deadline,floor(extract(epoch from bound)*1000)::bigint);end if;if billing->>'status'='past_due' and billing ? 'graceUntil' then bound:=first_comment_authority.safe_time(billing->>'graceUntil');if bound is null then return null;end if;deadline:=least(deadline,floor(extract(epoch from bound)*1000)::bigint);end if;
 if p_entitlement_expires_at is null or p_entitlement_expires_at<0 or p_entitlement_expires_at>8640000000000000 or deadline<=floor(extract(epoch from clock_timestamp())*1000) then return null;end if;
 select * into r from first_comment_authority.requests where key_id=p_owner and job_id=p_job;select * into i from first_comment_authority.intents where id=r.intent_id;
 select * into d from media_operations_private.dispatches where job_id=p_job and claim=p_claim for update;
 if not found or d.state<>'admitted' or not exists(select 1 from media_operations_private.signing where operation_id=p_claim and state='issued' and expires_at>clock_timestamp()) then return null;end if;
 q:=publish_quota_private.operation_for_job(p_owner,p_job);if q.kind is distinct from 'first_comment' then return null;end if;
 qi:=publish_quota_private.inspect_scope(first_comment_authority.quota_scope(r),r.parent_request);
 qd:=publish_quota_private.begin(q.operation_id,q.admission_token,qi->>'snapshotHash',publish_quota_private.policy_for_locked_key(p_owner));if qd->>'status' is distinct from 'dispatch' then return null;end if;
 v:=owned_image_comment_private.begin_media_dispatch_base(p_owner,p_job,p_claim);if v is null then raise exception 'owned_image_comment_native_admission_changed';end if;
 insert into first_comment_authority.publication_operations values(p_job,i.id,p_claim,r.owner_id,p_owner,d.epoch,d.authority_hash,d.request_hash,'dispatched',null);
 update media_operations_private.dispatches set expires_at=least(expires_at,to_timestamp(deadline::numeric/1000)) where job_id=p_job;v:=jsonb_set(v,'{expiresAt}',to_jsonb(least((v->>'expiresAt')::bigint,deadline)));
 return v;end$$;

alter function public.settle_media_receipt_read(text,text,uuid,integer,jsonb) set schema owned_image_comment_private;
alter function owned_image_comment_private.settle_media_receipt_read(text,text,uuid,integer,jsonb) rename to settle_media_receipt_read_base;
create function public.settle_media_receipt_read(p_owner text,p_job text,p_claim uuid,p_revision integer,p_outcome jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;i first_comment_authority.intents;d media_operations_private.dispatches;v jsonb;ctx jsonb;op first_comment_authority.publication_operations;begin
 select * into r from first_comment_authority.requests where key_id=p_owner and job_id=p_job and parent_request ? 'mediaAssetIds';
 if found then perform owned_image_comment_private.lock_job(p_owner,p_job);end if;
 v:=owned_image_comment_private.settle_media_receipt_read_base(p_owner,p_job,p_claim,p_revision,p_outcome);
 if r.job_id is null or v->>'state' not in('published','settled_erased') then return v;end if;
 select * into i from first_comment_authority.intents where id=r.intent_id;select * into d from media_operations_private.dispatches where job_id=p_job;
 select * into op from first_comment_authority.publication_operations where job_id=p_job and operation_id=d.operation_id for update;
 if not found then raise exception 'owned_image_comment_parent_binding_missing';end if;
 if op.state='settled' then return v;end if;
 if v->>'state'='published' then
 ctx:=first_comment_authority.context(r.owner_id,p_owner,i.id,false);
 if ctx is not null and r.canceled_at is null and op.request_hash=i.request_hash and d.request_hash=i.request_hash and d.receipt_id=p_outcome->>'nativeReceiptId' and d.page_id=i.page_id then
 insert into first_comment_authority.publication_origins values(p_job,r.owner_id,p_owner,r.fingerprint,i.page_id,d.receipt_id,d.operation_id,i.request_hash,clock_timestamp()) on conflict do nothing;
 end if;end if;
 update first_comment_authority.publication_operations set state='settled',receipt_hash=case when v->>'state'='published' then encode(sha256(convert_to(d.receipt_id,'UTF8')),'hex') else null end where job_id=p_job;
 -- Native quota acceptance was already committed with its original queued receipt. Never replace it.
 return v;end$$;

alter function first_comment_authority.request_account(text) rename to request_account_without_owned_image;
create function first_comment_authority.request_account(p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;q publish_quota_private.operations;v jsonb;begin
 select * into r from first_comment_authority.requests where job_id=p_job and parent_request ? 'mediaAssetIds';if not found then return first_comment_authority.request_account_without_owned_image(p_job);end if;
 perform owned_image_comment_private.lock_job(r.key_id,p_job);q:=publish_quota_private.operation_for_job(r.key_id,p_job);
 if q.kind is distinct from 'first_comment' or q.state not in('accepted','accounted') or q.provider_receipt is null then return jsonb_build_object('status','unconfirmed');end if;
 v:=publish_quota_private.accept(q.operation_id,q.dispatch_token,q.provider_receipt);return jsonb_build_object('status',case when v->>'status'='accounted' then 'accounted' else 'pending' end);end$$;
-- Revoke relocated/internal entrypoints: no service bypass of combined authority.
revoke all on all functions in schema owned_image_comment_private from public,anon,authenticated,service_role;
revoke all on function first_comment_authority.request_snapshot_without_owned_image(uuid,text,text,text,jsonb,timestamptz),first_comment_authority.request_admit_without_owned_image(uuid,text,text,text,jsonb,text,jsonb),first_comment_authority.admit_publication_without_owned_image(uuid,text,text,uuid,text),first_comment_authority.request_account_without_owned_image(text) from public,anon,authenticated,service_role;
revoke all on function public.inspect_owned_image_comment(text,text),public.begin_owned_image_comment(text,text,uuid,text,bigint),public.begin_media_dispatch(text,text,uuid),public.settle_media_receipt_read(text,text,uuid,integer,jsonb),first_comment_authority.request_admit(uuid,text,text,text,jsonb,text,jsonb),first_comment_authority.admit_publication(uuid,text,text,uuid,text),first_comment_authority.request_account(text) from public,anon,authenticated;
grant execute on function public.inspect_owned_image_comment(text,text),public.begin_owned_image_comment(text,text,uuid,text,bigint),public.begin_media_dispatch(text,text,uuid),public.settle_media_receipt_read(text,text,uuid,integer,jsonb),first_comment_authority.request_admit(uuid,text,text,text,jsonb,text,jsonb),first_comment_authority.admit_publication(uuid,text,text,uuid,text),first_comment_authority.request_account(text) to service_role;
-- Status derives acceptance only from the exact durable media receipt, not from a returned HTTP202.
alter function first_comment_authority.request_receipt(text) rename to request_receipt_without_owned_image;
create function first_comment_authority.request_receipt(p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare v jsonb;d media_operations_private.dispatches;begin
 v:=first_comment_authority.request_receipt_without_owned_image(p_job);if v is null or not(v->'parentRequest' ? 'mediaAssetIds') then return v;end if;
 select * into d from media_operations_private.dispatches where job_id=p_job;
 if d.state='accepted' and d.receipt_id is not null then v:=jsonb_set(v,'{parentState}','"accepted"');end if;return v;end$$;
alter function first_comment_authority.confirm_publication(uuid,text,text,uuid,text) rename to confirm_publication_without_owned_image;
create function first_comment_authority.confirm_publication(p_owner uuid,p_key text,p_job text,p_nonce uuid,p_post text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 if exists(select 1 from first_comment_authority.requests where job_id=p_job and parent_request ? 'mediaAssetIds') then return jsonb_build_object('status','unavailable','publishOutcome','unconfirmed','retryAllowed',false);end if;
 return first_comment_authority.confirm_publication_without_owned_image(p_owner,p_key,p_job,p_nonce,p_post);end$$;
alter function first_comment_authority.request_cancel(uuid,text,text,text) rename to request_cancel_without_owned_image;
create function first_comment_authority.request_cancel(p_owner uuid,p_key text,p_fp text,p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;d media_operations_private.dispatches;v jsonb;begin
 select * into r from first_comment_authority.requests where job_id=p_job and key_id=p_key and owner_id=p_owner and fingerprint=p_fp and parent_request ? 'mediaAssetIds';
 if found then perform owned_image_comment_private.lock_job(p_key,p_job);end if;
 v:=first_comment_authority.request_cancel_without_owned_image(p_owner,p_key,p_fp,p_job);
 if r.job_id is not null and v->>'status'='canceled' then
 select * into d from media_operations_private.dispatches where job_id=p_job;
 if d.state='admitted' then if public.abort_media_dispatch(p_key,p_job,d.claim) is not true then raise exception 'owned_image_comment_cancel_uncertain';end if;end if;
 delete from public.media_asset_job_refs where job_id=p_job;
 end if;return v;end$$;
revoke all on function first_comment_authority.request_receipt_without_owned_image(text),first_comment_authority.confirm_publication_without_owned_image(uuid,text,text,uuid,text),first_comment_authority.request_cancel_without_owned_image(uuid,text,text,text) from public,anon,authenticated,service_role;
revoke all on function first_comment_authority.request_receipt(text),first_comment_authority.confirm_publication(uuid,text,text,uuid,text),first_comment_authority.request_cancel(uuid,text,text,text) from public,anon,authenticated;
grant execute on function first_comment_authority.confirm_publication(uuid,text,text,uuid,text),first_comment_authority.request_cancel(uuid,text,text,text) to service_role;

revoke all on function first_comment_authority.request_snapshot(uuid,text,text,text,jsonb,timestamptz),first_comment_authority.request_receipt(text) from public,anon,authenticated,service_role;

-- Acquired/signing/unknown media claims are permanent once-per-job: never parent-drain candidates.
create or replace function first_comment_authority.request_parent_due(p_limit integer,p_after_job text default null) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(first_comment_authority.request_receipt(job_id)),'[]'::jsonb) from (
 select r.job_id from first_comment_authority.requests r join first_comment_authority.intents i on i.id=r.intent_id join public.publish_jobs j on j.id=r.job_id and j.api_key_id=r.key_id and j.status in('queued','scheduled') and j.provider_post_id is null join public.api_keys k on k.id=r.key_id and k.user_id=r.owner_id and k.key_fingerprint=r.fingerprint and k.revoked_at is null join fb_lifecycle_private.owners o on o.owner_id=r.owner_id and o.phase='active' and o.epoch=i.owner_epoch join auth.users u on u.id=r.owner_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())
 where (p_after_job is null or r.job_id>p_after_job) and r.canceled_at is null and coalesce(first_comment_authority.safe_time(r.parent_request->>'scheduledAt'),'-infinity'::timestamptz)<=clock_timestamp() and first_comment_authority.request_hash(j)=i.request_hash and not exists(select 1 from first_comment_authority.publication_operations p where p.job_id=r.job_id) and (not(r.parent_request ? 'mediaAssetIds') or not exists(select 1 from media_operations_private.dispatches d where d.job_id=r.job_id))
 order by r.job_id limit case when p_limit between 1 and 25 then p_limit else 0 end) pending
$$;

alter function first_comment_authority.request_capabilities(uuid,text,text) rename to request_capabilities_without_owned_image;
create function first_comment_authority.request_capabilities(p_owner uuid,p_key text,p_fp text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare v jsonb;targets jsonb;begin
 v:=first_comment_authority.request_capabilities_without_owned_image(p_owner,p_key,p_fp);
 select coalesce(jsonb_agg(t||jsonb_build_object('ownedImage',owned_image_comment_private.publishing_pair(p_owner,p_key,p_fp,(t->>'publishingConnectionId')::uuid,t->>'pageId'))),'[]'::jsonb) into targets from jsonb_array_elements(v->'targets') t;
 return jsonb_set(v,'{targets}',targets);end$$;
revoke all on function first_comment_authority.request_capabilities_without_owned_image(uuid,text,text),owned_image_comment_private.publishing_pair(uuid,text,text,uuid,text) from public,anon,authenticated,service_role;
revoke all on function first_comment_authority.request_capabilities(uuid,text,text) from public,anon,authenticated;
grant execute on function first_comment_authority.request_capabilities(uuid,text,text) to service_role;
