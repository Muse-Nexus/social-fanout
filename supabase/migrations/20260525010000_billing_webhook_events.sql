-- Durable Stripe billing webhook event ledger for idempotency, replay checks,
-- and production diagnostics.

create table if not exists public.billing_webhook_events (
  event_id text primary key,
  type text not null,
  status text not null check (status in ('processing', 'processed', 'failed')),
  affected_api_keys integer not null default 0,
  error_message text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists billing_webhook_events_received_at_idx
  on public.billing_webhook_events (received_at desc);

create index if not exists billing_webhook_events_status_idx
  on public.billing_webhook_events (status, updated_at desc);

alter table public.billing_webhook_events enable row level security;