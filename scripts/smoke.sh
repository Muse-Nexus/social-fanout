#!/bin/bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
API_KEY="${API_KEY:-${1:-}}"
SMOKE_DRY_RUN="${SMOKE_DRY_RUN:-0}"

if [ -z "$API_KEY" ]; then
  echo "Usage: API_KEY=<key> BASE_URL=<url> scripts/smoke.sh" >&2
  echo "   or: scripts/smoke.sh <key>" >&2
  exit 2
fi

request() {
  local method="$1"
  local path="$2"
  local body="${3:-}"

  if [ -n "$body" ]; then
    curl -fsS -X "$method" "$BASE_URL$path" \
      -H "Authorization: Bearer $API_KEY" \
      -H "Content-Type: application/json" \
      -d "$body"
  else
    curl -fsS -X "$method" "$BASE_URL$path" \
      -H "Authorization: Bearer $API_KEY"
  fi
}

assert_json_field() {
  local json="$1"
  local filter="$2"
  local label="$3"

  if ! echo "$json" | jq -e "$filter" >/dev/null; then
    echo "✗ $label failed" >&2
    echo "$json" | jq . >&2
    exit 1
  fi
}

echo "▶ Smoke against $BASE_URL"

health="$(curl -fsS "$BASE_URL/health")"
assert_json_field "$health" '.ok == true' "GET /health"
echo "✓ /health"

ready="$(curl -fsS "$BASE_URL/health/ready")"
assert_json_field "$ready" '.ok == true and .status == "ready"' "GET /health/ready"
echo "✓ /health/ready"

dashboard_body="$(mktemp)"
dashboard_status="$(curl -sS -o "$dashboard_body" -w "%{http_code}" "$BASE_URL/dashboard")"
if [ "$dashboard_status" != "401" ]; then
  echo "✗ GET /dashboard unauthenticated gate failed: expected 401, got $dashboard_status" >&2
  cat "$dashboard_body" >&2
  rm -f "$dashboard_body"
  exit 1
fi
if grep -Eq "Quick publish|TikTok sandbox review" "$dashboard_body"; then
  echo "✗ GET /dashboard leaked dashboard app content without sign-in" >&2
  cat "$dashboard_body" >&2
  rm -f "$dashboard_body"
  exit 1
fi
rm -f "$dashboard_body"
echo "✓ /dashboard unauthenticated gate"

dashboard_summary="$(request GET /dashboard/api/summary)"
assert_json_field "$dashboard_summary" '.status == "ok" and (.sections | index("posts")) and (.sections | index("jobs"))' "GET /dashboard/api/summary"
echo "✓ /dashboard/api/summary"

accounts="$(request GET /v1/accounts)"
assert_json_field "$accounts" '.ok == true and (.accounts | type == "array")' "GET /v1/accounts"
echo "✓ /v1/accounts"

jobs="$(request GET /dashboard/api/jobs)"
assert_json_field "$jobs" '.ok == true and (.jobs | type == "array")' "GET /dashboard/api/jobs"
echo "✓ /dashboard/api/jobs"

posts="$(request GET /dashboard/api/posts)"
assert_json_field "$posts" '.ok == true and (.posts | type == "array")' "GET /dashboard/api/posts"
echo "✓ /dashboard/api/posts"

if [ "$SMOKE_DRY_RUN" = "1" ]; then
  publish_body='{"accountId":"smoke_dry_run","platform":"instagram","text":"Smoke test dry run from Social Fanout","mediaUrls":[],"scheduledAt":null,"dryRun":true}'
  publish="$(request POST /v1/publish "$publish_body")"
  assert_json_field "$publish" '.ok == true and .jobId and .dryRun == true and .provider == "dry-run"' "POST /v1/publish dry-run"
  echo "✓ /v1/publish dry-run"
  echo "✅ Smoke passed"
  exit 0
fi

account_id="$(echo "$accounts" | jq -r '.accounts[0].id // empty')"
platform="$(echo "$accounts" | jq -r '.accounts[0].platform // empty')"

if [ -z "$account_id" ] || [ -z "$platform" ]; then
  echo "⚠ Skipping /v1/publish: no connected accounts returned."
  exit 0
fi

publish_body="$(jq -nc --arg accountId "$account_id" --arg platform "$platform" '{accountId:$accountId, platform:$platform, text:"Smoke test from Social Publisher API", mediaUrls:[], scheduledAt:null}')"
set +e
publish="$(request POST /v1/publish "$publish_body")"
publish_status=$?
set -e
if [ $publish_status -ne 0 ]; then
  echo "✗ POST /v1/publish failed" >&2
  echo "Check server logs for provider/runtime persistence details." >&2
  exit $publish_status
fi
assert_json_field "$publish" '.ok == true and .jobId' "POST /v1/publish"
echo "✓ /v1/publish"

echo "✅ Smoke passed"
