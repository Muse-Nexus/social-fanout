-- Owner key viewing. key_hash and key_fingerprint stay the one-way identity
-- used for auth and selection; key_ciphertext is an AES-256-GCM sealed copy
-- (server secret API_KEY_REVEAL_SECRET, row id bound as additional data) that
-- lets a signed-in owner view and copy a key again from the dashboard.
-- Written at creation and backfilled on first authenticated use for older
-- keys. api_keys keeps RLS enabled with no policies, so only the service role
-- can read this column.

alter table public.api_keys
  add column if not exists key_ciphertext text null;
