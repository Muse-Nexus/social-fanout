-- Durable, privacy-minimized campaign attribution for free and paid keys.
--
-- Browser analytics remains useful for landing-funnel diagnosis, but it is
-- intentionally fire-and-forget. The acquisition tuple must therefore be
-- written on the protected API-key row in the same insert that creates the
-- key. Connections and publishes already carry exact key identities; this
-- RPC joins those existing receipts without copying campaign data into every
-- downstream event.

alter table public.api_keys
  add column if not exists acquisition_attribution jsonb
    not null default '{}'::jsonb,
  add column if not exists acquisition_attribution_recorded_at timestamptz;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'api_keys_acquisition_attribution_allowlist_check'
      and conrelid = 'public.api_keys'::regclass
  ) then
    alter table public.api_keys
      add constraint api_keys_acquisition_attribution_allowlist_check check (
        jsonb_typeof(acquisition_attribution) = 'object'
        and (
          acquisition_attribution - array[
            'utm_source',
            'utm_medium',
            'utm_campaign',
            'utm_content',
            'utm_term',
            'oppref',
            'gclid',
            'gbraid',
            'wbraid',
            'fbclid',
            'msclkid',
            'li_fat_id',
            'ttclid',
            'ref',
            'landing_path',
            'referrer_host'
          ]::text[]
        ) = '{}'::jsonb
        and (
          (
            acquisition_attribution = '{}'::jsonb
            and acquisition_attribution_recorded_at is null
          )
          or (
            acquisition_attribution <> '{}'::jsonb
            and acquisition_attribution_recorded_at is not null
          )
        )
      );
  end if;
end
$$;

comment on column public.api_keys.acquisition_attribution is
  'Protected allowlisted first-touch campaign tuple. Never returned by customer-facing key APIs.';
comment on column public.api_keys.acquisition_attribution_recorded_at is
  'Time the protected acquisition tuple was bound to the key; null when no tuple exists.';

alter table public.publish_jobs
  add column if not exists publish_use_receipt text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'publish_jobs_publish_use_receipt_check'
      and conrelid = 'public.publish_jobs'::regclass
  ) then
    alter table public.publish_jobs
      add constraint publish_jobs_publish_use_receipt_check check (
        publish_use_receipt is null
        or publish_use_receipt ~ '^sfu_[a-f0-9]{64}$'
      );
  end if;
end
$$;

create index if not exists publish_jobs_api_key_use_receipt_idx
  on public.publish_jobs (api_key_id, publish_use_receipt, updated_at)
  where api_key_id is not null and publish_use_receipt is not null;

comment on column public.publish_jobs.publish_use_receipt is
  'Pseudonymous one-request receipt shared by every target in one fan-out; never contains a raw idempotency key.';

-- Backfill only an independently joinable key_created/signup event. Anonymous
-- landing rows remain anonymous; no identity is inferred from time or email.
with first_joinable_attribution as (
  select distinct on (keys.id)
    keys.id as api_key_id,
    events.properties -> 'attribution' as attribution,
    events.occurred_at
  from public.api_keys as keys
  join public.analytics_events as events
    on events.api_key_id = keys.id
    or (
      keys.key_fingerprint is not null
      and events.api_key_fingerprint = keys.key_fingerprint
    )
  where events.event_type in ('key_created', 'signup')
    and jsonb_typeof(events.properties -> 'attribution') = 'object'
    and events.properties -> 'attribution' <> '{}'::jsonb
  order by
    keys.id,
    case events.event_type when 'key_created' then 0 else 1 end,
    events.occurred_at asc,
    events.id asc
)
update public.api_keys as keys
set
  acquisition_attribution = attribution.attribution,
  acquisition_attribution_recorded_at = attribution.occurred_at
from first_joinable_attribution as attribution
where keys.id = attribution.api_key_id
  and keys.acquisition_attribution = '{}'::jsonb;

create or replace function public.get_campaign_attribution_receipts(
  p_campaign_ref text
)
returns table (
  subject_class text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  utm_content text,
  utm_term text,
  campaign_ref text,
  landing_path text,
  referrer_host text,
  provider_reference_receipt text,
  attribution_recorded_at timestamptz,
  key_receipt text,
  key_created_at timestamptz,
  paid_entitled_at timestamptz,
  first_connection_at timestamptz,
  first_connection_provider text,
  first_connection_receipt_fingerprint text,
  first_native_publish_at timestamptz,
  first_native_publish_provider text,
  first_native_publish_platform text,
  provider_receipt_fingerprint text,
  second_native_publish_at timestamptz,
  second_native_publish_provider text,
  second_native_publish_platform text,
  second_provider_receipt_fingerprint text
)
language plpgsql
stable
security invoker
set search_path = public, extensions, pg_temp
as $$
begin
  if nullif(trim(p_campaign_ref), '') is null
    or trim(p_campaign_ref) !~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$' then
    raise exception 'Campaign ref must be one safe bounded token'
      using errcode = '22023';
  end if;

  return query
  select
    coalesce(classification.subject_class, 'UNKNOWN') as subject_class,
    case when nullif(trim(keys.acquisition_attribution ->> 'utm_source'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(keys.acquisition_attribution ->> 'utm_source') end as utm_source,
    case when nullif(trim(keys.acquisition_attribution ->> 'utm_medium'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(keys.acquisition_attribution ->> 'utm_medium') end as utm_medium,
    case when nullif(trim(keys.acquisition_attribution ->> 'utm_campaign'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(keys.acquisition_attribution ->> 'utm_campaign') end as utm_campaign,
    case when nullif(trim(keys.acquisition_attribution ->> 'utm_content'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(keys.acquisition_attribution ->> 'utm_content') end as utm_content,
    case when nullif(trim(keys.acquisition_attribution ->> 'utm_term'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(keys.acquisition_attribution ->> 'utm_term') end as utm_term,
    trim(keys.acquisition_attribution ->> 'ref') as campaign_ref,
    case when nullif(trim(keys.acquisition_attribution ->> 'landing_path'), '')
      ~ '^/[A-Za-z0-9._~/-]{0,255}$'
      then trim(keys.acquisition_attribution ->> 'landing_path') end as landing_path,
    case when nullif(trim(keys.acquisition_attribution ->> 'referrer_host'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9.-]{0,252}[A-Za-z0-9]$'
      then lower(trim(keys.acquisition_attribution ->> 'referrer_host')) end as referrer_host,
    case when nullif(trim(keys.acquisition_attribution ->> 'oppref'), '') is not null
      then 'sfo_' || encode(
        digest(
          'sf-provider-reference-v1:' ||
          trim(keys.acquisition_attribution ->> 'oppref'),
          'sha256'
        ),
        'hex'
      ) end as provider_reference_receipt,
    keys.acquisition_attribution_recorded_at as attribution_recorded_at,
    'sfk_' || encode(
      digest('sf-dir-key-v1:' || keys.id, 'sha256'),
      'hex'
    ) as key_receipt,
    keys.created_at as key_created_at,
    paid_entitlement.paid_at as paid_entitled_at,
    first_connection.created_at as first_connection_at,
    case when nullif(trim(first_connection.provider), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(first_connection.provider)) end as first_connection_provider,
    first_connection.receipt_fingerprint as first_connection_receipt_fingerprint,
    first_native_publish.published_at as first_native_publish_at,
    case when nullif(trim(first_native_publish.provider), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(first_native_publish.provider)) end as first_native_publish_provider,
    case when nullif(trim(first_native_publish.platform), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(first_native_publish.platform)) end as first_native_publish_platform,
    first_native_publish.receipt_fingerprint as provider_receipt_fingerprint,
    second_native_publish.published_at as second_native_publish_at,
    case when nullif(trim(second_native_publish.provider), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(second_native_publish.provider)) end as second_native_publish_provider,
    case when nullif(trim(second_native_publish.platform), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then lower(trim(second_native_publish.platform)) end as second_native_publish_platform,
    second_native_publish.receipt_fingerprint as second_provider_receipt_fingerprint
  from public.api_keys as keys
  left join public.commercial_subject_classifications as classification
    on classification.api_key_id = keys.id
  left join lateral (
    select receipts.paid_at
    from public.commercial_paid_entitlement_receipts as receipts
    where receipts.api_key_id = keys.id
    order by receipts.paid_at asc, receipts.recorded_at asc
    limit 1
  ) as paid_entitlement on true
  left join lateral (
    select
      connections.created_at,
      connections.provider,
      'sfc_' || encode(
        digest('sf-dir-connection-v1:' || connections.id::text, 'sha256'),
        'hex'
      ) as receipt_fingerprint
    from public.connections as connections
    where keys.key_fingerprint is not null
      and connections.api_key_id = keys.key_fingerprint
      and nullif(trim(connections.provider), '') is not null
    order by connections.created_at asc, connections.id asc
    limit 1
  ) as first_connection on true
  left join lateral (
    select
      uses.published_at,
      uses.provider,
      uses.platform,
      uses.receipt_fingerprint
    from (
      select distinct on (jobs.publish_use_receipt)
        jobs.publish_use_receipt,
        jobs.updated_at as published_at,
        jobs.provider,
        jobs.platform,
        'sfp_' || encode(
          digest(
            'sf-dir-native-publish-v1:' || jobs.id || ':' || jobs.provider_post_id,
            'sha256'
          ),
          'hex'
        ) as receipt_fingerprint
      from public.publish_jobs as jobs
      where jobs.api_key_id = keys.id
        and jobs.status = 'published'
        and nullif(trim(jobs.publish_use_receipt), '') is not null
        and nullif(trim(jobs.provider), '') is not null
        and lower(trim(jobs.provider)) not in ('dry-run', 'pending', 'mock', 'test')
        and nullif(trim(jobs.provider_post_id), '') is not null
      order by
        jobs.publish_use_receipt,
        jobs.updated_at asc,
        jobs.id asc
    ) as uses
    order by uses.published_at asc, uses.publish_use_receipt asc
    limit 1
  ) as first_native_publish on true
  left join lateral (
    select
      uses.published_at,
      uses.provider,
      uses.platform,
      uses.receipt_fingerprint
    from (
      select distinct on (jobs.publish_use_receipt)
        jobs.publish_use_receipt,
        jobs.updated_at as published_at,
        jobs.provider,
        jobs.platform,
        'sfp_' || encode(
          digest(
            'sf-dir-native-publish-v1:' || jobs.id || ':' || jobs.provider_post_id,
            'sha256'
          ),
          'hex'
        ) as receipt_fingerprint
      from public.publish_jobs as jobs
      where jobs.api_key_id = keys.id
        and jobs.status = 'published'
        and nullif(trim(jobs.publish_use_receipt), '') is not null
        and nullif(trim(jobs.provider), '') is not null
        and lower(trim(jobs.provider)) not in ('dry-run', 'pending', 'mock', 'test')
        and nullif(trim(jobs.provider_post_id), '') is not null
      order by
        jobs.publish_use_receipt,
        jobs.updated_at asc,
        jobs.id asc
    ) as uses
    order by uses.published_at asc, uses.publish_use_receipt asc
    offset 1
    limit 1
  ) as second_native_publish on true
  where keys.acquisition_attribution ->> 'ref' = trim(p_campaign_ref)
  order by keys.created_at asc, keys.id asc;
end;
$$;

revoke all on function public.get_campaign_attribution_receipts(text)
  from public, anon, authenticated;
grant execute on function public.get_campaign_attribution_receipts(text)
  to service_role;

comment on function public.get_campaign_attribution_receipts(text) is
  'Returns PII-free campaign-to-key-to-connection-to-first/second-native-publish receipts for one exact campaign ref. Provider click references are hashed. Service role only.';
