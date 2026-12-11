#!/bin/bash
set -euo pipefail

ENV_FILE="${ENV_FILE:-.env}"

ensure_env_file() {
  if [ ! -f "$ENV_FILE" ]; then
    cp .env.example "$ENV_FILE"
  fi
}

set_env_value() {
  local key="$1"
  local value="$2"
  local escaped
  escaped="$(printf '%s' "$value" | sed 's/[&\\]/\\&/g')"

  if grep -q "^${key}=" "$ENV_FILE"; then
    sed -i.bak "s|^${key}=.*|${key}=${escaped}|" "$ENV_FILE"
  else
    printf '\n%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

prompt_secret() {
  local key="$1"
  local current=""
  current="$(grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | sed -E "s/^${key}=//" || true)"
  if [ -n "$current" ]; then
    echo "✓ ${key} already set"
    return 0
  fi

  printf '%s: ' "$key" >&2
  stty -echo
  IFS= read -r value
  stty echo
  printf '\n' >&2

  if [ -z "$value" ]; then
    echo "Missing required value for ${key}" >&2
    exit 2
  fi

  set_env_value "$key" "$value"
  echo "✓ ${key} saved"
}

ensure_env_file
prompt_secret SUPABASE_URL
prompt_secret SUPABASE_SERVICE_ROLE_KEY
rm -f "${ENV_FILE}.bak"

echo "✅ Supabase runtime env configured in ${ENV_FILE} without printing secret values."
