-- Replay support for publish_jobs.
--
-- Keep the originating PublishRequest so a failed job can be re-published, and
-- track retry attempts. Additive + nullable/defaulted so existing rows and
-- writers are unaffected. published_posts intentionally does NOT get these
-- columns — only live jobs are replayable.

alter table public.publish_jobs
  add column if not exists original_request jsonb,
  add column if not exists retry_count integer not null default 0,
  add column if not exists last_retried_at timestamptz;
