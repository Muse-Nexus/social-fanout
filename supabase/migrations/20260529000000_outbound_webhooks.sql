-- Outbound signed webhooks.
--
-- One row per registered subscription. The API key that called POST /v1/webhooks
-- owns the row; deletes and lists are always scoped by api_key_id.
--
-- `secret` is stored as plaintext because the server has to sign every outbound
-- delivery with it. Service role key access is required to read it. The
-- `secret_preview` (first 10 chars + ellipsis) is what we surface back to
-- customers after the initial POST response.

create table if not exists public.outbound_webhooks (
  id text primary key,
  api_key_id text not null,
  url text not null,
  events text[] not null default '{}',
  secret text not null,
  secret_preview text not null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists outbound_webhooks_api_key_id_idx
  on public.outbound_webhooks (api_key_id);

create index if not exists outbound_webhooks_active_events_idx
  on public.outbound_webhooks using gin (events)
  where active = true;
