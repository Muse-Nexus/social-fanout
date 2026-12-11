-- Runtime persistence for Social Publisher API.
-- The Node process uses the service-role key server-side, so RLS stays enabled
-- while client/browser access remains blocked unless explicit policies are added later.

create extension if not exists pgcrypto;

create table if not exists public.publish_jobs (
  id text primary key,
  account_id text not null,
  platform text not null,
  text text not null,
  media_urls text[] not null default '{}',
  scheduled_at timestamptz,
  status text not null,
  provider text not null,
  provider_post_id text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists publish_jobs_created_at_idx
  on public.publish_jobs (created_at desc);

create index if not exists publish_jobs_account_id_idx
  on public.publish_jobs (account_id);

create table if not exists public.published_posts (
  id uuid primary key default gen_random_uuid(),
  job_id text not null unique references public.publish_jobs(id) on delete cascade,
  account_id text not null,
  platform text not null,
  text text not null,
  media_urls text[] not null default '{}',
  scheduled_at timestamptz,
  status text not null,
  provider text not null,
  provider_post_id text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists published_posts_created_at_idx
  on public.published_posts (created_at desc);

create index if not exists published_posts_account_id_idx
  on public.published_posts (account_id);

-- RLS is intentionally enabled with no browser-readable policies.
-- The Node API uses the server-only service-role key, which bypasses RLS.
-- Anon/authenticated clients should not read or write runtime persistence tables directly.
alter table public.publish_jobs enable row level security;
alter table public.published_posts enable row level security;
