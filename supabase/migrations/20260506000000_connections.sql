-- Connections for native social platform providers.
--
-- This table stores per-API-key credentials for native connectors
-- (Bluesky, YouTube, LinkedIn, etc). Credentials live in a jsonb
-- column that must only ever be accessed via the service role —
-- RLS below ensures anon/authenticated clients can never read or
-- write this table directly.

create table if not exists public.connections (
  id uuid primary key default gen_random_uuid(),
  api_key_id text not null,
  provider text not null,
  handle text not null,
  status text not null default 'active',
  credentials jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists connections_api_key_id_idx
  on public.connections (api_key_id);

create index if not exists connections_provider_idx
  on public.connections (provider);

create unique index if not exists connections_api_key_provider_handle_idx
  on public.connections (api_key_id, provider, handle)
  where status = 'active';

alter table public.connections enable row level security;

-- No policies are created on purpose. Access is restricted to the
-- service role key used by the API server.
