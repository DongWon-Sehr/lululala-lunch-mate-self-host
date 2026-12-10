# 룰루랄라 뉴슐랭 가이드 Self-Host — v3.0.0 Cloudflare 전환 설계

**프로젝트명:** `lululala-lunch-mate-self-host`  
**문서 유형:** 전환 설계 (Node 서버 + Docker·Caddy → Cloudflare Pages + Pages Functions + D1)  
**버전:** Draft 0.5  
**최근작성일:** 2026.12.10 15:21:26  
**관련 문서:** [design.md](./design.md) · [policy.md](../policies/policy.md) · [checklist.md](../checklists/checklist.md)  
**상태:** 사용자 승인(열린 질문 10개 모두 권장안, 14장). M1~M5 로컬 구현 완료(2.1 로컬 확인, 15장 설계와 달라진 점). 첫 배포(M4 사용자 단계) 전.

---

## 0. 요약

| 항목 | 결정(권장안) |
|---|---|
| 호스팅 | Cloudflare Pages(개인 계정) 프로젝트 `lululala-lunchmate`, 주소 `https://lululala-lunchmate.pages.dev` |
| 서버 코드 위치 | `functions/[[path]].js` 하나(catch-all)가 `src/app.js` 의 `handle(request, env)` 를 부른다. `/assets/*` 만 Pages 정적 파일 |
| DB | D1 1개(이름 `lululala-lunchmate`, 바인딩 `DB`). 스키마는 `migrations/0001_init.sql` + 이후 마이그레이션(`0002_team_sort_order.sql`, v3.1.0). 운영 적용은 배포 워크플로의 `wrangler d1 migrations apply --remote`(코드 배포 전) |
| DB 코드 | 서비스 함수 전부 `async`. `tx()` 는 없애고 `DB.batch()`(원자적)로. 중간 조회로 분기하던 곳은 "검증 조회 → 쓰기 batch" 로 나눈다(6.4) |
| HTML 조립 | 빌드 시점(`scripts/build.js`)에 `index.html` include·버전 치환을 끝내 JS 모듈로 만든다. `/login`·`/pending` 블록 선택만 요청 시점 |
| 예약 작업 | 백업 → D1 Time Travel. 게스트 만료·세션 정리는 요청 시점 지연 처리(로그인·세션 연장 때 같은 batch 에 붙임) |
| rate limit | `pages.dev` 에는 쓸 수 있는 수단이 없다 → 앱 메모리 limiter 삭제. 도메인 연결 후 무료 WAF 규칙 1개 |
| 테스트 | `node:test` 유지. `node:sqlite` 위에 D1 모양 shim 을 둬서 114개를 그대로 돌리고, CI 에 `wrangler pages dev` 스모크 1개 추가 |
| 시딩 | 방식 B: `npm run seed -- [--remote] [-f] [--dry-run]`. D1 스냅샷을 메모리 SQLite 에 올려 기존 `seed()` 를 그대로 돌리고, 기록된 쓰기 문장을 `wrangler d1 execute --file` 로 보낸다 |
| 배포 | PR → CI(테스트·빌드·스모크). `main` 머지 → `deploy.yml`: CI → 프로젝트·D1 확인/생성 → 마이그레이션 → 시크릿 → `pages deploy` → `/healthz` |
| 앱 버전 | 완료 시 `package.json` `3.0.0` |

---

## 1. 목표와 범위

### 1.1 목표
- 사내 서버·Docker·Caddy·DNS 관리 없이 개인 Cloudflare 계정의 무료 범위에서 운영한다.
- `main` 머지 한 번으로 테스트 → 테이블 변경 → 배포가 끝난다. 사람 손은 시딩과 첫 설정뿐이다.

### 1.2 바뀌지 않는 것
- 화면 `web/*.html`(Vue CDN·Tailwind CDN·`gas-shim`). 파일 내용은 그대로, 조립 시점만 바뀐다.
- 테이블 구조(컬럼·제약·인덱스). PRAGMA 3줄만 빠진다.
- 업무 규칙·권한(policy.md), RPC 이름과 계약 `POST /api/rpc/:name` → `{ success, data, message }`, shim 의 401/403 해석.
- 쿠키 이름(`llm_session`, `llm_oauth_state`), 세션 정책(7일 슬라이딩·30일 절대, 토큰 SHA-256 해시 저장), OAuth state HMAC, Origin 검사, Fake 로그인의 로컬 전용 조건.
- 경로 목록(`VIEW_PATHS`, `/login`, `/pending`, `/privacy`, `/auth/*`, `/avatar/*`, `/assets/*`, `/favicon.ico`, `/healthz`)과 오류 화면 규칙. 단 429 는 더 이상 나오지 않는다(7.3).
- 시드 규칙(기본 = 없는 것만 추가, `-f` = 덮어쓰기와 보호 규칙, 레거시 데이터는 식당 테이블이 비었을 때만).

### 1.3 바뀌는 것
- 실행 환경: Node `http` 서버 → Workers 런타임(Pages Functions). `node:fs`·`node:sqlite`·`setInterval`·프로세스 메모리 상태를 쓸 수 없다.
- DB 접근: 동기 `DatabaseSync` → 비동기 D1. 트랜잭션은 `batch()` 만.
- 설정: `.env` → Cloudflare 시크릿·`wrangler.toml` `[vars]`·로컬 `.dev.vars`.
- 백업: `VACUUM INTO` 파일 → D1 Time Travel(무료 7일) + 필요 시 수동 `wrangler d1 export`.
- 배포: 서버에서 `docker compose` → GitHub Actions + wrangler.
- 클라이언트 IP: `X-Forwarded-For` 규칙 → `CF-Connecting-IP`.
- 범위 밖이던 "CI 파이프라인", "마이그레이션 프레임워크"(design 10장)가 범위 안으로 들어온다(D1 마이그레이션은 wrangler 기본 기능, 별도 의존성 없음).

---

## 2. 확인한 Cloudflare 사실 (출처)

2026-12-10 developers.cloudflare.com 에서 읽은 내용이다. "미확인" 은 문서에서 확인하지 못해 개발 첫 단계에서 직접 시험할 항목이다.

| 주제 | 사실 | 출처 |
|---|---|---|
| Functions 라우팅 | `functions/` 파일 경로가 곧 경로. `[[name]].js` 는 여러 단계 catch-all. 매칭 안 되면 정적 파일 | https://developers.cloudflare.com/pages/functions/routing/ |
| `_routes.json` | `version:1`, `include`·`exclude`(exclude 우선), 합계 100개·각 100자. exclude 된 경로는 Function 을 부르지 않고 과금도 안 됨 | 같은 페이지 |
| 정적 파일 접근 | Function 안에서 `env.ASSETS.fetch()` / `context.next()` | https://developers.cloudflare.com/pages/functions/api-reference/ |
| `_worker.js` | 출력 폴더의 단일 모듈 파일이 모든 요청을 받고, 있으면 `functions/` 는 무시. 디렉터리 형태는 미확인 | https://developers.cloudflare.com/pages/functions/advanced-mode/ |
| `functions/` 위치 | 출력 폴더가 아니라 프로젝트 루트. wrangler 가 함께 올린다 | https://developers.cloudflare.com/pages/functions/get-started/ · https://developers.cloudflare.com/pages/get-started/direct-upload/ |
| Pages 설정 파일 | `pages_build_output_dir` 필수(없으면 로컬 전용), wrangler 3.45.0+. 쓰기 시작하면 대시보드 설정은 읽기 전용(파일이 기준). `compatibility_date` 필수. 환경은 `env.production`/`env.preview` 만 | https://developers.cloudflare.com/pages/functions/wrangler-configuration/ |
| D1 바인딩 | `binding`·`database_name`·`database_id` 필수, `migrations_dir` 기본 `migrations` | https://developers.cloudflare.com/workers/wrangler/configuration/ |
| `batch()` | 순서대로, 한 SQLite 트랜잭션. 하나라도 실패하면 전부 취소 | https://developers.cloudflare.com/d1/worker-api/d1-database/ |
| 명시 트랜잭션 | `BEGIN`/`COMMIT` 은 `prepare`·`batch`·`exec` 모두 거부 | 같은 페이지 |
| `exec()` | 바인딩 없는 여러 줄 SQL, 느리고 유지보수용 | 같은 페이지 |
| 외래 키 | 항상 강제(`foreign_keys=on` 과 같음), 끌 수 없다. `PRAGMA defer_foreign_keys = true` 로 트랜잭션 끝까지 미룰 수만 있음 | https://developers.cloudflare.com/d1/sql-api/foreign-keys/ |
| JSON 함수 | `WHERE x IN (SELECT value FROM json_each(?))` 지원(`applySuperAdmins` 그대로 동작) | https://developers.cloudflare.com/d1/sql-api/query-json/ |
| D1 한도(무료) | DB 10개, DB당 500 MB, 계정 5 GB, 호출당 쿼리 50개, 문장 100 KB, 바인딩 인자 100개, 행·문자열 2 MB, 쿼리 30초 | https://developers.cloudflare.com/d1/platform/limits/ |
| D1 일일 한도(무료) | 읽기 500만 행/일, 쓰기 10만 행/일, 00:00 UTC(한국 09:00) 초기화. 넘으면 초기화까지 쿼리 오류 | https://developers.cloudflare.com/d1/platform/pricing/ |
| 마이그레이션 | `wrangler d1 migrations create <DB> <이름>` → `migrations/NNNN_이름.sql`, 적용 기록 `d1_migrations`. `apply --local/--remote`. CI 에서는 확인 질문 생략(백업은 잡음). 실패한 마이그레이션은 롤백, 앞의 것은 유지 | https://developers.cloudflare.com/d1/reference/migrations/ · https://developers.cloudflare.com/workers/wrangler/commands/d1/ |
| execute/export | `execute --command|--file --local|--remote --json --yes`, `export --remote --output [--table --no-data --no-schema]`, `list --json`, `info --json`, `create`. 파일은 BEGIN/COMMIT 제거 필요, 5 GiB. export 는 실행 중 다른 요청을 막는다. `export --local` 지원 여부 미확인. `execute --file --remote` 의 원자성 미확인 | https://developers.cloudflare.com/workers/wrangler/commands/d1/ · https://developers.cloudflare.com/d1/best-practices/import-export-data/ |
| `node:crypto` | `nodejs_compat` 에서 "모든 API 지원"(예외 목록에 `createHmac`·`createHash`·`randomUUID`·`randomBytes`·`timingSafeEqual` 없음 — 하나씩 명시된 것은 아님). `node:buffer` 지원, `node:sqlite` 는 동작 안 하는 껍데기 | https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/ · https://developers.cloudflare.com/workers/runtime-apis/nodejs/ |
| `nodejs_compat` 기본값 | compatibility date 2026-08-04 이후 기본 켜짐(Workers). Pages 에도 같은지 미확인 → 플래그를 명시한다 | https://developers.cloudflare.com/workers/runtime-apis/nodejs/ |
| Cron | Pages 는 Cron Trigger 미지원. 대안은 별도 Worker `[triggers] crons`(무료 계정당 5개) | https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/ · https://developers.cloudflare.com/workers/platform/limits/ |
| Rate Limiting 바인딩 | Pages 미지원(Workers 전용) | 위 migrate-from-pages · https://developers.cloudflare.com/pages/functions/bindings/ |
| WAF rate limit(무료) | 규칙 1개, 10초 창, IP 기준, 경로 조건. 자기 존(zone)의 프록시된 도메인에만 적용 → `*.pages.dev` 에는 적용 불가(문서 추론) | https://developers.cloudflare.com/waf/rate-limiting-rules/ · https://developers.cloudflare.com/pages/configuration/custom-domains/ |
| Time Travel | 무료 7일, 유료 30일. `wrangler d1 time-travel info/restore --timestamp|--bookmark`. 복원은 덮어쓰기, 되돌릴 bookmark 반환 | https://developers.cloudflare.com/d1/reference/time-travel/ |
| Workers/Functions 한도(무료) | 요청 10만/일(UTC 자정 초기화), 요청당 CPU 10 ms, 서브요청 50, 메모리 128 MB. 정적 파일 요청은 무료·무제한 | https://developers.cloudflare.com/workers/platform/limits/ · https://developers.cloudflare.com/pages/functions/pricing/ |
| Pages 한도 | 파일 2만 개, 파일당 25 MiB, direct upload 배포 횟수 한도 문서 없음 | https://developers.cloudflare.com/pages/platform/limits/ |
| `_headers` | Functions 응답에는 적용 안 됨(코드에서 넣어야 함). 규칙 100개 | https://developers.cloudflare.com/pages/configuration/headers/ |
| 로컬 개발 | `wrangler pages dev` 포트 8788, D1 은 `.wrangler/state` 에 로컬 저장. 로컬 시크릿은 `.dev.vars` 또는 `.env`(`.dev.vars` 가 있으면 `.env` 는 무시) | https://developers.cloudflare.com/pages/functions/local-development/ · https://developers.cloudflare.com/workers/configuration/secrets/ |
| 시크릿 | `wrangler pages secret put|bulk|list|delete --project-name`. 그 시크릿을 쓰는 배포보다 먼저 설정. `pages deploy` 에 시크릿 플래그 없음 | https://developers.cloudflare.com/workers/wrangler/commands/pages/ · https://developers.cloudflare.com/pages/functions/bindings/ |
| 배포 | `pages project create <이름> --production-branch main`. `pages deploy --branch X` 는 X 가 프로덕션 브랜치가 아니면 미리보기. `--branch=main` 이 프로덕션으로 가는지는 문서상 미확인(참고 저장소가 이 방식으로 운영 중) | https://developers.cloudflare.com/pages/get-started/direct-upload/ |
| API 토큰 | Account › Cloudflare Pages › Edit + D1 Edit. 그 밖의 권한(Account Settings Read 등) 필요 여부 미확인 | https://developers.cloudflare.com/pages/how-to/use-direct-upload-with-continuous-integration/ · https://developers.cloudflare.com/fundamentals/api/reference/permissions/ |
| 계정 선택 | `account_id` 설정 또는 `CLOUDFLARE_ACCOUNT_ID` 환경변수. `wrangler whoami` 는 인증 방식·이메일 표시(계정 이름·ID 목록 출력 여부 미확인) | https://developers.cloudflare.com/workers/wrangler/commands/general/ · https://developers.cloudflare.com/workers/wrangler/system-environment-variables/ |
| 테스트 도구 | 공식 권장은 `@cloudflare/vitest-plugin`(구 `vitest-pool-workers`), `applyD1Migrations` 제공. Pages Functions 구체 설정은 미확인 | https://developers.cloudflare.com/workers/testing/vitest-integration/ |

### 2.1 M1 로컬 확인 결과 (2026-12-10, wrangler 4.172.1, `wrangler pages dev` + 로컬 D1)

계정에 닿는 명령(`--remote`, `login`, `deploy`)은 쓰지 않았다. 로컬은 workerd + SQLite 라 운영과 다를 수 있는 항목은 "운영 미확인" 으로 남긴다.

| # | 항목 | 결과 | 근거 |
|---|---|---|---|
| 1 | 루트 catch-all `functions/[[path]].js` | 확인됨 | `/`, `/healthz`, `/a/b/c`(404 오류 화면) 모두 Function 이 응답 |
| 2 | 직접 둔 `dist/_routes.json` 이 우선 | 확인됨 | `/assets/favicon.svg` 200 에 `_headers` 의 `Cache-Control`·`nosniff` 가 붙고 Function 공통 헤더(`X-Robots-Tag`)는 없음, `/assets/nope.svg` 404 도 Function 을 거치지 않음 |
| 3 | 로컬 D1 은 `database_id` 와 무관 | 확인됨 | 자리표시자 `00000000-…` 로 `migrations apply --local`·`pages dev` 정상 |
| 4 | 로컬 `CF-Connecting-IP` | 확인됨(채워짐) | 로컬 로그인 세션의 `ip` = `::1`. 운영은 문서대로 실제 클라이언트 IP |
| 5 | `AbortSignal.timeout` | 확인됨 | Function 안에서 호출 정상(`oauth.js` 그대로 둠) |
| 6 | `?NNN` 번호 바인딩 | 확인됨 | `SELECT ?1 AS a, ?1 AS b, ?2 AS c` → `{a:1,b:1,c:2}`, 정리 SQL(4.4)이 로그인 batch 에서 오류 없이 실행 |
| 7 | `nodejs_compat` 의 `node:crypto`(`createHmac`·`createHash`·`randomBytes`·`randomUUID`·`timingSafeEqual`)·`Buffer` | 확인됨 | Function 안에서 다섯 함수 모두 동작, Fake 로그인 왕복(state HMAC·세션 해시) 성공. Pages 에서 플래그 없이 켜지는지는 보지 않음 — 플래그를 명시하므로 무관 |
| 8 | `d1 export --local` | 확인됨 | 기본 위치(`.wrangler/state`)에서 SQL 파일 생성. 단 `export` 는 `--persist-to` 를 받지 않는다(다름: execute·migrations 는 받음) |
| 9 | `d1 execute --file` 원자성 | 로컬: 원자적 / 운영 미확인 | 로컬에서 둘째 문장 UNIQUE 위반 → 첫 문장도 남지 않음, `defer_foreign_keys` 후 끝에서 FK 위반 → 전부 취소. 운영 `--remote` 는 여전히 미확인이라 8.3 의 재실행·Time Travel 안내를 유지 |

`wrangler whoami` 는 실행하지 않았지만(계정 API 호출) 설치된 wrangler 4.172.1 소스에서 "Account Name / Account ID" 표를 출력함을 확인했다 → 시드의 계정 표시(8.2-2)에 그대로 쓴다.

함께 확인: `batch()` 는 중간 문장 실패 시 앞 문장까지 취소(FK 위반으로 확인), `undefined` 바인딩은 `D1_TYPE_ERROR`, `RETURNING`·`->>`·`json_each(?) ORDER BY key` 동작. 로컬은 batch 60문장도 받았다 — 운영의 "호출당 50" 에 batch 안 문장이 들어가는지는 여전히 미확인이라 6.4 의 문장 수 고정을 유지.

운영(첫 배포)에서만 확인할 수 있어 남은 것: `--branch=main` 이 프로덕션 배포인지, API 토큰 추가 권한, 번들 크기 한도(현재 index HTML 약 290 KB), `--remote --file` 원자성.

참고: Cloudflare 문서는 새 프로젝트에 Pages 대신 "Workers + 정적 자산" 을 권하는 흐름이다(Cron·Rate Limiting 이 Workers 전용). 이번에는 확정 조건대로 Pages 를 쓰고 열린 질문 12장 Q7 로 남긴다.

---

## 3. 목표 구조

### 3.1 요청 흐름

```
브라우저
  │  https://lululala-lunchmate.pages.dev
  ▼
Cloudflare Pages
  ├─ /assets/*  ── _routes.json exclude ──▶ 정적 파일(dist/assets, _headers 적용, Function 호출·과금 없음)
  └─ 그 밖의 모든 경로 ──▶ functions/[[path]].js
                              │ onRequest(ctx) → handle(ctx.request, ctx.env, ctx)
                              ▼
                         src/app.js (라우터: server.js 를 Request→Response 로 옮김)
                              ├─ /healthz, /favicon.ico(→ env.ASSETS)
                              ├─ /login /pending /privacy /auth/*   (src/auth/routes.js)
                              ├─ POST /api/rpc/:name                (src/services/*)
                              ├─ /avatar/:key.svg
                              └─ VIEW_PATHS → 빌드 때 조립한 index HTML
                              ▼
                         env.DB (D1)  ── Google OAuth(fetch, 서브요청 2개)
```

### 3.2 디렉터리 구조안

```
lululala-lunch-mate-self-host/
├── functions/
│   └── [[path]].js           # 5줄: export const onRequest = (ctx) => handle(ctx.request, ctx.env, ctx)
├── migrations/
│   └── 0001_init.sql         # 현재 src/schema.sql 에서 PRAGMA 3줄 뺀 것
├── src/
│   ├── app.js                # 신규(server.js 대체): handle(), VIEW_PATHS, sendError/html 헬퍼, RPC 디스패치
│   ├── env.js                # loadEnv(env 바인딩 객체) — 요청마다 호출(가벼움)
│   ├── db.js                 # nowIso 만 남음(tx·openDb 삭제)
│   ├── avatar.js  mapEmbed.js
│   ├── auth/  cookies.js  oauth.js  oauth-state.js  session.js  routes.js
│   ├── services/ …           # 전부 async
│   └── generated/pages.js    # 빌드 산출(gitignore): { indexHtml, loginHtml, pendingHtml, privacyHtml, errorHtml, appVersion }
├── web/                      # 그대로(원본). 배포물에는 assets/ 만 복사
├── scripts/
│   ├── build.js              # web → src/generated/pages.js + dist/(assets, _routes.json, _headers)
│   ├── seed.js               # 방식 B(8장)
│   └── smoke.sh              # CI 용: wrangler pages dev 띄우고 healthz·fake 로그인·RPC 1개
├── test/
│   ├── d1.js                 # 신규: node:sqlite 위 D1 모양 shim(테스트·시드 로컬 계산 전용)
│   └── *.test.js
├── wrangler.toml
├── .dev.vars.example         # .env.example 대체
├── .github/workflows/ci.yml  deploy.yml
├── dist/                     # 빌드 산출(gitignore)
└── seed/  data/              # gitignore(개인정보). data/ 는 시드 전 스냅샷 백업 보관용으로만 남음
```

`wrangler.toml` 초안(값은 공개돼도 되는 것만):

```toml
name = "lululala-lunchmate"
pages_build_output_dir = "./dist"
compatibility_date = "2026-12-01"
compatibility_flags = ["nodejs_compat"]

[vars]
NODE_ENV = "production"          # 로컬은 .dev.vars 가 development 로 덮는다

[[d1_databases]]
binding = "DB"
database_name = "lululala-lunchmate"
database_id = "<첫 배포 후 커밋. 6.5 참고>"
migrations_dir = "migrations"
```

`dist/_routes.json`: `{"version":1,"include":["/*"],"exclude":["/assets/*"]}`. `dist/_headers`: `/assets/*` 에 `Cache-Control: public, max-age=2592000`, `X-Content-Type-Options: nosniff`. 직접 둔 `_routes.json` 이 wrangler 자동 생성본보다 우선하는지는 로컬에서 확인한다(미확인).

---

## 4. 결정 지점: 선택지와 권장안

### 4.1 Functions 디렉터리 vs `_worker.js`
| 선택지 | 장점 | 단점 |
|---|---|---|
| A. `functions/[[path]].js` 하나 + `_routes.json` (권장) | 문서 기본 방식, wrangler 가 번들링, 정적 `/assets/*` 를 Function 밖으로 뺄 수 있음 | 루트 catch-all 예시는 문서에 없음(로컬에서 확인) |
| B. `dist/_worker.js` | 한 파일이 모든 요청을 받음 | 출력 폴더 안에 서버 코드가 들어가 빌드가 번들까지 책임, `/assets` 도 직접 `env.ASSETS` 로 넘겨야 함 |
| C. 경로별 파일 여러 개(`functions/api/rpc/[name].js` …) | 파일 기반 라우팅 활용 | 공통 처리(오류 화면·세션·헤더)를 미들웨어로 나눠야 하고 테스트가 HTTP 단위로 흩어짐 |

이유: 이 앱은 `/assets` 를 빼면 거의 모든 경로가 세션 확인을 거쳐야 하므로 라우팅은 지금처럼 코드 한 곳(`src/app.js`)에 두는 편이 옮기기 가장 적다. A 와 B 는 실질이 같고 A 가 기본 경로라 도구 지원이 낫다. `handle()` 을 순수 함수로 두면 Node 테스트가 `new Request()` 로 바로 부를 수 있다.

### 4.2 템플릿 치환 시점
| 선택지 | 평가 |
|---|---|
| A. 빌드 시점: `scripts/build.js` 가 `include()`·`BASE_WEBAPP_URL`·`APP_VERSION`·`<head>` 메타를 치환해 `src/generated/pages.js` 문자열로 (권장) | Workers 에 파일 시스템이 없어 어차피 번들에 넣어야 한다. 조립 실패가 런타임 503 이 아니라 빌드 실패로 바뀐다. `assembleIndex()` 는 파일 읽기 함수만 인자로 받게 고쳐 테스트 유지 |
| B. 요청 시점: web/*.html 을 정적 파일로 올리고 Function 이 `env.ASSETS.fetch` 로 20여 개를 읽어 조립 | 요청마다 서브요청 20개(한도 50), 느림, 원본 HTML 조각이 공개 경로에 놓임 |

`/login` 의 제공자 블록, `/pending` 의 사유 블록, `error.html` 의 `{{status}}` 치환, 파비콘 링크 삽입은 요청 시점에 문자열로 처리한다(지금과 같음). index HTML 크기는 약 350 KB 로 무료 번들 한도 안이다(Workers 번들 한도 수치는 이번에 확인하지 않음 — 미확인, 첫 배포에서 확인).

### 4.3 동기 → 비동기 D1 전환
| 선택지 | 평가 |
|---|---|
| A. 서비스·인증 함수 전부 `async`, `db.prepare(sql).bind(...).first()/all()/run()`, 여러 쓰기는 `db.batch([...])` (권장) | D1 API 를 그대로 쓴다. 추상화 계층 없음 |
| B. 지금 API(`prepare().get/all/run`)를 흉내 내는 래퍼를 D1 위에 씌움 | 호출부 변경은 줄지만 결국 `await` 는 전부 붙여야 해서 이득이 작고 래퍼만 늘어남 |

반환값 차이: `first()` 는 행 또는 `null`, `all()` 은 `{ results }`, `run()` 은 `{ meta: { changes, last_row_id } }`. `.changes`·`.lastInsertRowid` 쓰는 곳(org.js `ensureDepartment`·`ensureTeam`·`apiAdminSaveDepartment`, restaurant.js `apiDeleteRestaurant`, session.js `purgeExpiredSessions`)을 바꾼다. D1 은 `undefined` 바인딩을 거부하므로 `?? null` 을 확인한다.

가장 큰 위험: `await` 누락. `const target = getUser(db, id)` 가 Promise 를 받으면 `if (!target)` 가 항상 통과해 권한 검사가 조용히 깨진다. 대응: 모든 DB 접근 함수 이름을 그대로 두고 호출부를 하나씩 바꾼 뒤, `rg "db\.prepare|getUser\(|resolveOrg\(|currentUser\("` 로 `await` 빠진 곳을 검사하는 테스트 1개(소스 정적 검사)를 둔다.

### 4.4 예약 작업(백업·게스트 만료·세션 정리)
| 작업 | 지금 | 권장 |
|---|---|---|
| 백업 `VACUUM INTO` | 24시간 타이머 | 삭제. D1 Time Travel(무료 7일, 별도 설정 없음). 시드 `-f` 와 수동 점검 전에는 `wrangler d1 export --remote` 로 로컬 보관(8장) |
| `disableExpiredGuests` | 24시간 타이머 | 요청 시점 지연 처리. 로그인 완료 batch 와, 세션 슬라이딩 연장(세션당 하루 최대 1회) batch 에 SQL 2문장을 붙인다 |
| `purgeExpiredSessions` | 24시간 타이머 | 위와 같은 batch 에 1문장 |

| 선택지 | 평가 |
|---|---|
| A. 요청 시점 지연 처리 (권장) | 추가 배포 단위 없음. 만료 게스트 차단은 이미 요청마다 `isExpiredGuest` 로 하고 있어 타이머는 "상태 표시 정리" 일 뿐이다. 활동하는 사용자가 하루 1명만 있어도 매일 돈다 |
| B. 별도 Worker + Cron Trigger | 정확한 매일 실행. 대신 배포 대상·설정이 하나 더 늘어남 |
| C. GitHub Actions `schedule` + `wrangler d1 execute --remote --command` | 인프라 추가 없음. 대신 SQL 이 코드와 워크플로 두 곳에 생기고 공개 저장소 Actions 로그에 실행 결과가 남음 |

게스트 만료 SQL(batch 한 번, 순서 중요):
```sql
UPDATE sessions SET revoked_at = ?1 WHERE revoked_at IS NULL AND user_id IN
  (SELECT id FROM users WHERE role='GUEST' AND status='APPROVED' AND expires_on IS NOT NULL AND expires_on < ?2);
UPDATE users SET status='DISABLED', updated_at = ?1
  WHERE role='GUEST' AND status='APPROVED' AND expires_on IS NOT NULL AND expires_on < ?2;
DELETE FROM sessions WHERE revoked_at IS NOT NULL OR expires_at <= ?1 OR absolute_expires_at <= ?1;
```
(D1 바인딩은 `?NNN` 번호 지정을 쓴다고 알려져 있으나 이번에 확인하지 않음 — 미확인. 안 되면 같은 값을 여러 번 bind.) 세 번째 문장은 방금 폐기한 세션도 함께 지운다.

동작 차이 하나: 지금은 서버 기동 때 `applySuperAdmins` 를 한 번 돌린다. Workers 에는 기동 시점이 없으므로 로그인 때만 적용된다(이미 `completeLogin` 이 매번 부름). `SUPER_ADMIN_EMAILS` 에 있는 사람이 로그인하기 전까지 관리자 목록에 일반 역할로 보일 수 있다.

### 4.5 rate limit
| 선택지 | 평가 |
|---|---|
| A. 앱 limiter 삭제, 도메인 연결 후 무료 WAF 규칙 1개(`/auth/` 경로, IP 기준) (권장) | `pages.dev` 에서는 쓸 수 있는 수단이 없다. 공격 비용은 무료 요청 한도(10만/일) 소진 정도 |
| B. 메모리 limiter 유지 | isolate·위치마다 따로 세서 사실상 무의미. 코드만 남음 |
| C. D1 카운터 | 공격 요청마다 쓰기가 생겨 오히려 쓰기 한도(10만 행/일)를 빨리 태움 |
| D. Rate Limiting 바인딩 | Pages 미지원 |

`createRateLimiter`·`AUTH_LIMIT`·`test/rate-limit.test.js` 를 지운다. 429 오류 화면 문구는 남겨 둔다(쓰는 곳 없음).

### 4.6 테스트 실행 방식
| 선택지 | 평가 |
|---|---|
| A. `node:test` 유지 + `test/d1.js`(node:sqlite 위 D1 shim) + `handle(new Request())` 직접 호출 + CI 스모크 1개 (권장) | 114개 대부분 그대로. 의존성 추가 없음(테스트 쪽). shim 은 40줄 안팎 |
| B. `@cloudflare/vitest-plugin`(workerd 안에서 실행) | 실제 런타임과 같음. 대신 vitest 도입·테스트 전부 재작성, Pages Functions 설정 예시가 문서에 부족 |

shim 과 실제 D1 의 차이(오류 문구, 타입, 한도)는 스모크 테스트(`wrangler pages dev` + 로컬 D1 = 실제 workerd·SQLite)로 잡는다. shim 은 `batch` 를 `BEGIN/COMMIT` 으로 감싸 원자성을 흉내 내고, `undefined` 바인딩은 D1 처럼 오류를 낸다. 외래 키는 켠다(`PRAGMA foreign_keys=ON`, D1 은 항상 켜짐).

### 4.7 설정 파일 위치
- `wrangler.toml` 에 공개 값(`NODE_ENV`, D1 이름·ID, 호환 날짜·플래그). 시크릿은 Cloudflare 시크릿.
- `APP_ORIGIN` 은 GitHub 변수이지만 다른 값과 같은 시크릿 묶음(`pages secret bulk`)으로 넘긴다(한 단계로 끝나고, `wrangler.toml` 에 주소를 두 번 적지 않음).

---

## 5. 파일별 전환 표

작업량: 소(1시간 이하) · 중(반나절) · 대(하루 이상).

| 현재 파일 | 전환 후 위치·방식 | 작업량 | 위험 |
|---|---|---|---|
| `server.js` | `src/app.js` `handle(request, env, ctx)`: 라우팅·`sendError`·RPC 디스패치·`/avatar`·`/healthz`·`/favicon.ico`(→`env.ASSETS.fetch('/assets/favicon-32.png')`)를 Request/Response 로. 본문 100 KB 제한은 `Content-Length` 확인 + `request.text()` 길이 확인. `/assets/*` 처리 코드 삭제(정적). `backup`·타이머·`createRateLimiter`·`listen` 삭제. `assembleIndex` 는 `scripts/build.js` 로 | 대 | 응답 헤더(`Set-Cookie` 여러 개는 `Headers.append`), 302·오류 화면 조건 누락 |
| `functions/[[path]].js` | 신규. `handle` 호출만 | 소 | 루트 catch-all 동작 확인(미확인) |
| `src/env.js` | `loadEnv(ctx.env)` 요청마다. `PORT`·`DB_PATH`·`BACKUP_*` 삭제. `APP_SECRET` 없으면 임의 생성하던 개발용 대체를 없애고 항상 필수(isolate 마다 값이 달라져 state 검증이 깨짐). 프로덕션 거부 규칙은 유지하되 "기동 거부" 대신 모든 요청에 500 + 로그(`/healthz` 도 실패 → 배포 스모크가 잡음) | 소 | 잘못된 설정이 배포 후에야 드러남(스모크로 완화) |
| `src/db.js` | `openDb`·`tx` 삭제, `nowIso` 만 | 소 | — |
| `src/schema.sql` | `migrations/0001_init.sql` 로 이동(PRAGMA 3줄 삭제). 원본 삭제 | 소 | — |
| `src/auth/cookies.js` | 그대로 | — | — |
| `src/auth/oauth-state.js` | 그대로(`nodejs_compat` 의 `node:crypto`·`Buffer`) | 소(확인만) | 하나씩 명시된 지원은 아님 → 스모크에서 로그인으로 확인 |
| `src/auth/oauth.js` | 그대로(`fetch`·`AbortSignal.timeout`·`URLSearchParams` 는 Workers 표준) | — | `AbortSignal.timeout` 지원은 미확인(안 되면 제거) |
| `src/auth/session.js` | 전부 async. `loadUserBySessionToken` 의 슬라이딩 연장을 batch(연장 + 4.4 정리 3문장)로. `disableExpiredGuests` 는 4.4 SQL 로 | 중 | 연장 batch 실패가 요청 실패로 번지지 않게(`ctx.waitUntil` 로 응답 뒤 실행 검토) |
| `src/auth/routes.js` | `handleAuth(app, request, url)` → Response 반환. `readFileSync` → `pages.js` 문자열. `clientIp` → `request.headers.get('CF-Connecting-IP')`(사설 대역·XFF 규칙 삭제). `completeLogin` 은 UPSERT batch(6.4) | 중 | 쿠키·리다이렉트 회귀 → auth.test 12개가 잡음 |
| `src/avatar.js` | 그대로(`createHash`) | — | — |
| `src/mapEmbed.js` | 그대로 | — | — |
| `src/services/index.js` | 그대로(디스패치는 `await handler(...)` 이미 사용) | — | — |
| `src/services/util.js` | 그대로 | — | — |
| `src/services/admin.js` | async, tx 4곳 → batch(6.4), `withOrg` 재설계 | 대 | `await` 누락 시 권한 검사 무력화 |
| `src/services/org.js` | async, tx 3곳 → batch, `ensureDepartment`/`ensureTeam` → 이름 기준 `INSERT … SELECT … WHERE NOT EXISTS` | 중 | 위와 같음 |
| `src/services/restaurant.js` / `menu.js` | async, `updateMenus` 는 "기존 메뉴 id 조회 → 문장 목록 반환" 으로 바꿔 호출부가 batch 에 합침 | 중 | 메뉴 동시 수정 경쟁(6.4) |
| `review.js` `like.js` `tutorial.js` `user.js` `hallOfFame.js` | async 만 | 소 | — |
| `scripts/seed.js` | `seed()`·CSV 파서는 그대로(Node, `node:sqlite`). 실행부를 방식 B 로 교체(8장) | 중 | 계정 혼동, 부분 적용 |
| `scripts/build.js` | 신규(4.2) | 소 | — |
| `scripts/smoke.sh` | 신규(9.1) | 소 | — |
| `test/helpers.js` | `makeDb()` → shim + `migrations/*.sql` 적용, `startApp()` → `handle` 직접 호출(`get`·`rpc`·`login` 시그니처 유지), `addUser`/`addRestaurant` 는 shim 동기 접근 유지 | 중 | — |
| `test/*.test.js` | 10장 | 중 | — |
| `web/*` | 변경 없음 | — | — |
| `package.json` | `version` 3.0.0, `devDependencies.wrangler`(고정 버전, `package-lock.json` 커밋), 스크립트 `build`·`dev`·`test`·`seed`·`smoke`, `start` 삭제 | 소 | 첫 npm 의존성 |
| `.nvmrc` | 24 유지(테스트·시드가 `node:sqlite` 사용) | — | — |
| `.env.example` | 삭제 → `.dev.vars.example`(9.3) | 소 | `AGENTS.md` 의 `.env.example` 문구도 수정 필요 |
| `.gitignore` | `.dev.vars`, `.wrangler/`, `src/generated/` 추가(`dist/` 는 이미 있음). `!.dev.vars.example` | 소 | — |
| `Dockerfile` `docker-compose.yml` `Caddyfile` `.dockerignore` | 삭제 | 소 | Caddy 가 붙이던 HSTS·`nosniff`·`X-Robots-Tag: noindex` 는 `src/app.js` 공통 응답 헤더로 이동 |
| `.github/workflows/ci.yml` `deploy.yml` | 신규(9장) | 중 | — |
| `docs/architecture/design.md` | 이 문서를 통합(3·8.3·9·10장 대폭 수정), 버전 올림 | 중 | — |
| `docs/policies/policy.md` | 백업·보관(5장) 문구를 Time Travel 기준으로 | 소 | — |
| `docs/checklists/checklist.md` `README.md` | 배포·로컬 실행 절차 교체 | 소 | — |

---

## 6. DB

### 6.1 스키마 → 마이그레이션
- `migrations/0001_init.sql` = 현재 `schema.sql` 에서 `PRAGMA journal_mode`·`foreign_keys`·`busy_timeout` 3줄을 뺀 내용. `IF NOT EXISTS` 는 남겨 둔다(이미 테이블이 있는 로컬 DB 에도 안전).
- 번호는 wrangler 기본 형식 `0001_`. 이후 변경은 `npx wrangler d1 migrations create lululala-lunchmate <이름>` 으로 `0002_…`.
- 규칙: 배포 워크플로가 "마이그레이션 → 코드 배포" 순서라 잠깐 옛 코드가 새 스키마로 돈다. 마이그레이션은 항상 옛 코드와 호환되게(컬럼 추가·인덱스 추가) 쓰고, 삭제·이름 변경은 코드가 안 쓰게 된 다음 배포에서 한다.
- 테스트 shim·시드 스냅샷 DB 는 `migrations/*.sql` 을 번호 순으로 `exec` 해서 같은 스키마를 만든다.

### 6.2 `PRAGMA foreign_keys`
D1 은 외래 키를 항상 강제하고 끌 수 없다. 지금 코드도 `foreign_keys = ON` 이라 동작은 같다. 시드처럼 순서가 꼬일 수 있는 일괄 쓰기는 앞에 `PRAGMA defer_foreign_keys = true;` 를 둔다.

### 6.3 rowid
`ORDER BY rowid`(식당·메뉴 순서, excluded 순서)와 `INTEGER PRIMARY KEY`(departments·teams)는 D1 도 일반 SQLite 테이블이라 그대로 동작한다. export/import 도 id 를 보존한다.

### 6.4 트랜잭션 사용처 전수와 batch 전환

현재 `tx(` 호출 12곳(`withOrg` 경유 2곳 포함) + 트랜잭션 없이 여러 문장을 쓰는 곳.

| # | 위치 | 하는 일 | 중간 조회로 분기? | 전환 |
|---|---|---|---|---|
| 1 | `auth/routes.js` `completeLogin` | 이메일로 사용자 찾기 → 있으면 UPDATE, 없으면 INSERT → `applySuperAdmins` → 다시 SELECT | 예(있음/없음) | 분기를 SQL 로 옮김: `INSERT … VALUES(…) ON CONFLICT(email) DO UPDATE SET provider=excluded.provider, …, role = CASE WHEN users.status='DELETED' THEN 'MEMBER' ELSE users.role END, status = CASE …, name = CASE …` 한 문장. 신규일 때의 SUPER_ADMIN 여부는 JS 에서 계산해 VALUES 에 넣는다. batch `[upsert, applySuperAdmins, SELECT]` → 원자적 |
| 2 | `admin.js` `apiSaveExcludedEmails` | 전부 삭제 → 목록 INSERT | 아니오 | batch `[DELETE, INSERT INTO excluded SELECT … FROM json_each(?)]`(문장 2개로 고정 — 호출당 쿼리 50개 한도 회피) |
| 3 | `admin.js` `apiAdminSetUserStatus`(승인 외) | 상태 UPDATE + 세션 폐기 | 아니오(조회·검증은 tx 밖에서 이미 끝남) | batch 2문장 |
| 4 | `admin.js` `apiAdminDeleteUser` | 소프트 삭제 + 세션 폐기 + excluded 삭제 | 아니오 | batch 3문장 |
| 5·6 | `admin.js` `withOrg` → `apiAdminUpdateUser`, `apiAdminPreapproveUser` | `resolveOrg`(id 확인, 이름으로 부서·팀 찾기/만들기) 후 사용자 UPDATE/INSERT. 검증 실패 시 방금 만든 부서·팀을 롤백 | 예 | 두 단계로 나눈다. (1) 검증 조회만: id 존재, 팀-부서 소속, 이름 규칙, 이미 등록된 이메일. 실패면 아무것도 안 씀(롤백할 것이 생기지 않음). (2) 쓰기 batch: `INSERT INTO departments(name, sort_order) SELECT ?, COALESCE(MAX(sort_order),0)+1 FROM departments WHERE NOT EXISTS (SELECT 1 FROM departments WHERE name=?)`, `INSERT INTO teams(department_id, name) SELECT d.id, ? FROM departments d WHERE d.name=? AND NOT EXISTS (…)`, 사용자 쓰기는 `department_id = (SELECT id FROM departments WHERE name=?)`, `team_id = (SELECT t.id FROM teams t JOIN departments d … )` 처럼 이름으로 참조. (1)과 (2) 사이에 다른 관리자가 부서를 지우면 외래 키·NOT NULL 오류로 batch 전체가 취소되고 "다시 시도" 를 돌려준다 |
| 7 | `org.js` `apiAdminMoveDepartment`(v3.1.0 → `apiAdminReorderDepartments`, 팀은 `apiAdminReorderTeams` batch) | 전체 순서 다시 매기기 | 아니오(목록은 tx 밖에서 읽음) | batch `UPDATE departments SET sort_order = CASE id WHEN … END` 한 문장(부서 수와 무관하게 1문장) |
| 8 | `org.js` `apiAdminDeleteDepartment` | (소속 인원 0 확인은 tx 밖) 삭제된 사용자 연결 끊기 → 팀 삭제 → 부서 삭제 | 아니오 | batch 3문장. 확인과 삭제 사이에 누가 배정되면 외래 키 오류로 batch 취소(안전) |
| 9 | `org.js` `apiAdminDeleteTeam` | 같은 패턴 | 아니오 | batch 2문장 |
| 10 | `restaurant.js` `apiAddRestaurant` | 식당 INSERT + 메뉴 INSERT 들 | 아니오(새 식당이라 기존 메뉴 없음) | batch. 메뉴가 49개를 넘으면 호출당 쿼리 50개 한도에 걸릴 수 있음 → 메뉴 INSERT 를 `json_each` 한 문장으로 |
| 11 | `restaurant.js` `apiUpdateRestaurant` + `menu.js` `updateMenus` | 기존 메뉴 id 를 rowid 순으로 읽어 재사용·은퇴·추가 결정 → 식당 UPDATE | 예(기존 메뉴 수) | 조회는 batch 밖, 쓰기 문장들 + 식당 UPDATE 는 batch. 조회와 batch 사이 같은 식당 메뉴를 다른 사람이 동시에 저장하면 결과가 섞일 수 있다(지금도 마지막 저장이 이기는 규칙). 40명 규모에서 수용하고, 필요하면 batch 첫 문장에 `restaurant.updated_at` 일치 조건을 넣는 낙관적 잠금을 나중에 추가 |
| 12 | `scripts/seed.js` `seed` | 전체 시드 | 예(많음) | D1 코드가 아님. Node 의 메모리 SQLite 스냅샷 위에서 지금처럼 `tx` 로 돈다(8장). `tx` 는 `scripts/` 쪽으로 옮겨 남긴다 |
| — | `session.js` `disableExpiredGuests` | 대상 id 조회 후 한 명씩 UPDATE + 세션 폐기(트랜잭션 없음) | — | 4.4 의 SQL 2문장 batch |
| — | `org.js` `apiAdminSaveDepartment`/`SaveTeam`(신규) | INSERT 후 `is_dev` UPDATE | — | INSERT 한 문장에 `is_dev` 포함 |
| — | `auth/session.js` `createSession`, 그 밖 단일 문장 | — | — | 그대로(1문장) |

호출당 쿼리 50개: 일반 RPC 는 세션 조회 1 + 연장 batch(최대 4) + 업무 쿼리 몇 개라 여유가 있다. batch 안 문장이 개수에 들어가는지는 문서에 명시가 없어(미확인) 들어간다고 보고 위처럼 문장 수를 고정한다.

### 6.5 D1 데이터베이스 ID
D1 ID 는 비밀이 아니다(접근하려면 계정 API 토큰이 필요). 선택지:

| 선택지 | 평가 |
|---|---|
| A. `wrangler.toml` 에 실제 ID 커밋 (권장) | 로컬 `--remote` 명령(시드), CI, 사람이 모두 같은 값을 본다. 첫 배포 때만 워크플로가 만들고 ID 를 출력 → 사용자가 한 번 커밋 |
| B. 저장소에는 자리표시자, 워크플로가 `wrangler d1 info <이름> --json` 으로 ID 를 찾아 실행 중에 `wrangler.toml` 을 고침 | 저장소에 ID 가 없음. 대신 로컬 시드도 같은 치환(임시 설정 파일 `-c`)을 해야 하고 설정이 두 갈래가 됨 |

A 의 첫 배포 흐름: 워크플로 "D1 확인" 단계가 (1) `d1 info` 로 찾고 없으면 `d1 create`, (2) `wrangler.toml` 의 ID 가 자리표시자면 이번 실행에서만 치환하고 "이 ID 를 wrangler.toml 에 커밋하세요" 경고를 남김, (3) 자리표시자가 아닌데 실제 ID 와 다르면 실패(엉뚱한 계정·DB 방지). 로컬 개발(`pages dev`)은 로컬 D1 을 쓰므로 ID 값과 무관하게 동작한다고 알려져 있으나 미확인 → 첫 단계에서 확인.

D1 이름은 `wrangler.toml` 에 고정하므로 GitHub 변수를 새로 만들 필요는 없다. 변수로 빼고 싶으면 `CF_D1_DATABASE=lululala-lunchmate` 를 prod environment 에 추가(사용자 추가 필요, 선택).

---

## 7. 인증

### 7.1 흐름(변경 없음)
`GET /auth/google` → state(`provider.nonce.exp.HMAC`) 쿠키 `llm_oauth_state`(10분) + Google 로 302 → `GET /auth/callback/google` → 쿠키 state = 쿼리 state + HMAC·만료 검증 → 코드 교환(서브요청 2개: token, userinfo) → 이메일 검증 → `completeLogin`(UPSERT batch) → 승인 사용자면 세션 생성, `llm_session` 쿠키 → `/`.
- HMAC·SHA-256·`randomBytes`·`randomUUID`·`timingSafeEqual`: `nodejs_compat` 의 `node:crypto` 로 그대로 둔다. Web Crypto(`crypto.subtle`, 비동기)로 바꾸는 안은 지원이 안 될 때의 대안으로만 남긴다(바꾸면 `verifyOAuthState` 가 async 가 됨, 작업량 소).
- 세션 토큰: 32바이트 난수 → 쿠키, DB 에는 SHA-256 hex 만. 변경 없음.

### 7.2 쿠키·Origin
- `APP_ORIGIN` 이 `https://` 이므로 `Secure` 가 붙는다. `HttpOnly`, `SameSite=Lax`, `Path=/`, `Domain` 없음(호스트 한정). 변경 없음.
- Origin 검사(`assertSameOrigin`)는 `request.headers.get('origin'|'referer')` 로. 배포마다 생기는 해시 주소(`<hash>.lululala-lunchmate.pages.dev`)에서 RPC 를 부르면 Origin 불일치 403, 로그인은 `APP_ORIGIN` 으로 돌아가므로 해시 주소에서는 앱을 쓸 수 없다(의도한 동작).
- 나중에 자체 도메인을 붙이면 `APP_ORIGIN` 이 바뀌어 기존 세션 쿠키는 새 주소에서 보이지 않는다(전원 다시 로그인). Google 콘솔에 새 redirect URI 추가 필요.

### 7.3 Fake 로그인
- 조건 유지: `OAUTH_FAKE_ENABLED=true` 는 `APP_ORIGIN` 이 `http://localhost`·`127.0.0.1` 일 때만, `NODE_ENV=production` 이면 거부.
- 운영: `wrangler.toml` `[vars] NODE_ENV=production`, `OAUTH_FAKE_ENABLED` 는 어디에도 두지 않는다.
- 로컬: `.dev.vars` 에 `NODE_ENV=development`, `APP_ORIGIN=http://localhost:8788`, `OAUTH_FAKE_ENABLED=true`(`.dev.vars` 는 로컬에서만 읽힘).
- `env.js` 거부 규칙 위반은 요청마다 500 + 로그로 드러난다(5장).

### 7.4 클라이언트 IP
`CF-Connecting-IP` 헤더를 쓴다(세션 `ip` 컬럼 기록용, rate limit 은 없어짐). 로컬 `pages dev` 에서 이 헤더가 채워지는지 미확인 → 없으면 `null`.

### 7.5 공통 응답 헤더
Caddy 가 붙이던 `Strict-Transport-Security: max-age=31536000`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow` 를 `src/app.js` 가 모든 Function 응답에 붙인다. HTML 의 `X-Frame-Options: DENY`·CSP `frame-ancestors 'none'`·`Cache-Control: no-store` 는 그대로. 정적 `/assets/*` 는 `_headers`. 압축은 Cloudflare 가 한다.

---

## 8. 시딩 (방식 B) 상세

### 8.1 명령
```
npm run seed -- [--remote] [-f|--force] [--dry-run] [seedDir=./seed]
DEPARTMENT_ORDER=임원,경영지원본부 DEV_ORGS=솔루션개발본부 npm run seed -- --remote
```
- 기본 대상은 로컬 D1(`.wrangler/state`, `pages dev` 가 쓰는 것). `--remote` 일 때만 운영. 실수로 운영을 건드리지 않도록 안전한 쪽이 기본값.
- `DEPARTMENT_ORDER`·`DEV_ORGS` 는 실행할 때 셸 환경변수로만 받는다(파일에 두지 않음).
- Cloudflare 권한은 `wrangler login`(브라우저) 세션을 쓴다. 토큰·계정 ID 를 파일에 두지 않는다.

### 8.2 순서
1. 인자·CSV 확인(없으면 종료).
2. 대상 표시: `대상: 운영 D1 lululala-lunchmate (remote)` 또는 `대상: 로컬 D1`. `--remote` 면 `npx wrangler whoami` 출력(로그인 이메일·계정)을 그대로 보여 주고, 셸에 `CLOUDFLARE_ACCOUNT_ID` 가 있으면 그 값도 표시한다. 계정 두 개를 쓰므로 여기서 눈으로 확인하게 하는 것이 핵심이다. 다른 계정에 로그인돼 있으면 다음 단계의 DB 조회가 "없는 DB" 로 실패한다(2차 방어).
3. 스냅샷 읽기: `wrangler d1 execute lululala-lunchmate --remote|--local --json --command "SELECT * FROM <표>"` 를 `departments`·`teams`·`users`·`excluded`·`restaurant` 다섯 번(시드가 읽는 표 전부). 테이블이 없으면 "먼저 배포(마이그레이션)하세요" 로 종료. 결과는 메모리에만 둔다. export 대신 execute 를 쓰는 이유: 로컬·운영 같은 명령으로 되고, export 는 실행 중 DB 요청을 막는다.
4. 메모리 SQLite(`node:sqlite` `:memory:`)에 `migrations/*.sql` 적용 → 스냅샷 행 INSERT(`defer_foreign_keys`).
5. 기존 `seed(db, seedDir, departmentOrder, { force, devOrgs })` 를 그대로 실행. 이때 `db.prepare(sql).run(...params)` 를 감싸 쓰기 문장과 인자를 순서대로 기록한다(읽기 `get`/`all` 은 기록 안 함, `tx` 의 BEGIN/COMMIT 도 제외). `randomUUID()` 값과 `lastInsertRowid` 로 정해진 부서·팀 id 가 인자로 박히므로, 스냅샷과 운영 상태가 같으면 운영에서도 같은 결과가 된다.
6. 요약 출력: `사용자 신규 N / 건너뜀 N / 덮어씀 N`, 표별 행 수(seed 의 기존 `counts`), 보낼 문장 수. `--dry-run` 이면 여기서 끝(아무것도 보내지 않음).
7. 확인: `--remote` 는 `운영 D1 에 문장 N개를 적용합니다. 계속할까요? (y/N)`. `--remote -f` 는 DB 이름 `lululala-lunchmate` 를 직접 입력해야 진행. 로컬은 묻지 않는다.
8. 경쟁 확인: 3단계 조회를 한 번 더 해서 스냅샷과 같은지 비교(행 해시). 다르면 "그사이 운영 데이터가 바뀌었습니다. 다시 실행하세요" 로 종료.
9. `--remote -f` 는 적용 직전 `wrangler d1 export lululala-lunchmate --remote --output data/backups/d1-before-seed-<시각>.sql`(gitignore 경로, 개인정보 포함이므로 로컬에만).
10. 기록된 문장을 SQL 파일로 직렬화(인자를 리터럴로 인라인: 문자열 `'` → `''`, `NULL`, 숫자. 파일 첫 줄 `PRAGMA defer_foreign_keys = true;`, BEGIN/COMMIT 없음, 문장당 100 KB 이하 확인) → 임시 파일 → `wrangler d1 execute … --file <임시파일> --yes` → 임시 파일 삭제(성공·실패 모두).
11. 결과 요약을 다시 출력. 운영이면 되돌리는 방법 안내 한 줄: `npx wrangler d1 time-travel info lululala-lunchmate` / `restore --timestamp=<적용 직전>`.

### 8.3 크기·중간 실패
- 규모: 사용자 40여 명, 식당 100·메뉴 180·리뷰 120·찜 30·튜토리얼 10 안팎(로컬 DB 기준) → 첫 시드가 문장 500개 안팎, 수십 KB. `--file` 한 번으로 보낸다(파일 한도 5 GiB, 문장 한도 100 KB). 인자를 인라인하므로 "바인딩 100개" 한도와 무관.
- `--file` 실행이 원자적인지는 미확인. 중간에 실패하면 일부만 들어갈 수 있다. 복구는 "같은 명령 재실행": 다음 실행은 새 스냅샷에서 다시 계산하므로 기본 모드는 빠진 것만, `-f` 는 다시 덮어써서 수렴한다. 레거시 데이터(식당 이하)는 식당 테이블이 비었을 때만 들어가므로 식당이 일부만 들어간 채 실패하면 재실행이 건너뛴다 → 이 경우는 Time Travel 로 적용 직전으로 되돌린 뒤 재실행(8.2-11 안내). 첫 시드 전에 한 번 `--dry-run` 을 권한다.
- 결과적으로 시드 실행 중 무료 쓰기 한도(10만 행/일) 소모는 수천 행 이하.

### 8.4 기존 규칙의 SQL 표현
규칙 자체는 `seed()` 코드에 이미 SQL 로 있다(기본 = 이메일 없을 때만 INSERT, `-f` = `CASE WHEN role IN ('MEMBER','GUEST')` 로 ADMIN 이상 보호, `status = CASE status WHEN 'PENDING' THEN 'APPROVED' ELSE status END` 로 DISABLED·REJECTED·DELETED 보호, 레거시는 `COUNT(*) FROM restaurant = 0` 일 때만). 방식 B 는 이 함수를 바꾸지 않고 실행 장소만 옮기므로 `test/seed.test.js` 9개가 규칙을 계속 지킨다. 새로 테스트할 것은 기록·직렬화(따옴표·NULL·줄바꿈)와 인자 파싱(`--remote`·`--dry-run`) 정도다.

---

## 9. 배포 워크플로 초안 (단계 목록)

### 9.1 `ci.yml`
트리거: `pull_request`, `workflow_call`. 권한 `contents: read`.
1. checkout, `actions/setup-node`(`.nvmrc` = 24, npm 캐시), `npm ci`
2. `npm test`(node:test 113개 안팎, 10장)
3. `npm run build`(조립 실패를 여기서 잡음)
4. 스모크 `npm run smoke`: `.dev.vars.example` 을 `.dev.vars` 로 복사(Fake 켬, 임의 `APP_SECRET`) → `wrangler d1 migrations apply lululala-lunchmate --local` → `wrangler pages dev dist` 백그라운드 → `GET /healthz` 200, fake 로그인 302 + `llm_session`, `POST /api/rpc/apiGetCurrentUser` 성공, `GET /assets/favicon.svg` 200 → 종료. 실제 workerd·D1(SQLite)에서 `node:crypto`·batch·라우팅을 확인하는 유일한 자동 검사다. Cloudflare 계정이 필요 없다(로컬 시뮬레이션).

### 9.2 `deploy.yml`
트리거: `push` to `main`, `workflow_dispatch`. `concurrency: deploy-main`, `cancel-in-progress: false`.
- job `ci`: `uses: ./.github/workflows/ci.yml` — 실패하면 아래는 실행 안 됨.
- job `deploy`: `needs: ci`, `environment: prod`, 권한 `contents: read`, `deployments: write`. wrangler 는 저장소에 고정된 `npx wrangler` 를 쓰고 `CLOUDFLARE_API_TOKEN`·`CLOUDFLARE_ACCOUNT_ID` 는 job env 로.
  1. checkout, setup-node, `npm ci`, `npm run build`
  2. Pages 프로젝트 확인: `wrangler pages project create ${{ vars.CF_PAGES_PROJECT }} --production-branch=main || true`(참고 저장소와 같음)
  3. D1 확인: `wrangler d1 info lululala-lunchmate --json` → 없으면 `wrangler d1 create lululala-lunchmate` → 6.5 A 규칙(자리표시자면 치환+경고, 다르면 실패)
  4. 마이그레이션: `wrangler d1 migrations apply lululala-lunchmate --remote`(CI 에서는 확인 질문 없이 진행, 실패 시 그 마이그레이션만 롤백되고 배포 중단)
  5. 시크릿: secrets/vars 를 env 로 받아 `jq -n` 으로 `{APP_ORIGIN, APP_SECRET, SUPER_ADMIN_EMAILS, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET}` JSON 을 `$RUNNER_TEMP` 에 만들고 `wrangler pages secret bulk <파일> --project-name ${{ vars.CF_PAGES_PROJECT }}` → 파일 삭제. 값은 로그에 찍지 않는다(`set -x` 금지). 매 배포 덮어쓰기라 GitHub 쪽 값이 기준이 된다. 시크릿은 다음 배포부터 적용되므로 반드시 6단계 앞.
  6. 배포: `wrangler pages deploy dist --project-name ${{ vars.CF_PAGES_PROJECT }} --branch=main --commit-dirty=true`(functions/ 와 `wrangler.toml` 바인딩이 함께 올라감)
  7. 확인: `curl -fsS --retry 5 --retry-delay 5 ${{ vars.APP_ORIGIN }}/healthz` (설정 오류·D1 바인딩 누락을 여기서 잡음)
- 실패 시: 4 이후 6 이 실패하면 새 스키마 + 옛 코드 상태(6.1 호환 규칙으로 안전). 코드 롤백은 Cloudflare 대시보드 Deployments 에서 이전 배포로 되돌리기, 데이터는 Time Travel.
- Telegram 알림 단계는 넣지 않는다.

### 9.3 설정 값 표

| 현재 `.env.example` 키 | 전환 후 | 비고 |
|---|---|---|
| `NODE_ENV` | `wrangler.toml` `[vars]` `production` / 로컬 `.dev.vars` `development` | |
| `PORT` | 삭제 | 로컬은 wrangler 기본 8788 |
| `TZ` | 삭제 | 코드가 KST 를 직접 계산(`todayKst`) |
| `DB_PATH` | 삭제 | D1 바인딩 `DB` |
| `APP_ORIGIN` | GitHub 변수(prod, 있음) → Cloudflare 시크릿 묶음 / 로컬 `.dev.vars` `http://localhost:8788` | |
| `APP_SECRET` | GitHub 시크릿(있음) → Cloudflare 시크릿 / 로컬 `.dev.vars` | 이제 로컬도 필수 |
| `SUPER_ADMIN_EMAILS` | GitHub 시크릿(있음) → Cloudflare 시크릿 / 로컬 `.dev.vars` | |
| `GOOGLE_CLIENT_ID`·`GOOGLE_CLIENT_SECRET` | GitHub 시크릿(있음) → Cloudflare 시크릿 / 로컬 `.dev.vars`(비우면 Google 버튼 숨김) | |
| `OAUTH_FAKE_ENABLED` | 로컬 `.dev.vars` 만 | 운영에는 없음 |
| `BACKUP_DIR`·`BACKUP_KEEP` | 삭제 | Time Travel |
| `DEPARTMENT_ORDER`·`DEV_ORGS` | 시드 실행 시 셸 환경변수 | 앱은 안 읽음 |
| (신규) `CLOUDFLARE_API_TOKEN`·`CLOUDFLARE_ACCOUNT_ID` | GitHub 시크릿(있음), CI 전용 | 로컬은 `wrangler login` |
| (신규) `CF_PAGES_PROJECT` | GitHub 변수(있음) | |
| (선택) `CF_D1_DATABASE` | GitHub 변수 — 사용자 추가 필요(선택) | 권장안은 `wrangler.toml` 고정이라 불필요 |

`.dev.vars.example` 초안(`.env.example` 대체, 커밋 대상):
```
# 로컬 전용(npx wrangler pages dev). 복사: cp .dev.vars.example .dev.vars — .dev.vars 는 커밋하지 않는다.
# 운영 값은 GitHub environment prod 의 시크릿·변수가 배포 때 Cloudflare 로 넘어간다(docs/architecture/design-v3-cloudflare.md 9장).
# Cloudflare 토큰·계정 ID 는 여기 두지 않는다(로컬은 npx wrangler login).
NODE_ENV=development
APP_ORIGIN=http://localhost:8788
# 32자 이상 랜덤 (openssl rand -base64 48). 로컬도 필수
APP_SECRET=
# 쉼표 구분. 로그인 때 role SUPER_ADMIN 부여(강등하지 않음), 앱에서 변경 불가
SUPER_ADMIN_EMAILS=
# 비우면 Google 로그인 버튼이 숨겨진다. 로컬에서 Google 로그인을 쓰려면 콘솔에 http://localhost:8788/auth/callback/google 등록
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
# 로컬 전용. APP_ORIGIN 이 localhost·127.0.0.1 이 아니거나 NODE_ENV=production 이면 모든 요청 거부
OAUTH_FAKE_ENABLED=true

# 시드 전용 값(DEPARTMENT_ORDER, DEV_ORGS)은 이 파일이 아니라 시드 실행 때 셸에서 넘긴다:
#   DEPARTMENT_ORDER=임원,경영지원본부,사업개발본부 DEV_ORGS=솔루션개발본부 npm run seed
```

---

## 10. 테스트 전략과 현재 114개의 처리

현재 114개(Node 24, 2026-12-10 실행 전부 통과).

| 파일(개수) | 성격 | 처리 |
|---|---|---|
| `admin-sort`(6) `app-select`(6) `department-order`(3) `list-range`(3) `shim`(8) | 프론트 코드(web/)를 Node 에서 검사 | 변경 없음 |
| `env`(5) | `loadEnv` | 입력 객체만 바뀜, `PORT`·`BACKUP` 단언 삭제, `APP_SECRET` 필수 단언 추가 |
| `seed`(9) | `seed()` 직접 | 그대로(+ 기록·직렬화·인자 테스트 몇 개 추가) |
| `auth`(12) `admin-users`(17) `rpc`(14) `org`(5) `map-embed`(3) `error-page`(4) `e2e`(8) | HTTP 통합(`startApp`) | `helpers.js` 만 바꿔 `handle()` 직접 호출. 직접 `db.prepare` 로 상태를 확인하는 단언은 shim 의 동기 접근(`db.raw`)을 쓰거나 `await` 로 |
| `rate-limit`(3) | 메모리 limiter, `clientIp` XFF | limiter 2개 삭제, `clientIp` 는 `CF-Connecting-IP` 테스트 1개로 교체 |
| `e2e` 의 `assembleIndex`·`VIEW_PATHS` 검사 | | `scripts/build.js`·`src/app.js` 에서 import 하도록 경로만 변경 |
| (신규) | | `completeLogin` UPSERT 분기(신규·기존·DELETED·SUPER_ADMIN), batch 원자성(중간 문장 실패 시 앞 문장 취소 — shim), `withOrg` 2단계(검증 실패 시 부서가 생기지 않음), 4.4 정리 SQL, `await` 누락 정적 검사 |

결과 예상: 113개 안팎 + 신규 10개 안팎. `node --test` 와 `npm test` 명령은 그대로. 실제 런타임 검사는 9.1 스모크.

---

## 11. 작업 단계(마일스톤)

| 단계 | 내용 | 완료 기준 | 작업량 |
|---|---|---|---|
| M0 | 이 설계 검토·열린 질문 결정 | 사용자 승인 | — |
| M1 기반 | wrangler devDependency, `wrangler.toml`, `migrations/0001`, `scripts/build.js`, `functions/[[path]].js`, `src/app.js` 골격(`/healthz`·`/assets`·오류 화면), `test/d1.js`, `.dev.vars.example`, `.gitignore`. 미확인 항목(루트 catch-all, `_routes.json` 우선, 로컬 D1 ID, `CF-Connecting-IP`, `AbortSignal.timeout`, `?NNN` 바인딩)을 `pages dev` 로 확인 | `npm run dev` 로 로컬에서 `/healthz` 200, 로그인 화면 표시 | 중(1일) |
| M2 DB·서비스 전환 | 인증·서비스 전부 async, tx 12곳 → 6.4, 4.4 정리, rate limiter 삭제, 테스트 helpers 전환 | `npm test` 전부 통과, 로컬 `pages dev` 에서 Fake 로그인으로 모든 화면·관리자 기능 수동 확인 | 대(1.5~2일) |
| M3 시딩 | 방식 B 실행부, 로컬 대상 검증 | 로컬 D1 에 `seed`/`seed -f`/`--dry-run` 이 지금과 같은 요약 수치 | 중(0.5~1일) |
| M4 CI/CD·첫 배포 | `ci.yml`(+스모크), `deploy.yml`, PR → 머지 → 첫 배포, D1 ID 커밋, 운영 시드(`--dry-run` 후 실제) | `https://lululala-lunchmate.pages.dev` 에서 Google 로그인·주요 RPC 동작, `/healthz` 200, Pages 가 production 배포로 표시 | 중(1일) |
| M5 정리 | Docker·Caddy·`.env.example`·`src/schema.sql` 삭제, `design.md`·`policy.md`·`checklist.md`·`README.md`·`AGENTS.md`(`.env.example` 문구) 갱신, `package.json` 3.0.0 | 문서와 코드 일치, 버전 3.0.0 | 소(0.5일) |

합계 약 4~5일(작업 세션 기준). 가장 큰 덩어리는 M2.

---

## 12. 위험과 완화

| 위험 | 영향 | 완화 |
|---|---|---|
| `await` 누락으로 Promise 가 truthy 처리 | 권한 검사·존재 확인이 조용히 통과 | 4.3 정적 검사 테스트, 통합 테스트 70여 개, 리뷰 때 `db.` 호출부 전수 확인 |
| 요청당 CPU 10 ms(무료) 초과 | 해당 요청 오류 | 무거운 곳은 `apiGetHallOfFame`(전 리뷰·찜 집계)과 index HTML 응답. 현재 규모(행 수백)면 수 ms 로 예상. 배포 후 대시보드 지표로 확인, 넘으면 Workers Paid(월 5달러) 또는 집계 SQL 화 |
| D1 일일 한도 초과 | 한국 시간 09:00 초기화까지 모든 쿼리 실패 | 예상 사용량이 한도의 수 % (12.1). 대시보드에서 주 1회 확인 |
| shim 과 D1 동작 차이 | 테스트 통과·운영 실패 | CI 스모크(실제 workerd + SQLite), 첫 배포 후 수동 점검 |
| 메뉴 동시 수정(6.4 #11), `withOrg` 검증과 쓰기 사이 경쟁 | 드물게 메뉴 섞임 / "다시 시도" | 40명 규모 수용. 필요 시 낙관적 잠금 |
| 계정 두 개 혼동 | 다른 계정에 D1·Pages 생성, 시드 오적용 | CI 는 `CLOUDFLARE_ACCOUNT_ID` 로 고정. 시드는 대상·계정 표시 + 확인 입력 + 6.5 의 ID 불일치 실패 |
| 마이그레이션 성공·배포 실패 | 새 스키마 + 옛 코드 | 호환되는 마이그레이션만(6.1) |
| `--branch=main` 이 프로덕션이 아닐 가능성(문서 미확인) | 운영 주소에 반영 안 됨 | 첫 배포에서 대시보드 확인. 아니면 `--branch` 를 빼거나 프로덕션 브랜치 설정 확인 |
| `nodejs_compat`·`node:crypto` 세부 지원 | 로그인 실패 | 플래그 명시, 스모크가 로그인 경로를 지남. 안 되면 Web Crypto(7.1) |
| rate limit 없음 | 무료 요청 한도 소진 공격 | Cloudflare 기본 DDoS 방어. 도메인 연결 후 WAF 규칙 |
| 시드 부분 적용(`--file` 원자성 미확인) | 일부 데이터만 들어감 | 재실행 수렴, 레거시 부분 실패는 Time Travel 후 재실행, `--dry-run` 먼저 |
| Time Travel 7일뿐 | 늦게 발견한 데이터 손상은 복구 불가 | 시드 `-f` 전 자동 export, 큰 작업 전 수동 `wrangler d1 export --remote`(로컬 `data/backups/`) |
| 공개 저장소 | 시크릿·개인정보 노출 | 시크릿은 GitHub environment 에만, 워크플로에서 값 출력 금지, 시드 산출물은 gitignore 경로에만 |
| Pages 의 장기 방향(Cloudflare 가 Workers 정적 자산을 권함) | 기능 추가가 Workers 쪽에만 | 라우터가 `handle(request, env)` 하나라 Workers 로 옮길 때 진입 파일만 바뀜 |

### 12.1 무료 한도 대비 예상 사용량 (사용자 40여 명, 하루 수백 건)

| 항목 | 무료 한도 | 예상 | 근거 |
|---|---|---|---|
| Function 요청 | 10만/일 | 1천~3천/일(1~3%) | 사용자당 하루 HTML 2~3회 + RPC 20~30회 + 아바타 몇 회. `/assets/*` 는 미포함(무료) |
| D1 읽은 행 | 500만/일 | 10만~20만/일(2~4%) | 화면 한 번에 식당 목록·리뷰·메뉴·명예의 전당·사용자 목록 합계 수천 행(행 수: 식당 100, 메뉴 180, 리뷰 120 안팎). 인증 요청마다 세션 조인 1~2행 |
| D1 쓴 행 | 10만/일 | 수백~수천/일 | 리뷰·찜·세션 연장·정리(인덱스 갱신 포함) |
| 저장 | DB당 500 MB | 수 MB | |
| 서브요청 | 요청당 50 | 로그인 콜백 2 | |
| D1 쿼리 | 호출당 50 | RPC 당 10 이하 | 6.4 문장 수 고정 |

---

## 13. 사용자가 할 일

1. 개인 Cloudflare 계정으로 `npx wrangler login`(저장소에서 `npm ci` 후), `npx wrangler whoami` 로 계정 확인. 왕비집용 계정과 번갈아 쓸 때는 작업 전에 항상 `whoami` 확인.
2. `CLOUDFLARE_API_TOKEN` 의 권한이 Account › Cloudflare Pages › Edit 와 Account › D1 › Edit 를 포함하는지 확인(첫 배포에서 권한 오류가 나면 Account Settings › Read 추가).
3. 추가 GitHub 변수: 권장안이면 없음. D1 이름을 변수로 빼기로 하면 `CF_D1_DATABASE` 를 prod environment 에 추가.
4. Google Cloud 콘솔 OAuth 클라이언트: 승인된 리디렉션 URI `https://lululala-lunchmate.pages.dev/auth/callback/google`(로컬 Google 로그인을 쓰면 `http://localhost:8788/auth/callback/google`), 승인된 JavaScript 원본 `https://lululala-lunchmate.pages.dev`, OAuth 동의 화면의 홈페이지 `https://lululala-lunchmate.pages.dev/`·개인정보처리방침 `https://lululala-lunchmate.pages.dev/privacy`·승인된 도메인 갱신.
5. 첫 배포 후 워크플로 로그의 D1 ID 를 `wrangler.toml` 에 넣는 PR(6.5 A). Cloudflare 대시보드에서 배포가 production 으로 표시되는지 확인.
6. 첫 시딩: `DEPARTMENT_ORDER=… DEV_ORGS=… npm run seed -- --remote --dry-run` 으로 요약 확인 → `--dry-run` 빼고 실행.
7. (기존 서버가 운영 중이었다면) 옛 서버·DNS 레코드 정리 — Q1 결정에 따름.
8. 나중에 도메인을 사면: Pages 사용자 지정 도메인 추가(서브도메인 CNAME), `APP_ORIGIN` 변수 변경, Google 콘솔 URI 추가, 무료 WAF rate limit 규칙 1개.

---

## 14. 열린 질문 (사용자 결정 필요)

| # | 질문 | 권장 |
|---|---|---|
| Q1 | 현재 Docker 서버에 운영 데이터(시드 이후 앱에서 쓴 리뷰·찜·사용자 승인 등)가 있는가? 있으면 시드가 아니라 그 SQLite 를 D1 으로 옮기는 1회 이관이 필요하다(`sqlite3 .dump` 정리 → `wrangler d1 execute --remote --file`) | 없으면 시드로 시작 |
| Q2 | D1 ID 를 `wrangler.toml` 에 커밋(A) vs 워크플로 치환(B) | A |
| Q3 | 예약 작업: 요청 시점 지연 처리 vs GitHub Actions schedule vs 별도 Worker cron | 요청 시점 |
| Q4 | `pages.dev` 동안 rate limit 없이 운영해도 되는가 | 예(도메인 연결 후 WAF) |
| Q5 | CI 에 `wrangler pages dev` 스모크를 넣을지(PR CI 시간 1분 안팎 증가) | 넣음 |
| Q6 | 백업: Time Travel 7일 + 필요 시 수동 export 로 충분한가, 정기 export 가 필요한가(공개 저장소라 Actions 산출물로 보관하면 안 됨) | 충분 |
| Q7 | Pages 대신 Cloudflare 가 권하는 Workers + 정적 자산으로 갈지(cron·rate limit 바인딩 사용 가능) | 확정 조건대로 Pages. 진입 파일만 바꾸면 옮길 수 있게 설계 |
| Q8 | `SUPER_ADMIN_EMAILS` 를 기동 시가 아니라 로그인 때만 적용해도 되는가(4.4) | 예 |
| Q9 | `.env.example` 을 `.dev.vars.example` 로 바꾸고 `AGENTS.md` 의 `.env.example` 관련 문구를 같이 고칠지 | 예 |
| Q10 | `/healthz` 를 공개로 둘지(배포 확인용, DB `SELECT 1` 만) | 공개 유지 |

---

## 15. 구현 결과: 설계와 달라진 점

| 항목 | 설계 | 구현 | 이유 |
|---|---|---|---|
| 요청 시점 정리 위치 | `completeLogin` batch 에 정리 문장 포함 | 로그인 성공(`createSession`)·슬라이딩 연장 때 본 batch 뒤 별도 batch, 실패는 로그만 | 로그인 batch 에 넣으면 종료일 지난 게스트의 로그인 사유가 `expired` 대신 `disabled` 로 바뀜. 정리 실패가 로그인을 막지 않게 |
| 새 부서 `sort_order` | `INSERT … SELECT MAX(sort_order)+1 FROM departments WHERE NOT EXISTS …` | `INSERT … SELECT ?, (SELECT COALESCE(MAX(sort_order),0)+1 FROM departments) WHERE NOT EXISTS …` | 집계 SELECT 는 WHERE 가 거짓이어도 한 행을 내서 중복 INSERT 가 생김 |
| 부서 순서 변경 | `CASE` 문 | `json_each` 로 한 UPDATE | 바인딩 수가 부서 수에 비례하지 않음 |
| `withOrg` 경쟁 실패 | "다시 시도" 문구 | 공통 시스템 오류 문구 | batch 실패 원인을 구분하지 않음(40명 규모 수용) |
| 메뉴 수정 | 문장 수 고정 | 새 메뉴는 `json_each` 한 문장, 기존 메뉴 재사용·폐기는 메뉴당 한 문장 | 한 식당 메뉴가 약 48개를 넘으면 D1 호출당 쿼리 한도(50)에 걸릴 수 있음(batch 문장이 한도에 세는지 미확인) → v3.1.0 에서 식당당 메뉴 상한 15로 해소(`MAX_MENUS_PER_RESTAURANT`, policy 3.2) |
| 시드 스냅샷 | 5개 표 | 9개 표(식당·메뉴·리뷰·찜·튜토리얼 포함) | 요약 건수와 "식당 표가 비었을 때만" 판단을 정확히 |
| 스모크 설정 | `.dev.vars.example` 복사 | `wrangler pages dev --binding` 플래그 | 사용자 `.dev.vars` 와 무관하게, 임시 상태 폴더 사용 |
| HTML 주입 | `src/app.js` 가 생성 파일 import | `createHandler({ pages, adapters })`, `functions/` 가 `src/generated/pages.js` 를 넘김 | 테스트가 빌드 없이 `web/` 에서 조립한 pages 를 넘길 수 있게 |
| `APP_SECRET` | 개발 환경은 랜덤 대체 | 로컬에서도 필수 | isolate 마다 값이 달라지면 OAuth state 가 깨짐 |
| 배포의 D1 확인 | `d1 info` | `d1 list --json` + `jq` 로 이름 → uuid | `info` 가 toml 자리표시자 ID 로 풀릴 수 있음 |
| 배포 명령 | `pages deploy` | `pages deploy dist --branch=main --commit-dirty=true` | 디렉터리 명시, 이번 실행에서 toml ID 를 바꾼 경우 dirty 경고 방지 |
| 테스트 수 | 114 유지 | 119 | 삭제 4(rate limiter 2, 429 화면 1, 백업 1), 추가 9(보안 헤더 1, await 검사 2, D1 batch·UPSERT·정리·거부 불변 4, 시드 직렬화·재생 2). 클라이언트 IP 테스트는 `CF-Connecting-IP` 로 교체 |

