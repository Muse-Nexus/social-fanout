-- Instagram Comments is authorized through its own Meta app and stored under
-- its own provider namespace. Rebuild the account-ownership invariant for that
-- namespace so a webhook account can never be routed to two tenant keys.
--
-- This is forward-only compatibility for environments that already applied the
-- earlier index while Comments still lived inside the Publishing namespace. It
-- never copies or merges app-scoped grants. Before rebuilding the index,
-- revoke/redact legacy Comments-only rows and remove Comments capability fields
-- from Publishing rows so an old app token cannot remain silently available
-- under provider=instagram. Revoking in place preserves linked inbox history;
-- 151200 intentionally made those rows cascade on connection deletion.

-- A pre-split Comments-only row never held a trusted Publishing grant. Revoke
-- it and replace its credential blob with a non-secret reconnect marker instead
-- of deleting the row and cascading away engagement history. Genuine
-- Publishing rows are excluded explicitly and remain untouched here. Preserve
-- only the old app-scoped identity fields needed to honor a later valid signed
-- deletion request from that app; every token, scope, and grant field is
-- discarded.
update public.connections
set
  status = 'revoked',
  credentials = jsonb_strip_nulls(
    jsonb_build_object(
      'useCase', 'comments',
      'userId', nullif(btrim(credentials ->> 'userId'), ''),
      'appScopedUserId', nullif(btrim(credentials ->> 'appScopedUserId'), ''),
      'instagramUserId', nullif(btrim(credentials ->> 'instagramUserId'), ''),
      'username', nullif(btrim(credentials ->> 'username'), ''),
      'legacyCommentsReconnectRequired', true,
      'legacyCommentsRedactedAt', to_jsonb(clock_timestamp())
    )
  ),
  updated_at = now()
where provider = 'instagram'
  and credentials ->> 'useCase' = 'comments'
  and not (
    credentials ->> 'publishingGrantedViaOAuth' = 'true'
    and credentials ->> 'publishingGrantState' in ('active', 'reconnect_required')
    and coalesce(credentials -> 'scopes', '[]'::jsonb)
      ? 'instagram_business_content_publish'
  );

-- A Publishing row could also have received a merged Comments capability.
-- Strip only Comments-specific fields; the Publishing accessToken, scopes,
-- expiry, identity, provenance, and state fields are deliberately not listed.
update public.connections
set
  credentials =
    credentials - array[
      'commentsAccessToken',
      'commentsExpiresIn',
      'commentsExpiresAt',
      'commentsTokenType',
      'commentsScopes',
      'commentsGrantedViaOAuth',
      'commentsGrantState',
      'commentsRefreshedAt',
      'commentsSubscriptionActive',
      'commentsSubscribedAt',
      'comments_access_token',
      'comments_expires_in',
      'comments_expires_at',
      'comments_token_type',
      'comments_scopes',
      'comments_granted_via_oauth',
      'comments_grant_state',
      'comments_refreshed_at',
      'comments_subscription_active',
      'comments_subscribed_at'
    ]::text[],
  updated_at = now()
where provider = 'instagram'
  and credentials ?| array[
    'commentsAccessToken',
    'commentsExpiresIn',
    'commentsExpiresAt',
    'commentsTokenType',
    'commentsScopes',
    'commentsGrantedViaOAuth',
    'commentsGrantState',
    'commentsRefreshedAt',
    'commentsSubscriptionActive',
    'commentsSubscribedAt',
    'comments_access_token',
    'comments_expires_in',
    'comments_expires_at',
    'comments_token_type',
    'comments_scopes',
    'comments_granted_via_oauth',
    'comments_grant_state',
    'comments_refreshed_at',
    'comments_subscription_active',
    'comments_subscribed_at'
  ];

-- If a genuine Publishing row inherited the old Comments useCase marker,
-- normalize that non-secret discriminator after removing Comments fields.
update public.connections
set
  credentials = jsonb_set(credentials, '{useCase}', '"publishing"'::jsonb, true),
  updated_at = now()
where provider = 'instagram'
  and credentials ->> 'publishingGrantedViaOAuth' = 'true'
  and credentials ->> 'useCase' = 'comments';

drop index if exists public.connections_instagram_comments_owner_idx;

create unique index connections_instagram_comments_owner_idx
  on public.connections ((credentials ->> 'instagramUserId'))
  where provider = 'instagram_comments'
    and status = 'active'
    and credentials ->> 'commentsGrantState' in ('pending', 'active', 'reconnect_required')
    and credentials ->> 'instagramUserId' is not null
    and btrim(credentials ->> 'instagramUserId') <> '';
