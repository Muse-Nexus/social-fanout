#!/usr/bin/env bash
# ONLY disposable local/CI Postgres. Never use production credentials here.
set -euo pipefail
: "${PGDATABASE:?PGDATABASE required}"
[[ "$PGDATABASE" == feedback_fixture ]] || { echo 'Refusing non-fixture database'; exit 1; }
[[ "${PGHOST:-}" == 127.0.0.1 || "${PGHOST:-}" == localhost ]] || { echo 'Refusing non-local fixture host'; exit 1; }
PSQL=(psql -X -q -v ON_ERROR_STOP=1)
"${PSQL[@]}" <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create table auth.users(id uuid primary key);
insert into auth.users values ('11111111-1111-4111-8111-111111111111'),('22222222-2222-4222-8222-222222222222');
grant usage on schema public to anon, authenticated, service_role;
SQL
"${PSQL[@]}" -f supabase/migrations/20261101082251_product_feedback.sql
"${PSQL[@]}" <<'SQL'
do $$ begin
 if not (select relrowsecurity from pg_class where oid='public.product_feedback'::regclass) then raise exception 'RLS missing'; end if;
 if has_table_privilege('anon','public.product_feedback','SELECT,INSERT,UPDATE,DELETE') or has_table_privilege('authenticated','public.product_feedback','SELECT,INSERT,UPDATE,DELETE') then raise exception 'Client table access'; end if;
 if has_function_privilege('anon','public.submit_product_feedback(uuid,uuid,text,text,text,text)','EXECUTE') or has_function_privilege('authenticated','public.submit_product_feedback(uuid,uuid,text,text,text,text)','EXECUTE') then raise exception 'Client RPC access'; end if;
 if not has_function_privilege('service_role','public.submit_product_feedback(uuid,uuid,text,text,text,text)','EXECUTE') then raise exception 'Server RPC unavailable'; end if;
end $$;
set role service_role;
do $$ declare result text; begin
 result := public.submit_product_feedback('99999999-9999-4999-8999-999999999999','11111111-1111-4111-8111-111111111111','bug','Synthetic SQL fixture',null,'setup');
 if result <> 'saved' then raise exception 'Initial save failed'; end if;
 result := public.submit_product_feedback('99999999-9999-4999-8999-999999999999','11111111-1111-4111-8111-111111111111','bug','Synthetic SQL fixture',null,'setup');
 if result <> 'saved' then raise exception 'Replay failed'; end if;
 result := public.submit_product_feedback('99999999-9999-4999-8999-999999999999','11111111-1111-4111-8111-111111111111','bug','Changed fixture',null,'setup');
 if result <> 'conflict' then raise exception 'Changed body overwrite'; end if;
 result := public.submit_product_feedback('99999999-9999-4999-8999-999999999999','22222222-2222-4222-8222-222222222222','bug','Synthetic SQL fixture',null,'setup');
 if result <> 'conflict' then raise exception 'Owner isolation failed'; end if;
 if (select count(*) from public.product_feedback) <> 1 then raise exception 'Duplicate row'; end if;
end $$;
reset role;
SQL
work=$(mktemp -d);trap 'rm -rf "$work"' EXIT
# Eight simultaneous requests for another synthetic owner must atomically save only five.
for i in {1..8}; do
 "${PSQL[@]}" -Atc "set role service_role; select public.submit_product_feedback('88888888-8888-4888-8888-88888888888$i','22222222-2222-4222-8222-222222222222','idea','Synthetic concurrent fixture $i',null,null);" >"$work/$i" &
done
wait
[[ $(grep -l '^saved$' "$work"/* | wc -l) -eq 5 ]]
[[ $(grep -l '^rate_limited$' "$work"/* | wc -l) -eq 3 ]]
"${PSQL[@]}" <<'SQL'
do $$ begin
 if (select count(*) from public.product_feedback where owner_user_id='22222222-2222-4222-8222-222222222222') <> 5 then raise exception 'Durable limit raced'; end if;
end $$;
-- Deleting the synthetic account removes only its own feedback.
delete from auth.users where id='22222222-2222-4222-8222-222222222222';
do $$ begin
 if (select count(*) from public.product_feedback) <> 1 then raise exception 'Cascade ownership wrong'; end if;
end $$;
SQL
printf 'PASS: feedback migration, RLS/ACL, server role, exact replay, changed-body/owner conflicts, concurrent durable 5/hour and scoped deletion\n'
