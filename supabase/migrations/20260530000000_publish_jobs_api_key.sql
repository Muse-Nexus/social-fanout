-- Track which API key owns each publish_job row.
--
-- The scheduled-publish worker uses this to fan outbound webhooks to the
-- subscriptions registered under the originating key. Without this column
-- scheduled jobs cannot emit publish.succeeded / publish.failed because
-- the publish-time request context is gone by the time the tick runs.

alter table public.publish_jobs
  add column if not exists api_key_id text
    references public.api_keys(id) on delete set null;

create index if not exists publish_jobs_api_key_id_idx
  on public.publish_jobs (api_key_id)
  where api_key_id is not null;
