-- Every API key is independent: the same Instagram account, Facebook login or
-- Page can be connected on any number of keys, each with its own connection,
-- tokens and inbox. Ownership is enforced per key, and an inbound comment or
-- message is stored once per connection that receives it.

-- Instagram Comments: one live grant per account per key (was: per account
-- across every key).
drop index if exists public.connections_instagram_comments_owner_idx;
create unique index if not exists connections_instagram_comments_key_owner_idx
  on public.connections (api_key_id, (credentials ->> 'instagramUserId'))
  where provider = 'instagram_comments'
    and status = 'active'
    and credentials ->> 'commentsGrantState' in ('pending', 'active', 'reconnect_required')
    and credentials ->> 'instagramUserId' is not null
    and btrim(credentials ->> 'instagramUserId') <> '';

-- Instagram Messages: the same, per key.
drop index if exists public.connections_instagram_messages_owner_idx;
create unique index if not exists connections_instagram_messages_key_owner_idx
  on public.connections (api_key_id, (credentials ->> 'instagramUserId'))
  where provider = 'instagram_messages'
    and status = 'active'
    and credentials ->> 'messagesGrantState' in ('pending', 'active', 'reconnect_required')
    and credentials ->> 'instagramUserId' is not null
    and btrim(credentials ->> 'instagramUserId') <> '';

-- Inbox events deduplicate per receiving connection, so each key keeps its
-- own copy. NULLS NOT DISTINCT keeps connection-less rows deduplicated on
-- (provider, external_id) exactly as before.
alter table public.engagement_events
  add constraint engagement_events_connection_external_id_key
  unique nulls not distinct (connection_id, provider, external_id);
alter table public.engagement_events
  drop constraint if exists engagement_events_provider_external_id_key;
