-- Durable idempotency for POST /v1/publish.
--
-- Replaces the best-effort in-memory store (10-minute TTL, per-process, wiped on
-- restart/redeploy) for the hard guarantee its comment promised: a row keyed by
-- (api_key:idempotency_key) holding the FIRST response, so a replay is collapsed
-- across restarts, redeploys, multiple instances, and slow retries (e.g. a
-- scheduled poster re-running hours later). Written/read ONLY by the server via
-- the Supabase service role key.

create table if not exists public.publish_idempotency (
  idempotency_key text primary key,
  status integer not null,
  body jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Read path filters on expires_at; prune path deletes by it.
create index if not exists publish_idempotency_expires_at_idx
  on public.publish_idempotency (expires_at);

-- Service-role only (it bypasses RLS). Enabling RLS with no policies denies all
-- anon/authenticated access — the safe default for an operational table that
-- caches response bodies. Mirrors outbound_webhooks / publish_jobs.
alter table public.publish_idempotency enable row level security;
