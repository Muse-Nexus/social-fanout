-- Narrow private-envelope adapter. The generic OAuth validators stay unchanged.
-- All steps share one SQL transaction; no partial/unbound private row is visible.
create function public.create_linkedin_review_oauth_transaction(p_state_hash text,p_payload jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
declare r jsonb; k public.api_keys%rowtype; c public.connections%rowtype; stored boolean;
begin
 if jsonb_typeof(p_payload) is distinct from 'object'
   or coalesce(p_payload->>'apiKeyFingerprint' !~ '^[a-f0-9]{64}$',true)
   or p_payload->>'ownerUserId' is null
   or p_payload->>'provider' is distinct from 'linkedin-pages'
   or p_payload->>'useCase' is distinct from 'engagement-review'
   or jsonb_typeof(p_payload->'linkedInReview') is distinct from 'object'
   or jsonb_typeof(p_payload->'replaceConnectionId') is distinct from 'string' then
   raise exception 'Invalid LinkedIn review transaction'; end if;
 r:=p_payload->'linkedInReview';
 if (select count(*) from jsonb_object_keys(r))<>6
   or exists(select 1 from jsonb_object_keys(r) f where f not in ('connectionId','connectionVersion','organizationId','apiKeyRecordId','ownerUserId','existingScopes'))
   or exists(select 1 from jsonb_each(r) e where e.key<>'existingScopes' and jsonb_typeof(e.value)<>'string')
   or coalesce(r->>'connectionId' !~ '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$',true)
   or coalesce(r->>'ownerUserId' !~ '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$',true)
   or coalesce(r->>'organizationId' !~ '^[0-9]{1,30}$',true)
   or r->>'connectionId' is distinct from p_payload->>'replaceConnectionId'
   or r->>'apiKeyRecordId' is distinct from p_payload->>'apiKeyRecordId'
   or r->>'ownerUserId' is distinct from p_payload->>'ownerUserId'
   or jsonb_typeof(r->'existingScopes') is distinct from 'array'
   or coalesce(length(r->>'connectionVersion'),0) not between 1 and 40 then
   raise exception 'Invalid LinkedIn review binding'; end if;
 -- Match final completion lock order; non-key owner/revocation writes must wait.
 select * into k from public.api_keys where id=r->>'apiKeyRecordId' for update;
 if not found or k.user_id is null or k.revoked_at is not null
   or k.user_id::text is distinct from r->>'ownerUserId'
   or k.key_fingerprint is distinct from p_payload->>'apiKeyFingerprint' then
   raise exception 'LinkedIn review owner changed'; end if;
 select * into c from public.connections where id=(r->>'connectionId')::uuid for update;
 if not found or c.api_key_id is distinct from k.key_fingerprint
   or c.provider is distinct from 'linkedin-pages' or c.status is distinct from 'active'
   or c.updated_at is distinct from (r->>'connectionVersion')::timestamptz
   or c.credentials->>'accountType' is distinct from 'organization'
   or c.credentials->>'organizationId' is distinct from r->>'organizationId'
   or jsonb_typeof(c.credentials->'scope') is distinct from 'string'
   or to_jsonb(regexp_split_to_array(c.credentials->>'scope','[\s,]+')) is distinct from r->'existingScopes'
   or not ((r->'existingScopes') ? 'w_organization_social')
   or not ((r->'existingScopes') ?| array['rw_organization_admin','r_organization_admin']) then
   raise exception 'LinkedIn review connection changed'; end if;
 -- Generic validator still enforces hash/nonce/key/owner/URL/PKCE/return/lifetime
 -- and rejects every other unexpected top-level key or non-string value.
 stored:=public.create_provider_oauth_transaction(p_state_hash,p_payload-'linkedInReview'-'replaceConnectionId');
 if stored is distinct from true then raise exception 'OAuth transaction was not stored'; end if;
 update public.provider_oauth_transactions
   set payload=payload||jsonb_build_object('linkedInReview',r,'replaceConnectionId',r->>'connectionId')
   where state_hash=p_state_hash and consumed_at is null and bound_at is null;
 if not found then raise exception 'OAuth transaction was not stored'; end if;
 return true;
end; $$;
revoke all on function public.create_linkedin_review_oauth_transaction(text,jsonb) from public,anon,authenticated;
grant execute on function public.create_linkedin_review_oauth_transaction(text,jsonb) to service_role;
