#!/bin/bash
set -euo pipefail

if [ -z "${API_KEY:-}" ]; then
  echo "::error::SMOKE_TEST_API_KEY is not configured; production smoke was not run." >&2
  exit 1
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
export SMOKE_DRY_RUN=1
exec bash "$script_dir/smoke.sh"
