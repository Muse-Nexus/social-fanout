\set ON_ERROR_STOP on
create function public.test_assert(ok boolean,label text) returns void language plpgsql as $$begin if ok is not true then raise exception 'FAIL %',label; end if; end$$;
select public.test_assert(not has_table_privilege('service_role','public.musa_workspace_oauth_clients','SELECT'),'table is RPC-only');
select public.test_assert(not has_function_privilege('authenticated','public.musa_oauth_client_claim(uuid)','EXECUTE'),'browser cannot register a client');
select public.test_assert(has_function_privilege('service_role','public.musa_oauth_client_claim(uuid)','EXECUTE'),'service can register a client');
create table public.test_claim as select public.musa_oauth_client_claim('11111111-1111-4111-8111-111111111111') value;
select public.test_assert(value->>'status'='create','first attempt claims durable creation') from public.test_claim;
select public.test_assert(public.musa_oauth_client_claim('11111111-1111-4111-8111-111111111111')->>'status'='busy','concurrent attempt does not create twice');
update public.musa_workspace_oauth_clients set lease_expires_at=clock_timestamp()-interval '1 minute';
select public.test_assert(public.musa_oauth_client_claim('11111111-1111-4111-8111-111111111111')->>'status'='uncertain','expired attempt needs reconciliation, not recreation');
select public.test_assert(not public.musa_oauth_client_finish('11111111-1111-4111-8111-111111111111',gen_random_uuid(),'22222222-2222-4222-8222-222222222222'),'another lease cannot finish');
select public.test_assert(public.musa_oauth_client_finish('11111111-1111-4111-8111-111111111111',(value->>'leaseId')::uuid,'22222222-2222-4222-8222-222222222222'),'late matching attempt can finish') from public.test_claim;
select public.test_assert(public.musa_oauth_client_claim('11111111-1111-4111-8111-111111111111')->>'clientId'='22222222-2222-4222-8222-222222222222','replay returns the same public client');
select public.test_assert(not public.musa_oauth_client_finish('11111111-1111-4111-8111-111111111111',(value->>'leaseId')::uuid,'33333333-3333-4333-8333-333333333333'),'finished binding cannot be replaced') from public.test_claim;
select public.test_assert(public.musa_oauth_client_tenant('22222222-2222-4222-8222-222222222222')='11111111-1111-4111-8111-111111111111'::uuid,'bridge resolves exact tenant');
select public.test_assert(public.musa_oauth_client_tenant('unknown') is null,'unknown client is refused');
