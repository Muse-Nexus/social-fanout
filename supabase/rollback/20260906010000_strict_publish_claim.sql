-- First disable STRICT_PUBLISH_ENABLED and drain in-flight HTTP work.
-- Non-destructive rollback: keep ledger, native jobs and replay fences forever.
-- Do NOT drop strict_publish_keys: that would permit duplicate dispatch on re-enable.
begin;
revoke execute on function public.claim_strict_publish(text,text,text,text,jsonb,text,timestamptz,jsonb) from service_role;
commit;
-- Keep the compatible application version installed for GET request-key lookup.
-- Reapply the forward migration to restore the grant after a reviewed recovery.
