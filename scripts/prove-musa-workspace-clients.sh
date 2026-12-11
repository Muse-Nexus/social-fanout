#!/usr/bin/env bash
# Disposable local PostgreSQL and Vault stand-in. No provider or hosted call.
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -d /opt/homebrew/opt/postgresql@16/bin ]]; then PATH="/opt/homebrew/opt/postgresql@16/bin:$PATH"; fi
if [[ -d /opt/homebrew/opt/postgresql@16/bin ]]; then PATH="/opt/homebrew/opt/postgresql@16/bin:$PATH"; fi
proof_root="$(mktemp -d /tmp/sf-musa-client-proof.XXXXXX)"
cleanup() { pg_ctl -D "$proof_root/data" -m fast stop >/dev/null 2>&1 || true; rm -rf "$proof_root"; }
trap cleanup EXIT
mkdir "$proof_root/socket"
initdb -D "$proof_root/data" -U postgres --auth=trust --no-locale --encoding=UTF8 >/dev/null
pg_ctl -D "$proof_root/data" -l "$proof_root/postgres.log" \
  -o "-F -k $proof_root/socket -p 55483 -c listen_addresses='' -c log_statement=all -c log_min_error_statement=error -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0" start >/dev/null
createdb -U postgres -h "$proof_root/socket" -p 55483 proof
args=(-X -q -v ON_ERROR_STOP=1 -U postgres -h "$proof_root/socket" -p 55483 -d proof)
psql "${args[@]}" <<'SQL' >/dev/null
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
SQL
psql "${args[@]}" -f "$repo_root/supabase/migrations/20261020132146_musa_workspace_oauth_clients.sql" >/dev/null
psql "${args[@]}" -f "$repo_root/tests/musa_workspace_clients.sql" >/dev/null
echo 'Musa workspace OAuth registry proof passed (disposable local PostgreSQL).'
