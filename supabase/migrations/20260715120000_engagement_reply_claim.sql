-- Prevent duplicate provider replies by reserving one engagement row before
-- the external POST, then recording the provider receipt after it succeeds.

-- Historical unmatched webhook payloads have no tenant owner and no safe
-- product destination. Remove them rather than preserving unowned content.
delete from public.engagement_events
where api_key_fingerprint is null
  and connection_id is null;

-- Cross-process/instance tenant ownership guard. The application also uses a
-- keyed callback lock for memory/dev, but production uniqueness belongs here.
create unique index if not exists connections_instagram_comments_owner_idx
  on public.connections ((credentials ->> 'instagramUserId'))
  where provider = 'instagram_comments'
    and status = 'active'
    and credentials ->> 'commentsGrantState' in ('pending', 'active', 'reconnect_required')
    and credentials ->> 'instagramUserId' is not null
    and btrim(credentials ->> 'instagramUserId') <> '';

alter table public.engagement_events
  drop constraint if exists engagement_events_status_check;

alter table public.engagement_events
  add constraint engagement_events_status_check
  check (status in ('new', 'replying', 'replied', 'dismissed'));

alter table public.engagement_events
  add column if not exists reply_claimed_at timestamptz,
  add column if not exists replied_at timestamptz;

-- Defense in depth: any internal/future hard-delete path must not orphan
-- normalized author/text rows after the protected connection is removed.
alter table public.engagement_events
  drop constraint if exists engagement_events_connection_id_fkey;

alter table public.engagement_events
  add constraint engagement_events_connection_id_fkey
  foreign key (connection_id) references public.connections(id)
  on delete cascade;
