-- Connections are scoped to an HMAC fingerprint of the plaintext API key.
-- Storing the fingerprint on the key row (computed at creation, backfilled on
-- first authenticated use for older keys) lets a signed-in owner select a key
-- from the dashboard without re-pasting the unrecoverable plaintext.

alter table public.api_keys
  add column if not exists key_fingerprint text null;

create index if not exists api_keys_key_fingerprint_idx
  on public.api_keys (key_fingerprint);
