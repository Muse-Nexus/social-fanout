-- Handoff evidence is independent of automatic-reply status. Historical rows
-- remain unknown; an old "replied" value must never imply human delivery.
alter table public.inbound_emails
  add column if not exists first_received_at timestamptz,
  add column if not exists receipt_clock_source text,
  add column if not exists human_handoff_status text not null default 'unknown',
  add column if not exists human_handoff_observed_at timestamptz,
  add column if not exists human_handoff_error_code text,
  add column if not exists human_review_required boolean,
  add column if not exists reply_started_at timestamptz,
  add column if not exists raw_capture jsonb,
  -- Existing/direct legacy inserts must never become eligible for another send.
  add column if not exists automatic_reply_allowed boolean not null default false;

alter table public.inbound_emails
  add constraint inbound_email_receipt_source_check check (receipt_clock_source is null or receipt_clock_source in ('worker_entry', 'database_arrival')),
  add constraint inbound_email_handoff_status_check check (human_handoff_status in ('unknown', 'delivered', 'failed', 'not_configured')),
  add constraint inbound_email_handoff_error_check check (human_handoff_error_code is null or human_handoff_error_code in ('forward_failed', 'fallback_not_configured'));

create index if not exists inbound_emails_human_review_idx
  on public.inbound_emails (first_received_at, received_at)
  where human_review_required is true;

-- One transaction merges handoff/clock receipts BEFORE reply deduplication.
-- No account ownership inference, deletion, provider action, or case closure.
create or replace function public.record_inbound_email_intake(
  p_message_id text,
  p_payload jsonb,
  p_first_received_at timestamptz,
  p_handoff_status text,
  p_handoff_observed_at timestamptz,
  p_claim_reply boolean
)
returns table (
  inbound_id uuid,
  reply_status text,
  reply_claimed boolean,
  human_handoff_status text,
  human_review_required boolean,
  first_received_at timestamptz,
  capture_content_sha256 text
)
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_row public.inbound_emails%rowtype;
  v_now timestamptz := clock_timestamp();
  v_claimed boolean := false;
  v_handoff text;
  v_observed timestamptz;
  v_first_received_at timestamptz;
  v_receipt_clock_source text;
  v_capture jsonb;
  v_captured_at timestamptz;
  v_expires_at timestamptz;
  v_inserted_count integer;
begin
  if nullif(trim(p_message_id), '') is null
    or nullif(trim(p_payload ->> 'from'), '') is null
    or nullif(trim(p_payload ->> 'to'), '') is null
    or p_handoff_status is null
    or p_handoff_status not in ('unknown', 'delivered', 'failed', 'not_configured')
    or (p_handoff_status <> 'unknown' and (p_first_received_at is null or p_handoff_observed_at is null))
    or (p_handoff_status = 'unknown' and (p_first_received_at is not null or p_handoff_observed_at is not null))
    or (p_first_received_at is null) <> (p_handoff_observed_at is null)
    or p_first_received_at > v_now + interval '5 minutes'
    or p_handoff_observed_at > v_now + interval '5 minutes'
    or p_handoff_observed_at < p_first_received_at
  then raise exception 'Invalid inbound intake metadata'; end if;

  -- Only the authenticated worker can attest storage. This receipt records its
  -- bounded private reference, not proof of object existence or staff review.
  if p_payload ? 'capture' then
    v_capture := p_payload -> 'capture';
    if jsonb_typeof(v_capture) is distinct from 'object' then
      raise exception 'Invalid inbound capture receipt';
    end if;
    if not (v_capture ?& array['rawKey', 'rawSha256', 'contentSha256', 'rawBytes',
        'capturedAt', 'expiresAt', 'textTruncated', 'htmlTruncated'])
      or (select count(*) from jsonb_object_keys(v_capture)) <> 8
      or jsonb_typeof(v_capture -> 'rawKey') <> 'string'
      or (v_capture ->> 'rawKey') !~ '^inbound/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.eml$'
      or jsonb_typeof(v_capture -> 'rawSha256') <> 'string'
      or (v_capture ->> 'rawSha256') !~ '^[0-9a-f]{64}$'
      or jsonb_typeof(v_capture -> 'contentSha256') <> 'string'
      or (v_capture ->> 'contentSha256') !~ '^[0-9a-f]{64}$'
      or jsonb_typeof(v_capture -> 'rawBytes') <> 'number'
      or jsonb_typeof(v_capture -> 'capturedAt') <> 'string'
      or (v_capture ->> 'capturedAt') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'
      or jsonb_typeof(v_capture -> 'expiresAt') <> 'string'
      or (v_capture ->> 'expiresAt') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'
      or jsonb_typeof(v_capture -> 'textTruncated') <> 'boolean'
      or jsonb_typeof(v_capture -> 'htmlTruncated') <> 'boolean'
    then raise exception 'Invalid inbound capture receipt'; end if;
    if (v_capture ->> 'rawBytes')::numeric < 1
      or (v_capture ->> 'rawBytes')::numeric > 26214400
      or (v_capture ->> 'rawBytes')::numeric <> trunc((v_capture ->> 'rawBytes')::numeric)
    then raise exception 'Invalid inbound capture receipt'; end if;
    begin
      v_captured_at := (v_capture ->> 'capturedAt')::timestamptz;
      v_expires_at := (v_capture ->> 'expiresAt')::timestamptz;
    exception when invalid_datetime_format or datetime_field_overflow then
      raise exception 'Invalid inbound capture receipt';
    end;
    if p_first_received_at is null
      or v_captured_at < p_first_received_at
      or v_captured_at > v_now + interval '5 minutes'
      or v_expires_at <> v_captured_at + interval '72 hours'
      or v_expires_at <= v_now
    then raise exception 'Invalid inbound capture receipt'; end if;
  end if;
  -- Small positive clock skew must never extend a privacy deadline.
  if p_first_received_at is not null then
    p_first_received_at := least(p_first_received_at, v_now);
    p_handoff_observed_at := least(p_handoff_observed_at, v_now);
  end if;

  insert into public.inbound_emails (
    message_id, from_email, from_name, to_email, subject, body_text, body_html,
    headers, status, human_review_required, automatic_reply_allowed
  ) values (
    p_message_id, p_payload ->> 'from', p_payload ->> 'fromName', p_payload ->> 'to',
    p_payload ->> 'subject', p_payload ->> 'text', p_payload ->> 'html',
    p_payload -> 'headers', 'received', true, true
  ) on conflict (message_id) do nothing;
  get diagnostics v_inserted_count = row_count;

  select * into v_row from public.inbound_emails e
  where e.message_id = p_message_id for update;
  if lower(v_row.from_email) <> lower(p_payload ->> 'from')
    or lower(v_row.to_email) <> lower(p_payload ->> 'to')
    -- Missing and JSON null normalize to SQL NULL; empty strings stay distinct.
    -- Transit headers can change on retry and are not message-body identity.
    or v_row.subject is distinct from (p_payload ->> 'subject')
    or v_row.body_text is distinct from (p_payload ->> 'text')
    or v_row.body_html is distinct from (p_payload ->> 'html')
  then raise exception 'Inbound message identity conflict'; end if;

  -- A visible body prefix cannot establish attachment/full-content identity.
  -- Legacy upgrades and capture downgrades need manual review, not a guess.
  if (v_capture is not null and v_row.raw_capture is null and v_inserted_count = 0)
    or (v_capture is null and v_row.raw_capture is not null)
    or (v_capture is not null and v_row.raw_capture is not null
      and (v_capture ->> 'contentSha256') is distinct from (v_row.raw_capture ->> 'contentSha256'))
  then raise exception 'Inbound capture identity conflict'; end if;

  v_first_received_at := v_row.first_received_at;
  v_receipt_clock_source := v_row.receipt_clock_source;
  if p_first_received_at is not null then
    if v_first_received_at is null or p_first_received_at < v_first_received_at then
      v_first_received_at := p_first_received_at;
      v_receipt_clock_source := 'worker_entry';
    end if;
    -- An old database arrival is proven server evidence even if the original
    -- worker supplied no clock. A new retry must never freshen that deadline.
    if v_row.received_at < v_first_received_at then
      v_first_received_at := v_row.received_at;
      v_receipt_clock_source := 'database_arrival';
    end if;
  end if;

  v_handoff := v_row.human_handoff_status;
  v_observed := v_row.human_handoff_observed_at;
  if p_handoff_status = 'delivered' then
    v_observed := case when v_handoff = 'delivered'
      then least(v_observed, p_handoff_observed_at) else p_handoff_observed_at end;
    v_handoff := 'delivered';
  elsif v_handoff <> 'delivered' and p_handoff_status <> 'unknown'
    and (v_observed is null or p_handoff_observed_at >= v_observed) then
    v_handoff := p_handoff_status;
    v_observed := p_handoff_observed_at;
  end if;

  -- Consume one opportunity before any AI/mailer work. A timeout/failed PATCH
  -- cannot prove no email was sent; there is deliberately no automatic reclaim.
  v_claimed := coalesce(p_claim_reply, false) and v_row.automatic_reply_allowed
    and v_row.status = 'received';
  update public.inbound_emails e set
    first_received_at = v_first_received_at,
    receipt_clock_source = v_receipt_clock_source,
    human_handoff_status = v_handoff,
    human_handoff_observed_at = v_observed,
    human_handoff_error_code = case v_handoff when 'failed' then 'forward_failed'
      when 'not_configured' then 'fallback_not_configured' else null end,
    human_review_required = coalesce(e.human_review_required, true),
    status = case when v_claimed then 'processing' else e.status end,
    reply_started_at = case when v_claimed then v_now else e.reply_started_at end,
    automatic_reply_allowed = case when v_claimed then false else e.automatic_reply_allowed end,
    raw_capture = case when v_capture is not null and (e.raw_capture is null
      or v_captured_at > (e.raw_capture ->> 'capturedAt')::timestamptz)
      then v_capture else e.raw_capture end
  where e.id = v_row.id returning * into v_row;

  return query select v_row.id, v_row.status, v_claimed,
    v_row.human_handoff_status, v_row.human_review_required, v_row.first_received_at,
    v_row.raw_capture ->> 'contentSha256';
end;
$$;
revoke all on function public.record_inbound_email_intake(text,jsonb,timestamptz,text,timestamptz,boolean)
  from public, anon, authenticated;
grant execute on function public.record_inbound_email_intake(text,jsonb,timestamptz,text,timestamptz,boolean)
  to service_role;
