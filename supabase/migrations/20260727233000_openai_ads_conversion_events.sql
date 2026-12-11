-- Durable receipts for OpenAI Ads Conversions API delivery. Billing remains
-- independent: a measurement outage must not block Stripe entitlement updates.

create table if not exists public.openai_ads_conversion_events (
  event_id text primary key,
  conversion_id text not null unique,
  conversion_type text not null,
  status text not null
    check (status in ('processing', 'validated', 'delivered', 'failed')),
  attempt_count integer not null default 0,
  validation_only boolean not null default true,
  plan_id text,
  amount integer,
  currency text,
  has_oppref boolean not null default false,
  last_http_status integer,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz
);

create index if not exists openai_ads_conversion_events_status_idx
  on public.openai_ads_conversion_events (status, updated_at desc);

alter table public.openai_ads_conversion_events enable row level security;

-- No public policies: only the production service-role key may read or write
-- conversion delivery receipts.
