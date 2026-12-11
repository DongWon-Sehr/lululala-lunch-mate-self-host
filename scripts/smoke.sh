#!/bin/sh
# Smoke test on the real runtime (design-v3 9.1): wrangler pages dev (workerd) + local D1 (SQLite) in a throwaway state dir.
# Checks routing, node:crypto (OAuth state HMAC, session hash), D1 and the static asset route. No Cloudflare account needed.
# Google is the only login and is not reachable here, so the session is a row put straight into the throwaway D1 (dummy Google keys).
# Uses --binding values (not .env) so a developer's own .env and local D1 are left alone. Run `npm run build` first.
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
TOKEN="smoke-$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"
HASH="$(node -e 'console.log(require("node:crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$TOKEN")"
"$WRANGLER" d1 execute lululala-lunchmate --local --persist-to "$STATE" --command "
  INSERT INTO users (id, email, name, status, role, created_at, updated_at) VALUES ('smoke', 'smoke@example.com', 'smoke', 'APPROVED', 'SUPER_ADMIN', datetime('now'), datetime('now'));
  INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at, created_at) VALUES ('smoke', 'smoke', '$HASH', '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z', datetime('now'));" >/dev/null
"$WRANGLER" pages dev --port "$PORT" --persist-to "$STATE" --show-interactive-dev-session=false \
  -b NODE_ENV=development -b "APP_ORIGIN=$BASE" -b APP_SECRET=smoke-secret-0123456789abcdef0123456789 \
  -b GOOGLE_CLIENT_ID=smoke-id -b GOOGLE_CLIENT_SECRET=smoke-secret -b SUPER_ADMIN_EMAILS=smoke@example.com >"$LOG" 2>&1 &
PID=$!
i=0
until curl -fsS "$BASE/healthz" >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -gt 90 ] && fail "서버가 90초 안에 뜨지 않음"; sleep 1
done

[ "$(curl -s "$BASE/healthz")" = ok ] || fail "/healthz"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/assets/favicon.svg")" = 200 ] || fail "/assets/favicon.svg"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/login")" = 200 ] || fail "/login"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "origin: $BASE" "$BASE/api/rpc/apiGetCurrentUser")" = 401 ] || fail "세션 없는 RPC 401"
curl -s "$BASE/login" | grep -q 'formaction="/auth/google"' || fail "/login Google 버튼"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/fake?email=smoke%40example.com")" = 404 ] || fail "/auth/fake 404"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/auth/callback/fake?code=x&state=y")" = 404 ] || fail "/auth/callback/fake 404"
curl -s -c "$JAR" -o /dev/null -w '%{redirect_url}' -X POST -H "origin: $BASE" "$BASE/auth/google" | grep -q '^https://accounts.google.com/' || fail "/auth/google → Google"
grep -q llm_oauth_state "$JAR" || fail "OAuth state 쿠키 없음"
curl -s -b "llm_session=$TOKEN" -H "origin: $BASE" -H 'content-type: application/json' -d '{"args":[]}' "$BASE/api/rpc/apiGetCurrentUser" \
  | grep -q '"success":true,"data":{"email":"smoke@example.com"' || fail "apiGetCurrentUser"
curl -s -b "llm_session=$TOKEN" -o /dev/null -w '%{redirect_url}' "$BASE/" | grep -q '/restaurants$' || fail "GET / → /restaurants"
[ "$(curl -s -b "llm_session=$TOKEN" -o /dev/null -w '%{http_code}' "$BASE/restaurants")" = 200 ] || fail "GET /restaurants (로그인 후)"
echo "[smoke] ok"
