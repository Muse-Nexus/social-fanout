-- API keys persisted in Supabase, scoped to authenticated users.
-- `user_id` is the Supabase auth.users.id of the owner (nullable so admin/
-- service-provisioned keys can exist without a user owner).

create table if not exists public.api_keys (
  id text primary key,
  user_id uuid null,
  name text not null,
  key_hash text not null,
  key_prefix text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz null
);

create index if not exists api_keys_user_id_idx
  on public.api_keys (user_id);

-- Unique index on key_hash so duplicates can't be inserted; not partial so
-- ON CONFLICT can target it cleanly if needed in the future.
create unique index if not exists api_keys_key_hash_idx
  on public.api_keys (key_hash);

alter table public.api_keys enable row level security;

-- No policies are created on purpose. Access is restricted to the service
-- role key used by the API server.
