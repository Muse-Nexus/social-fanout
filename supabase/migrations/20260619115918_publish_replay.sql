-- Historical production migration. The later checked-in version is
-- intentionally idempotent; retain both version ids to reconcile environments
-- that applied either path.
alter table public.publish_jobs
  add column if not exists original_request jsonb,
  add column if not exists retry_count integer not null default 0,
  add column if not exists last_retried_at timestamptz;
