-- SOURCE ONLY: late composition after fulfillment + owned-image + erasure.
-- No production migration, adoption, old-asset backfill or policy activation.
-- A random incarnation distinguishes a newly created owner row even at epoch 0.
alter table fb_lifecycle_private.owners add column media_incarnation uuid not null default gen_random_uuid();
create function media_operations_private.owner_incarnation() returns trigger language plpgsql security definer set search_path=pg_catalog as $$begin
 if tg_op='INSERT' then new.media_incarnation:=gen_random_uuid();
 elsif new.owner_id is distinct from old.owner_id or new.media_incarnation is distinct from old.media_incarnation then raise exception 'media_owner_identity_immutable';end if;
 return new;
end$$;
create trigger media_owner_incarnation before insert or update on fb_lifecycle_private.owners for each row execute function media_operations_private.owner_incarnation();
create table media_operations_private.billing_compatibility(
 asset_id uuid primary key references media_operations_private.asset_origins(asset_id) on delete cascade,
 owner_incarnation uuid not null, compatible_epoch bigint not null,
 binding_hash text not null
);
alter table media_operations_private.billing_compatibility enable row level security;
create function media_operations_private.asset_binding(o media_operations_private.asset_origins,a public.media_assets) returns text language sql immutable set search_path=pg_catalog as $$
 select encode(sha256(convert_to(jsonb_build_array(o.asset_id,o.owner_id,o.key_id,o.fingerprint,o.epoch,o.bucket,o.policy_version,a.owner_key_id,a.object_path,a.mime,a.bytes)::text,'UTF8')),'hex')
$$;
-- Reservation already holds owner -> key -> asset authority. Never infer an old
-- asset's origin from a current key/token/owner row or seed it on first read.
create function media_operations_private.seed_billing_compatibility() returns trigger language plpgsql security definer set search_path=pg_catalog as $$declare own fb_lifecycle_private.owners;a public.media_assets;begin
 select * into own from fb_lifecycle_private.owners where owner_id=new.owner_id;
 select * into a from public.media_assets where id=new.asset_id;
 if own.owner_id is null or own.phase<>'active' or own.epoch is distinct from new.epoch or a.id is null or a.owner_key_id is distinct from new.key_id then raise exception 'media_origin_unavailable';end if;
 insert into media_operations_private.billing_compatibility values(new.asset_id,own.media_incarnation,new.epoch,media_operations_private.asset_binding(new,a));
 return new;
end$$;
create trigger media_billing_origin after insert on media_operations_private.asset_origins for each row execute function media_operations_private.seed_billing_compatibility();
create or replace function media_operations_private.asset_authority_current(o media_operations_private.asset_origins) returns boolean language sql stable security definer set search_path=pg_catalog as $$
 select media_operations_private.live_owner(o.owner_id) and not exists(select 1 from fb_erasure_private.erasures e where o.asset_id=any(e.asset_ids)) and exists(
 select 1 from media_operations_private.billing_compatibility b join fb_lifecycle_private.owners own on own.owner_id=o.owner_id join public.media_assets a on a.id=o.asset_id
 where b.asset_id=o.asset_id and b.owner_incarnation=own.media_incarnation and b.compatible_epoch=own.epoch and b.binding_hash=media_operations_private.asset_binding(o,a))
$$;
-- Preserve the original shared mutation and every financial body byte-for-byte.
-- The alias is private, not a new RPC or caller-selected SQL seam.
-- Keep the original entrypoint OID: precompiled callers must reach this wrapper.
create function fb_lifecycle_private.apply_key_mutation_before_media_billing(p_old public.api_keys,p_proposed jsonb,p_category text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$declare v_final jsonb;v_current public.api_keys;begin
 if p_category is null or p_category not in('key_billing','key_revoke') then raise exception 'facebook_fulfillment_mutation_invalid';end if;
 select * into v_current from public.api_keys where id=p_old.id for update;
 if coalesce((public.fb_lifecycle_fulfillment_readiness()->>'guardLast')::boolean,false) is not true then raise exception 'facebook_fulfillment_guard_shape_changed';end if;
 if coalesce((public.fb_lifecycle_readiness()->>'strictGuards')::boolean,false) is not true then raise exception 'facebook_fulfillment_guards_disabled';end if;
 if v_current.id is null or fb_lifecycle_private.authority_hash('api_keys',to_jsonb(v_current)) is distinct from fb_lifecycle_private.authority_hash('api_keys',to_jsonb(p_old)) or p_proposed->>'id' is distinct from p_old.id or p_proposed->>'user_id' is distinct from p_old.user_id::text or p_proposed->>'key_fingerprint' is distinct from p_old.key_fingerprint then raise exception 'facebook_fulfillment_source_changed';end if;
 v_final:=fb_lifecycle_private.project_key_final(p_proposed,(case when p_category='key_revoke' then p_old.billing else p_proposed->'billing' end));
 if fb_lifecycle_private.authority_hash('api_keys',to_jsonb(p_old))=fb_lifecycle_private.authority_hash('api_keys',v_final) then return false;end if;
 perform fb_lifecycle_private.ticket('api_keys',p_old.id,p_category,to_jsonb(p_old),v_final);perform fb_lifecycle_private.advance(p_old.user_id);
 if p_category='key_billing' then update public.api_keys set billing=p_proposed->'billing' where id=p_old.id;
 else update public.api_keys set revoked_at=(p_proposed->>'revoked_at')::timestamptz where id=p_old.id;end if;
 return true;
end$$;
create or replace function fb_lifecycle_private.apply_key_mutation(p_old public.api_keys,p_proposed jsonb,p_category text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare before_owner fb_lifecycle_private.owners;after_owner fb_lifecycle_private.owners;k public.api_keys;changed boolean;a public.media_assets;o media_operations_private.asset_origins;begin
 -- Existing callers hold owner before key. Reacquiring that same owner lock
 -- retains the established ordering and serializes every compatibility update.
 select * into before_owner from fb_lifecycle_private.owners where owner_id=p_old.user_id for update;
 changed:=fb_lifecycle_private.apply_key_mutation_before_media_billing(p_old,p_proposed,p_category);
 if not changed or p_category is distinct from 'key_billing' or p_old.revoked_at is not null or before_owner.phase is distinct from 'active' then return changed;end if;
 select * into after_owner from fb_lifecycle_private.owners where owner_id=p_old.user_id;
 select * into k from public.api_keys where id=p_old.id;
 if not media_operations_private.live_owner(p_old.user_id) or after_owner.media_incarnation is distinct from before_owner.media_incarnation or after_owner.epoch is distinct from before_owner.epoch+1 or k.user_id is distinct from p_old.user_id or k.key_fingerprint is distinct from p_old.key_fingerprint or k.revoked_at is not null then return changed;end if;
 -- Only unused, verified assets survive this one typed transition. Existing
 -- scheduled/admitted/accepted/unknown work is never reset, replayed or repinned.
 for a in select m.* from public.media_assets m join media_operations_private.asset_origins origin on origin.asset_id=m.id join media_operations_private.billing_compatibility b on b.asset_id=m.id
 where origin.owner_id=p_old.user_id and origin.key_id=p_old.id and origin.fingerprint=p_old.key_fingerprint and b.owner_incarnation=before_owner.media_incarnation and b.compatible_epoch=before_owner.epoch order by m.id for update of m loop
  select * into o from media_operations_private.asset_origins where asset_id=a.id;
  if a.owner_key_id=k.id and a.status='verified' and a.cleaned_at is null and a.cleanup_claim is null
   and exists(select 1 from media_operations_private.policies p where p.policy_version=o.policy_version and p.bucket=o.bucket and p.enabled)
   and exists(select 1 from media_operations_private.upload_signing u where u.asset_id=a.id and u.state='issued')
   and not exists(select 1 from public.media_asset_job_refs where asset_id=a.id)
   and not exists(select 1 from media_operations_private.cleanups where asset_id=a.id)
   and not exists(select 1 from fb_erasure_private.erasures e where a.id=any(e.asset_ids))
   and not exists(select 1 from media_operations_private.signing where asset_id=a.id and state in('pending','unknown'))
   and not exists(select 1 from media_operations_private.dispatches where a.id=any(asset_ids) and state not in('published','aborted')) then
   update media_operations_private.billing_compatibility set compatible_epoch=after_owner.epoch where asset_id=a.id and owner_incarnation=before_owner.media_incarnation and compatible_epoch=before_owner.epoch and binding_hash=media_operations_private.asset_binding(o,a);
  end if;
 end loop;
 return changed;
end$$;
revoke all on media_operations_private.billing_compatibility from public,anon,authenticated,service_role;
revoke all on function media_operations_private.owner_incarnation(),media_operations_private.asset_binding(media_operations_private.asset_origins,public.media_assets),media_operations_private.seed_billing_compatibility(),media_operations_private.asset_authority_current(media_operations_private.asset_origins),fb_lifecycle_private.apply_key_mutation_before_media_billing(public.api_keys,jsonb,text),fb_lifecycle_private.apply_key_mutation(public.api_keys,jsonb,text) from public,anon,authenticated,service_role;
