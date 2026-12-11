-- Private tester feedback; no client table grants, notification or AI side effect.
begin;
create table public.product_feedback (
  id uuid primary key,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  category text not null check (category in ('bug', 'idea', 'other')),
  message text not null check (char_length(message) between 1 and 4000),
  contact_email text check (char_length(contact_email) <= 254),
  page text check (page in ('setup', 'publishing', 'posts', 'inbox', 'connections', 'keys', 'settings', 'other')),
  created_at timestamptz not null default now()
);
create index product_feedback_owner_created on public.product_feedback(owner_user_id, created_at desc);
alter table public.product_feedback enable row level security;
revoke all on public.product_feedback from public, anon, authenticated;
grant select, insert, delete on public.product_feedback to service_role;

create function public.submit_product_feedback(p_id uuid, p_owner uuid, p_category text, p_message text, p_contact_email text, p_page text)
returns text language plpgsql security invoker set search_path = pg_catalog, public as $$
declare existing public.product_feedback%rowtype;
begin
  -- Serializes the durable per-account allowance across replicas and restarts.
  perform pg_advisory_xact_lock(hashtextextended('product_feedback:' || p_owner::text, 0));
  select * into existing from public.product_feedback where id = p_id;
  if found then
    if existing.owner_user_id = p_owner and existing.category = p_category and existing.message = p_message
      and existing.contact_email is not distinct from p_contact_email and existing.page is not distinct from p_page then
      return 'saved';
    end if;
    return 'conflict';
  end if;
  if (select count(*) from public.product_feedback where owner_user_id = p_owner and created_at > now() - interval '1 hour') >= 5 then
    return 'rate_limited';
  end if;
  insert into public.product_feedback(id, owner_user_id, category, message, contact_email, page)
    values(p_id, p_owner, p_category, p_message, p_contact_email, p_page);
  return 'saved';
end;
$$;
revoke all on function public.submit_product_feedback(uuid, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.submit_product_feedback(uuid, uuid, text, text, text, text) to service_role;
commit;
