-- Lightweight analytics + AI inbox tables.
--
-- analytics_events: single funnel for product events (signup, publish,
--   email_sent, email_received, error). Properties jsonb keeps the shape
--   flexible without per-event tables. Query examples:
--     select count(*) from analytics_events
--       where event_type = 'signup' and occurred_at > now() - interval '7 days';
--
-- inbound_emails: durable log of mail received at hello@socialfanout.com (or any
--   Social Fanout-routed address) plus the AI-drafted reply. Dedup is enforced by
--   message_id so a Cloudflare worker retry never causes a duplicate reply.

create table if not exists public.analytics_events (
  id uuid primary key default gen_random_uuid(),
  occurred_at timestamptz not null default now(),
  event_type text not null,
  api_key_id text references public.api_keys(id) on delete set null,
  user_email text,
  properties jsonb not null default '{}'::jsonb
);

create index if not exists analytics_events_type_idx
  on public.analytics_events (event_type, occurred_at desc);
create index if not exists analytics_events_occurred_at_idx
  on public.analytics_events (occurred_at desc);
create index if not exists analytics_events_api_key_idx
  on public.analytics_events (api_key_id, occurred_at desc)
  where api_key_id is not null;

alter table public.analytics_events enable row level security;

create table if not exists public.inbound_emails (
  id uuid primary key default gen_random_uuid(),
  received_at timestamptz not null default now(),
  message_id text unique,
  from_email text not null,
  from_name text,
  to_email text not null,
  subject text,
  body_text text,
  body_html text,
  headers jsonb,
  ai_reply_sent_at timestamptz,
  ai_reply_subject text,
  ai_reply_body text,
  ai_model text,
  ai_error text,
  status text not null default 'received'
    check (status in ('received', 'processing', 'replied', 'failed', 'skipped'))
);

create index if not exists inbound_emails_received_at_idx
  on public.inbound_emails (received_at desc);
create index if not exists inbound_emails_from_idx
  on public.inbound_emails (from_email, received_at desc);
create index if not exists inbound_emails_status_idx
  on public.inbound_emails (status, received_at desc);

alter table public.inbound_emails enable row level security;
