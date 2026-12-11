# 룰루랄라 뉴슐랭 가이드 Self-Host — 개발 체크리스트

**프로젝트명:** `lululala-lunch-mate-self-host`  
**문서 유형:** 개발 진행 체크리스트  
**버전:** Draft 0.49  
**최근작성일:** 2026.12.12 00:10:28  
**관련 문서:** [design.md](../architecture/design.md) · [policy.md](../policies/policy.md)

> 개발 중에 수시로 갱신한다. 항목을 끝내면 체크하고, 설계와 달라지면 design·policy 문서와 `.env.example` 을 같은 커밋에서 고친다. 담당이 적혀 있지 않은 항목은 개발 에이전트가 맡는다.

---

## v3. Cloudflare 전환 진행 ([design-v3-cloudflare.md](../architecture/design-v3-cloudflare.md) 11장)

- [x] M1 기반: `wrangler` devDependency(4.172.1 고정), `wrangler.toml`(D1 ID 자리표시자), `migrations/0001_init.sql`, `scripts/build.js`(web → `src/generated/pages.js`·`dist/`), `scripts/sqlite.js`, `test/d1.js`(D1 모양 shim), `.dev.vars.example`, `.gitignore`. 미확인 9개 로컬 확인 → design-v3 2.1
- [x] M2 DB·서비스 전환: `src/app.js`(`createHandler`)·`functions/[[path]].js`, 인증·서비스 async(D1 API), tx 12곳 → `batch()`(로그인 UPSERT, 부서·팀 검증 조회 → 쓰기 batch, 메뉴 문장 목록), 게스트 만료·세션 정리를 로그인·세션 연장 때, Caddy 보안 헤더를 공통 응답 헤더로, `CF-Connecting-IP`, rate limiter·백업·`server.js` 삭제, 테스트 helpers 를 `handle()` 직접 호출로, await 정적 검사·거부 시 DB 불변 테스트 (`npm test` 117개)
- [x] M3 시딩 방식 B: `npm run seed -- [--remote] [-f] [--dry-run]`, D1 스냅샷(9개 표) → 메모리 SQLite 에서 `seed()` → 쓰기 문장 SQL 파일 → `wrangler d1 execute --file`. 운영은 계정 표시·확인 입력(`-f` 는 DB 이름)·경쟁 확인·`-f` 전 export. 로컬 D1 에 실제 `seed/` 로 dry-run·기본·재실행(건너뜀 42, 문장 7)·`-f` dry-run·`-f`(덮어씀 42, 백업 생성) 확인, 결과 건수 users 42·departments 5·teams 8·excluded 7·restaurant 100·menu 181·review 116·likes 30·tutorial 11·admins 5 (`test/seed.test.js`: 직렬화·재생 동일성)
- [x] M4 CI/CD: `ci.yml`(PR·재사용: `npm test`·`npm run build`·`npm run smoke`), `deploy.yml`(`main` push: CI → Pages 프로젝트 확인 → D1 확인·ID 대조(자리표시자면 이번 실행만 치환 + 경고) → 마이그레이션 → 시크릿 bulk → `pages deploy dist --branch=main` → `/healthz`), `scripts/smoke.sh`(임시 상태 폴더, 로컬 통과). YAML 파싱·각 run 단계 `bash -n` 통과(actionlint 는 이 환경에서 받지 못해 미실행)
- [x] M4 첫 배포·시딩(2026-12-10): PR #4 머지 → Deploy 성공(Pages 프로젝트·D1 생성, `0001_init.sql` 적용, 시크릿 5개, `/healthz` 200 — 첫 시도 522 후 재시도 ok). `--branch=main` 은 **Production** 으로 잡힘. PR #5 로 D1 ID 커밋 → 재배포 성공(ID 대조 통과, 남은 마이그레이션 없음). 운영 확인: `/login` 200(로고·Google 버튼, Fake 버튼 없음), 없는 주소 404 화면, RPC 세션 없음 401 JSON, 보안 헤더, `/auth/fake`·`/auth/callback/fake` 404(Fake 꺼짐). 첫 시드는 배포 직후 먼저 로그인한 1명의 튜토리얼 행과 CSV 가 UNIQUE 충돌해 dry-run 이 실패 → 튜토리얼 INSERT 를 `ON CONFLICT DO NOTHING` 으로(기존 행 유지, `test/seed.test.js`). 다시 dry-run: 사용자 신규 41 / 건너뜀 1(먼저 로그인한 SUPER_ADMIN) / 덮어씀 0, 문장 504 → `--remote` 적용, 실패 없음. 운영 건수 users 42(SUPER_ADMIN 1·ADMIN 4·GUEST 3, 전원 APPROVED)·departments 5·teams 8·excluded 7·restaurant 100·menu 181·review 116·likes 30·tutorial 11(CSV 11행 중 1행은 기존 행과 겹쳐 기존 유지)·세션 1 유지, 게스트 종료일 3명 모두 지정, 개발 조직은 솔루션개발본부만. 남은 것: 다른 사용자의 실제 Google 로그인, 대시보드 CPU·번들 지표
- [x] M5 정리: Dockerfile·docker-compose.yml·Caddyfile·.dockerignore·`.env.example` 삭제, README 재작성(로컬 개발·시딩·배포·도메인·백업), design.md 를 v3 기준으로 정리(런타임·배포 정본은 design-v3), policy(백업 → Time Travel, rate limit, 시크릿), privacy.html(보관 위치 Cloudflare, 백업·세션 정리 문구), AGENTS.md `.env` 문구, 앱 버전 3.0.0. `wrangler pages dev` + 시드된 로컬 D1 에서 Playwright 스모크(목록·식당 모달·리뷰·찜·룰렛·누구랑 먹지·명예의 전당·마이페이지·관리자 승인·역할 변경·부서 추가·기본 제외 인원) 통과, 콘솔 오류 0
- [ ] v3.1.0 운영 배포: PR 머지 → Deploy(마이그레이션 `0002_team_sort_order.sql` 적용) → `/healthz` 200, `/login` Google 버튼만, `/auth/fake` 404, 세션 없는 RPC 401, 운영 D1 `teams.sort_order` 부서별 1부터 채워짐(읽기 조회)

## 0. 문서

- [x] 레거시 기능·RPC(26개 정의, 25개 호출)·GWS 의존 지점 조사
- [x] seed CSV 형식 조사(날짜, 원화 가격, TRUE/FALSE, 집계 캐시, 고아 like 1건, 리뷰 개행)
- [x] `docs/architecture/design.md`
- [x] `docs/policies/policy.md`
- [x] `docs/checklists/checklist.md`
- [x] README 축약(회사·부서명 제외), 변경 이력 `docs/CHANGELOG.md`·운영 절차 `docs/operations/operations.md` 로 분리
- [ ] 사용자 미결 사항 확인(아래 "미결" 절)

## 1. 스캐폴드·DB·시드

- [x] `package.json` (`"type":"module"`, `engines.node >=24`, scripts: `start`, `seed`, `test`), `.nvmrc` = 24
- [x] `.env.example` (design 9.1 키 전부, 문서 단계에서 작성)
- [x] `src/env.js`: env 로드·검증, 프로덕션 기동 거부 규칙(design 4.4)
- [x] `src/schema.sql` + `src/db.js` (PRAGMA, `tx(fn)` 헬퍼)
- [x] `scripts/seed.js`: CSV 파서(따옴표·개행), 날짜·가격·불리언 변환, 부서·팀 변환(`departments`·`teams` 생성, 초기 순서 `DEPARTMENT_ORDER`, 개발 조직 초기값 `DEV_ORGS`: 기본은 새로 만든 부서·팀만, `-f` 는 다시 맞춤, 없는 이름 경고)
- [x] 시드 재실행: 기본은 없는 것만 추가(기존 사용자 건너뜀), `-f` 는 CSV 로 덮어씀(ADMIN·비활성 상태 유지), 레거시 데이터는 빈 DB에서만, 고아 행 건너뜀, 알 수 없는 인자 실패, 신규/건너뜀/덮어씀 요약 (`test/seed.test.js`)
- [x] 시드 결과 건수 확인: users 42(ADMIN 5, 게스트 3명 종료일 지정), departments 5, teams 8(부서·팀 분리 때 합친 부서 문자열과 당시 41명 모두 일치), restaurant 100, menu 181, review 116, likes 30, tutorial 11, excluded 7
- [x] 시드 guest `expires_on`(선택, 실제 날짜만, 잘못된 값은 줄 번호와 함께 시드 실패, 빈 값은 NULL, 재실행 시 기본은 유지·`-f` 는 덮어씀) (`test/seed.test.js`)

## 2. 인증

- [x] `src/auth/cookies.js`, `src/auth/oauth-state.js` (wangbijib 파일 그대로 JS로 이식)
- [x] `src/auth/oauth.js`: `HttpOAuthAdapter`(Google), 활성 제공자 판정 (가짜 제공자는 v3.1.0 에서 제거)
- [x] `src/auth/session.js`: 세션 생성(해시 저장)·조회(슬라이딩 7일/절대 30일, APPROVED 확인)·폐기, `hasRole`(GUEST < MEMBER < ADMIN < SUPER_ADMIN)·`isSuperAdmin`, 게스트 종료일 판정(`todayKst`·`isExpiredGuest`, 세션 조회·로그인에서 만료 취급)
- [x] `src/auth/routes.js`: `/login`, `/auth/:provider`, `/auth/callback/:provider`(state 쿠키 대조, 이메일 검증, PENDING 생성, 슈퍼관리자 부트스트랩), `/auth/logout`, `/pending`
- [x] 기동 시 `SUPER_ADMIN_EMAILS` 적용(부여만. 목록에 없는 SUPER_ADMIN 은 유지)
- [x] 로그인 시 Google `picture` 를 `photo_url` 에 저장(https `*.googleusercontent.com` 만), DELETED 사용자는 같은 행을 PENDING·MEMBER 로 되돌림, 사전 등록 임시 이름은 첫 로그인 때 Google 이름으로 교체
- [x] 일일 타이머(백업과 같은 자리): 종료일 지난 게스트 DISABLED·세션 폐기, 만료·폐기 세션 행 삭제(각자 try)
- [x] Origin 검사(`POST` 전부), 401 시 HTML은 `/login` 리다이렉트, RPC는 401 JSON
- [x] `/healthz`

## 3. RPC (`src/services/*`)

- [x] 디스패처: `POST /api/rpc/:name`, `{args}`, 100KB 제한, ADMIN 표시 함수 role 검사, 예외 → `{success:false}`, 호출 로그
- [x] user: `apiGetCurrentUser`(+`role`·`name`·`department`(합친 문자열)·`dept`·`team`, `profileUrl` 은 사진 또는 기본 아바타), `apiGetAllUsers`(`isGuest` = role GUEST, `thumbnailPhotoUrl`, `deptOrder`, `isDev` = 부서 또는 팀 `is_dev`), `apiGetUserPhotoDataUri`(기본 아바타 data URI), `apiGetImageDataUri`(스텁), `apiUpdateMyProfile`(본인 이름)
- [x] admin: `apiGetExcludedEmails`, `apiSaveExcludedEmails` (레거시 `apiGetAdminEmails`·`apiSaveAdminEmails`·`apiGetGuests`·`apiAddGuest`·`apiDeleteGuest` 는 사용자 관리 통합으로 삭제)
- [x] admin(신규): `apiAdminListUsers`(`manageable`·`editable`), `apiAdminSetUserStatus`(승인 시 역할·종료일), `apiAdminSetUserRole`, `apiAdminUpdateUser`, `apiAdminDeleteUser`(소프트 삭제), `apiAdminPreapproveUser`(사전 계정 등록) — 등급·본인·env 보호 규칙(policy 2.1)
- [x] restaurant: `apiGetRestaurants`(집계 계산), `apiAddRestaurant`, `apiUpdateRestaurant`, `apiDeleteRestaurant`
- [x] menu: `apiGetAllMenus`, 덮어쓰기 전략·평균가(restaurant 트랜잭션 안에서)
- [x] review: `apiGetAllReviews`(타인 리뷰 `user_email` 은 빈 문자열), `apiAddReview`, `apiUpdateReview`, `apiDeleteReview`
- [x] like: `apiGetUserLikes`, `apiToggleLike`
- [x] tutorial: `apiGetMyTutorials`, `apiDismissTutorial`
- [x] org(신규): `apiAdminListOrg`(`is_dev` 포함), `apiAdminSaveDepartment`·`apiAdminSaveTeam`(`is_dev` 불리언만, 생략 시 유지), `apiAdminMoveDepartment`, `apiAdminDeleteDepartment`, `apiAdminDeleteTeam`(ADMIN 이상, 소속 인원 있으면 삭제 거부), 사용자 수정·사전 등록의 부서·팀 id/이름(없으면 같은 트랜잭션에서 생성), `test/org.test.js`
- [x] hallOfFame: `apiGetHallOfFame`(서버가 이름·부서·사진·`isGuest`·`inactive` 를 상태 무관하게 붙임)
- [x] `GET /avatar/<id>.svg` 기본 아바타(세션 필요, 키 정규식, 고정 SVG + 해시 색)

## 4. 프론트 이식 (`web/`)

- [x] 레거시 `src/*.html` 13개 복사, 서버 시작 시 include·`BASE_WEBAPP_URL`·`APP_VERSION`(package.json) 조립 (`server.js` `assembleIndex`, `test/e2e.test.js`)
- [x] `gas-shim.html` 추가, `index.html` 에 include 한 줄 (`test/shim.test.js`)
- [x] `login.html`: 활성 제공자만 노출. Google 은 "간편 로그인" 제목 + G 로고·`Google` 버튼(`aria-label` "Google 계정으로 로그인", 예전 "멤버 로그인" 안내 삭제). 제공자별 차단 없음 (`test/auth.test.js`, 1440·390 스크린샷)
- [x] `pending.html`: `pending`·`rejected`·`disabled`·`no_email`·`expired` 문구 + 다른 계정으로 로그인
- [x] `privacy.html`: 개인정보 처리방침(`GET /privacy`, 인증 없음, 보안 헤더·rate limit 적용), `login.html` 하단 링크 (`test/e2e.test.js`)
- [x] LayoutHeader: 탭·버전·프로필·티어 표시, 로고 링크 `/`, 로그아웃 버튼 추가 (Playwright 1440·1280·390, 390 폭 탭 줄이 7px 넘침은 레거시 동일)
- [x] ViewList(+Tooltip): 검색·필터·정렬·찜, 데스크톱 표/모바일 카드 (Playwright 1440·1280·390)
- [x] ViewList 추가: 검색 및 필터 기본 접힘·바 전체 클릭/Enter/Space 토글·접힌 상태 "N개 적용 중", 표 "No." 열·카드 번호(정렬·필터 기준 전체 순번), `1–30 / 88개` 범위(데스크톱 왼쪽·모바일 페이지 아래) — 번호 열로 인한 표 폭·모바일 카드 줄바꿈 확인(순번·범위 계산은 `test/list-range.test.js`), 브라우저 확인 대기 — 미확인: 확인 도중 추가된 기능이라 못 누름 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 필터 바 클릭 토글·칩·토글·슬라이더·검색·페이지·쪽 크기, 데스크톱 정렬 머리 6개(`AppSortHeader`, 내림·오름) 와 모바일 정렬 드롭다운 6개·순서 버튼 모두 누름, 번호·범위 표시 정상. v3.2.0: 검색어·필터 변경 시 1쪽으로(3쪽에서 검색 시 빈 목록 버그 수정), 오늘 뭐먹지? 후보 X 클릭 범위 확대·연달아 빼도 상세 모달 안 뜸, 빠른 추가 [배달만]·[밖밥파] → [#배달]·[#밖밥] 태그 기준, 후보 검색창에서 태그 검색·[#태그 N곳 전체 추가](`wheelTagMatches`, `test/wheel.test.js`), 중복 식당은 한 번만, 도는 중 후보 변경 막음(다 비우면 [돌리기!] 사라지던 버그)
- [x] v3.3.0 로그인 없이 둘러보기(공개 서비스 전환, policy 1.1·2, design 4.2): `llm_viewer` 쿠키·`VIEWER`, RPC 허용 목록(나머지 200 + success:false)·`created_by` 숨김·`/`·`/wheel` 만·아바타 401·로그인/로그아웃 시 쿠키 삭제(`test/rpc.test.js`), 헤더 읽기 전용 배지·탭 흐리게·프로필 팝업 안내·읽기 전용 상세 모달, 로그인 화면 소개 문구, 개인정보 처리방침 쿠키 항목. 상세 모달 리뷰 수가 늘 0 이던 버그(`reviewCount` → `review_count`) 수정. 로컬 브라우저 확인(1280·390)
- [x] v3.3.1 링크 미리보기: 로그인 페이지 title·description·Open Graph·`og.png`(1200×630), `{{origin}}` → `APP_ORIGIN`(`test/e2e.test.js`)
- [ ] (나중에) 명예의 전당에 "가장 조회가 많은 식당" — 방문 통계의 식당 상세 조회(`/restaurants/<id>`)를 가져와 랭킹으로. 공개 화면이라 Cloudflare 조회를 요청마다 하지 않게 캐시 필요
- [x] v3.12.0 부서 없는 사용자: 명단 제외·`isRosterHidden`(누구랑 먹지? 직접 입력만, 명예의 전당 가림), 로컬에서 부서 없는 멤버로 두 화면 확인. `test/rpc.test.js`
- [x] v3.11.0 봇 확인(Turnstile): 로그인 폼 POST·`verifyTurnstile`·서명 둘러보기 쿠키, 배포 시크릿 `TURNSTILE_SECRET_KEY` 동기화, `test/auth.test.js`·`test/rpc.test.js`·스모크 POST
- [ ] v3.11.0 운영: Turnstile 사이트 키 `wrangler.toml` 반영·GitHub 시크릿 `TURNSTILE_SECRET_KEY` 등록 후 카톡 인앱·PC·모바일에서 로그인·둘러보기 확인
- [x] v3.12.1 방문 통계 상단 방문 = 서버 집계(`app_opens`·`app_open_hours`, 마이그레이션 `0005`), `test/traffic.test.js`
- [x] v3.13.0 식당 리스트 지도 보기(카카오맵): `restaurant.lat·lng`(마이그레이션 `0006`)·`embedPosition`·`apiUpdateRestaurantPosition`, `test/map-embed.test.js`·`test/rpc.test.js`(둘러보기 거부)
- [x] v3.13.1 핀 위치 자동(`autoLocate`: 등록·좌표 없는 임베드 등록·지도 첫 열기), 위치 편집·자동 찾기 버튼 삭제
- [ ] v3.13.1 운영: 배포 후 지도 보기를 한 번 열어 예전 식당 핀 채우기, 다른 지점이 잡힌 체인점·못 찾은 식당은 임베드 주소 등록으로 바로잡기
- [x] v3.10.0 유입 출처: `classifySource`·`countAppSource`·`app_sources`(0004), 방문 통계 탭 "유입 출처", 메뉴별 조회에 주소 표기. `test/traffic.test.js`(판별 표·하루 1번·봇 제외·통계 라벨·메뉴 주소)
- [x] v3.9.0 로그인 vs 둘러보기: `test/traffic.test.js`(같은 날 쿠키 있으면 안 셈·어제 쿠키·쿠키 없는 브라우저·로그인 화면·RPC 는 안 셈), 로컬 D1 마이그레이션 0003, 새로고침 3번 안 셈·둘러보기 1회 확인, 도넛·누적 막대 화면
- [ ] v3.8.0 방문 통계(ADMIN 이상): `test/traffic.test.js`(요약·권한 MEMBER 거부·ADMIN 허용·미설정·Cloudflare 오류), 로컬에서 실제 Cloudflare 응답(로컬 토큰), 그래프·도넛·국기 목록·회전 지구본, d3 CDN 차단 시 지구본 빠지고 목록만 확인. 운영(-prod 토큰) 응답 확인 남음
- [x] v3.7.1 Cloudflare Web Analytics 비컨(index·login), 개인정보 처리방침 5항 방문 통계 — 운영 배포 후 대시보드에 조회가 쌓이는지 확인 필요
- [x] v3.7.0 메뉴·상세 주소: `/` → 302 `/restaurants`, 상세 `/restaurants/<id>`(로그인·둘러보기 200, `/restaurants/a/b` 404, 로그인·둘러보기 시작 후 `/restaurants` — `test/e2e`·`auth`·`rpc`), 브라우저에서 목록 → 상세(주소 바뀜) → 뒤로(닫힘) → 앞으로(다시 열림) → X(목록 주소), 상세 주소로 바로 열기 → X(`/restaurants`), 오늘 뭐먹지? 에서 열고 닫기(`/wheel` 로 복귀)
- [x] v3.6.2 둘러보기 안내 문구 정리: 로그인 화면의 볼 수 있는 메뉴 안내 삭제, 프로필 팝업은 "리뷰·찜·식당 추가·수정은 로그인하면 할 수 있어요." 만, 로그인 화면 소개를 굵은 두 줄 / 안내 두 줄 두 문단으로 띄움(390 폭 확인), 미리보기 설명(description·og:description)은 "…찐맛집 리스트 🍚" 까지만
- [x] v3.6.1 누구랑 먹지? 결과 이미지: 390 폭에서 복사 → 2048×944(3열, 로고 헤더) 확인, 화면은 그대로·임시 상자 제거. "조 개수 기준" 버튼
- [x] v3.6.0 둘러보기 누구랑 먹지?: `/lunch-mate` 200(`test/rpc.test.js`, 명단 RPC 는 계속 거부), 브라우저에서 이름 5명 입력 → 조 편성 결과 확인, 섞기 옵션·명단 없음. 현재 참여 인원에 직접 추가 인원 포함
- [x] v3.5.0 명예의 전당 식당 줄(맛집 랭킹·논란·핫플) 클릭 → 읽기 전용 상세 모달, 브라우저에서 확인(추억의 맛집은 비활성 식당이라 제외)
- [x] v3.4.0 둘러보기 명예의 전당 공개: 랜덤 별명·동물 이모지로 가림(`maskHallOfFameUsers`, `test/rpc.test.js`: 이메일·실명·사진 없음, 순위 같음, 별명 서로 다름), 탭 열림·안내 배지. 미리보기 이미지에서 원판 무늬 제거
- [x] ModalRestaurant: 보기·추가·수정·삭제, 메뉴 편집, 중복 상호 경고, 리뷰 작성·수정·삭제 버튼 권한, 지도 임베드, "구글 시트" 문구 교체, `formatReviewComment` HTML 이스케이프 (Playwright 1440·1280·390, 따옴표로 감싼 URL 링크 수정)
- [x] 위치 정보 수정 모달(MEMBER, 스크래치 서버 1440·390, 지도 요청은 가짜 응답으로 대체): 보기 화면 [위치 정보 수정하기] 보임·"관리자에게 문의" 0건, 빈 입력 [저장] 비활성, maps.app.goo.gl 링크 → 오류 문구, `&amp;` 섞인 iframe HTML → 미리보기 src 복원, 위 모달 z 70 > 식당 모달 50, Esc·바깥 클릭은 위 모달만 닫음, 저장 → 새로고침 없이 지도 src 교체, 다시 열면 값 채움·[위치 정보 삭제] → 검색 임베드로 복귀, "Google 지도 열기" 새 탭·noopener noreferrer, 390 가로 넘침 없음·모달 안 세로 스크롤. 실제 Google 지도 화면의 공유 → 지도 퍼가기 절차는 사람이 확인해야 함(미확인)
- [x] ViewWheel: 후보 추가(필터 결과·카테고리·찜), 룰렛 애니메이션 (Playwright 1440·1280·390)
- [x] ViewLunchMate: 부서 그룹(DB `departments.sort_order` 순·직속 먼저·Not Assigned/Guest 맨 뒤, 정렬은 `test/department-order.test.js`)·3단 체크박스·제외자 기본 해제·게스트/임시 참가자·Dev Mix·결과 이미지 복사(사진 없음 → 이니셜) — 미확인: 부서 그룹·체크박스·제외자 기본 해제·임시 참가자·Dev Mix·조 편성·이미지 복사(PNG)는 3폭 확인, 현재 코드는 이니셜 대신 기본 아바타. 부서 순서는 스크래치 서버에서 확인(분리 전과 같은 그룹·순서, 관리자 설정의 순서 변경·이름 변경이 새로고침 없이 반영). 남은 것: 이 순서로 다시 3폭 전체 확인 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 부서 순서(임원 → 경영지원본부 … → Guest), `DEV` 배지 5곳, 전체·부서·개인 선택 토글, 임시 참가자 추가·삭제(결과에 포함), Dev 섞기 결과 조별 개발 인원 차이 1 이하, 이미지 복사(클립보드 `image/png`)
- [ ] ViewHallOfFame: 포디움·부문별·리뷰 성향·식당 통계, 게스트 포함·탈퇴자 "(탈퇴)" 표시 — 코드 이식 완료, 브라우저 확인 대기 — 미확인: 포디움·부문·성향·통계는 3폭 확인, "(탈퇴)" 표시는 탈퇴자 데이터가 없어 못 봄 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 포디움·부문·성향·통계 3폭 확인. "(탈퇴)" 는 탈퇴자 리뷰 데이터가 없어 여전히 못 봄
- [x] ViewMyPage: 내 정보(이름 표시·본인 이름 [수정])·나의 리뷰·찜 리스트. 관리자 설정 탭 제거 — 코드 완료, 브라우저 확인 대기 — 미확인: 탭·나의 리뷰·찜은 확인, 본인 이름 [수정]은 확인 스크립트 작성 뒤 추가된 기능이라 못 누름 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 세 탭·나의 리뷰 모달, 본인 이름 [수정]·[취소]·[저장] → 마이페이지·헤더 인사(`userId`) 반영. 찜이 0건인 계정이라 찜 모달은 못 엶
- [x] ViewAdmin(신규, 헤더 프로필 왼쪽 톱니바퀴 아이콘·`/admin`, 활성 표시·1440·1280·390 폭에서 헤더 한 줄 유지, 가로 탭 사용자 관리·부서·팀 관리·기본 제외 인원): 사용자 관리(전체 사용자 표 부서·팀 열, [사전 계정 등록], 승인 대기 [승인 폼]/[거절], 전체 목록 역할 드롭다운·[수정]·[비활성화]/[다시 승인]·[삭제], 종료일 표시(승인된 게스트는 종료일·"종료일 미지정" 버튼으로 [수정] 폼 열기), GUEST 종료일 date 입력, 전체 사용자 표 헤더 세로 스크롤 고정, 두 표 셀 가로·세로 가운데 정렬) + 기본 제외 인원. Optimistic + 롤백, 1440·1280·390 폭에서 버튼·배지 한 줄 — 코드 완료, 브라우저 확인 대기 — 미확인: 3폭에서 열어 레이아웃 검사만 함(가로 넘침·줄바꿈 없음, 390 헤더 탭 줄 7px 넘침은 레거시 동일). 버튼·폼은 확인 도중 새로 바뀐 UI라 못 누름. 이후 스크래치 서버에서 탭 전환·[수정] 폼 열기·부서·팀 저장은 확인, 승인·거절·비활성화·삭제·사전 등록 폼은 아직 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 세 탭·톱니바퀴 진입·탭 키보드(←)·주소 동기화, 사전 계정 등록(게스트·종료일·새 팀), 승인·거절·재승인·비활성화·삭제 흐름
- [x] 관리 열 케밥 메뉴 `AppMenu`: 행별 가능한 항목만(수정/비활성화·다시 승인·승인/삭제, 삭제는 구분선 아래 빨강), 할 수 없는 행은 케밥 없음, 표 안에서 잘리지 않음·오른쪽 끝에서 화면 밖으로 안 나감, 키보드(↑↓·Enter/Space·Esc 후 케밥 포커스), 390 폭 — 코드 완료(항목 구성·배치 계산은 `test/app-select.test.js`, 스크래치 서버 1440·390 스크린샷으로 열림 확인), 브라우저 확인 대기 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 수정(취소)·비활성화·다시 승인·삭제 누름, 표 안에서 잘림 없음. 키보드 조작은 보지 않음
- [x] 디자인 일관성 점검(design 5.1 UI 규칙): 게스트 배지(누구랑 먹지?·관리자 표·역할 드롭다운)·관리자 배지(헤더 팝업) 같은 모양, 관리자 설정 입력·제목·드롭다운, login·pending·privacy 글꼴·주황 링크 — 브라우저 확인 대기 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 새 UI(관리자 설정 폼·체크박스·DEV 배지·오류 화면·로고) 가 5.1 표와 맞음. 역할 배지 색·라벨은 다음 커밋에서 다시 정함
- [x] 공통 드롭다운 `AppSelect`(역할 드롭다운·사용자 폼 역할 선택): 전체 사용자 표 안에서 잘리지 않음(아래 행·표 끝은 위로 열림), 편집 폼 모달 안에서 모달 위로 열림, 키보드(Enter/Space/↓ 열기·↑↓·Enter 선택·Esc 닫고 버튼 포커스·Tab 닫고 다음), 바깥 클릭·스크롤 시 닫힘, GUEST 선택 시 종료일 폼·취소하면 원래 역할, 390 폭에서 목록이 화면 안 — 코드 완료(키 처리·위치 계산은 `test/app-select.test.js`), 브라우저 확인 대기 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 표 안 역할 드롭다운(관리자 → 멤버, 확인창), 사전 등록 폼의 역할 선택(게스트) — 잘림 없음. 키보드는 보지 않음
- [x] 기본 제외 인원 관리: 이름 칩·x 해제·구성원 추가 `AppCombobox`(이름·부서·이메일 검색, 고르면 바로 추가하고 입력 비움), 칩 여러 줄 흐름, 390 폭에서 목록이 화면 안 — 코드 완료, 브라우저 확인 대기 — 미확인: `/admin/excluded` 직접 진입만 확인, 추가·해제는 못 누름 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 이메일 검색 → ↓↑·Enter 로 추가(입력 비움) → 칩 x 해제, 390 에서 목록 화면 안
- [x] 관리자 탭 줄 세로 스크롤 제거: 1440·1280·390(승인 대기 배지 있음)에서 탭 줄 `scrollHeight === clientHeight`(50/50, 이전 50/49) 확인, 전체 사용자 표 내부 세로 스크롤 0·페이지 스크롤 하나 확인. 승인 대기 배지 없는 경우는 따로 보지 않음 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 배지 있을 때 50/50, 대기 0명일 때 46/46(스크롤 없음)·빈 목록 문구 "승인 대기 중인 사용자가 없습니다." 확인
- [x] 전체 사용자 표 상태 라벨·목록(활성·비활성 기본, "삭제 포함"·"거절 포함"), 승인 대기 표는 PENDING 만("승인 거절도 포함" 제거): 스크래치 서버 1440·390 에서 대기 표 [거절] → 대기 표에서 사라짐 → 전체 표 기본 목록에 없음 → "거절 포함" → 거절 배지로 보임 → 케밥(수정·다시 승인·삭제) "다시 승인" → 활성, 삭제 → 기본 목록에서 빠짐 → "삭제 포함" → 흐린 행(opacity 0.5)·버튼 0개, 새로고침하면 두 체크 해제·탭 이동 후 유지, 제목 인원 수 = 보이는 행 수, 390 에서 체크박스 두 개 한 줄. 순수 함수·라벨 맵·DELETED 동작 없음은 `test/admin-sort.test.js`, 서버 응답은 `test/admin-users.test.js`
- [x] 역할 배지 재정의(한글 라벨, 네 역할 색, 등급별 강도, 같은 높이): 스크래치 서버 1440·390 에서 관리자 표 역할 열·`AppSelect` 버튼과 펼친 옵션·헤더 프로필 팝업·누구랑 먹지? 게스트(9px 로 키움) 확인. 명예의 전당·마이페이지·식당 모달에는 역할 배지가 없음(확인)
- [x] 역할 열 드롭다운 정리(v2.1.1, `AppSelect` `uniformWidth`·`borderless`, 역할 열에서만): 테두리·배경 없이 배지+화살표, 버튼 폭은 가장 긴 옵션(슈퍼관리자)에 맞춤, 숨긴 라벨은 `invisible`·`aria-hidden`(`test/app-select.test.js`). 스크래치 서버(슈퍼관리자) 1440·390 에서 역할 열 버튼 42개 폭 모두 100px(수정 전 74.4/83.6px 두 가지)·화살표 x 좌표 모두 같음, 역할 열 115.6 → 132px(표 +16px), hover `bg-gray-100`·키보드 `focus-visible` 주황 링, 열기·옵션(선택 표시)·Esc 닫기 그대로. 폼의 역할 선택은 `w-full` 이라 그대로. 체크박스 문구 "승인 거절 포함" — 390 에서 제목 줄 두 체크박스 한 줄·넘침 없음
- [x] 전체 사용자 표 정렬(`AppSortHeader`, 관리 열 제외 7열): 스크래치 서버 1440 에서 열마다 내림·오름·기본 순환, `aria-sort`, 빈 값 맨 뒤, 탭 이동 후 유지, 머리 줄바꿈 없음 확인(390 은 유지·줄바꿈만). 비교 규칙은 `test/admin-sort.test.js`. 식당 리스트 머리도 같은 컴포넌트로 바꿔 기본 정렬(찜 내림)·상호명 내림/오름 확인, 정렬 드롭다운·모바일 정렬은 못 누름 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 7열 모두 descending → ascending → none 순환(`aria-sort`), 1440·1280·390
- [x] 부서·팀 관리(`/admin/org`): 부서 행 ↑↓·케밥(이름 수정·팀 추가·삭제), 팀 칩 수정·삭제, 인원 수, 삭제 거부 알림, 변경 후 사용자 표·누구랑 먹지? 즉시 반영 — 코드 완료(`test/org.test.js`). 스크래치 서버에서 이름 수정·순서 이동·삭제 거부 문구·390 레이아웃·누구랑 먹지? 반영 확인, 부서 추가·팀 추가·팀 이름 수정·팀 삭제 버튼은 못 누름 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 부서 추가(개발 조직 체크)·케밥 수정(이름·체크 해제)·팀 추가(승계 체크 비활성)·팀 수정(팀만 체크)·↑↓·팀 삭제·빈 부서 삭제, 소속 인원 있는 부서 삭제 거부 알림
- [x] 개발 조직 플래그(`is_dev`)와 `DEV` 배지: 스크래치 서버(시드 `DEV_ORGS=솔루션개발본부`, 개발 16 / 비개발 26) 1440 에서 부서 체크 → 소속 팀 4개 배지 승계, 그 팀 폼 체크박스 체크·비활성·"부서 설정을 따릅니다.", 팀만 체크(콘텐츠운영본부/FAST) → 그 팀만 배지, 새로고침 없이 누구랑 먹지? 그룹 제목에 `DEV` 6곳, Dev 섞기 5조 결과 개발 인원 6·6·5·5·5. 390 에서 같은 배지·결과, 가로 넘침은 기존 헤더 7px 뿐. 키워드 배열 제거는 `test/e2e.test.js`
- [x] 부서·팀 콤보박스 `AppCombobox`(사용자 [수정]·사전 등록 폼): 모달 위로 뜨고 잘리지 않음, 열면 전체 목록·입력하면 거르기, "새로 추가", 팀 목록이 고른 부서를 따름, 고르지 않고 벗어나면 되돌림, 390 폭에서 화면 안 — 코드 완료(거르기·Enter 판정은 `test/app-select.test.js`). 스크래치 서버에서 위 항목 확인, 키보드(↑↓·Esc·x 버튼)·한글 조합 Enter 는 못 봄 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 입력하면 거르기(2건), ↓↑·Enter 선택, "새로 추가", 커밋 없이 벗어나면 되돌림, 모달 위로 뜨고 390 에서 화면 안
- [x] 메뉴별 주소(`/`, `/wheel`, `/lunch-mate`, `/hall-of-fame`, `/mypage`, `/admin`, `/admin/org`, `/admin/excluded`): 직접 진입·새로고침·뒤로/앞으로 가기, 비관리자 `/admin`·`/admin/*` 진입 시 `/` — 코드 완료(서버 라우트 테스트 통과, `/admin/없는것` 404). 관리자 탭 경로의 직접 진입·뒤로 가기·←→ 는 스크래치 서버에서 확인, 나머지 메뉴 경로·비관리자 진입은 미실행 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 8개 주소 직접 진입(탭·관리자 탭 일치), 새로고침 유지, 뒤로 가기 두 번 정상, 비관리자의 `/admin*` 은 관리자 화면 없음(빈 화면이 아닌 안내 여부는 레거시와 같음), 없는 주소는 404 화면
- [x] 파비콘(`web/assets/`, 헤더 로고 그릇 아이콘): 로그인·대기·처리방침·앱 화면 탭에 표시, 16px 에서 알아볼 수 있음, iOS 홈 화면 아이콘(`test/e2e.test.js` 에서 경로·인증 없음·경로 탐색 확인) — 코드 완료, 브라우저 확인 대기 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): `/favicon.ico`·`/assets/favicon.svg` 200, 로그인·대기·오류 화면 로고 표시. 16px 가독성·iOS 홈 화면 아이콘은 실제 기기로 보지 않음
- [x] 로그인·승인 대기 화면 로고(`/assets/favicon.svg` 60px, 장식 `alt=""`, 제목 위 가운데): 스크래치 서버 1440·390 에서 로고 → 제목 16px → "간편 로그인" 24px → Google 버튼 8px, 카드 위아래 여백 같음(화면 가운데), 390 에서 카드 좌우 16px 여백(`body` padding 추가, 전엔 화면 끝에 붙음). 로고 경로는 `test/e2e.test.js`
- [x] 공통 오류 화면 `web/error.html`(`sendError`): 스크래치 서버 1440·390 에서 `/no-such-page` → 404 화면(로고·큰 상태 코드·제목·설명, 카드 가운데, 버튼 두 개 한 줄 50px, 가로 넘침 없음), [홈으로]·[이전으로] 동작. 404·429·500(예외 문구 없음)·503(템플릿 없으면 텍스트)·경로 되비춤 없음·RPC JSON 유지는 `test/error-page.test.js`·`test/e2e.test.js`
- [ ] 프로필 사진: 헤더·마이페이지·누구랑 먹지?·명예의 전당에 Google 사진 또는 기본 아바타(이니셜 없음), 깨진 사진 폴백, 결과 이미지 캡처의 아바타 — 코드 완료, 브라우저 확인 대기 — 미확인: 기본 아바타 표시만 봄, Google 사진·깨진 사진 폴백은 못 봄 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트): 기본 아바타 69/69 로드. Google 사진은 Fake 로그인이라 볼 수 없음
- [x] 식당 메뉴 상한 15·메뉴 보기 접기(v3.1.0, design 5장 17): 스크래치 서버(포트 8795, 당시 개발용 로그인, 가짜 식당 메뉴 15개·3개) 1440·390 에서 보기 화면 대표 2 + 1개와 `더보기 (+12)` → 펼침 15개·`접기`(`aria-expanded` true/false) → 닫고 다시 열면 접힘, 3개 식당은 버튼 없음, 수정 화면 `15/15`·[메뉴 추가] 비활성·안내 문구, 16번째 행을 강제로 넣어 저장 → "처리 실패 / 메뉴는 최대 15개까지 등록할 수 있습니다.", 16개 식당 추가 RPC 거절
- [x] 관리자 사용자 표 프로필 이미지(v3.1.0, design 5장 8): `apiAdminListUsers` 에 `thumbnailPhotoUrl`(`photoUrlOf`), 승인 대기·전체 표 이름 왼쪽 24px 원형(`alt=""`·`loading="lazy"`·`referrerpolicy="no-referrer"`). CSP 헤더 없음(img-src 제한 없음). 스크래치 서버 1440·390: 사진 없음 → `/avatar/<id>.svg`, 가짜 Google URL → 응답값 그대로·화면은 전역 error 리스너가 `/avatar/fallback.svg` 로 대체, 이름 줄바꿈 없음. 1440 에서 이름이 이메일처럼 긴 행이 있으면 전체 표가 28px 가로 스크롤(한글 세 글자 이름이면 넘침 없음) (`test/admin-users.test.js`)
- [x] 부서·팀 순서 끌어 놓기·팀 부서 이동(v3.1.0, policy 2.3, design 5장 8): `migrations/0002_team_sort_order.sql`(기존 팀 이름순으로 채움), `apiAdminMoveDepartment` → `apiAdminReorderDepartments(ids)`, 신규 `apiAdminReorderTeams([{department_id, team_ids}])`(이동 팀 소속 `users.department_id` 같은 batch, 같은 이름 팀 거절), 새 팀은 부서 맨 뒤(서비스·시드), `apiGetAllUsers.teamOrder` → 누구랑 먹지? 팀 순서. 화면: ⋮⋮ 핸들(pointer events, `touch-action: none`), 팀 세로 목록, 다른 부서로 놓으면 확인창(인원·개발 판정 변경). 스크래치 서버에서 마우스 부서·팀 끌기, 다른 부서(빈 부서)로 팀 이동 + 확인창, 터치(CDP touch, 390) 팀 부서 이동·부서 끌기, 키보드 ↑↓(포커스 유지, 경계에서 이웃 부서로 + 확인창·취소 시 불변), 새로고침 후 유지, 사용자 표 부서/팀·누구랑 먹지? 순서 반영, 콘솔 오류 0 (`test/org.test.js`: 정상·누락/중복/모르는 id·두 팀 이동·이름 충돌·비관리자 거절과 DB 불변, 마이그레이션 순서 보존, `test/department-order.test.js`)
- [x] 누구랑 먹지? 섞기 옵션(v3.1.0, policy 3.9): "기본 랜덤 섞기"(이전 "전체 랜덤 섞기", 위·기본 선택) → "개발/비개발 골고루 섞기"(아래). 내부 값 `random`/`dev` 그대로, 저장 없음(매번 기본값). 1440·390 확인
- [x] 식당 리스트 상호명 검색 항상 표시(v3.1.0, design 5장 14): 검색 입력을 접힘 영역 밖(카드 맨 위)으로, 바 제목 "검색 및 필터" → "필터", "N개 적용 중" 에서 검색어 제외. 1440·390 접힘 상태에서 검색 → 결과 1개, 펼쳐도 검색어 유지
- [x] CI 액션 v5: `ci.yml`·`deploy.yml` 의 `actions/checkout@v5`·`actions/setup-node@v5`(Node 24 런타임). `cache: npm` 을 이미 명시하고 `package.json` 에 `packageManager` 가 없어 setup-node v5 의 자동 캐시 변경은 영향 없음. YAML 파싱만 확인(실행은 PR CI)
- [x] 개발용(Fake) 로그인 제거(v3.1.0): `FakeOAuthAdapter`·`/auth/fake`·`/auth/callback/fake`·로그인 화면 폼·`OAUTH_FAKE_ENABLED`·`env.js` localhost 검사 삭제. Google 키는 개발 환경에서도 필수("설정 거부: Google 로그인 키 없음"). 로컬은 포트 3300·`.env`(wrangler pages dev 자동 로드, `--env-file` 은 pages dev 에서 무시됨을 확인), `.dev.vars.example` → `.env.example`. 테스트는 `test/helpers.js` 의 `testGoogleAdapter` 주입(인증 흐름 테스트 의도 유지, 가짜 로그인 전용 env 테스트 6개 삭제·1개 추가). 스모크는 임시 D1 에 세션 행 + 더미 Google 키 바인딩(`npm run smoke` 통과). `migrations/0001` 의 `provider` CHECK 의 'fake' 는 마이그레이션 수정 금지라 남김
- [x] 명예의 전당(v3.1.0, policy 3.7, design 5장 18): 메뉴 등록 점수 2점 → 1점(`src/services/hallOfFame.js`, `test/rpc.test.js`), 상위 3명 md 이상 시상대 높이(1위 > 2위 > 3위)·2위 은색·3위 동색 대비
- [x] 오늘 뭐먹지? 원판 개선(v3.1.0, design 5장 19): 3색 칸·경계 못·장식 허브, 라벨 크기·말줄임, 물방울 핀 스프링(`wheelPinStep`)·되밀림, 감속 회전, 회전 중 🥁, 원판 위 결과 카드(X·Esc 닫기, 포커스 이동), 동작 줄이기여도 회전(v3.1.1 수정), 핀·못 닿음을 그림 모양으로 계산해 빈틈 없앰(v3.4.2). 순수 함수 `test/wheel.test.js`
- [x] 모바일 화면 정리(v3.1.0, design 5장 8·14·17·20·21): 헤더 메뉴 탭 한 줄 가로 스크롤(스크롤바 숨김, 활성 탭 보이게), 관리자 사용자 관리 모바일 카드 목록(정렬 선택, `apiAdminListUsers.isDev` 배지, `test/org.test.js`), 관리자 화면 폭 `max-w-7xl`, 식당 리스트 모바일 카드 순번 제거, 누구랑 먹지? 안내 문구를 제목 위로, 식당 수정 화면 메뉴명 입력 넘침 수정, 메뉴 `더보기` 가운데 정렬·화살표, 기본 제외 인원 설명 문구
- [x] ModalTutorial·ModalAlert·토스트, 로딩 문구 (Playwright 1440·1280·390. 390 폭에서 토스트 "결과 이미지 클립보드 복사 완료" 가 두 줄로 접힘은 레거시 동일)

## 5. 테스트 (`node:test`, 임시 DB 파일)

- [x] 시드 변환 단위: 날짜(오전/오후 12시 포함), 가격, 불리언, CSV 따옴표·개행, 부서·팀 변환(게스트 `본부/팀` 분리, 가짜 픽스처)
- [x] 부서·팀(`test/org.test.js`·`test/admin-users.test.js`): FK, CRUD·MEMBER 거부, 중복·`/`·길이, 소속 인원 있으면 삭제 거부, 이름 변경 후 합친 문자열, 순서 이동, 팀-부서 불일치, 이름으로 생성(거부 시 생성 안 함). 콤보박스 순수 함수(`test/app-select.test.js`), 부서 정렬(`test/department-order.test.js`)
- [x] 인증: state 위조·만료 거부, 시드 사용자 즉시 승인, 미등록 이메일 PENDING(세션 없음), 이메일 미검증 거부, 슈퍼관리자 부트스트랩, 비활성화 시 세션 폐기
- [x] 기동 거부: 제공자 0개(개발 환경 포함, v3.1.0) / 짧은 `APP_SECRET`
- [x] Origin 불일치 RPC 403, 세션 없는 RPC 401
- [x] 권한: 남의 리뷰 수정 거부(ADMIN 포함), ADMIN 리뷰 삭제 허용, MEMBER의 관리자 RPC 전부 거부
- [x] 사용자 관리(`test/admin-users.test.js`): 등급 규칙(ADMIN→SUPER_ADMIN 3종 거부, ADMIN·MEMBER 허용, SUPER_ADMIN 부여 거부/허용), 본인·env 보호, `manageable`·`editable`, env 부여만(재적용 후 앱 부여 유지), 프로필 수정 검증, 소프트 삭제(세션 소멸·기록 보존·재로그인 PENDING), 사전 등록(즉시 세션·중복·역할 상한·MEMBER 거부·이름 규칙), GUEST 종료일(필수·과거 거부·당일 유효/다음 날 만료·세션·로그인 expired·일일 비활성화·연장 재승인·역할 변경 시 삭제·종료일 없는 시드 게스트 지정/연장/과거 거부·게스트 사전 등록 종료일), 재승인 강등, 명예의 전당 게스트·탈퇴자 이름, 프로필 사진 저장·아바타 라우트, 본인 이름 수정
- [x] 리뷰 작성자 이메일 비공개(본인만, ADMIN 포함), 메뉴 경로 200/302/404(`/admin/org`·`/admin/excluded` 포함)·프론트 목록(`VIEW_PATHS`·`ADMIN_TAB_PATHS`) 일치, 조립된 index 의 버전 = package.json
- [x] 메뉴 덮어쓰기(덮어쓰기·soft delete·삽입, `created_by` 보존)와 평균가
- [x] 메뉴 상한 15(`test/rpc.test.js`): 15개 추가 성공, 16개 추가·수정 거절(문구, 식당·메뉴 DB 불변), 2개 삭제 + 2개 추가 성공, 상한 이전 17개 식당은 17·16개 저장 가능·18개 거절. 메뉴 접기 개수(`test/menu-preview.test.js`, 0·3·4·15개)
- [x] 찜 토글, 튜토리얼 upsert, 명예의 전당 점수·정렬 스모크
- [x] 서버 E2E: 로그인(테스트 전용 Google 어댑터 주입) → `GET /` HTML에 GAS include 태그(`<?!=`)가 남지 않음 → RPC 왕복
- [x] 브라우저 수동 확인: 4단계 뷰 전부(데스크톱·모바일 폭) — 미확인: 확인 도중 추가·변경된 화면(관리자 설정·목록 번호·이름 수정 등)이 남음. 그 외 뷰는 Playwright 로 1440·1280·390 × 슈퍼관리자·멤버 확인 — 최종 UI 검증(스크래치 서버·새 시드, 1440·1280·390 × 슈퍼관리자·멤버·게스트) 로 대체: 스크린샷 `final/shots/r2`·`r1`·`r3`(scratchpad)
- [x] 로컬에서 실제 Google 로그인 왕복 확인(사용자, 2026-12-10)
- [x] 보안 리뷰 반영: (당시) 가짜 로그인 비로컬 origin 기동 거부 — v3.1.0 에서 가짜 로그인 자체를 제거·compose `NODE_ENV=production` 고정, 게스트 삭제에서 SUPER_ADMIN 제외, 재승인·게스트 되살리기 시 ADMIN→MEMBER, 가격 Infinity 차단, HTML 프레임 금지 헤더, RPC 예외 문구 고정, 백업 임시 파일 rename, OAuth fetch 10초 타임아웃, 시드 재실행 경고 문서화

## 6. 도커·배포

> v3.0.0 에서 폐기: 아래 Docker·Caddy·서버 항목은 더 쓰지 않는다(배포는 위 v3 절). 기록으로 남긴다.

- [x] `Dockerfile`(`node:24-slim`, `USER node`), `docker-compose.yml`(`127.0.0.1:3000`, `./data:/data`, healthcheck)
- [x] 백업 타이머(`VACUUM INTO`, 보관 개수) 동작 확인
- [x] `README.md`: 로컬 실행, 시드, 배포, 복구 절차
- [x] `Caddyfile`(`{$APP_ORIGIN}` → `app:3000`, encode, 보안 헤더), compose `caddy` 서비스(80·443, `caddy_data`·`caddy_config`, env 는 `APP_ORIGIN` 만). 로컬에서 `caddy validate` 통과, `APP_ORIGIN=http://localhost` 로 Caddy 80 경유 `/healthz`·`/login` 200, 세션 IP 가 Caddy 컨테이너가 아닌 클라이언트 IP 로 기록됨 확인
- [x] 프록시 뒤 클라이언트 IP(사설 대역 상대일 때만 `X-Forwarded-For` 마지막 값), 로그인 경로 IP당 분당 30회 rate limit(429 + `Retry-After`)
- [-] (v3 폐기) 서버에서 `docker compose up -d`, `/healthz` 200 (로컬 Docker 에서는 빌드·기동·`/healthz` 200·컨테이너 안 시드 확인)
- [-] (v3 폐기) 서버에서 Caddy 인증서 발급 로그(`certificate obtained successfully`) 확인, `https://<HOST>/login` 200

## 7. 사용자 준비 항목 (담당: 사용자)

서비스 주소를 `https://<HOST>` 라 한다. v3 에서는 `https://lululala-lunchmate.pages.dev`(도메인 연결 시 그 주소).

- [-] (v3 폐기) 서버(AWS EC2): Elastic IP 연결, Docker·Compose 설치, 배포 디렉토리(EBS), `./data` 소유자 uid 1000, 서버 `.env` 작성(`APP_ORIGIN=https://<HOST>`, `APP_SECRET` = `openssl rand -base64 48`, `SUPER_ADMIN_EMAILS`)
- [-] (v3 폐기) 서버 방화벽 80·443 개방: EC2 Security Group 인바운드 TCP 80·443 `0.0.0.0/0`(선택 UDP 443). SSH 는 회사 IP 로 제한 또는 SSM. 기존 프록시가 80·443 을 쓰고 있으면 README 의 앱만 띄우는 절차를 따른다
- [-] (v3 폐기) DNSZi 에 `<HOST>` A 레코드 → 서버 공인 IP(Elastic IP) 등록, `dig +short <HOST>` 로 전파 확인(인증서 발급 전 필수)
- [ ] Google Cloud Console
  - [x] 프로젝트 생성 → OAuth 동의 화면: 사용자 유형 External(게스트 gmail 허용 시) 또는 Internal(회사 계정만), scope `openid`·`email`·`profile`, 게시 상태 "프로덕션" — External·프로덕션 게시 완료
  - [x] 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션)
  - [ ] 승인된 리디렉션 URI: `https://<HOST>/auth/callback/google` (로컬 테스트 시 `http://localhost:3300/auth/callback/google` 추가) — 로컬 `http://localhost:3300/auth/callback/google` 등록·로그인 확인 완료, 운영 URI 는 등록 여부 사용자 확인 필요
  - [x] Branding: 홈페이지 `https://<HOST>`, 개인정보 처리방침 `https://<HOST>/privacy`, 승인된 도메인에 `<HOST>` 의 최상위 도메인 등록
  - [x] GitHub environment `prod` 시크릿: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (v3)
- [-] (v3 폐기) seed CSV 최신본을 서버로 `scp` (컷오버 직전 재내보내기)
- [-] (v3 폐기) 백업 파일 서버 밖 복사 방법 결정(예: S3 로 주기 복사)

## 8. 전환(컷오버) 검증

- [ ] 레거시 사용 중지 공지(쓰기 중단 시각)
- [ ] `https://<HOST>` 가 유효한 인증서로 열리고 `http://<HOST>` 는 https 로 리다이렉트(Pages 기본)
- [ ] Sheet 8개 탭 + members CSV 재내보내기 → 로컬 `seed/` 교체
- [ ] 빈 운영 D1 에 `npm run seed -- --remote --dry-run` → `--remote` 실행, 건수가 CSV와 맞는지 확인(고아 행 경고 확인)
- [ ] 슈퍼관리자 Google 로그인 → 관리자 설정 화면 진입
- [ ] 일반 구성원 1명 Google 로그인 → 기존 리뷰·찜·티어가 보임
- [ ] 시드에 없는 Google 계정 로그인 → PENDING → 관리자 승인 → 재로그인
- [ ] 사전 계정 등록한 이메일로 Google 로그인 → 승인 대기 없이 바로 진입
- [ ] 관리자 설정에서 사용자 변경(사전 등록·승인·거절·비활성화·다시 승인·삭제·역할·이름/부서·팀, 부서·팀 관리, 마이페이지 본인 이름) 후 새로고침 없이 누구랑 먹지? 명단·기본 제외 칩에 반영, 기존 체크 유지·새 사람은 선택(기본 제외면 해제)·사라진 사람은 빠짐, 이미 나온 조 편성 결과는 그대로 — 스크래치 서버에서 사전 등록 → 누구랑 먹지? 명단·선택 확인함. 다른 사람 브라우저는 새로고침 때 반영
- [ ] 시드 게스트("종료일 미지정" 버튼 또는 [수정])에 종료일 지정·연장 → 목록 반영
- [ ] 레거시 대비 표본 비교: 식당 수(활성 88), 식당 5곳의 메뉴·평균가·리뷰 수·찜 수, 명예의 전당 Top 3(평점은 design 6장의 25곳 차이 감안)
- [ ] 누구랑 먹지? 부서 그룹·제외자 기본 해제·조 편성·이미지 복사
- [ ] 관리자 설정 탭(`/admin`·`/admin/org`·`/admin/excluded`, 직접 진입·뒤로 가기·390px), 부서·팀 관리(추가·이름 수정·순서·삭제 거부 문구) 후 새로고침 없이 누구랑 먹지? 반영, 사용자 수정 폼의 부서·팀 콤보박스(새로 추가·팀이 부서를 따름·고르지 않으면 되돌림)
- [ ] 식당 추가·수정·리뷰·찜 한 번씩 → 재시작 후에도 유지
- [ ] `npx wrangler d1 time-travel info lululala-lunchmate` 로 Time Travel bookmark 확인 (v3)
- [ ] 사내 링크(Slack 북마크 등) 교체, 레거시 웹앱 배포는 4주 보존 후 정리

---

## 미결 (사용자 확인)

- [x] 부서 표기 규칙: 부서·팀을 따로 저장하고 레거시 화면에는 `부서/팀(팀 접미사 제거)` 로 합쳐 보낸다(policy 2.3). `사업개발본부` 는 이름에 "개발" 이 있어 Dev Mix에서 개발팀으로 분류된다
- [ ] Google 동의 화면을 External로 할지(게스트 gmail 로그인 허용) Internal로 할지
- [ ] 일반 구성원 역할 이름 `MEMBER` (wangbijib `VIEWER` 는 읽기 전용 의미라 바꿈) 그대로 둘지
- [ ] 평점 캐시가 어긋난 25개 식당의 표시값이 전환 후 바뀌는 것 수용 여부
