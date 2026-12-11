-- Billing entitlements and early-access usage counters for API keys.
-- The API server owns these fields through the service role key; browser clients
-- still cannot read/write api_keys directly because RLS has no public policies.

alter table public.api_keys
  add column if not exists billing jsonb,
  add column if not exists usage jsonb;

create index if not exists api_keys_billing_plan_idx
  on public.api_keys ((billing ->> 'plan'))
  where revoked_at is null;

create index if not exists api_keys_usage_period_idx
  on public.api_keys ((usage ->> 'periodStart'))
  where revoked_at is null;
