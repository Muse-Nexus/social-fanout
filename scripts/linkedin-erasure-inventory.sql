-- READ ONLY. Run on the independently verified target project with existing
-- authorized database access. Replace PROJECT_REF below, not any credential.
-- Save output privately; do not paste it into public tickets. No content/token
-- values leave Postgres. This single statement has one MVCC snapshot; do not
-- paginate or filter out unattributed rows. Unknown provenance fails closed.
with metadata as (
  select 'connections'::text as tbl, c.id::text as id,
    case when c.provider in ('linkedin','linkedin-pages') then c.provider else 'other' end as provider,
    null::text as key_id, c.api_key_id as fingerprint, array[]::text[] as connection_ids,
    encode(sha256(convert_to(to_jsonb(c)::text,'UTF8')),'hex') as revision
  from public.connections c
  union all
  select 'publish_jobs', j.id,
    case when j.provider in ('linkedin','linkedin-pages') then j.provider when j.platform='linkedin' then 'unknown' else 'other' end,
    j.api_key_id, null,
    array(select distinct x from unnest(array[j.original_request->>'connectionId',
      (select c.id::text from public.connections c where c.id::text=j.account_id)]) x where x is not null),
    encode(sha256(convert_to(to_jsonb(j)::text,'UTF8')),'hex')
  from public.publish_jobs j
  union all
  select 'provider_oauth_transactions', t.state_hash,
    case when t.provider in ('linkedin','linkedin-pages') then t.provider else 'other' end,
    t.payload->>'apiKeyRecordId', t.payload->>'apiKeyFingerprint', array[]::text[],
    encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex')
  from public.provider_oauth_transactions t
  union all
  -- Do not expose raw client idempotency keys or response bodies. A key may
  -- cache a multi-provider response; require separate classification/redaction.
  select 'publish_idempotency', encode(sha256(convert_to(i.idempotency_key,'UTF8')),'hex'), 'unknown',
    (select k.id from public.api_keys k where k.id=split_part(i.idempotency_key,':',1)),
    (select k.key_fingerprint from public.api_keys k where k.key_fingerprint=split_part(i.idempotency_key,':',1)),
    array[]::text[], encode(sha256(convert_to(to_jsonb(i)::text,'UTF8')),'hex')
  from public.publish_idempotency i
  union all
  -- Unlabelled diagnostics are unknown, not proof of absence.
  select 'error_log', e.id::text,
    case when e.provider in ('linkedin','linkedin-pages') then e.provider else 'unknown' end,
    e.api_key_id, null, array[]::text[], encode(sha256(convert_to(to_jsonb(e)::text,'UTF8')),'hex')
  from public.error_log e
  union all
  select 'engagement_events', e.id::text,
    case when e.provider in ('linkedin','linkedin-pages') then e.provider when e.platform='linkedin' then 'unknown' else 'other' end,
    null, e.api_key_fingerprint,
    case when e.connection_id is null then array[]::text[] else array[e.connection_id::text] end,
    encode(sha256(convert_to(to_jsonb(e)::text,'UTF8')),'hex')
  from public.engagement_events e
  union all
  -- Protected anti-replay rows are never deletion candidates.
  select 'strict_publish_keys', encode(sha256(convert_to(s.owner_id || ':' || s.key_hash,'UTF8')),'hex'),
    case when j.provider in ('linkedin','linkedin-pages') then j.provider when j.platform='linkedin' or j.id is null then 'unknown' else 'other' end,
    (select k.id from public.api_keys k where k.id=s.owner_id),
    (select k.key_fingerprint from public.api_keys k where k.key_fingerprint=s.owner_id),
    array[]::text[], encode(sha256(convert_to(to_jsonb(s)::text,'UTF8')),'hex')
  from public.strict_publish_keys s left join public.publish_jobs j on j.id=s.job_id
)
select jsonb_build_object(
  'version',1, 'projectId','PROJECT_REF', 'capturedAt',statement_timestamp(),
  'tables',jsonb_build_array('connections','publish_jobs','provider_oauth_transactions','publish_idempotency','error_log','engagement_events','strict_publish_keys'),
  'keys',(select coalesce(jsonb_agg(jsonb_build_object('recordId',id,'fingerprint',key_fingerprint,'userId',user_id) order by id),'[]'::jsonb) from public.api_keys where user_id is not null and key_fingerprint is not null),
  'rows',(select coalesce(jsonb_agg(jsonb_build_object('table',tbl,'id',id,'provider',provider,'keyRecordId',key_id,'keyFingerprint',fingerprint,'connectionIds',connection_ids,'revision',revision) order by tbl,id),'[]'::jsonb) from metadata)
) as inventory;
