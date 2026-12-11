-- Replace the UUID-array parameter server-side; output only its SHA-256 digest.
select encode(extensions.digest((jsonb_build_object(
    'connections', (select coalesce(jsonb_agg(to_jsonb(c) order by c.id),'[]') from public.connections c where c.id=any(p_connection_ids)),
    'events', (select coalesce(jsonb_agg(to_jsonb(e) order by e.id),'[]') from public.engagement_events e where e.connection_id=any(p_connection_ids)),
    'comments', (select coalesce(jsonb_agg(to_jsonb(a) order by a.id),'[]') from public.instagram_comment_moderation_actions a where a.connection_id=any(p_connection_ids)),
    'messages', (select coalesce(jsonb_agg(to_jsonb(a) order by a.id),'[]') from public.instagram_messages_send_actions a where a.connection_id=any(p_connection_ids)),
    'subscriptions', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id,a.state_fingerprint),'[]') from public.instagram_messages_subscription_attempts a where a.connection_id=any(p_connection_ids)),
    'comment_gates', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id),'[]') from public.instagram_comment_connection_deletion_gates a where a.connection_id=any(p_connection_ids)),
    'message_fences', (select coalesce(jsonb_agg(to_jsonb(a) order by a.connection_id,a.operation),'[]') from public.instagram_messages_connection_fences a where a.connection_id=any(p_connection_ids))
  ))::text,'sha256'),'hex') as snapshot_digest;
