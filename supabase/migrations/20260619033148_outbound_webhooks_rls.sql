-- Historical production migration. Kept under its remote ledger version so a
-- fresh checkout agrees with the Social Apis project migration history.
alter table public.outbound_webhooks enable row level security;
