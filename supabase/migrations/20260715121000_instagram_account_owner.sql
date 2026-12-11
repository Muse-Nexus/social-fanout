-- One owner key gets one Publishing row per Instagram Professional account.
-- Instagram Comments belongs to its own app/provider namespace and is guarded
-- by connections_instagram_comments_owner_idx instead.
--
-- Keep this separate from the earlier Comments migration so environments that
-- already applied 20260715120000 still receive the invariant.
create unique index if not exists connections_instagram_owner_account_idx
  on public.connections (api_key_id, (credentials ->> 'instagramUserId'))
  where status = 'active'
    and provider = 'instagram'
    and credentials ->> 'instagramUserId' is not null
    and btrim(credentials ->> 'instagramUserId') <> '';
