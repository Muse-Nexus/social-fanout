-- Engagement inbox — slice 1: comment/mention/message ingestion.
--
-- engagement_events: durable log of inbound engagement (Facebook Page/Instagram
--   comments today; message rows are stored for future reply support) captured
--   by the shared social webhook receiver (src/routes/social-webhooks.ts).
--   UNIQUE (provider, external_id) is the dedup key — webhook retries and
--   overlapping Page subscriptions can deliver the same comment more than once.
--   Written/read ONLY by the server via the Supabase service role key, same
--   posture as publish_idempotency / outbound_webhooks.

create table if not exists public.engagement_events (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid references public.connections(id) on delete set null,
  api_key_fingerprint text,
  provider text not null,
  platform text not null,
  event_type text not null
    check (event_type in ('comment', 'mention', 'message')),
  external_id text not null,
  parent_external_id text,
  page_id text,
  author_id text,
  author_name text,
  text text,
  raw jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now(),
  status text not null default 'new'
    check (status in ('new', 'replied', 'dismissed')),
  replied_post_id text,
  unique (provider, external_id)
);

create index if not exists engagement_events_inbox_idx
  on public.engagement_events (api_key_fingerprint, status, received_at desc);
create index if not exists engagement_events_connection_idx
  on public.engagement_events (connection_id);

alter table public.engagement_events enable row level security;
