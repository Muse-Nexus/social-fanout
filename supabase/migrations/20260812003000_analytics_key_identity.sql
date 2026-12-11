-- Keep the durable API-key row id and the connection/OAuth fingerprint as
-- separate analytics identities. Both are nullable: public acquisition events
-- have neither, and legacy keys may not have a stored fingerprint yet.

alter table public.analytics_events
  add column if not exists api_key_fingerprint text;

-- key_fingerprint is derived from the unique plaintext API key, so duplicate
-- non-null values indicate corrupt ownership and must fail closed.
create unique index if not exists api_keys_key_fingerprint_unique_idx
  on public.api_keys (key_fingerprint);

-- The individual foreign keys prove that each identity exists. This composite
-- key additionally proves that a non-null pair belongs to the same key row.
create unique index if not exists api_keys_id_key_fingerprint_unique_idx
  on public.api_keys (id, key_fingerprint);

create index if not exists analytics_events_api_key_fingerprint_idx
  on public.analytics_events (api_key_fingerprint, occurred_at desc)
  where api_key_fingerprint is not null;

-- Preserve every existing api_key_id. Backfill only the independently
-- provable id -> fingerprint join; keys without a fingerprint remain null.
update public.analytics_events as events
set api_key_fingerprint = keys.key_fingerprint
from public.api_keys as keys
where events.api_key_id = keys.id
  and events.api_key_fingerprint is null
  and keys.key_fingerprint is not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'analytics_events_api_key_fingerprint_fkey'
      and conrelid = 'public.analytics_events'::regclass
  ) then
    alter table public.analytics_events
      add constraint analytics_events_api_key_fingerprint_fkey
      foreign key (api_key_fingerprint)
      references public.api_keys (key_fingerprint)
      on update cascade
      on delete set null;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'analytics_events_api_key_identity_fkey'
      and conrelid = 'public.analytics_events'::regclass
  ) then
    alter table public.analytics_events
      add constraint analytics_events_api_key_identity_fkey
      foreign key (api_key_id, api_key_fingerprint)
      references public.api_keys (id, key_fingerprint)
      match simple
      on update cascade
      on delete set null;
  end if;
end
$$;

comment on column public.analytics_events.api_key_id is
  'Durable public.api_keys.id foreign key when an authenticated request resolved a stored key.';

comment on column public.analytics_events.api_key_fingerprint is
  'Stable HMAC API-key fingerprint for connection and OAuth funnel joins; never plaintext key material.';
