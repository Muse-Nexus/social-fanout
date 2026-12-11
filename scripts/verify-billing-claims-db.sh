#!/usr/bin/env bash
# Disposable CI Postgres only; never production credentials or existing databases.
set -euo pipefail
[[ "${PGDATABASE:-}" == billing_claim_fixture ]] || { echo 'Refusing non-fixture database'; exit 1; }
[[ "${PGHOST:-}" == 127.0.0.1 || "${PGHOST:-}" == localhost ]] || { echo 'Refusing non-local host'; exit 1; }
PSQL=(psql -X -q -v ON_ERROR_STOP=1)
# Read-only admission against the actual server, not just caller environment labels.
# Refuse any existing application objects or roles; never reset/drop a database.
admitted=$("${PSQL[@]}" -At <<'SQL'
begin read only;
select current_database()='billing_claim_fixture'
 and current_user='postgres' and session_user='postgres'
 and current_setting('server_version_num')::integer between 170000 and 179999
 and not pg_is_in_recovery()
 and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')
 and not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public')
 and not exists(select 1 from pg_type t join pg_namespace n on n.oid=t.typnamespace where n.nspname='public')
 and not exists(select 1 from pg_roles where rolname in ('anon','authenticated','service_role'));
commit;
SQL
)
[[ "$admitted" == t ]] || { echo 'Refusing nonempty or mismatched PostgreSQL fixture server'; exit 1; }
"${PSQL[@]}" <<'SQL'
create role anon; create role authenticated; create role service_role bypassrls;
grant usage on schema public to anon,authenticated,service_role;
SQL
"${PSQL[@]}" -f supabase/migrations/20260525010000_billing_webhook_events.sql
"${PSQL[@]}" -f tests/fixtures/billing-event-claims.sql
"${PSQL[@]}" <<'SQL'
do $$ begin
 if not (select relrowsecurity from pg_class where oid='public.billing_webhook_events'::regclass) then raise exception 'RLS absent'; end if;
 if has_table_privilege('service_role','public.billing_webhook_events','INSERT,UPDATE,DELETE') then raise exception 'Unfenced service write'; end if;
 if has_table_privilege('anon','public.billing_webhook_events','SELECT,INSERT,UPDATE,DELETE') or has_table_privilege('authenticated','public.billing_webhook_events','SELECT,INSERT,UPDATE,DELETE') then raise exception 'Client access'; end if;
 if has_function_privilege('anon','public.claim_billing_webhook_event(text,text,text,integer)','EXECUTE') or has_function_privilege('authenticated','public.claim_billing_webhook_event(text,text,text,integer)','EXECUTE') then raise exception 'Client claim'; end if;
 if has_function_privilege('anon','public.renew_billing_webhook_claim(text,uuid,bigint,integer)','EXECUTE') or has_function_privilege('authenticated','public.finish_billing_webhook_claim(text,uuid,bigint,boolean,integer,text)','EXECUTE') then raise exception 'Client ownership mutation'; end if;
end $$;
SQL
work=$(mktemp -d);trap 'rm -rf "$work"' EXIT
pids=()
for i in {1..8}; do
 "${PSQL[@]}" -Atc "set role service_role;select public.claim_billing_webhook_event('evt_race','invoice.paid',repeat('a',64),120)->>'action';" >"$work/$i" & pids+=("$!")
done
for pid in "${pids[@]}";do wait "$pid";done
[[ $(grep -l '^acquired$' "$work"/* | wc -l) -eq 1 ]]
[[ $(grep -l '^busy$' "$work"/* | wc -l) -eq 7 ]]
"${PSQL[@]}" <<'SQL'
set role service_role;
do $$ declare result jsonb; token uuid; begin
 select claim_token into token from public.billing_webhook_events where event_id='evt_race';
 if public.finish_billing_webhook_claim('evt_race',gen_random_uuid(),1,true) then raise exception 'Wrong token finished'; end if;
 if public.finish_billing_webhook_claim('evt_race',token,2,true) then raise exception 'Wrong generation finished'; end if;
 if not public.renew_billing_webhook_claim('evt_race',token,1,120) then raise exception 'Owner renewal failed'; end if;
 if not public.finish_billing_webhook_claim('evt_race',token,1,true,2,'checkout_superseded') then raise exception 'Owner completion failed'; end if;
 if public.finish_billing_webhook_claim('evt_race',token,1,false,0,'completed') then raise exception 'Terminal status overwritten'; end if;
 if public.renew_billing_webhook_claim('evt_race',token,1,120) then raise exception 'Terminal renewed'; end if;
 result:=public.claim_billing_webhook_event('evt_race','invoice.paid',repeat('a',64));
 if result->>'action'<>'processed' or result->'outcome'->>'reason'<>'checkout_superseded' or (result->>'affectedApiKeys')::int<>2 then raise exception 'Outcome lost'; end if;
 result:=public.claim_billing_webhook_event('evt_race','invoice.paid',repeat('b',64));
 if result->>'reason'<>'identity_conflict' then raise exception 'Payload conflict ignored'; end if;
 result:=public.claim_billing_webhook_event('evt_failed','invoice.paid',repeat('a',64));token:=(result->'claim'->>'token')::uuid;
 if not public.finish_billing_webhook_claim('evt_failed',token,1,false,0,'completed') then raise exception 'Failure recording failed'; end if;
 if (select error_message from public.billing_webhook_events where event_id='evt_failed') <> 'processing_failed' then raise exception 'Unsafe failure persistence'; end if;
 if public.claim_billing_webhook_event('evt_failed','invoice.paid',repeat('a',64))->>'reason'<>'prior_failure' then raise exception 'Failed partial effect replayed'; end if;
 perform public.claim_billing_webhook_event('evt_expired','invoice.paid',repeat('a',64));
end $$;
reset role;
-- Only fixture superuser moves time/creates a pre-migration row. Runtime cannot.
update public.billing_webhook_events set lease_expires_at=clock_timestamp()-interval '1 second' where event_id='evt_expired';
insert into public.billing_webhook_events(event_id,type,status) values('evt_legacy','invoice.paid','processing');
set role service_role;
do $$ declare token uuid; begin
 select claim_token into token from public.billing_webhook_events where event_id='evt_expired';
 if public.claim_billing_webhook_event('evt_expired','invoice.paid',repeat('a',64))->>'reason'<>'expired_claim' then raise exception 'Expired work replayed'; end if;
 if public.renew_billing_webhook_claim('evt_expired',token,1) or public.finish_billing_webhook_claim('evt_expired',token,1,true) or public.finish_billing_webhook_claim('evt_expired',token,1,false) then raise exception 'Expired owner mutated state'; end if;
 if public.claim_billing_webhook_event('evt_legacy','invoice.paid',repeat('a',64))->>'reason'<>'legacy_claim' then raise exception 'Legacy work replayed'; end if;
 if exists(select 1 from public.billing_webhook_events where attempt_count>1 or claim_generation>1) then raise exception 'Unexpected automatic takeover'; end if;
end $$;
SQL
# Actual permission failures, not only catalog assertions.
if "${PSQL[@]}" -c "set role anon;select public.claim_billing_webhook_event('evt_forbidden','invoice.paid',repeat('a',64));" >"$work/denied" 2>&1;then echo 'Anonymous claim unexpectedly allowed';exit 1;fi
if "${PSQL[@]}" -c "set role service_role;update public.billing_webhook_events set status='processed' where event_id='evt_expired';" >"$work/denied" 2>&1;then echo 'Unfenced completion unexpectedly allowed';exit 1;fi
echo 'PASS: atomic concurrent claim, token/generation fencing, terminal outcomes, ambiguous-work quarantine, service-only ACL'
