-- Remove Pinterest API-returned data retained by older publishing flows.
-- Pinterest Boards are now fetched only for a live selector, and Pin ids are
-- returned only in the immediate HTTP response. Scheduling and replay require
-- a fresh Board selection and are intentionally unavailable for Pinterest.

update public.connections
set
  credentials = (credentials
    - 'user'
    - 'defaultBoardId'
    - 'default_board_id'
    - 'scope'
    - 'tokenType'
    - 'token_type'
    - 'responseType'
    - 'response_type'
    - 'expiresIn'
    - 'refreshTokenExpiresIn'
    - 'refreshExpiresIn'
    - 'expiresAt'
    - 'refreshTokenExpiresAt'
    - 'refreshedAt')
    || jsonb_build_object('refreshedAt', 0),
  updated_at = now()
where provider = 'pinterest';

update public.publish_jobs
set
  account_id = case
    when coalesce(original_request->>'connectionId', '') <> ''
      then original_request->>'connectionId'
    when account_id ~ '^[0-9]+$'
      then 'pinterest-redacted-' || id
    else account_id
  end,
  original_request =
    (coalesce(original_request, '{}'::jsonb) - 'pageId' - 'accountId')
    || case
      when coalesce(original_request->>'connectionId', '') <> ''
        then jsonb_build_object(
          'accountId',
          original_request->>'connectionId'
        )
      else '{}'::jsonb
    end,
  provider_post_id = null,
  scheduled_at = case when status = 'scheduled' then null else scheduled_at end,
  status = case when status = 'scheduled' then 'failed' else status end,
  error_message = case
    when status = 'scheduled'
      then 'Pinterest schedule canceled; choose the Board again and publish immediately.'
    when error_message is not null
      then 'Pinterest publish failed; provider response details were removed.'
    else null
  end,
  updated_at = now()
where platform = 'pinterest' or provider = 'pinterest';

update public.published_posts as posts
set
  account_id = jobs.account_id,
  provider_post_id = null,
  error_message = case
    when posts.error_message is not null
      then 'Pinterest publish failed; provider response details were removed.'
    else null
  end,
  updated_at = now()
from public.publish_jobs as jobs
where posts.job_id = jobs.id
  and (posts.platform = 'pinterest' or posts.provider = 'pinterest');

-- Idempotency bodies from the previous flow may contain a returned Pin id.
-- These rows are short-lived operational cache entries, so deleting the
-- Pinterest subset is safer than trying to reconstruct a partial response.
delete from public.publish_idempotency
where body::text ~
  '"(provider|platform)"[[:space:]]*:[[:space:]]*"pinterest"';
