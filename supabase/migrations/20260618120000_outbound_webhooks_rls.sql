-- Enable Row Level Security on outbound_webhooks.
--
-- This table is written and read ONLY by the server using the Supabase service
-- role key, which bypasses RLS. It is never accessed with the anon or
-- authenticated client keys, and it holds the plaintext signing `secret`, so it
-- must never be reachable with the anon key. The original
-- 20260529000000_outbound_webhooks migration created the table without RLS,
-- leaving it exposed to anon/authenticated roles. Enabling RLS with no policies
-- denies all anon/authenticated access (the safe default) while leaving the
-- service-role server path unchanged.

alter table public.outbound_webhooks enable row level security;
