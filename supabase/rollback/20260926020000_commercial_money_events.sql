-- DESTRUCTIVE: this removes all collected money snapshots AND unmatched signed
-- reversal inputs. Export/reconcile both protected tables before an explicitly
-- approved production rollback; otherwise acknowledged events may be lost.
begin;

drop function if exists public.get_connector_money_receipts();
drop function if exists public.record_commercial_money_event_snapshot(
  text,text,text,text,text,text,bigint,text,text,boolean,timestamptz,
  text,text,text,text,text,text
);
drop table if exists public.commercial_money_pending_reversals;
drop table if exists public.commercial_money_event_snapshots;

commit;
