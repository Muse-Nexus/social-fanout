-- Centralized error log for production diagnostics and AI-triage agents.
-- Routes can write here when a non-fatal recoverable error happens so an
-- external watcher (Manus agent / on-call dashboard) can see what's broken.

create table if not exists public.error_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  source text not null,
  severity text not null default 'error' check (severity in ('warn', 'error', 'critical')),
  endpoint text,
  api_key_id text references public.api_keys(id) on delete set null,
  provider text,
  error_code text,
  message text,
  payload jsonb,
  resolved_at timestamptz,
  resolved_by text
);

create index if not exists error_log_unresolved_idx
  on public.error_log (created_at desc)
  where resolved_at is null;

create index if not exists error_log_source_idx
  on public.error_log (source, created_at desc);

create index if not exists error_log_severity_idx
  on public.error_log (severity, created_at desc)
  where resolved_at is null;

alter table public.error_log enable row level security;

-- Service role only; never exposed to public/anon clients.
