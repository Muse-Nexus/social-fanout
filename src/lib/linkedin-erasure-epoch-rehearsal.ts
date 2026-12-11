/**
 * Disposable PostgreSQL model ONLY. No production writer imports this module.
 * This is a contract for future integration, not a deployment-wide fence.
 * Never accepts application connection URLs or deletes application records.
 */
import type { ErasureSqlSession } from './linkedin-erasure-rehearsal.js';

export async function installSyntheticLinkedInEpochModel(db: ErasureSqlSession): Promise<void> {
  const { rows } = await db.query('select current_database() as database, inet_server_addr()::text as address, current_user as role');
  if (rows.length !== 1 || rows[0].database !== 'linkedin_erasure_test' || rows[0].address !== null || rows[0].role !== 'erasure_synthetic') throw new Error('production_execution_disabled');
  // Deliberately not a migration. Tests use a fresh isolated schema each time.
  await db.query(`
    create schema erasure_epoch_model;
    create table erasure_epoch_model.owners (
      owner_id text primary key, epoch bigint not null default 0 check(epoch>=0),
      phase text not null default 'active' check(phase in ('active','draining','sealed'))
    );
    create table erasure_epoch_model.events (
      owner_id text not null references erasure_epoch_model.owners(owner_id),
      epoch bigint not null check(epoch>0), reason text not null check(reason in ('erasure','revocation')),
      primary key(owner_id,epoch)
    );
    create table erasure_epoch_model.leases (
      id text primary key, owner_id text not null references erasure_epoch_model.owners(owner_id), epoch bigint not null,
      operation text not null check(operation in ('oauth','refresh','publish','read','reconcile','webhook')),
      state text not null check(state in ('acquired','dispatched','unknown','settled')),
      expires_at timestamptz not null
    );
    create table erasure_epoch_model.payloads (
      id text primary key, owner_id text not null, epoch bigint not null, provider text not null,
      value text not null
    );
    create function erasure_epoch_model.immutable_event() returns trigger language plpgsql as $$
      begin raise exception 'immutable_fence_event'; end $$;
    create trigger immutable_event before update or delete on erasure_epoch_model.events
      for each row execute function erasure_epoch_model.immutable_event();
    create trigger immutable_event_truncate before truncate on erasure_epoch_model.events
      for each statement execute function erasure_epoch_model.immutable_event();
    create function erasure_epoch_model.acquire(p_owner text,p_id text,p_operation text,p_expiry timestamptz)
      returns bigint language plpgsql as $$ declare s erasure_epoch_model.owners; begin
      select * into strict s from erasure_epoch_model.owners where owner_id=p_owner for update;
      if s.phase<>'active' then raise exception 'owner_fenced'; end if;
      if p_expiry is null or not isfinite(p_expiry) or p_expiry<=clock_timestamp() then raise exception 'invalid_lease_expiry'; end if;
      insert into erasure_epoch_model.leases values(p_id,p_owner,s.epoch,p_operation,'acquired',p_expiry);
      return s.epoch;
    end $$;
    create function erasure_epoch_model.dispatch(p_owner text,p_id text) returns void language plpgsql as $$
      declare s erasure_epoch_model.owners; l erasure_epoch_model.leases; begin
      select * into strict s from erasure_epoch_model.owners where owner_id=p_owner for update;
      select * into strict l from erasure_epoch_model.leases where id=p_id and owner_id=p_owner for update;
      if s.phase<>'active' or s.epoch<>l.epoch or l.state<>'acquired' then raise exception 'dispatch_fenced'; end if;
      if not isfinite(l.expires_at) or l.expires_at<=clock_timestamp() then raise exception 'lease_expired'; end if;
      update erasure_epoch_model.leases set state='dispatched' where id=p_id;
      -- The external request starts AFTER this transaction commits. A crash in
      -- that gap remains unresolved, never mistaken for a safe cancellation.
    end $$;
    create function erasure_epoch_model.fence(p_owner text,p_reason text) returns bigint language plpgsql as $$
      declare s erasure_epoch_model.owners; begin
      select * into strict s from erasure_epoch_model.owners where owner_id=p_owner for update;
      if s.phase<>'active' then raise exception 'already_fenced'; end if;
      update erasure_epoch_model.owners set epoch=epoch+1,phase='draining' where owner_id=p_owner returning * into s;
      insert into erasure_epoch_model.events values(p_owner,s.epoch,p_reason);
      -- Undispatched leases can be canceled atomically: dispatch also takes
      -- this owner lock. Anything potentially sent remains a drain blocker.
      update erasure_epoch_model.leases set state='settled' where owner_id=p_owner and state='acquired';
      return s.epoch;
    end $$;
    create function erasure_epoch_model.finish(p_owner text,p_id text,p_outcome text,p_value text)
      returns boolean language plpgsql as $$ declare s erasure_epoch_model.owners; l erasure_epoch_model.leases;
      accepted boolean:=false; begin
      select * into strict s from erasure_epoch_model.owners where owner_id=p_owner for update;
      select * into strict l from erasure_epoch_model.leases where id=p_id and owner_id=p_owner for update;
      if l.state not in ('dispatched','unknown') then raise exception 'invalid_completion'; end if;
      if p_outcome='unknown' then
        update erasure_epoch_model.leases set state='unknown' where id=p_id;
        return false;
      end if;
      if p_outcome is null or p_outcome not in ('terminal_success','terminal_failure') then raise exception 'invalid_outcome'; end if;
      -- A terminal provider response must mean no more callbacks/writers can
      -- occur under this lease; an HTTP timeout is NOT terminal_failure.
      if p_outcome='terminal_success' and s.phase='active' and s.epoch=l.epoch then
        insert into erasure_epoch_model.payloads values(p_id,p_owner,l.epoch,'linkedin',p_value);
        accepted:=true;
      end if;
      update erasure_epoch_model.leases set state='settled' where id=p_id;
      return accepted;
    end $$;
    create function erasure_epoch_model.seal(p_owner text) returns void language plpgsql as $$
      declare s erasure_epoch_model.owners; begin
      select * into strict s from erasure_epoch_model.owners where owner_id=p_owner for update;
      if s.phase<>'draining' then raise exception 'not_draining'; end if;
      -- No expires_at predicate: expired/unknown leases remain blockers.
      if exists(select 1 from erasure_epoch_model.leases where owner_id=p_owner and state<>'settled') then raise exception 'operations_unresolved'; end if;
      update erasure_epoch_model.owners set phase='sealed' where owner_id=p_owner;
      -- Sealed means this model's operations drained, NOT all-data erased.
    end $$;
    create function erasure_epoch_model.replay_fence(p_owner text,p_epoch bigint,p_reason text)
      returns void language plpgsql as $$ declare s erasure_epoch_model.owners; known_reason text; begin
      select * into strict s from erasure_epoch_model.owners where owner_id=p_owner for update;
      if p_epoch is null or p_epoch<=0 or p_reason is null or p_reason not in ('erasure','revocation') then raise exception 'invalid_fence'; end if;
      select reason into known_reason from erasure_epoch_model.events where owner_id=p_owner and epoch=p_epoch;
      if found and known_reason<>p_reason then raise exception 'conflicting_fence'; end if;
      if p_epoch<s.epoch then raise exception 'stale_restore_ledger'; end if;
      insert into erasure_epoch_model.events values(p_owner,p_epoch,p_reason) on conflict do nothing;
      update erasure_epoch_model.owners set epoch=p_epoch,phase='draining' where owner_id=p_owner;
      update erasure_epoch_model.leases set state='settled' where owner_id=p_owner and state='acquired';
      -- Trusted external immutable ledger and service-wide startup isolation
      -- are operational prerequisites, not implemented by this fixture.
    end $$;
  `);
}
