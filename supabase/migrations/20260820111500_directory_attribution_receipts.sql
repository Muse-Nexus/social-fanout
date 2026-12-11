-- Privacy-safe directory-attribution receipts.
--
-- This migration intentionally exposes only a pseudonymous activation chain.
-- The service-role RPC accepts one durable API-key id OR one stored key
-- fingerprint and never returns either selector, customer identity, authored
-- content, credentials, click ids, or raw provider post ids.

create table if not exists public.commercial_subject_classifications (
  api_key_id text primary key
    references public.api_keys(id) on delete cascade,
  subject_class text not null default 'UNKNOWN'
    check (subject_class in ('UNKNOWN', 'owner', 'test', 'external')),
  evidence_kind text not null default 'none'
    check (evidence_kind in ('none', 'authoritative', 'manual')),
  evidence_reference text,
  classified_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint commercial_subject_classification_evidence_check check (
    (
      subject_class = 'UNKNOWN'
      and evidence_kind = 'none'
      and evidence_reference is null
      and classified_at is null
    )
    or
    (
      subject_class in ('owner', 'test', 'external')
      and evidence_kind in ('authoritative', 'manual')
      and nullif(trim(evidence_reference), '') is not null
      and classified_at is not null
    )
  )
);

alter table public.commercial_subject_classifications enable row level security;
revoke all on table public.commercial_subject_classifications
  from public, anon, authenticated;
grant select, insert, update, delete
  on table public.commercial_subject_classifications to service_role;

comment on table public.commercial_subject_classifications is
  'Explicit commercial subject labels. UNKNOWN is the default; owner, test, or external requires an authoritative/manual evidence receipt.';
comment on column public.commercial_subject_classifications.evidence_reference is
  'Protected operator receipt reference. Never returned by the public-truth collector RPC.';

-- Existing keys are mechanically known subjects, but their commercial class
-- is not. Create UNKNOWN rows without inferring owner, test, or external.
insert into public.commercial_subject_classifications (api_key_id)
select keys.id
from public.api_keys as keys
on conflict (api_key_id) do nothing;

create or replace function public.create_unknown_commercial_subject_classification()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.commercial_subject_classifications (api_key_id)
  values (new.id)
  on conflict (api_key_id) do nothing;
  return new;
end;
$$;

revoke all on function public.create_unknown_commercial_subject_classification()
  from public, anon, authenticated;

drop trigger if exists api_keys_create_unknown_commercial_subject_classification
  on public.api_keys;
create trigger api_keys_create_unknown_commercial_subject_classification
after insert on public.api_keys
for each row
execute function public.create_unknown_commercial_subject_classification();

-- Complete only the two independently provable analytics identity joins.
-- Anonymous events remain anonymous, and publish/connection rows are not
-- guessed from customer, session, account, content, or timing similarity.
update public.analytics_events as events
set api_key_fingerprint = keys.key_fingerprint
from public.api_keys as keys
where events.api_key_id = keys.id
  and events.api_key_fingerprint is null
  and keys.key_fingerprint is not null;

update public.analytics_events as events
set api_key_id = keys.id
from public.api_keys as keys
where events.api_key_id is null
  and events.api_key_fingerprint = keys.key_fingerprint
  and keys.key_fingerprint is not null;

create or replace function public.get_directory_attribution_receipts(
  p_api_key_id text default null,
  p_api_key_fingerprint text default null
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
  provider_receipt_fingerprint text
)
language plpgsql
stable
security invoker
set search_path = public, extensions, pg_temp
as $$
begin
  if (nullif(trim(p_api_key_id), '') is null) =
     (nullif(trim(p_api_key_fingerprint), '') is null) then
    raise exception 'Provide exactly one API-key id or fingerprint selector'
      using errcode = '22023';
  end if;

  return query
  select
    coalesce(classification.subject_class, 'UNKNOWN') as subject_class,
    case when nullif(trim(attribution.payload ->> 'utm_source'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_source') end as utm_source,
    case when nullif(trim(attribution.payload ->> 'utm_medium'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_medium') end as utm_medium,
    case when nullif(trim(attribution.payload ->> 'utm_campaign'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_campaign') end as utm_campaign,
    case when nullif(trim(attribution.payload ->> 'utm_content'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_content') end as utm_content,
    case when nullif(trim(attribution.payload ->> 'utm_term'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'utm_term') end as utm_term,
    case when nullif(trim(attribution.payload ->> 'ref'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$'
      then trim(attribution.payload ->> 'ref') end as campaign_ref,
    case when nullif(trim(attribution.payload ->> 'landing_path'), '')
      ~ '^/[A-Za-z0-9._~/-]{0,255}$'
      then trim(attribution.payload ->> 'landing_path') end as landing_path,
    case when nullif(trim(attribution.payload ->> 'referrer_host'), '')
      ~ '^[A-Za-z0-9][A-Za-z0-9.-]{0,252}[A-Za-z0-9]$'
      then lower(trim(attribution.payload ->> 'referrer_host')) end as referrer_host,
    attribution.occurred_at as attribution_recorded_at,
    'sfk_' || encode(
      digest('sf-dir-key-v1:' || keys.id, 'sha256'),
      'hex'
    ) as key_receipt,
    keys.created_at as key_created_at,
    paid_entitlement.occurred_at as paid_entitled_at,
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
    first_native_publish.provider_receipt_fingerprint
  from public.api_keys as keys
  left join public.commercial_subject_classifications as classification
    on classification.api_key_id = keys.id
  left join lateral (
    select
      events.properties -> 'attribution' as payload,
      events.occurred_at
    from public.analytics_events as events
    where (
        events.api_key_id = keys.id
        or (
          keys.key_fingerprint is not null
          and events.api_key_fingerprint = keys.key_fingerprint
        )
      )
      and events.event_type in ('key_created', 'signup')
      and jsonb_typeof(events.properties -> 'attribution') = 'object'
      and coalesce(
        nullif(trim(events.properties -> 'attribution' ->> 'utm_source'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_medium'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_campaign'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_content'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'utm_term'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'ref'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'landing_path'), ''),
        nullif(trim(events.properties -> 'attribution' ->> 'referrer_host'), '')
      ) is not null
    order by
      case events.event_type when 'key_created' then 0 else 1 end,
      events.occurred_at asc,
      events.id asc
    limit 1
  ) as attribution on true
  left join lateral (
    select events.occurred_at
    from public.analytics_events as events
    where events.api_key_id = keys.id
      and events.event_type = 'signup'
      and events.properties ->> 'source' = 'stripe_checkout_webhook'
      and events.properties ->> 'paymentStatus' = 'paid'
      and events.properties ->> 'apiKeyRecordId' = keys.id
      and nullif(keys.billing ->> 'checkoutSessionId', '') is not null
      and events.properties ->> 'sessionId' = keys.billing ->> 'checkoutSessionId'
      and events.properties ->> 'plan' in ('starter', 'builder', 'pro')
    order by events.occurred_at asc, events.id asc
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
      jobs.updated_at as published_at,
      jobs.provider,
      jobs.platform,
      'sfp_' || encode(
        digest(
          'sf-dir-native-publish-v1:' || jobs.id || ':' || jobs.provider_post_id,
          'sha256'
        ),
        'hex'
      ) as provider_receipt_fingerprint
    from public.publish_jobs as jobs
    where jobs.api_key_id = keys.id
      and jobs.status = 'published'
      and nullif(trim(jobs.provider), '') is not null
      and lower(trim(jobs.provider)) not in ('dry-run', 'pending', 'mock', 'test')
      and nullif(trim(jobs.provider_post_id), '') is not null
    order by jobs.updated_at asc, jobs.id asc
    limit 1
  ) as first_native_publish on true
  where (
      nullif(trim(p_api_key_id), '') is not null
      and keys.id = trim(p_api_key_id)
    )
    or (
      nullif(trim(p_api_key_fingerprint), '') is not null
      and keys.key_fingerprint = trim(p_api_key_fingerprint)
    );
end;
$$;

revoke all on function public.get_directory_attribution_receipts(text, text)
  from public, anon, authenticated;
grant execute on function public.get_directory_attribution_receipts(text, text)
  to service_role;

comment on function public.get_directory_attribution_receipts(text, text) is
  'Returns one PII-free, pseudonymous directory-to-key-to-connection-to-native-publish receipt for an exact API-key id or fingerprint. Service role only.';
