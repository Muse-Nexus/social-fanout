-- Default-OFF runtime preparation only. Requires integrated protocol2 fixture.
-- Legacy usage writers are NOT yet coordinated; coverage remains false.
create table first_comment_authority.requests(owner_id uuid not null,key_id text not null,request_key text not null,fingerprint text not null,body_hash text not null,parent_request jsonb not null,job_id text not null unique,intent_id text not null unique,created_at timestamptz not null default clock_timestamp(),canceled_at timestamptz,primary key(owner_id,key_id,request_key));
create table first_comment_authority.capacity_reservations(job_id text primary key,owner_id uuid not null,key_id text not null,period_start timestamptz not null,trial_reserved boolean not null,state text not null check(state in('reserved','accounted','released')),dispatch_checked_at timestamptz);
create table first_comment_authority.accounting_obligations(job_id text primary key,owner_id uuid not null,key_id text not null,created_at timestamptz not null default clock_timestamp());
create table first_comment_authority.usage_ledger(job_id text primary key,owner_id uuid not null,key_id text not null,period_start timestamptz not null,trial_counted boolean not null,accounted_at timestamptz not null default clock_timestamp());
create function first_comment_authority.month_start(t timestamptz) returns timestamptz language sql immutable set search_path=pg_catalog as $$select date_trunc('month',t at time zone 'UTC') at time zone 'UTC'$$;
create function first_comment_authority.normalized_usage(v jsonb,p_period timestamptz) returns jsonb language plpgsql stable set search_path=pg_catalog as $$declare n numeric:=0;trial numeric:=0;platforms jsonb:='[]';begin
 if v is not null and jsonb_typeof(v)<>'object' then return null;end if;
 if v ? 'trialPublishAttempts' then if jsonb_typeof(v->'trialPublishAttempts')<>'number' then return null;end if;trial:=(v->>'trialPublishAttempts')::numeric;if trial<0 or trial>9007199254740991 then return null;end if;trial:=trunc(trial);end if;
 if v->>'periodStart'=to_char(p_period at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') then
 if v ? 'publishAttempts' then if jsonb_typeof(v->'publishAttempts')<>'number' then return null;end if;n:=(v->>'publishAttempts')::numeric;if n<0 or n>9007199254740991 then return null;end if;n:=trunc(n);end if;
 if v ? 'platformTypes' then if jsonb_typeof(v->'platformTypes')<>'array' or exists(select 1 from jsonb_array_elements(v->'platformTypes') x where jsonb_typeof(x)<>'string') then return null;end if;platforms:=fb_lifecycle_private.canonical_strings(v->'platformTypes');end if;
 end if;
 return jsonb_build_object('periodStart',to_char(p_period at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'publishAttempts',n,'platformTypes',platforms,'trialPublishAttempts',trial);
end$$;
create function first_comment_authority.request_receipt(p_job text) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','ownerId',r.owner_id,'keyId',r.key_id,'keyFingerprint',r.fingerprint,'requestKey',r.request_key,'parentRequest',r.parent_request,'jobId',r.job_id,'intentId',r.intent_id,'reservationPeriod',c.period_start,'parentState',case when p.state='settled' then 'confirmed' when p.state in('dispatched','unknown') then 'unknown' else 'pending' end,'parentPostId',(select origin.post_id from first_comment_authority.publication_origins origin where origin.job_id=r.job_id and origin.owner_id=r.owner_id and origin.key_id=r.key_id),'canceled',r.canceled_at is not null,'commentState',case when r.canceled_at is not null then 'blocked' when a.state='confirmed' then 'confirmed' when a.state in('dispatched','unknown') then 'unknown' when a.state='canceled' then 'blocked' when p.state='settled' and not exists(select 1 from first_comment_authority.publication_origins origin where origin.job_id=r.job_id and origin.owner_id=r.owner_id and origin.key_id=r.key_id) then 'blocked' else 'pending' end,'accountingState',case when l.job_id is not null then 'accounted' when o.job_id is not null then 'pending' else 'unconfirmed' end)
 from first_comment_authority.requests r left join first_comment_authority.capacity_reservations c on c.job_id=r.job_id left join public.publish_jobs j on j.id=r.job_id left join first_comment_authority.publication_operations p on p.job_id=r.job_id left join first_comment_authority.attempts a on a.job_id=r.job_id left join first_comment_authority.accounting_obligations o on o.job_id=r.job_id left join first_comment_authority.usage_ledger l on l.job_id=r.job_id where r.job_id=p_job
$$;
create function first_comment_authority.request_lookup(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;begin
 select r0.* into r from first_comment_authority.requests r0 join public.api_keys k on k.id=r0.key_id and k.user_id=p_owner and k.key_fingerprint=p_fp where r0.owner_id=p_owner and r0.key_id=p_key and r0.request_key=p_request_key;if not found then return null;end if;
 if r.fingerprint is distinct from p_fp or r.body_hash is distinct from first_comment_authority.digest(p_parent) then return jsonb_build_object('status','conflict');end if;
 return jsonb_build_object('status','existing','receipt',first_comment_authority.request_receipt(r.job_id));end$$;
create function first_comment_authority.request_snapshot(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb,p_period timestamptz) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare k public.api_keys;c public.connections;pub public.connections;s jsonb;usage jsonb;e bigint;begin
 if p_request_key is null or p_request_key!~'^[!-~]{1,200}$' or jsonb_typeof(p_parent) is distinct from 'object' or p_parent->>'platform' is distinct from 'facebook' then return null;end if;
 -- Independently narrow this runtime lane before allocating any job/reservation.
 if octet_length(p_parent::text)>100000 or exists(select 1 from jsonb_object_keys(p_parent) f where f not in('accountId','connectionId','pageId','platform','provider','text','mediaUrls','scheduledAt','firstComment','connectorRetryPolicy'))
 or (p_parent ? 'mediaUrls' and (jsonb_typeof(p_parent->'mediaUrls') is distinct from 'array' or jsonb_array_length(p_parent->'mediaUrls')>1))
 or exists(select 1 from jsonb_array_elements(coalesce(p_parent->'mediaUrls','[]'::jsonb)) image where jsonb_typeof(image) is distinct from 'string' or length(image#>>'{}')>4096 or (image#>>'{}') !~* '^https://[^/?#@[:space:]]+/[^?#[:space:]]+\.(jpe?g|png|webp|gif)([?#][^[:space:]]*)?$' or (image#>>'{}') ~* '^https://([^/?#@[:space:]]+\.)?localhost(:[0-9]+)?(/|$)') then return null;end if;
 if first_comment_authority.lock_scope(p_owner,p_key,(p_parent#>>'{firstComment,commentsConnectionId}')::uuid,(p_parent->>'connectionId')::uuid,null) is not true then return null;end if;
 select * into k from public.api_keys where id=p_key;select * into c from public.connections where id=(p_parent#>>'{firstComment,commentsConnectionId}')::uuid;select * into pub from public.connections where id=(p_parent->>'connectionId')::uuid;
 s:=first_comment_authority.semantic(c.id);usage:=first_comment_authority.normalized_usage(k.usage,first_comment_authority.month_start(clock_timestamp()));select epoch into e from fb_lifecycle_private.owners where owner_id=p_owner;
 if k.key_fingerprint is distinct from p_fp or s is null or usage is null or pub.api_key_id is distinct from p_fp or pub.provider is distinct from 'meta' or pub.status is distinct from 'active' or c.api_key_id is distinct from p_fp or c.provider is distinct from 'facebook_comments' or c.status is distinct from 'active' then return null;end if;
 return jsonb_build_object('ownerId',p_owner,'keyId',p_key,'fingerprint',p_fp,'requestKey',p_request_key,'parent',p_parent,'billing',k.billing,'rawUsage',k.usage,'usage',usage,'period',p_period,'ownerEpoch',e,'semantic',s,'commentsHash',fb_lifecycle_private.authority_hash('connections',to_jsonb(c)),'publishingHash',fb_lifecycle_private.authority_hash('connections',to_jsonb(pub)),'reservations',(select coalesce(jsonb_agg(to_jsonb(r) order by r.job_id),'[]'::jsonb) from first_comment_authority.capacity_reservations r where r.key_id=p_key));
end$$;
create function first_comment_authority.capacity_available(p_key text,p_period timestamptz,p_usage jsonb,p_monthly bigint,p_platform bigint,p_trial bigint,p_except text default null) returns boolean language plpgsql stable security definer set search_path=pg_catalog as $$declare pending bigint;trial_pending bigint;used numeric;platforms jsonb;begin
 if (p_monthly is not null and (p_monthly<0 or p_monthly>9007199254740991)) or (p_platform is not null and (p_platform<0 or p_platform>9007199254740991)) or (p_trial is not null and (p_trial<0 or p_trial>9007199254740991)) then return false;end if;
 select count(*) into pending from first_comment_authority.capacity_reservations where key_id=p_key and period_start=p_period and state='reserved' and job_id is distinct from p_except;
 select count(*) into trial_pending from first_comment_authority.capacity_reservations where key_id=p_key and trial_reserved and state='reserved' and job_id is distinct from p_except;
 used:=case when p_period=first_comment_authority.month_start(clock_timestamp()) then (p_usage->>'publishAttempts')::numeric else 0 end;
 platforms:=case when p_period=first_comment_authority.month_start(clock_timestamp()) then p_usage->'platformTypes' else '[]'::jsonb end;
 return (p_monthly is null or used+pending<p_monthly) and (p_platform is null or jsonb_array_length(fb_lifecycle_private.canonical_strings(platforms||'["facebook"]'::jsonb))<=p_platform) and (p_trial is null or (p_usage->>'trialPublishAttempts')::numeric+trial_pending<p_trial);
end$$;
create function first_comment_authority.request_inspect(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare prior jsonb;s jsonb;due timestamptz;period timestamptz;begin
 prior:=first_comment_authority.request_lookup(p_owner,p_key,p_fp,p_request_key,p_parent);if prior is not null then return prior;end if;
 due:=first_comment_authority.safe_time(p_parent->>'scheduledAt');period:=first_comment_authority.month_start(greatest(coalesce(due,clock_timestamp()),clock_timestamp()));
 s:=first_comment_authority.request_snapshot(p_owner,p_key,p_fp,p_request_key,p_parent,period);if s is null then return null;end if;
 return jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','billing',s->'billing','usage',s->'usage','observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'snapshotHash',first_comment_authority.digest(s),'reservationPeriod',period);
end$$;
create function first_comment_authority.request_admit(p_owner uuid,p_key text,p_fp text,p_request_key text,p_parent jsonb,p_snapshot_hash text,p_monthly_limit bigint,p_platform_limit bigint,p_trial_limit bigint) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare prior jsonb;s jsonb;candidate jsonb;period timestamptz;due timestamptz;job text:='fc_'||replace(gen_random_uuid()::text,'-','');intent text:='fci_'||replace(gen_random_uuid()::text,'-','');begin
 prior:=first_comment_authority.request_lookup(p_owner,p_key,p_fp,p_request_key,p_parent);if prior is not null then return prior;end if;
 due:=first_comment_authority.safe_time(p_parent->>'scheduledAt');period:=first_comment_authority.month_start(greatest(coalesce(due,clock_timestamp()),clock_timestamp()));
 s:=first_comment_authority.request_snapshot(p_owner,p_key,p_fp,p_request_key,p_parent,period);
 -- Recheck identity AFTER shared owner/key locks and BEFORE snapshot mismatch:
 -- another identical request may itself have changed the reservation snapshot.
 prior:=first_comment_authority.request_lookup(p_owner,p_key,p_fp,p_request_key,p_parent);if prior is not null then return prior;end if;
 if s is null or first_comment_authority.digest(s) is distinct from p_snapshot_hash then return jsonb_build_object('status','stale');end if;
 if (due is null or due<=clock_timestamp()) and first_comment_authority.capacity_available(p_key,period,s->'usage',p_monthly_limit,p_platform_limit,p_trial_limit) is not true then return jsonb_build_object('status','capacity_denied');end if;
 insert into public.publish_jobs(id,api_key_id,account_id,platform,text,media_urls,scheduled_at,status,provider,original_request) values(job,p_key,p_parent->>'connectionId','facebook',p_parent->>'text',array(select jsonb_array_elements_text(coalesce(p_parent->'mediaUrls','[]'::jsonb))),due,'queued','pending',p_parent);
 candidate:=first_comment_authority.intent_candidate(p_owner,p_key,p_fp,intent,job,(p_parent->>'connectionId')::uuid,p_parent->>'pageId',(p_parent#>>'{firstComment,commentsConnectionId}')::uuid,p_parent#>>'{firstComment,text}',p_parent);
 if candidate is null then raise exception 'first_comment_request_invalid';end if;
 if first_comment_authority.admit_intent(p_owner,p_key,p_fp,intent,job,(p_parent->>'connectionId')::uuid,p_parent->>'pageId',(p_parent#>>'{firstComment,commentsConnectionId}')::uuid,p_parent#>>'{firstComment,text}',p_parent,first_comment_authority.digest(candidate)) is not true then raise exception 'first_comment_intent_not_admitted';end if;
 if due>clock_timestamp() then update public.publish_jobs set status='scheduled' where id=job;end if;
 insert into first_comment_authority.requests(owner_id,key_id,request_key,fingerprint,body_hash,parent_request,job_id,intent_id) values(p_owner,p_key,p_request_key,p_fp,first_comment_authority.digest(p_parent),p_parent,job,intent);
 if due is null or due<=clock_timestamp() then insert into first_comment_authority.capacity_reservations(job_id,owner_id,key_id,period_start,trial_reserved,state) values(job,p_owner,p_key,period,p_trial_limit is not null,'reserved');end if;
 return jsonb_build_object('status','admitted','receipt',first_comment_authority.request_receipt(job));
end$$;
alter table first_comment_authority.capacity_reservations add column checked_billing_hash text,add column monthly_limit bigint,add column platform_limit bigint,add column trial_limit bigint;
create function first_comment_authority.request_status(p_owner uuid,p_key text,p_fp text,p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 if not exists(select 1 from first_comment_authority.requests r join public.api_keys k on k.id=r.key_id where r.job_id=p_job and r.owner_id=p_owner and r.key_id=p_key and r.fingerprint=p_fp and k.user_id=p_owner and k.key_fingerprint=p_fp) then return null;end if;
 return first_comment_authority.request_receipt(p_job);end$$;
create function first_comment_authority.request_status_by_key(p_owner uuid,p_key text,p_fp text,p_request_key text) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select first_comment_authority.request_receipt(r.job_id) from first_comment_authority.requests r join public.api_keys k on k.id=r.key_id and k.user_id=p_owner and k.key_fingerprint=p_fp where r.owner_id=p_owner and r.key_id=p_key and r.fingerprint=p_fp and r.request_key=p_request_key
$$;
create function first_comment_authority.request_due(p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;begin
 select * into r from first_comment_authority.requests where job_id=p_job;if not found or r.canceled_at is not null or coalesce(first_comment_authority.safe_time(r.parent_request->>'scheduledAt'),'-infinity'::timestamptz)>clock_timestamp() then return null;end if;
 return first_comment_authority.request_receipt(p_job);end$$;
create function first_comment_authority.inspect_due(p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;s jsonb;period timestamptz:=first_comment_authority.month_start(clock_timestamp());begin
 if first_comment_authority.request_due(p_job) is null then return null;end if;select * into r from first_comment_authority.requests where job_id=p_job;
 if exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) then return jsonb_build_object('status','existing','receipt',first_comment_authority.request_receipt(p_job));end if;
 s:=first_comment_authority.request_snapshot(r.owner_id,r.key_id,r.fingerprint,r.request_key,r.parent_request,period);if s is null then return null;end if;
 return jsonb_build_object('protocolVersion',2,'barrier','fb_lifecycle_private','billing',s->'billing','usage',s->'usage','observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'snapshotHash',first_comment_authority.digest(s),'reservationPeriod',period);
end$$;
create function first_comment_authority.request_recheck(p_job text,p_snapshot_hash text,p_monthly_limit bigint,p_platform_limit bigint,p_trial_limit bigint) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;s jsonb;period timestamptz:=first_comment_authority.month_start(clock_timestamp());begin
 if first_comment_authority.request_due(p_job) is null then return jsonb_build_object('status','not_due');end if;select * into r from first_comment_authority.requests where job_id=p_job;
 s:=first_comment_authority.request_snapshot(r.owner_id,r.key_id,r.fingerprint,r.request_key,r.parent_request,period);if s is null or first_comment_authority.digest(s) is distinct from p_snapshot_hash then return jsonb_build_object('status','stale');end if;
 if exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) then return jsonb_build_object('status','existing','receipt',first_comment_authority.request_receipt(p_job));end if;
 if first_comment_authority.capacity_available(r.key_id,period,s->'usage',p_monthly_limit,p_platform_limit,p_trial_limit,p_job) is not true then return jsonb_build_object('status','capacity_denied');end if;
 insert into first_comment_authority.capacity_reservations(job_id,owner_id,key_id,period_start,trial_reserved,state) values(p_job,r.owner_id,r.key_id,period,p_trial_limit is not null,'reserved') on conflict do nothing;
 perform 1 from public.publish_jobs where id=p_job for update;
 update public.publish_jobs set status='queued' where id=p_job and status='scheduled';
 update first_comment_authority.capacity_reservations set period_start=period,trial_reserved=p_trial_limit is not null,dispatch_checked_at=clock_timestamp(),checked_billing_hash=first_comment_authority.digest(s->'billing'),monthly_limit=p_monthly_limit,platform_limit=p_platform_limit,trial_limit=p_trial_limit where job_id=p_job and state='reserved';
 if not found then return jsonb_build_object('status','stale');end if;
 return jsonb_build_object('status','ready','receipt',first_comment_authority.request_receipt(p_job));end$$;
create function first_comment_authority.request_dispatch_ready(p_job text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;c first_comment_authority.capacity_reservations;k public.api_keys;u jsonb;begin
 select * into r from first_comment_authority.requests where job_id=p_job;if not found then return false;end if;
 if first_comment_authority.request_due(p_job) is null then return false;end if;
 -- Called only after the common authority context has locked owners and the key.
 select * into k from public.api_keys where id=r.key_id;select * into c from first_comment_authority.capacity_reservations where job_id=p_job for update;
 u:=first_comment_authority.normalized_usage(k.usage,first_comment_authority.month_start(clock_timestamp()));
 return u is not null and c.state='reserved' and c.period_start=first_comment_authority.month_start(clock_timestamp()) and c.dispatch_checked_at>clock_timestamp()-interval '2 minutes' and c.checked_billing_hash=first_comment_authority.digest(k.billing) and first_comment_authority.capacity_available(r.key_id,c.period_start,u,c.monthly_limit,c.platform_limit,c.trial_limit,p_job);
end$$;
alter function first_comment_authority.inspect_publication(uuid,text,text) rename to inspect_publication_authority;
alter function first_comment_authority.admit_publication(uuid,text,text,uuid,text) rename to admit_publication_authority;
create function first_comment_authority.inspect_publication(p_owner uuid,p_key text,p_intent text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare v jsonb;job text;begin
 v:=first_comment_authority.inspect_publication_authority(p_owner,p_key,p_intent);select job_id into job from first_comment_authority.requests where owner_id=p_owner and key_id=p_key and intent_id=p_intent;
 if v is null or first_comment_authority.request_dispatch_ready(job) is not true then return null;end if;return v;end$$;
create function first_comment_authority.admit_publication(p_owner uuid,p_key text,p_intent text,p_nonce uuid,p_snapshot_hash text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare v jsonb;job text;begin
 v:=first_comment_authority.inspect_publication_authority(p_owner,p_key,p_intent);select job_id into job from first_comment_authority.requests where owner_id=p_owner and key_id=p_key and intent_id=p_intent;
 if v is null or first_comment_authority.request_dispatch_ready(job) is not true then return null;end if;
 return first_comment_authority.admit_publication_authority(p_owner,p_key,p_intent,p_nonce,p_snapshot_hash);end$$;
alter function first_comment_authority.confirm_publication(uuid,text,text,uuid,text) rename to confirm_publication_authority;
create function first_comment_authority.confirm_publication(p_owner uuid,p_key text,p_job text,p_nonce uuid,p_post text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare v jsonb;begin
 v:=first_comment_authority.confirm_publication_authority(p_owner,p_key,p_job,p_nonce,p_post);
 if v->>'publishOutcome'='confirmed' then insert into first_comment_authority.accounting_obligations(job_id,owner_id,key_id) select job_id,owner_id,key_id from first_comment_authority.requests where job_id=p_job and owner_id=p_owner and key_id=p_key on conflict do nothing;end if;
 return v;end$$;
create function first_comment_authority.request_account(p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r first_comment_authority.requests;i first_comment_authority.intents;c first_comment_authority.capacity_reservations;k public.api_keys;u jsonb;now_period timestamptz:=first_comment_authority.month_start(clock_timestamp());begin
 select * into r from first_comment_authority.requests where job_id=p_job;if not found then return jsonb_build_object('status','scope_unavailable');end if;
 if exists(select 1 from first_comment_authority.usage_ledger where job_id=p_job) then return jsonb_build_object('status','accounted');end if;
 if not exists(select 1 from first_comment_authority.accounting_obligations where job_id=p_job) then return jsonb_build_object('status','unconfirmed');end if;
 select * into i from first_comment_authority.intents where id=r.intent_id;if not found then return jsonb_build_object('status','scope_unavailable');end if;
 perform first_comment_authority.lock_settlement(i);
 select * into k from public.api_keys where id=r.key_id;
 -- Historical usage settlement may run for a revoked key/banned principal; it grants
 -- no send/refresh/entitlement authority. Deleted/sealed scope remains pending.
 if k.user_id is distinct from r.owner_id or k.key_fingerprint is distinct from r.fingerprint or not exists(select 1 from fb_lifecycle_private.owners o join auth.users u on u.id=o.owner_id where o.owner_id=r.owner_id and o.phase='active' and u.deleted_at is null) then return jsonb_build_object('status','scope_unavailable');end if;
 select * into c from first_comment_authority.capacity_reservations where job_id=p_job for update;
 if exists(select 1 from first_comment_authority.usage_ledger where job_id=p_job) then return jsonb_build_object('status','accounted');end if;
 if first_comment_authority.safe_time(k.usage->>'periodStart')>now_period then return jsonb_build_object('status','pending');end if;
 u:=first_comment_authority.normalized_usage(k.usage,now_period);if u is null then return jsonb_build_object('status','pending');end if;
 if (c.period_start=now_period and (u->>'publishAttempts')::numeric>=9007199254740991) or (c.trial_reserved and (u->>'trialPublishAttempts')::numeric>=9007199254740991) then return jsonb_build_object('status','pending');end if;
 if c.period_start=now_period then u:=u||jsonb_build_object('publishAttempts',(u->>'publishAttempts')::bigint+1,'platformTypes',fb_lifecycle_private.canonical_strings((u->'platformTypes')||'["facebook"]'::jsonb));end if;
 if c.trial_reserved then u:=u||jsonb_build_object('trialPublishAttempts',(u->>'trialPublishAttempts')::bigint+1);end if;
 u:=u||jsonb_build_object('updatedAt',to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 insert into first_comment_authority.usage_ledger(job_id,owner_id,key_id,period_start,trial_counted) values(p_job,r.owner_id,r.key_id,c.period_start,c.trial_reserved);
 update public.api_keys set usage=u where id=r.key_id;update first_comment_authority.capacity_reservations set state='accounted' where job_id=p_job;
 return jsonb_build_object('status','accounted');
end$$;
create function first_comment_authority.request_capabilities(p_owner uuid,p_key text,p_fp text) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('billing',(select k.billing from public.api_keys k where k.id=p_key and k.user_id=p_owner and k.key_fingerprint=p_fp),'observedAt',floor(extract(epoch from clock_timestamp())*1000)::bigint,'targets',coalesce(jsonb_agg(target),'[]'::jsonb)) from (select distinct jsonb_build_object('publishingConnectionId',pub.id,'pageId',page->>'id','commentsConnectionId',comments.id,'label',left(coalesce(nullif(page->>'name',''),pub.handle,page->>'id'),160)) target from public.api_keys k join public.connections pub on pub.api_key_id=k.key_fingerprint and pub.provider='meta' and pub.status='active' cross join lateral jsonb_array_elements(pub.credentials->'pages') page join public.connections comments on comments.api_key_id=k.key_fingerprint and comments.provider='facebook_comments' and comments.status='active' join fb_lifecycle_private.connection_authority a on a.connection_id=comments.id where k.id=p_key and k.user_id=p_owner and k.key_fingerprint=p_fp and k.revoked_at is null and a.owner_id=p_owner and a.key_id=p_key and fb_lifecycle_private.semantic_envelope(comments.id) is not null and comments.credentials->>'grantState'='active' and comments.credentials->>'useCase'='comments' and comments.credentials->>'userId'=fb_lifecycle_private.semantic_envelope(comments.id)->>'subjectId' and fb_lifecycle_private.canonical_strings(comments.credentials->'scopes')=a.scopes and (select fb_lifecycle_private.canonical_strings(jsonb_agg(p->>'id')) from jsonb_array_elements(comments.credentials->'pages') p)=a.page_ids and first_comment_authority.safe_time(comments.credentials->>'expiresAt')>clock_timestamp() and nullif(page->>'accessToken','') is not null and a.page_ids @> jsonb_build_array(page->>'id') and page->>'id'~'^[0-9]+$' and exists(select 1 from fb_lifecycle_private.owners o join auth.users u on u.id=o.owner_id where o.owner_id=p_owner and o.phase='active' and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())) limit 100) candidates
$$;
-- Read-only candidates, NOT admission. Avoid locking several owners in queue order;
-- each later global claim revalidates under its canonical shared lock order.
-- Pre-admission recovery ONLY: an existing publication operation in ANY state
-- excludes the command permanently. The immutable request/job is reused.
create function first_comment_authority.request_parent_due(p_limit integer,p_after_job text default null) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(first_comment_authority.request_receipt(job_id)),'[]'::jsonb) from (
 select r.job_id from first_comment_authority.requests r join first_comment_authority.intents i on i.id=r.intent_id join public.publish_jobs j on j.id=r.job_id and j.api_key_id=r.key_id and j.status in('queued','scheduled') and j.provider_post_id is null join public.api_keys k on k.id=r.key_id and k.user_id=r.owner_id and k.key_fingerprint=r.fingerprint and k.revoked_at is null join fb_lifecycle_private.owners o on o.owner_id=r.owner_id and o.phase='active' and o.epoch=i.owner_epoch join auth.users u on u.id=r.owner_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())
 where (p_after_job is null or r.job_id>p_after_job) and r.canceled_at is null and coalesce(first_comment_authority.safe_time(r.parent_request->>'scheduledAt'),'-infinity'::timestamptz)<=clock_timestamp() and first_comment_authority.request_hash(j)=i.request_hash and not exists(select 1 from first_comment_authority.publication_operations p where p.job_id=r.job_id)
 order by r.job_id limit case when p_limit between 1 and 25 then p_limit else 0 end) pending
$$;
create function first_comment_authority.request_comment_due(p_limit integer,p_after_job text default null) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(first_comment_authority.request_receipt(job_id)),'[]'::jsonb) from (
 select r.job_id from first_comment_authority.requests r join first_comment_authority.intents i on i.id=r.intent_id join first_comment_authority.publication_origins origin on origin.job_id=r.job_id and origin.owner_id=r.owner_id and origin.key_id=r.key_id and origin.fingerprint=r.fingerprint and origin.request_hash=i.request_hash join public.publish_jobs j on j.id=r.job_id and j.api_key_id=r.key_id and j.status='published' and j.provider='meta' and j.provider_post_id=origin.post_id join public.api_keys k on k.id=r.key_id and k.user_id=r.owner_id and k.key_fingerprint=r.fingerprint and k.revoked_at is null join fb_lifecycle_private.owners o on o.owner_id=r.owner_id and o.phase='active' and o.epoch=i.owner_epoch join auth.users u on u.id=r.owner_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp()) join public.connections c on c.id=i.connection_id and c.api_key_id=r.fingerprint and c.provider='facebook_comments' and c.status='active'
 where (p_after_job is null or r.job_id>p_after_job) and r.canceled_at is null and not exists(select 1 from first_comment_authority.attempts a where a.job_id=r.job_id) and first_comment_authority.request_hash(j)=i.request_hash and first_comment_authority.semantic(c.id)=i.semantic_binding and c.credentials->>'grantState'='active' and c.credentials->>'useCase'='comments' and c.credentials->>'userId'=i.semantic_binding->>'subjectId' and first_comment_authority.safe_time(c.credentials->>'expiresAt')>clock_timestamp() and fb_lifecycle_private.canonical_strings(c.credentials->'scopes')=i.semantic_binding->'scopes' and (select fb_lifecycle_private.canonical_strings(jsonb_agg(p->>'id')) from jsonb_array_elements(c.credentials->'pages') p)=i.semantic_binding->'pageIds' and not first_comment_authority.unresolved((i.semantic_binding->>'lineageId')::uuid)
 order by r.job_id limit case when p_limit between 1 and 25 then p_limit else 0 end) eligible
$$;
create function first_comment_authority.request_account_due(p_limit integer,p_after_job text default null) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(job_id),'[]'::jsonb) from (select o.job_id from first_comment_authority.accounting_obligations o join first_comment_authority.publication_operations p on p.job_id=o.job_id and p.state='settled' left join first_comment_authority.usage_ledger l on l.job_id=o.job_id where l.job_id is null and (p_after_job is null or o.job_id>p_after_job) order by o.job_id limit case when p_limit between 1 and 100 then p_limit else 0 end) pending
$$;
create function first_comment_authority.request_cancel(p_owner uuid,p_key text,p_fp text,p_job text) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare r first_comment_authority.requests;i first_comment_authority.intents;k public.api_keys;j public.publish_jobs;begin
 select * into r from first_comment_authority.requests where job_id=p_job and owner_id=p_owner and key_id=p_key and fingerprint=p_fp;if not found then return jsonb_build_object('status','unavailable');end if;
 select * into i from first_comment_authority.intents where id=r.intent_id;if not found then return jsonb_build_object('status','unavailable');end if;
 perform first_comment_authority.lock_settlement(i);select * into k from public.api_keys where id=p_key;select * into j from public.publish_jobs where id=p_job;
 if k.user_id is distinct from p_owner or k.key_fingerprint is distinct from p_fp or not exists(select 1 from fb_lifecycle_private.owners o join auth.users u on u.id=o.owner_id where o.owner_id=p_owner and o.phase='active' and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())) then return jsonb_build_object('status','unavailable');end if;
 select * into r from first_comment_authority.requests where job_id=p_job for update;
 if r.canceled_at is not null then return jsonb_build_object('status','canceled');end if;
 if j.api_key_id is distinct from p_key or first_comment_authority.request_hash(j) is distinct from i.request_hash or exists(select 1 from first_comment_authority.publication_operations where job_id=p_job) or j.status not in('queued','scheduled') or j.status is null or j.provider_post_id is not null then return jsonb_build_object('status','pending');end if;
 update first_comment_authority.requests set canceled_at=clock_timestamp() where job_id=p_job;
 update first_comment_authority.capacity_reservations set state='released' where job_id=p_job and state='reserved';
 update public.publish_jobs set status='canceled',updated_at=clock_timestamp() where id=p_job;
 return jsonb_build_object('status','canceled');end$$;
alter table first_comment_authority.requests enable row level security;
alter table first_comment_authority.capacity_reservations enable row level security;
alter table first_comment_authority.accounting_obligations enable row level security;
alter table first_comment_authority.usage_ledger enable row level security;
revoke all on all tables in schema first_comment_authority from public,anon,authenticated,service_role;
revoke all on all functions in schema first_comment_authority from public,anon,authenticated,service_role;
grant execute on function first_comment_authority.request_status_by_key(uuid,text,text,text),first_comment_authority.request_parent_due(integer,text),first_comment_authority.request_comment_due(integer,text),first_comment_authority.request_account_due(integer,text),first_comment_authority.request_cancel(uuid,text,text,text),first_comment_authority.request_status(uuid,text,text,text),first_comment_authority.request_inspect(uuid,text,text,text,jsonb),first_comment_authority.request_admit(uuid,text,text,text,jsonb,text,bigint,bigint,bigint),first_comment_authority.request_lookup(uuid,text,text,text,jsonb),first_comment_authority.request_due(text),first_comment_authority.inspect_due(text),first_comment_authority.request_recheck(text,text,bigint,bigint,bigint),first_comment_authority.request_account(text),first_comment_authority.request_capabilities(uuid,text,text),first_comment_authority.inspect_publication(uuid,text,text),first_comment_authority.admit_publication(uuid,text,text,uuid,text),first_comment_authority.confirm_publication(uuid,text,text,uuid,text),first_comment_authority.inspect_claim(uuid,text,text),first_comment_authority.claim(uuid,text,text,uuid,text),first_comment_authority.begin_dispatch(uuid,text,text,uuid),first_comment_authority.finish(uuid,text,text,uuid,text),first_comment_authority.cancel(uuid,text,text,uuid) to service_role;
