#!/bin/bash
set -euo pipefail

MIGRATION_FILE="${MIGRATION_FILE:-supabase/migrations/20260505000000_runtime_persistence.sql}"
PROJECT_REF="${SUPABASE_PROJECT_REF:-${1:-}}"

if [ ! -f "$MIGRATION_FILE" ]; then
  echo "Missing migration file: $MIGRATION_FILE" >&2
  exit 2
fi

if ! command -v supabase >/dev/null 2>&1; then
  echo "Supabase CLI is not installed or not on PATH." >&2
  echo "Manual fallback: paste $MIGRATION_FILE into the Supabase SQL editor for the verified target project." >&2
  exit 2
fi

if [ -n "$PROJECT_REF" ]; then
  echo "▶ Linking Supabase project ref: $PROJECT_REF"
  supabase link --project-ref "$PROJECT_REF"
fi

LINKED_REF=""
if [ -f "supabase/.temp/project-ref" ]; then
  LINKED_REF="$(cat supabase/.temp/project-ref)"
fi

if [ -z "$LINKED_REF" ]; then
  echo "No linked Supabase project found. Pass the verified project ref:" >&2
  echo "  npm run schema:runtime -- <project-ref>" >&2
  exit 2
fi

if [ -n "$PROJECT_REF" ] && [ "$LINKED_REF" != "$PROJECT_REF" ]; then
  echo "Linked Supabase project mismatch. Expected $PROJECT_REF but found $LINKED_REF" >&2
  exit 2
fi

echo "▶ Applying runtime schema to linked Supabase project ref: $LINKED_REF"
supabase db push --linked

echo "✅ Runtime schema applied from $MIGRATION_FILE"
