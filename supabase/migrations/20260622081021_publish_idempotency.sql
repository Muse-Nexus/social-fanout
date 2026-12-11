-- Historical production migration. The later checked-in version is
-- intentionally idempotent; retain both version ids to reconcile environments
-- that applied either path.
create table if not exists public.publish_idempotency (
  idempotency_key text primary key,
  status integer not null,
  body jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists publish_idempotency_expires_at_idx
  on public.publish_idempotency (expires_at);

alter table public.publish_idempotency enable row level security;
