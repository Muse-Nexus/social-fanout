-- Historical production hardening migration. Keep it in source control under
-- the exact remote ledger version.
revoke insert, update, delete, truncate on all tables in schema public from anon;
alter default privileges in schema public
  revoke insert, update, delete, truncate on tables from anon;
alter default privileges for role postgres in schema public
  revoke insert, update, delete, truncate on tables from anon;
