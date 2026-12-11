-- DISPOSABLE MODEL ONLY. Not a migration; normalized production joins and ALL writers must be integrated before activation.
create schema first_comment_model;
create table first_comment_model.owners(owner_id text primary key, family text not null default 'facebook' check(family='facebook'),epoch bigint not null default 0,phase text not null default 'active' check(phase in('active','draining','sealed')));
create table first_comment_model.keys(id text primary key,owner_id text not null references first_comment_model.owners, fingerprint text not null unique,active boolean not null,engagement boolean not null);
-- Synthetic authoritative snapshot: production must JOIN actual intent/job/grant rows under this SAME owner fence.
create table first_comment_model.intents(id text primary key,owner_id text not null references first_comment_model.owners,key_id text not null references first_comment_model.keys,job_id text not null,context jsonb not null);
create table first_comment_model.attempts(owner_id text not null references first_comment_model.owners,job_id text not null,intent_id text not null,key_id text not null,nonce uuid not null unique,epoch bigint not null,snapshot_hash text not null,state text not null check(state in('acquired','dispatched','unknown','confirmed','canceled','settled')),expires_at timestamptz not null,receipt_hash text check(receipt_hash is null or receipt_hash~'^[a-f0-9]{64}$'),primary key(owner_id,job_id));
create table first_comment_model.fences(owner_id text not null,epoch bigint not null,primary key(owner_id,epoch));
create function first_comment_model.immutable_fence() returns trigger language plpgsql as $$begin raise exception 'immutable_fence'; end$$;
create trigger immutable_fence before update or delete on first_comment_model.fences for each row execute function first_comment_model.immutable_fence();
create trigger immutable_fence_truncate before truncate on first_comment_model.fences for each statement execute function first_comment_model.immutable_fence();

create function first_comment_model.lock_context(p_owner text,p_key text,p_intent text) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_model as $$
declare k first_comment_model.keys;i first_comment_model.intents;begin
 select * into k from first_comment_model.keys where id=p_key and owner_id=p_owner for update;
 if not found or not k.active or not k.engagement then return null;end if;
 select * into i from first_comment_model.intents where id=p_intent and key_id=p_key and owner_id=p_owner for update;
 if not found or (i.context#>>'{intent,jobId}') is distinct from i.job_id or (i.context#>>'{job,id}') is distinct from i.job_id then return null;end if;
 return jsonb_set(i.context,'{key}',jsonb_build_object('id',k.id,'fingerprint',k.fingerprint,'active',k.active,'engagementAllowed',k.engagement));
end$$;
create function first_comment_model.claim(p_owner text,p_key text,p_intent text,p_nonce uuid) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_model as $$
declare o first_comment_model.owners;c jsonb;n integer;begin
 select * into o from first_comment_model.owners where owner_id=p_owner for update;
 if not found or o.phase<>'active' then return false;end if;
 c:=first_comment_model.lock_context(p_owner,p_key,p_intent);if c is null then return false;end if;
 insert into first_comment_model.attempts values(p_owner,c#>>'{job,id}',p_intent,p_key,p_nonce,o.epoch,encode(sha256(convert_to(c::text,'UTF8')),'hex'),'acquired',clock_timestamp()+interval '2 minutes',null) on conflict do nothing;
 get diagnostics n=row_count;return n=1;
end$$;
create function first_comment_model.begin_dispatch(p_owner text,p_key text,p_intent text,p_nonce uuid) returns jsonb language plpgsql security definer set search_path=pg_catalog,first_comment_model as $$
declare o first_comment_model.owners;a first_comment_model.attempts;c jsonb;begin
 select * into o from first_comment_model.owners where owner_id=p_owner for update;
 if not found or o.phase<>'active' then return null;end if;
 c:=first_comment_model.lock_context(p_owner,p_key,p_intent);if c is null then return null;end if;
 select * into a from first_comment_model.attempts where owner_id=p_owner and key_id=p_key and intent_id=p_intent and nonce=p_nonce for update;
 if not found or a.state<>'acquired' or a.epoch<>o.epoch or a.expires_at<=clock_timestamp() or a.snapshot_hash<>encode(sha256(convert_to(c::text,'UTF8')),'hex') then return null;end if;
 update first_comment_model.attempts set state='dispatched' where nonce=p_nonce;
 return jsonb_build_object('context',c,'expiresAt',floor(extract(epoch from a.expires_at)*1000)::bigint); -- transaction MUST commit before transport. Revocation after here is pending, not retroactive cancellation.
end$$;
create function first_comment_model.finish(p_owner text,p_key text,p_intent text,p_nonce uuid,p_receipt text) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_model as $$
declare o first_comment_model.owners;a first_comment_model.attempts;accepted boolean;begin
 select * into o from first_comment_model.owners where owner_id=p_owner for update;
 if not found then return false;end if;
 select * into a from first_comment_model.attempts where owner_id=p_owner and key_id=p_key and intent_id=p_intent and nonce=p_nonce for update;
 if not found or a.state not in('dispatched','unknown') then return false;end if;
 if p_receipt is null then update first_comment_model.attempts set state='unknown' where nonce=p_nonce;return false;end if;
 if p_receipt!~'^[a-f0-9]{64}$' then raise exception 'invalid_receipt';end if;
 accepted:=o.phase='active' and o.epoch=a.epoch;
 update first_comment_model.attempts set state=case when accepted then 'confirmed' else 'settled' end,receipt_hash=case when accepted then p_receipt else null end where nonce=p_nonce;
 return accepted;
end$$;
create function first_comment_model.cancel(p_owner text,p_key text,p_intent text,p_nonce uuid) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_model as $$
declare n integer;begin
 perform 1 from first_comment_model.owners where owner_id=p_owner for update;
 update first_comment_model.attempts set state='canceled' where owner_id=p_owner and key_id=p_key and intent_id=p_intent and nonce=p_nonce and state='acquired';
 get diagnostics n=row_count;return n=1;
end$$;
create function first_comment_model.fence(p_owner text) returns void language plpgsql security definer set search_path=pg_catalog,first_comment_model as $$
declare e bigint;begin
 update first_comment_model.owners set epoch=epoch+1,phase='draining' where owner_id=p_owner and phase='active' returning epoch into e;
 if not found then raise exception 'scope_unavailable';end if;
 insert into first_comment_model.fences values(p_owner,e);
 update first_comment_model.attempts set state='canceled' where owner_id=p_owner and state='acquired';
end$$;
create function first_comment_model.seal(p_owner text) returns boolean language plpgsql security definer set search_path=pg_catalog,first_comment_model as $$begin
 perform 1 from first_comment_model.owners where owner_id=p_owner and phase='draining' for update;
 if not found or exists(select 1 from first_comment_model.attempts where owner_id=p_owner and state in('acquired','dispatched','unknown')) then return false;end if;
 update first_comment_model.owners set phase='sealed' where owner_id=p_owner;return true;
end$$;
revoke all on schema first_comment_model from public;
revoke all on all tables in schema first_comment_model from public,anon,authenticated,service_role;
revoke all on all functions in schema first_comment_model from public,anon,authenticated,service_role;
grant usage on schema first_comment_model to service_role;
grant execute on function first_comment_model.claim(text,text,text,uuid),first_comment_model.begin_dispatch(text,text,text,uuid),first_comment_model.finish(text,text,text,uuid,text),first_comment_model.cancel(text,text,text,uuid),first_comment_model.fence(text),first_comment_model.seal(text) to service_role;
