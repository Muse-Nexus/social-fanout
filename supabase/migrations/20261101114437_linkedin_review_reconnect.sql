-- One authoritative snapshot: never combine an old version with new scopes.
create or replace function public.capture_linkedin_review_reconnect(
 p_connection_id uuid, p_key_id text, p_owner_id uuid, p_fingerprint text
) returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
 select jsonb_build_object('connectionId',c.id,'connectionVersion',c.updated_at,
   'organizationId',c.credentials->>'organizationId','apiKeyRecordId',k.id,
   'ownerUserId',k.user_id,'existingScopes',to_jsonb(regexp_split_to_array(c.credentials->>'scope','[\s,]+')))
 from public.api_keys k join public.connections c on c.api_key_id=k.key_fingerprint
 where p_owner_id is not null and p_fingerprint is not null and p_fingerprint<>''
   and k.id=p_key_id and k.user_id=p_owner_id and k.key_fingerprint=p_fingerprint and k.revoked_at is null
   and c.id=p_connection_id and c.provider='linkedin-pages' and c.status='active'
   and c.credentials->>'accountType'='organization' and jsonb_typeof(c.credentials->'scope')='string';
$$;
revoke all on function public.capture_linkedin_review_reconnect(uuid,text,uuid,text) from public,anon,authenticated;
grant execute on function public.capture_linkedin_review_reconnect(uuid,text,uuid,text) to service_role;

-- Selected-owner Page consent upgrade only. No grants, tokens or rows are changed
-- by installing this function. Backout: DROP FUNCTION with the signature below.
create or replace function public.complete_linkedin_review_reconnect(
 p_connection_id uuid, p_key_id text, p_owner_id uuid, p_fingerprint text,
 p_version timestamptz, p_organization_id text, p_credentials jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare k public.api_keys%rowtype; c public.connections%rowtype;
 old_scopes text[]; new_scopes text[]; allowed_scopes text[];
begin
 -- Lock the actual mutable key row, not KEY SHARE: revocation/owner updates wait.
 select * into k from public.api_keys where id=p_key_id for update;
 if not found or p_owner_id is null or k.user_id is null
   or p_fingerprint is null or p_fingerprint='' or k.revoked_at is not null or k.user_id is distinct from p_owner_id
   or k.key_fingerprint is distinct from p_fingerprint then return null; end if;
 select * into c from public.connections where id=p_connection_id for update;
 if not found or c.api_key_id is distinct from p_fingerprint or c.provider is distinct from 'linkedin-pages'
   or c.status is distinct from 'active' or c.updated_at is distinct from p_version
   or c.credentials->>'accountType' is distinct from 'organization'
   or c.credentials->>'organizationId' is distinct from p_organization_id then return null; end if;
 if p_organization_id is null or p_organization_id !~ '^[0-9]{1,30}$' or jsonb_typeof(p_credentials) is distinct from 'object'
   or p_credentials->>'accountType' is distinct from 'organization'
   or p_credentials->>'organizationId' is distinct from p_organization_id
   or p_credentials->>'organizationUrn' is distinct from 'urn:li:organization:'||p_organization_id
   or jsonb_typeof(p_credentials->'accessToken') is distinct from 'string'
   or coalesce(length(p_credentials->>'accessToken'),0)=0
   or jsonb_typeof(p_credentials->'scope') is distinct from 'string'
   or jsonb_typeof(c.credentials->'scope') is distinct from 'string' then return null; end if;
 select array_agg(distinct s order by s) into old_scopes from regexp_split_to_table(c.credentials->>'scope','[\s,]+') s where s<>'';
 select array_agg(distinct s order by s) into new_scopes from regexp_split_to_table(p_credentials->>'scope','[\s,]+') s where s<>'';
 select array_agg(distinct s order by s) into allowed_scopes from unnest(old_scopes || array['r_organization_social','r_organization_social_feed']) s;
 if old_scopes is null or not ('w_organization_social'=any(old_scopes))
   or not (old_scopes && array['rw_organization_admin','r_organization_admin'])
   or new_scopes is distinct from allowed_scopes then return null; end if;
 update public.connections set credentials=p_credentials,updated_at=clock_timestamp() where id=p_connection_id returning * into c;
 return to_jsonb(c)-'credentials';
end; $$;
revoke all on function public.complete_linkedin_review_reconnect(uuid,text,uuid,text,timestamptz,text,jsonb) from public,anon,authenticated;
grant execute on function public.complete_linkedin_review_reconnect(uuid,text,uuid,text,timestamptz,text,jsonb) to service_role;
