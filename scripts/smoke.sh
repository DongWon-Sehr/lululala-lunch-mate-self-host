#!/bin/sh
# Smoke test on the real runtime (design-v3 9.1): wrangler pages dev (workerd) + local D1 (SQLite) in a throwaway state dir.
# Checks routing, node:crypto (OAuth state HMAC, session hash), D1 batch and the static asset route. No Cloudflare account needed.
# Uses --binding values (not .dev.vars) so a developer's own .dev.vars and local D1 are left alone. Run `npm run build` first.
set -eu
PORT="${SMOKE_PORT:-8799}"
BASE="http://localhost:$PORT"
STATE="$(mktemp -d)"
LOG="$STATE/dev.log"
JAR="$STATE/cookies"
WRANGLER=./node_modules/.bin/wrangler
export WRANGLER_SEND_METRICS=false CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false
PID=""
cleanup() { [ -n "$PID" ] && kill "$PID" 2>/dev/null; rm -rf "$STATE"; }
trap cleanup EXIT
fail() { echo "[smoke] FAIL: $1"; tail -40 "$LOG" 2>/dev/null; exit 1; }

[ -f src/generated/pages.js ] && [ -d dist/assets ] || fail "npm run build 를 먼저 실행하세요"
"$WRANGLER" d1 migrations apply lululala-lunchmate --local --persist-to "$STATE" >/dev/null
"$WRANGLER" pages dev --port "$PORT" --persist-to "$STATE" --show-interactive-dev-session=false \
  -b NODE_ENV=development -b "APP_ORIGIN=$BASE" -b APP_SECRET=smoke-secret-0123456789abcdef0123456789 \
  -b OAUTH_FAKE_ENABLED=true -b SUPER_ADMIN_EMAILS=smoke@example.com >"$LOG" 2>&1 &
PID=$!
i=0
until curl -fsS "$BASE/healthz" >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -gt 90 ] && fail "서버가 90초 안에 뜨지 않음"; sleep 1
done

[ "$(curl -s "$BASE/healthz")" = ok ] || fail "/healthz"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/assets/favicon.svg")" = 200 ] || fail "/assets/favicon.svg"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/login")" = 200 ] || fail "/login"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "origin: $BASE" "$BASE/api/rpc/apiGetCurrentUser")" = 401 ] || fail "세션 없는 RPC 401"
CB="$(curl -s -c "$JAR" -o /dev/null -w '%{redirect_url}' "$BASE/auth/fake?email=smoke%40example.com")"
[ "$(curl -s -b "$JAR" -c "$JAR" -o /dev/null -w '%{http_code} %{redirect_url}' "$CB")" = "302 $BASE/" ] || fail "fake 로그인 콜백"
grep -q llm_session "$JAR" || fail "llm_session 쿠키 없음"
curl -s -b "$JAR" -H "origin: $BASE" -H 'content-type: application/json' -d '{"args":[]}' "$BASE/api/rpc/apiGetCurrentUser" \
  | grep -q '"success":true,"data":{"email":"smoke@example.com"' || fail "apiGetCurrentUser"
[ "$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' "$BASE/")" = 200 ] || fail "GET / (로그인 후)"
echo "[smoke] ok"
