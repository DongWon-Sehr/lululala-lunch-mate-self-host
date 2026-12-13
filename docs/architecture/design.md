# 룰루랄라 뉴슐랭 가이드 Self-Host — 설계

**프로젝트명:** `lululala-lunch-mate-self-host`  
**문서 유형:** 아키텍처 설계  
**버전:** Draft 0.50  
**최근작성일:** 2026.12.13 10:01:36  
**관련 문서:** [design-v3-cloudflare.md](./design-v3-cloudflare.md) · [policy.md](../policies/policy.md) · [checklist.md](../checklists/checklist.md)  
**레거시:** `../lululala-lunch-mate` (GAS + Google Sheet, v1.4.2, 읽기 전용)

> v3.0.0 부터 실행 환경은 Cloudflare Pages + Pages Functions + D1 이다. 런타임·배포·DB 접근·시딩·예약 작업의 정본은 [design-v3-cloudflare.md](./design-v3-cloudflare.md) 이고, 이 문서는 기능·인증·데이터 모델·화면 규칙의 정본이다. 아래 3·8·9장은 v3 기준으로 고쳤다.

---

## 1. 개요

레거시 GAS 웹앱을 자체 호스팅으로 옮겼다. 처음에는 기능 변경 없이 옮기고, 이후 추가·변경한 기능은 5장과 policy 의 "변경" 표시로 구분한다. 사용자 40명 내외의 사내 서비스다.

- 단일 저장소. Cloudflare Pages Functions(`functions/[[path]].js` → `src/app.js`)가 RPC API 와 HTML 을 같이 응답하고, `/assets/*` 는 Pages 정적 파일이다(v3).
- DB 는 Cloudflare D1(SQLite) 1개, 바인딩 `DB`. 스키마는 `migrations/*.sql`.
- 프론트는 레거시 HTML/JS를 그대로 복사하고, `google.script.run` 을 `fetch` 로 바꾸는 shim 을 추가한다. 처음 수정은 로그아웃·관리자 섹션·리뷰 본문 XSS 세 곳이었고, 이후 관리자 설정 화면·메뉴별 주소·공통 컴포넌트(`AppSelect`·`AppMenu`·`AppCombobox`) 등이 늘었다(5장).
- 인증은 GWS 세션 대신 Google OAuth 간편로그인 + 관리자 승인제다(구성원은 회사 Google 계정, 게스트는 개인 Google 계정). 구조는 `wangbijib-rms-api` 의 인증 모듈을 축소해 재사용한다(4장).
- 외부 노출은 `https://lululala-lunchmate.pages.dev`(HTTPS 는 Cloudflare). 도메인 연결은 나중에 선택([operations.md](../operations/operations.md) 6장).

기술 선택(가장 단순한 것):

| 항목 | 선택 | 이유 |
|---|---|---|
| 런타임 | Cloudflare Pages Functions(workerd, `nodejs_compat`), ESM, 순수 JS(빌드는 HTML 조립·복사만) | 레거시가 JS라 그대로 이식 |
| HTTP | 표준 `Request`/`Response`, catch-all 함수 1개 | 라우트가 10개 미만이라 프레임워크 불필요 |
| DB | D1 (비동기, 여러 문장 쓰기는 `batch()` 로 원자적) | 무료, SQLite 문법 그대로. 테스트·시드는 `node:sqlite` 위 D1 모양 shim |
| OAuth | 표준 `fetch` + `node:crypto` | wangbijib 어댑터가 이미 외부 라이브러리 없이 구현됨 |
| 테스트 | `node:test` | 의존성 0 |

런타임 npm 의존성은 0개다. 개발 의존성은 `wrangler`(버전 고정) 하나. 테스트·시드는 Node 24 의 `node:sqlite` 를 쓴다.

---

## 2. 레거시 대비 매핑

### 2.1 GAS 함수 → RPC 엔드포인트

모든 RPC는 `POST /api/rpc/<함수명>`, 요청 본문 `{"args":[...]}`(레거시 위치 인자 그대로), 응답은 레거시와 같은 `{success, data, message}` JSON(HTTP 200)이다. 업무 오류는 서비스가 `fail()`·`thrown()` 반환값으로 돌려주므로, 핸들러가 던진 예외는 모두 예기치 않은 오류로 보고 `{success:false, data:null, message:"시스템 오류가 발생했습니다."}` 로 바꾼다. 예외 원문(`FOREIGN KEY constraint failed` 등)은 서버 로그에만 남긴다("변경", 레거시는 `시스템 오류: <예외>` 를 그대로 보냄).

레거시 `WebApi.js` 에는 `api*` 함수가 26개 있고, 프론트가 호출하는 것은 25개다(`apiAddRestaurant`·`apiUpdateRestaurant` 는 `javascript.html:1632` 에서 `[apiFunc](payload)` 로 동적 호출).

| 레거시 함수 | 신규 | 권한 | 응답 `data` / 비고 |
|---|---|---|---|
| `apiGetCurrentUser` | 이식+보강 | 로그인 | `{email, profileUrl, isAdmin, role, name, department, dept, team}`. `department` 는 레거시 화면용 합친 문자열(`부서/팀`, 팀 없으면 `부서`, 부서 없으면 `Not Assigned`, 게스트는 `Guest`), `dept`·`team` 은 따로(없으면 `null`). 마이페이지·헤더는 `name` 을 표시("아이디" 표시 제거). `isAdmin` = role이 ADMIN 이상(ADMIN·SUPER_ADMIN). `profileUrl` = Google 사진 또는 `/avatar/<id>.svg`(2.3). `role` 은 관리자 화면의 역할 선택지용 |
| `apiGetAllUsers` | 이식 | 로그인 | `[{name,email,thumbnailPhotoUrl,department,deptOrder,teamOrder,isDev,isGuest,reviewCount,likeCount}]`. `isDev` = 부서 `is_dev` 또는 팀 `is_dev` 가 1(JOIN 으로 계산, 부서·팀 미지정은 `false`, policy 3.9). APPROVED 사용자만. `department` 는 합친 문자열, `deptOrder` 는 그 부서의 `sort_order`(없으면 `null`, 누구랑 먹지? 부서 순서), `teamOrder` 는 팀의 `sort_order`(팀 없으면 `null`). `isGuest` = `role='GUEST'`, `thumbnailPhotoUrl` 은 2.3 |
| `apiGetUserPhotoDataUri(email)` | 변경 | 로그인 | 그 사용자의 기본 아바타 SVG 를 data URI 로 반환(결과 이미지 캡처용). Google 사진은 서버가 가져오지 않는다 |
| `apiGetImageDataUri` | 스텁 | 로그인 | 항상 `{success:false,message:'No photo'}`. 외부 URL fetch(SSRF 위험) 제거 |
| `apiGetAdminEmails`·`apiSaveAdminEmails`·`apiGetGuests`·`apiAddGuest`·`apiDeleteGuest` | 삭제 | — | 관리자 이메일 설정·게스트 관리 화면을 사용자 관리로 통합하며 제거(사전 계정 등록·역할 `GUEST` 가 대신함) |
| (신규) `apiUpdateMyProfile({name})` | 추가 | 로그인 | 본인 이름만 변경(userId 인자 없음). 제어문자·줄바꿈 제거, trim, 빈 값 거부, 50자 이하. 부서·역할은 본인이 바꿀 수 없다. `{name}` |
| `apiGetExcludedEmails` | 이식 | 로그인 | 이메일 배열. `loadData` 에서 전원이 호출하므로 읽기는 모두 허용 |
| `apiSaveExcludedEmails(emails)` | 이식+보강 | ADMIN | 전체 교체(트랜잭션) |
| `apiGetRestaurants` | 이식 | 로그인 | 8.2 참고. `rate`·`like_count`·`review_count` 는 조회 시 계산 |
| `apiAddRestaurant(form)` | 이식 | 로그인 | 식당 + 메뉴를 한 트랜잭션으로 저장, `created_by` 는 세션 이메일 |
| `apiUpdateRestaurant(form)` | 이식 | 로그인 | 메뉴 덮어쓰기 전략 유지(policy 3.2) |
| (신규) `apiUpdateRestaurantMap(id, input)` | 추가 | 로그인 | 위치 정보(Google 지도 "지도 퍼가기" 주소) 저장·삭제. `input` 은 붙여넣은 iframe HTML 또는 주소, 빈 값은 삭제. `src/mapEmbed.js` `parseMapEmbed` 로 `src` 만 뽑아(`&amp;` 복원) `new URL` 검사: https, 호스트 `www.google.com`, 경로 `/maps/embed` 로 시작, 포트·계정 없음, 2,000자 이하. 실패는 `success:false` "지도 퍼가기 → HTML 복사 로 받은 내용만 사용할 수 있습니다." HTML 은 저장하지 않는다. 응답은 갱신된 식당(`mapUrl`) |
| `apiDeleteRestaurant(id)` | 이식 | 로그인 | `enabled=0` |
| `apiGetRestaurantMenus` | 미이식 | — | 프론트 미사용 |
| `apiGetAllMenus` | 이식 | 로그인 | `[{id,restaurant_id,name,price,is_signature}]` (enabled만, `rowid` 순) |
| `apiGetAllReviews` | 이식+보강 | 로그인 | `{reviews, reviewCountMap}`. `created_at` 내림차순. 각 리뷰의 `user_email` 은 본인 리뷰만 채우고 나머지는 `''`(ADMIN 포함, policy 3.3) |
| `apiAddReview(form)` | 이식 | 로그인 | `user_email` 은 세션 이메일 |
| `apiUpdateReview(form)` | 이식 | 작성자 본인 | |
| `apiDeleteReview(id)` | 이식 | 본인 또는 ADMIN | `enabled=0` |
| `apiGetUserLikes` | 이식 | 로그인 | 내 찜 식당 id 배열 |
| `apiToggleLike(id)` | 이식 | 로그인 | `{liked}` |
| `apiGetMyTutorials` | 이식 | 로그인 | dismissed feature 키 배열 |
| `apiDismissTutorial(feature)` | 이식 | 로그인 | upsert, `{feature}` |
| `apiGetHallOfFame` | 이식+보강 | 로그인 | `HallOfFameService.js` 계산식 그대로. `users[]` 에 `users` 테이블(상태 무관, DELETED 포함)에서 `name`·`department`·`isGuest`·`inactive`(APPROVED 아님)·`thumbnailPhotoUrl` 을 붙인다. `users` 에 없는 이메일은 이 필드가 없다 |
| (신규) `apiAdminListUsers` | 추가 | ADMIN | `[{id,email,name,department,department_id,team_id,dept,team,status,role,provider,last_login_at,expires_on,created_at,thumbnailPhotoUrl,manageable,editable}]`. `thumbnailPhotoUrl` = Google 사진 또는 `/avatar/<id>.svg`(`photoUrlOf`, `apiGetAllUsers` 와 같은 이름). DELETED 도 내려 주되 `manageable`·`editable` 은 `false`(읽기 전용, 관리 RPC 는 여전히 "사용자를 찾을 수 없습니다."). `manageable` = 역할·상태 변경·삭제 가능, `editable` = 이름·부서·팀 수정 가능(policy 2.1 규칙을 서버가 계산) |
| (신규) `apiAdminSetUserStatus(userId, status, role?, expiresOn?)` | 추가 | ADMIN | `status` ∈ `APPROVED`·`REJECTED`·`DISABLED`. policy 2.1 관리 규칙. 승인 시 `role`·`expiresOn` 을 함께 지정할 수 있다(없으면 ADMIN 이상은 MEMBER 로, GUEST 는 그대로이며 기존 종료일 재검사). 승인 외 상태로 바꾸면 세션 전부 폐기 |
| (신규) `apiAdminSetUserRole(userId, role, expiresOn?)` | 추가 | ADMIN | 관리 규칙 + 새 역할도 행위자 이하. GUEST 는 `expiresOn`(YYYY-MM-DD, 오늘 KST 이후) 필수, 다른 역할은 종료일을 지운다. APPROVED 사용자만. 세션 유지(요청마다 DB role 을 읽음) |
| (신규) `apiAdminUpdateUser(userId, {name, department_id?, department_name?, team_id?, team_name?})` | 추가 | ADMIN | 이름은 trim, 빈 값 거부, 50자 이하. 부서·팀은 id 가 우선, 없으면 이름으로 찾고 없으면 같은 트랜잭션에서 만든다(policy 2.3 이름 규칙). 팀은 그 부서의 팀이어야 하고, 둘 다 비우면 미지정. 본인·환경 설정 최고 관리자도 허용, 대상 역할이 행위자 이하일 때만 |
| (신규) `apiAdminDeleteUser(userId)` | 추가 | ADMIN | 관리 규칙. 소프트 삭제: `status='DELETED'`, 로그인 정보(`provider_user_id`·`slack_id`·`photo_url`·`approved_*`·`last_login_at`·`expires_on`) 비움, 세션 폐기, `excluded` 의 같은 이메일 삭제. id·이메일·이름·부서·팀과 작성 데이터는 남는다 |
| (신규) `apiAdminPreapproveUser({email, name?, department_id?, department_name?, team_id?, team_name?, role?, expires_on?})` | 추가 | ADMIN | 사전 계정 등록. `status='APPROVED'` 행을 미리 만든다(시드 사용자와 같은 방식). 이미 있으면 "이미 등록된 사용자입니다.", DELETED 행이면 되살린다. 이름을 비우면 이메일 앞부분을 넣고 첫 로그인 때 Google 이름으로 바꾼다. 부서·팀은 `apiAdminUpdateUser` 와 같은 규칙(비우면 미지정), 역할 기본 MEMBER(행위자 이하, GUEST 면 종료일 필수) |
| (신규) `apiAdminListOrg()` | 추가 | ADMIN | `[{id,name,sort_order,is_dev,member_count,teams:[{id,name,is_dev,member_count}]}]`(`is_dev` 는 불리언, 팀 값은 팀 자체 저장값), `sort_order` 순, 팀도 `sort_order` 순(v3.1.0, 전에는 이름 순). `member_count` 는 DELETED 가 아닌 사용자 수 |
| (신규) `apiAdminSaveDepartment({id?, name, is_dev?})` | 추가 | ADMIN | id 가 없으면 추가(맨 뒤 `sort_order`), 있으면 이름(과 `is_dev`) 변경. `is_dev` 는 `true`/`false` 만(그 외 "개발 조직 값이 올바르지 않습니다."), 생략하면 기존 값 유지. 이름 규칙·중복 거부("이미 있는 부서 이름입니다.") |
| (신규) `apiAdminSaveTeam({id?, department_id, name, is_dev?})` | 추가 | ADMIN | id 가 없으면 그 부서에 추가, 있으면 이름(과 `is_dev`) 변경(부서 이동 없음). `is_dev` 규칙은 부서와 같다. 같은 부서 안 중복 거부 |
| (신규) `apiAdminReorderDepartments(ids)` | 추가 | ADMIN | 부서 id 전체 배열 순서대로 `sort_order` 를 1부터(`json_each` 한 문장). 현재 부서 id 집합과 정확히 같아야 하고 아니면 "부서 목록이 바뀌었습니다. 새로고침 후 다시 시도하세요."(policy 2.3). v3.1.0 에서 `apiAdminMoveDepartment(id, up/down)` 를 대신함 |
| (신규) `apiAdminReorderTeams([{department_id, team_ids}])` | 추가 | ADMIN | v3.1.0. 한 부서(순서만) 또는 두 부서(한 팀 이동). 배열들 합이 그 부서들의 현재 팀과 정확히 같고 부서가 바뀐 팀은 하나 이하, 아니면 "팀 목록이 바뀌었습니다. …". 도착 부서 같은 이름 팀은 "옮길 부서에 같은 이름의 팀(이름)이 있습니다.". batch: 부서마다 `UPDATE teams SET department_id, sort_order`(`json_each`) + 이동한 팀 소속 `users.department_id` |
| (신규) `apiAdminDeleteDepartment(id)` | 추가 | ADMIN | 소속 인원(DELETED 제외)이 있으면 "소속 인원 N명을 먼저 다른 부서로 옮기세요.". 없으면 DELETED 사용자의 연결을 비우고 그 부서의 팀(전부 빈 팀)과 함께 삭제 |
| (신규) `apiAdminDeleteTeam(id)` | 추가 | ADMIN | 같은 규칙("…다른 팀으로 옮기세요.") |

서버 쪽 권한 검사(관리자 RPC 전부)는 [policy.md](../policies/policy.md) 2장에 정리했다. "ADMIN" 권한 표시는 ADMIN 이상(ADMIN·SUPER_ADMIN)을 뜻한다.

응답 규칙(프론트 shim 과의 계약):

- 불리언은 JSON `true/false`, id 는 전부 문자열이다(프론트가 `===` 로 비교).
- 업무 오류(검증 실패·권한 없음 포함, ADMIN 전용 RPC를 MEMBER가 호출한 경우도)는 HTTP 200 + `{success:false, message}` 다. 관리자 전용 거부 문구는 "권한 없음: 관리자만 사용할 수 있습니다.". 레거시 서비스가 `throw new Error(msg)` 후 `e.toString()` 을 돌려주던 곳은 메시지가 `Error: <msg>` 로 같다.
- HTTP 401 은 세션 없음, 403 은 Origin 불일치, 404 는 미등록 RPC, 413 은 본문 100KB 초과에만 쓴다.

### 2.2 Sheet 탭 → 테이블

| Sheet 탭 (seed CSV) | 테이블 | 변환 |
|---|---|---|
| `restaurant` | `restaurant` | `rate`·`like_count`·`review_count` 캐시 컬럼은 버리고 조회 시 계산. `price`·`signature_menu` 는 레거시처럼 저장 시 갱신 |
| `menu` | `menu` | 행 순서 = `rowid` (덮어쓰기 전략이 순서에 의존) |
| `review` | `review` | 그대로 |
| `like` | `likes` | `like` 는 SQL 예약어. `(restaurant_id, user_email)` 유일 |
| `tutorial` | `tutorial` | `(email, feature)` 유일 |
| `admin` | `users.role='ADMIN'` | 별도 테이블 없음 |
| `guest` | `users` (`role='GUEST'`, `expires_on` = CSV `expires_on`) | 레거시 id 유지. `expires_on` 컬럼(선택, `YYYY-MM-DD`)이 없거나 비면 NULL 이고 관리자가 나중에 지정(policy 1.3) |
| `excluded` | `excluded` | 그대로 |
| (GWS 디렉토리) `slack-*-members.csv` | `users` | 7장 시드 참고 |
| members `부서`·`팀`, guest `department` | `departments`·`teams` | 신규. 이름으로 찾고 없으면 만든다(7장) |
| — | `sessions` | 신규 |

### 2.3 GWS 의존 지점 → 대체

| 레거시 의존 | 위치 | 대체 |
|---|---|---|
| `Session.getActiveUser().getEmail()` | `UserService`·`ReviewService`(3)·`LikeService`(2)·`TutorialService`(2)·`RestaurantService`·`MenuService` | 세션의 `ctx.user.email` 을 핸들러 첫 인자로 전달 |
| 웹앱 접근 제어 `access: DOMAIN` | `appsscript.json` | OAuth 로그인 + 승인제(4장) |
| `AdminDirectory.Users.list` (부서, `suspended` 제외, 회사 공용 `…/Common` 부서 제외) | `UserService.getAllUsers` | `users` 테이블(APPROVED만). 비활성 계정은 `status=DISABLED` |
| `AdminDirectory.Users.get` (thumbnailPhotoUrl) | `UserService.getCurrentUser` | 로그인 때 Google userinfo `picture` 를 `users.photo_url` 에 저장(https `*.googleusercontent.com` 만). 없으면 서버가 만드는 기본 아바타 `/avatar/<사용자 id>.svg`(실루엣 + id 해시로 고른 8색 중 하나). `profileUrl`·`thumbnailPhotoUrl`·명예의 전당 사진이 항상 값을 가지므로 프론트의 이니셜 분기는 타지 않는다. Google 사진이 깨지면 `javascript.html` 의 전역 `error` 리스너가 no-referrer 로 한 번 재시도한 뒤 기본 아바타로 바꾼다 |
| `AdminDirectory.Users.Photos.get`, `UrlFetchApp` 사진 프록시 | `WebApi.js` | `apiGetUserPhotoDataUri` 가 기본 아바타 SVG data URI 를 준다. 결과 캡처에서 CORS 로 못 읽은 Google 사진은 기본 아바타로 그려진다. 외부 URL fetch 는 하지 않는다 |
| `SpreadsheetApp` (DB), 셀 RichText 링크(`location` → `mapUrl`) | 전 서비스 | SQLite. CSV 내보내기에는 링크가 없어 시드 후 `mapUrl` 은 `''`. 앱의 [위치 정보 수정하기]로 `map_embed_url` 을 넣으면 `mapUrl` 로 내려가고, 없으면 지도는 `location`(없으면 `name`) 검색 임베드로 그린다 |
| `HtmlService` 템플릿 `<?!= include('X'); ?>` | `WebApi.doGet` | 서버 시작 시 1회 조립(5장) |
| `ScriptApp.getService().getUrl()` → `BASE_WEBAPP_URL` | `doGet`, `LayoutHeader` 로고 링크 | `/` 로 치환 |
| `Utilities.getUuid` | `Util` | `crypto.randomUUID()` |
| Sheet 셀 이스케이프 `\n`·`\t` | `Util.escapeTextForSheet` | 원문 그대로 저장. 시드에서만 되돌림 |

트리거, `CacheService`, `LockService`, `PropertiesService`, Slack·메일 연동은 레거시에 없다.

---

## 3. 디렉토리 구조

```
lululala-lunch-mate-self-host/
├── functions/[[path]].js     # Pages Functions catch-all → src/app.js handle(request, env)
├── src/
│   ├── app.js                # createHandler: 라우팅(VIEW_PATHS), RPC 디스패치, /avatar, /favicon.ico, /healthz, 오류 화면, 공통 보안 헤더
│   ├── generated/pages.js    # 빌드 산출물(조립된 HTML, gitignore)
│   ├── env.js                # env(바인딩) 로드·검증(프로덕션 거부 규칙 포함)
│   ├── db.js                 # nowIso
│   ├── avatar.js             # 기본 아바타 SVG, Google 사진 URL 검증(2.3)
│   ├── auth/
│   │   ├── oauth.js          # HttpOAuthAdapter (Google, wangbijib 이식)
│   │   ├── oauth-state.js    # HMAC state (wangbijib 그대로)
│   │   ├── cookies.js        # parseCookies/serializeCookie (wangbijib 그대로)
│   │   ├── session.js        # 세션 생성·조회·폐기, 요청 시점 정리, 역할 비교, 게스트 종료일(KST)
│   │   └── routes.js         # /login /auth/:provider /auth/callback/:provider /auth/logout /pending /privacy
│   └── services/             # 레거시 *Service.js 와 1:1 (org.js 는 신규), 모두 async D1
│       ├── index.js          # { apiXxx: handler } 맵 + 권한 표시
│       ├── util.js           # 레거시 Util.response 형태(ok/fail), 이메일 정규화
│       ├── admin.js  org.js(부서·팀)  user.js  restaurant.js  menu.js
│       ├── review.js  like.js  tutorial.js  hallOfFame.js
├── migrations/0001_init.sql  # 6장 DDL (wrangler d1 migrations)
├── migrations/0002_team_sort_order.sql  # teams.sort_order 추가, 기존 팀은 이름순으로 채움(v3.1.0)
├── web/                      # 레거시 src/*.html 복사본
│   ├── index.html … ModalTutorial.html
│   ├── gas-shim.html         # google.script.run shim (5장)
│   ├── AppSelect.html        # 공통 드롭다운 + 팝업 공용 도구(useAppPopup, 5장), 신규
│   ├── AppMenu.html          # 케밥 메뉴 컴포넌트(5장), 신규
│   ├── AppCombobox.html      # 입력 + 제안 목록 컴포넌트(5장), 신규
│   ├── AppSortHeader.html    # 표 머리 정렬 토글(5장), 신규
│   ├── department-order.html # 부서 정렬(조직 순서, 5장), 신규
│   ├── ViewAdmin.html        # 관리자 설정 화면(탭: 사용자 관리·부서·팀 관리·기본 제외 인원), 신규
│   ├── assets/               # favicon.svg·favicon-32.png·apple-touch-icon.png (/assets/*, 인증 없음), 신규
│   ├── login.html            # 제공자 버튼(설정된 것만)
│   ├── pending.html          # 승인 대기 / 거절 / 비활성 / 이메일 미인증 / 게스트 기간 종료 안내
│   ├── error.html            # 공통 오류 화면(404·500·503, src/app.js sendError), 신규
│   └── privacy.html          # 개인정보 처리방침 (/privacy, 인증 없음)
├── scripts/build.js          # web → src/generated/pages.js·dist/(assets, _routes.json, _headers)
├── scripts/seed.js           # CSV → D1 (방식 B, 멱등)
├── scripts/sqlite.js         # node:sqlite + migrations (테스트·시드용)
├── scripts/smoke.sh          # wrangler pages dev 스모크
├── test/*.test.js
├── wrangler.toml  .env.example  .github/workflows/{ci,deploy}.yml  package.json  README.md
└── seed/                     # gitignore 대상. 개인정보 포함 CSV
```

---

## 4. 인증

### 4.1 wangbijib 에서 재사용하는 파일

경로 기준: `wangbijib-rms-api/src/`(형제 저장소). TS 타입을 걷어내고 JS로 옮긴다.

| wangbijib 파일 | 신규 파일 | 가져올 것 / 축소할 것 |
|---|---|---|
| `adapters/oauth/oauth.adapter.ts` | `src/auth/oauth.js` | `HttpOAuthAdapter` 는 Google 인가 URL, code 교환, userinfo 정규화만 남긴다. redirect URI는 env 대신 `${APP_ORIGIN}/auth/callback/<provider>` 로 계산. 가짜 제공자는 v3.1.0 에서 제거(테스트 전용 어댑터는 `test/helpers.js`) |
| `ports/oauth.port.ts` | (JSDoc 주석) | `OAuthUserProfile` 모양만 유지 |
| `modules/auth/oauth-state.ts` | `src/auth/oauth-state.js` | 그대로(`APP_SECRET` 사용, TTL 10분) |
| `infra/http/cookies.ts` | `src/auth/cookies.js` | 그대로 |
| `infra/http/csrf.ts` | `src/auth/routes.js` `assertSameOrigin(request, appOrigin)` | 같은 규칙(Origin, 없으면 Referer, 둘 다 없으면 거부). Fastify 대신 표준 `Request` |
| `modules/auth/session.ts` | `src/auth/session.js` | 토큰 32바이트 → SHA-256 해시 저장, 슬라이딩 7일 / 절대 30일, 폐기. 지점(branch)·provider 목록 조회는 제거 |
| `modules/auth/guard.ts` | `src/auth/session.js` | `hasRole`(순서 비교 GUEST < MEMBER < ADMIN < SUPER_ADMIN), `isSuperAdmin` 만. 지점 권한 제거 |
| `modules/auth/service.ts` (`completeOAuthLogin`, L70~195) | `src/auth/routes.js` | 부트스트랩 관리자·PENDING 생성 흐름. `user_oauth_accounts` 테이블과 감사 로그는 제거 |
| `modules/auth/routes.ts` (L50~240, L320~350) | `src/auth/routes.js` | 쿠키 속성, state 쿠키 발급·대조·삭제, 로그아웃. SPA용 JSON 왕복 대신 서버 302 리다이렉트 |
| `infra/db/schema/admin.ts` | `migrations/0001_init.sql` | 역할·상태 값 이름과 CHECK 제약 |

### 4.2 역할·상태

wangbijib 와 같은 이름을 쓰되 필요한 단계만 둔다.

- 상태 `status`: `PENDING` · `APPROVED` · `REJECTED` · `DISABLED` (wangbijib `approval_status` 와 같음) + `DELETED`(소프트 삭제, 신규). DELETED 행은 관리자 목록·`apiGetAllUsers` 에 나오지 않고 명예의 전당 이름 표시에만 쓰인다.
- 역할 `role`: `SUPER_ADMIN` · `ADMIN` · `MEMBER` · `GUEST` 4단계. 권한 비교는 순서 하나(GUEST < MEMBER < ADMIN < SUPER_ADMIN)로 하고, "ADMIN 이상" 검사는 ADMIN·SUPER_ADMIN 모두 통과한다. GUEST 는 MEMBER 와 같은 기능을 쓰고 분류(게스트 표시)와 종료일(`expires_on`)만 다르다. 로그인 검사는 역할이 아니라 `status='APPROVED'` 로 하므로 GUEST 가 막히지 않는다. wangbijib 의 `MANAGER`·`is_super_admin` 은 두지 않는다. `VIEWER` 는 DB 역할이 아니라 로그인 없이 둘러보기 전용 가상 사용자다(아래).
- 관리 규칙(역할·상태 변경·삭제): 행위자는 ADMIN 이상, 대상의 현재 역할과 새 역할이 행위자 이하, 본인 불가, `SUPER_ADMIN_EMAILS` 대상 불가(policy 2.1).
- `SUPER_ADMIN`: `SUPER_ADMIN_EMAILS`(쉼표 구분)는 부여만 한다. 기동 시와 로그인 시 목록의 `PENDING`·`APPROVED` 사용자를 `APPROVED`·`SUPER_ADMIN` 으로 올린다(`REJECTED`·`DISABLED` 는 그대로). 목록에 없는 SUPER_ADMIN(앱에서 부여한 경우)은 건드리지 않는다. 앱에서는 SUPER_ADMIN 이 SUPER_ADMIN 을 부여·강등할 수 있다.
- 게스트 종료일 `expires_on`(YYYY-MM-DD, KST): 그날 23:59:59 KST 까지 이용 가능. "오늘" 은 프로세스 TZ 와 무관하게 UTC+9 로 계산한다(`todayKst`). 지난 GUEST 는 세션 조회·로그인에서 승인되지 않은 것으로 취급하고(`/pending?reason=expired`), 로그인·세션 연장 때의 정리(8.3)가 `DISABLED` 로 바꾸며 세션을 폐기한다. NULL 은 만료 없음(시드 게스트).

- 로그인 없이 둘러보기(v3.3.0): `GET /auth/viewer` → `llm_viewer=1`(HttpOnly·Lax, 30일) → 302 `/`(v3.11.0 부터 아래 봇 확인의 POST, 값은 서명). `currentUser` 는 세션 사용자가 없고 이 쿠키가 있으면 `VIEWER`(`{ id: null, email: '', role: 'VIEWER', viewer: true }`, `src/auth/routes.js`)를 돌려준다. RPC 는 `viewerAllowed`(`src/services/index.js`) 밖이면 200 + success:false, 화면은 `/restaurants`(상세 `/restaurants/<id>` 포함)·`/wheel`·`/lunch-mate`(v3.6.0)·`/hall-of-fame`(v3.4.0) 만(나머지 메뉴 주소는 302 `/restaurants`), `/avatar/*` 는 401. `apiGetRestaurants` 는 둘러보기에 `created_by` 를 null 로. `apiGetHallOfFame` 은 둘러보기에 사람을 가린다(`maskHallOfFameUsers`: `email` → `anon-N`, `name` → 요청마다 섞은 "형용사 동물" 별명(16×24 조합, 서로 다름), `avatar` 동물 이모지, 부서·사진·게스트/탈퇴 없음, 숫자·순위 그대로). 화면은 사진 대신 `user.avatar` 를 보이고, 머리에 "둘러보기에서는 이름과 사진을 가리고 랜덤 별명으로 보여드려요". 로그인 성공·로그아웃은 이 쿠키를 지운다. 화면: `apiGetCurrentUser.role === 'VIEWER'` 면 `isViewer` — 헤더에 "읽기 전용" 배지·눈 아이콘, 누구랑 먹지? 는 v3.6.0 부터 열림(`apiGetAllUsers`·`apiGetExcludedEmails` 는 여전히 거부라 명단이 비고, `usersByDepartment` 가 빈 "참가자" 묶음 하나(`VIEWER_GROUP`)를 만들어 직접 입력만, 섞기 옵션·전체 선택·명단 칩 숨김 → 기본 랜덤. 전에는 탭 흐리게·`disabled`. 명예의 전당은 v3.4.0 부터 열림). "현재 참여 인원" 은 직접 추가한 사람도 센다(전에는 분모만), 프로필 팝업은 등급·리뷰/찜 수·마이페이지 없이 "둘러보는 중" 과 "리뷰·찜·식당 추가·수정은 로그인하면 할 수 있어요."(v3.6.2, 볼 수 있는 메뉴 나열은 뺌) 와 [로그인하기](로그아웃 폼 → `/login`), 식당 상세는 기존 읽기 전용 모달(`openReadOnlyModal`: 리뷰 작성·찜·수정·위치 수정 없음), 식당 추가 버튼은 기존대로 이메일이 없으면 숨김, 찜 누르면 "로그인이 필요합니다.". 로그인 화면에 공개 서비스 소개 문구와 [로그인 없이 둘러보기 👀](아래 메뉴 안내 문구는 v3.6.2 에서 뺌). 링크 미리보기(v3.3.1): 링크는 `/login` 으로 넘어가므로 `login.html` 에 `<title>룰루랄라 뉴슐랭 가이드</title>`·description·Open Graph(`og:title`·`og:description`·`og:url`·`og:image` 1200×630 `web/assets/og.png`, 아이콘·앱 이름·소개 문구만 — v3.4.0 에서 방사형 원판 무늬 제거)·`twitter:card`. 카톡은 이미지가 절대 주소여야 해서 `{{origin}}` 을 서버가 `APP_ORIGIN` 으로 채운다(`handleAuth` `/login`). 카톡은 이미지를 주소로 캐시하므로 이미지 주소에 `?v=<앱 버전>` 을 붙인다(빌드가 `login.html` 의 `APP_VERSION` 을 채움, v3.4.1). 카톡·슬랙은 미리보기를 캐시하므로 바꾼 뒤에는 카카오 공유 디버거로 초기화한다([CHANGELOG.md](../CHANGELOG.md) v3.3.1).
- 봇 확인(v3.11.0, Cloudflare Turnstile): 로그인 화면의 두 버튼은 한 폼(`<form method="post">`)의 `formaction` 버튼(`/auth/google`·`/auth/viewer`)이다. `TURNSTILE_SITE_KEY`·`TURNSTILE_SECRET_KEY` 가 둘 다 있으면 `handleAuth` 가 `<!--turnstile-->` 블록(위젯 `data-appearance="interaction-only"`·Managed, `api.js`, 버튼 막기 스크립트)을 남기고 `{{turnstileSiteKey}}` 를 채운다. 위젯이 통과(`onCheckOk`)해야 버튼이 켜지고, 만료·오류면 다시 막고 안내한다. 서버는 `POST /auth/google`·`POST /auth/viewer` 에서 같은 출처(`assertSameOrigin`, 아니면 403)와 폼의 `cf-turnstile-response` 를 `siteverify` 로 확인(`verifyTurnstile`, `remoteip` = `CF-Connecting-IP`)해 실패·오류면 302 `/login?check=failed`(화면이 "확인에 실패했었어요" 안내). 통과하면 Google 은 기존 OAuth 시작, 둘러보기는 `llm_viewer=<만료 epoch초>.<HMAC-SHA256("viewer:"+만료, APP_SECRET)>`(30일)를 준다. `currentUser` 는 서명·만료를 검사해(`isValidViewerCookie`, timingSafeEqual) 맞을 때만 `VIEWER`. `GET /auth/google`·`GET /auth/viewer` 는 302 `/login`. 키가 없으면(테스트·CI 스모크) 위젯 없이 토큰 없는 POST 도 통과. 로컬은 `.env.example` 의 Cloudflare 공식 테스트 키. CSP 는 `frame-ancestors` 만이라 Turnstile 스크립트·iframe 에 추가 설정이 없다. 테스트 `test/auth.test.js`(켜짐: 위젯·토큰 없음/거절 → 실패·통과 → 쿠키/Google·GET 302·교차 출처 403, 꺼짐: 위젯 없음), `test/rpc.test.js`(위조·만료 늘린 쿠키 거부).

### 4.3 로그인 흐름

```
브라우저 GET /  ──(세션·둘러보기 쿠키 없음)──▶ 302 /login
/login: env 에 키가 있는 제공자 버튼과 안내 문구만 렌더 (4.5)
GET /auth/:provider
  → state 발급, Set-Cookie llm_oauth_state (HttpOnly, Lax, 10분)
  → 302 제공자 인가 URL
GET /auth/callback/:provider?code&state
  1. state HMAC·만료 검증 + 쿠키 값과 일치 확인, state 쿠키 삭제
  2. code 교환 → profile {provider, providerUserId, email, emailVerified, name}
  3. email 이 없거나 emailVerified=false → 302 /pending?reason=no_email
  4. users 에서 email 로 조회
     - 없음: SUPER_ADMIN_EMAILS 에 있으면 APPROVED·SUPER_ADMIN 으로, 아니면 PENDING·MEMBER 로 생성
             (name = profile.name, department_id·team_id = NULL → 화면 'Not Assigned')
     - 있음: provider, provider_user_id, photo_url, last_login_at 갱신. DELETED 면 PENDING·MEMBER 로 되돌림.
             첫 로그인(last_login_at NULL)이고 이름이 이메일 앞부분(사전 등록 시 이름 비움)이면 Google 이름으로 교체
  5. status != APPROVED → 302 /pending?reason=<status 소문자>, 종료일 지난 GUEST → reason=expired  (세션 발급 안 함)
  6. 세션 생성, Set-Cookie llm_session → 302 /
POST /auth/logout (Origin 검사) → 세션 revoked_at 기록, 쿠키 삭제 → 302 /login
```

- state 검증 실패, 제공자 오류 응답, code 교환 실패는 모두 302 `/login` 이다(세션 없음).
- 개발용 가짜 로그인(Fake, `/auth/fake`)은 v3.1.0 에서 제거했다. 로컬도 Google 로 로그인한다. 테스트는 `test/helpers.js` 의 `testGoogleAdapter`(code = 이메일)를 `createHandler({ adapters })` 로 주입한다(런타임 코드에는 없음).

- 사용자 식별 키는 검증된 이메일이다. 계정 연결(linking) 기능은 없다. 같은 이메일이면 제공자가 달라도 같은 사용자다.
- 쿠키: `llm_session` = 원문 토큰. `HttpOnly; SameSite=Lax; Path=/; Max-Age=30일`, `APP_ORIGIN` 이 `https` 이면 `Secure`.
- 요청마다 `sessions` 를 토큰 해시로 조회하고 사용자 `status=APPROVED` 를 확인한다. 하루 이상 지나면 `expires_at` 을 슬라이딩 연장한다.
- 만료·폐기 세션 정리: 로그인 성공·슬라이딩 연장 때 `expires_at`·`absolute_expires_at` 이 지났거나 `revoked_at` 이 있는 `sessions` 행을 삭제한다(8.3, 실패해도 요청은 성공).
- 인증 실패 시: HTML 요청은 302 `/login`, RPC는 401 JSON(shim이 `/login` 으로 이동).
- 상태 변경 요청(`POST /api/rpc/*` 전부, `POST /auth/logout`)은 Origin 검사를 한다. 허용 origin은 `APP_ORIGIN` 하나다. RPC는 읽기도 POST라 전부 검사한다.
- 인증 없이 열리는 경로: `/login`, `/auth/*`, `/pending`, `/privacy`, `/healthz`, `/assets/*`, `/favicon.ico`.

### 4.4 제공자 활성화 규칙

| 제공자 | 활성 조건 | 요청 scope / 동의항목 |
|---|---|---|
| Google | `GOOGLE_CLIENT_ID` 와 `GOOGLE_CLIENT_SECRET` 모두 설정 | `openid email profile`, `prompt=select_account` |

### 4.5 로그인 화면 (`web/login.html`)

카드 맨 위 가운데에 로고(`/assets/favicon.svg`, 60px, 제목이 바로 아래 있으므로 장식 `alt=""`), 그 아래 제목. `pending.html`·`error.html` 도 같은 자리에 같은 로고를 둔다. 카드는 화면 가운데, 좁은 화면에서는 좌우 16px 여백(`body` padding).

| 블록 | 모양 |
|---|---|
| Google | 작은 회색 제목 "간편 로그인"(양옆 가는 선) 아래 전체 폭 버튼: 인라인 SVG 4색 "G" 로고(20px, `aria-hidden`) + 글자 `Google`, 흰 배경·회색 테두리·어두운 글자, hover 회색 배경, focus 주황 외곽선. 접근 가능한 이름은 `aria-label="Google 계정으로 로그인"`. 외부 이미지·아이콘 폰트를 쓰지 않는다 |

- 활성화된 제공자의 버튼과 문구만 렌더한다. 하나만 켜져 있으면 그 버튼 하나와 그 문구만 보인다. `login.html`·`pending.html` 은 각 블록을 `<!--google-->…<!--/google-->` 처럼 주석으로 감싸고, 서버가 남길 블록만 남긴다.
- 제공자별로 로그인을 막는 검증은 없다(예전 "멤버 로그인 (회사 Google 계정 사용)" 안내는 지웠다). 게스트가 개인 gmail로 Google 로그인해도 되고, 판단은 4.3 승인제 규칙(이메일 일치 → 승인, 불일치 → PENDING) 하나로만 한다.
- `/pending?reason=...` 화면 문구: `pending` "관리자 승인 대기 중입니다", `rejected` "가입이 거절되었습니다", `disabled` "비활성화된 계정입니다", `no_email` "이메일 인증이 완료된 계정으로 다시 로그인해 주세요", `expired` "이용 기간이 종료되었습니다. 관리자에게 문의해 주세요."(종료일 지난 게스트). 모두 [다른 계정으로 로그인] 링크(`/login`)를 둔다.

기동 거부 조건(`src/env.js`, `NODE_ENV=production` 일 때): Google 키 없음, `APP_SECRET` 32자 미만, `APP_ORIGIN` 이 `https://` 가 아님, `SUPER_ADMIN_EMAILS` 비어 있음. 위반 항목을 한 줄로 모두 로그에 남기고 모든 요청을 500 으로 응답한다(v3: 요청마다 env 를 읽음). `APP_SECRET` 은 개발 환경에서도 필수다(v3, isolate 마다 값이 달라지면 OAuth state 가 깨지므로). Google 키도 개발 환경에서 필수다(v3.1.0, 로그인 수단이 Google 하나뿐이라 없으면 "설정 거부: Google 로그인 키 없음").

---

## 5. 프론트 이식

1. 레거시 `src/*.html` 13개를 `web/` 로 복사한다.
2. 서버 시작 시 `web/index.html` 을 읽어 다음을 치환하고 결과 문자열을 메모리에 둔다(빌드 단계 없음).
   - `/<\?!=\s*include\('([\w-]+)'\);?\s*\?>/g` → `web/$1.html` 내용
   - `/<\?!=\s*BASE_WEBAPP_URL\s*\?>/g` → `/`
   - `/<\?!=\s*APP_VERSION\s*\?>/g` → `package.json` 의 `version`(서버 시작 시 한 번 읽음). `javascript.html` 은 `const APP_VERSION = "v<?!= APP_VERSION ?>";` 로 받고 헤더·튜토리얼이 표시한다. 버전은 `package.json` 한 곳에서만 관리한다
   - 부서 순서는 주입하지 않는다. `web/department-order.html`(include 한 줄)의 `departmentOrderOf(allUsers)` 가 `apiGetAllUsers` 의 `deptOrder`(DB `departments.sort_order`)로 순서를 만들고 `makeDepartmentCompare(order, teamOrderOf(allUsers))` 로 정렬한다(팀 순서는 `teamOrder`, v3.1.0). 그래서 관리자 설정에서 순서·이름을 바꾸면 `allUsers` 를 다시 받는 즉시 누구랑 먹지? 에 반영된다(새로고침 없음). 규칙: 순서 있는 부서(`/` 앞) 순 → 나머지 가나다순 → `Not Assigned`·`Guest` 맨 뒤, 같은 부서 안에서는 직속 먼저 그다음 팀 `sort_order` 순(순서 없는 팀은 뒤에 가나다순), 공백 무시. 누구랑 먹지? 부서 그룹(`usersByDepartment`)이 쓴다(레거시는 `.sort()` 코드 단위 순). Dev Mix 의 개발 부서 판정(`includes`)과는 무관하다.
   - `<head>` 바로 뒤에 `<meta charset>`, viewport meta, `<title>뉴슐랭 가이드</title>` 를 넣는다(레거시 `doGet` 의 `setTitle`·`addMetaTag` 대체).
   - `web/index.html` 이 없으면 서버는 기동하되 `GET /` 가 503(공통 오류 화면, 7장)을 준다. `createApp({ webDir })` 로 경로를 바꿀 수 있다(테스트 픽스처용).
3. `index.html` 의 `<?!= include('javascript'); ?>` 바로 앞에 `<?!= include('gas-shim'); ?>` 한 줄을 추가한다.
4. `web/gas-shim.html`:

```html
<script>
  // google.script.run 호환: 레거시 javascript.html 을 고치지 않고 RPC로 연결
  (() => {
    const call = (name, args, ok, fail) =>
      fetch('/api/rpc/' + name, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args }),
      })
        .then((r) => {
          if (r.status === 401) location.href = '/login';
          return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status));
        })
        .then(ok, fail);
    const runner = (ok = () => {}, fail = () => {}) =>
      new Proxy({}, {
        get: (_, name) =>
          name === 'withSuccessHandler' ? (fn) => runner(fn, fail)
          : name === 'withFailureHandler' ? (fn) => runner(ok, fn)
          : (...args) => call(name, args, ok, fail),
      });
    window.google = { script: { get run() { return runner(); } } };
  })();
</script>
```

5. 레거시 HTML 수정 지점. 처음에는 아래 세 곳뿐이었고, 이후 사용자 관리·화면 경로·공통 컴포넌트 작업으로 8~16번이 늘었다. 세 번째는 `formatReviewComment` 가 출력 전체를 HTML 이스케이프하는 것이다(URL 은 원문에서 찾아 따로 이스케이프, 저장형 XSS 차단, policy 3.8).
   - `LayoutHeader.html` 프로필 영역에 로그아웃 버튼(`<form method="post" action="/auth/logout">`).
   - 관리자 설정은 마이페이지에서 분리했다(8번).
6. `ModalRestaurant.html` 의 "구글 시트" 복구 안내 링크 2곳(L342, L415)은 문구를 "관리자에게 문의"로 바꾼다. 그 링크가 쓰던 `javascript.html` 의 `GOOGLE_SHEET_URL` 상수(레거시 시트 주소)와, GAS 웹앱이 iframe 안에서 돌 때 필요했던 `index.html` 의 `<base target="_top">` 도 지웠다. `web/`·`src/` 에 시트·Apps Script 주소가 없는지 `test/e2e.test.js` 가 검사한다. `BASE_WEBAPP_URL` 은 헤더 로고 링크(`/`)로 아직 쓰여 남겨 둔다.
   - 위치 정보 수정: 위 "관리자에게 문의" 문구 2곳(보기 화면 위치 칸, 수정 화면 지도 위)은 [위치 정보 수정하기] 버튼으로 바꿨다(읽기 전용 모드에서는 숨김, 지도가 없는 빈 상태에도 보임). 누르면 식당 모달 위에 두 번째 모달(`z-[70]`, `ModalAlert` 의 `z-[10000]` 아래)이 열린다: 따라 하기 5단계(1. Google 지도에서 식당 검색 + "Google 지도 열기" 새 탭 링크 `https://www.google.com/maps/search/?api=1&query=<식당 이름>`, `rel="noopener noreferrer"` / 2. **공유** / 3. **지도 퍼가기** (`&lt;&gt;`) / 4. **HTML 복사** / 5. 붙여넣기), "‘링크 복사’ 로 받은 주소(maps.app.goo.gl/…)는 사용할 수 없습니다." 안내, textarea(placeholder `<iframe src="https://www.google.com/maps/embed?pb=…"></iframe>`), 입력 즉시 검사 문구, 통과하면 미리보기, [저장](통과 전 비활성)·[취소], 값이 있으면 [위치 정보 삭제]. 브라우저 검사는 `javascript.html` `#map-embed` 블록(`src/mapEmbed.js` 의 사본, `test/map-embed.test.js` 가 같은 표로 둘 다 검사). Esc·바깥 클릭은 위 모달만 닫는다. 저장하면 새로고침 없이 열린 모달과 식당 목록의 `mapUrl` 을 바꾼다. 지도 iframe 은 모두 `:src="restaurantMapSrc(r)"`(검사 통과한 주소, 아니면 검색 임베드)·`loading="lazy"`·`referrerpolicy="no-referrer-when-downgrade"` 이고 `v-html` 은 쓰지 않는다.
7. CDN(Tailwind, Vue, Phosphor, snapdom)은 그대로 쓴다.
8. 관리자 설정 화면 `web/ViewAdmin.html`(신규, `index.html` 에 include 한 줄). 본문 위 가로 탭 사용자 관리(`/admin`, 승인 대기 수 배지)·부서·팀 관리(`/admin/org`)·기본 제외 인원(`/admin/excluded`). `role=tablist/tab/tabpanel`, `aria-selected`, ←→ 로 이동, 활성 탭은 주황 글자 + 주황 밑줄, 비활성은 회색, 좁은 화면에서는 탭 줄만 가로 스크롤(`overflow-y-hidden`, 회색 구분선은 안쪽 그림자로 그려 음수 여백 없이 1px 넘침을 없앰, 포커스 표시는 안쪽 링). 탭은 `v-show` 로 바꾸며 데이터는 공유하므로 한 탭의 변경이 다른 탭에 그대로 보인다. 진입은 헤더 프로필(아바타) 바로 왼쪽의 톱니바퀴 아이콘 버튼(`ph ph-gear`, ADMIN 이상만, `aria-label`·`title` "관리자 설정", 40px, 관리자 화면일 때 탭과 같은 주황 배경). 메뉴 탭은 4개 그대로이고, 기존 `currentTab` 값 `admin`(`/admin`)으로 전환. 마이페이지에는 내 정보·나의 리뷰·찜 리스트만 남는다. 섹션:
   - 사용자 관리: [사전 계정 등록] 버튼, 승인 대기 목록(PENDING 만, 가입 최근 순 `approvalQueue`. [승인] → 승인 폼에서 역할·종료일 선택, [거절]. 탭 배지는 이 수), 전체 사용자 표(이름·이메일·부서·팀·역할·상태·종료일·관리). 두 표 모두 이름 왼쪽에 24px 원형 프로필 이미지(`thumbnailPhotoUrl`, `alt=""` 장식, `loading="lazy"`, `referrerpolicy="no-referrer"`, 이름과 `inline-flex` 한 줄이라 줄바꿈 없음, v3.1.0). Google 사진이 깨지면 `javascript.html` 의 전역 error 리스너가 `/avatar/fallback.svg` 로 바꾼다. 전체 표는 기본으로 활성·비활성만 보이고(`adminUserList`), 제목 줄 오른쪽 체크박스 "삭제 포함"·"승인 거절 포함"(기본 해제, 탭을 옮겨도 유지, 새로고침하면 해제)으로 삭제·거절 행을 더한다. 제목의 인원 수는 지금 보이는 행 수. 거절된 사람의 재승인은 "승인 거절 포함" 을 켠 뒤 케밥 [다시 승인]. 삭제 행은 흐리게(`opacity-50`) 읽기 전용이다(역할 드롭다운·종료일 버튼·케밥 없음). 표는 내부 세로 스크롤 없이 페이지 스크롤로 보고(가로로 넓으면 표 상자만 가로 스크롤, `overflow-y-hidden`), 머리는 고정하지 않는다(가로 스크롤 상자 안에서는 페이지 기준 sticky 가 걸리지 않음). 관리 열을 뺀 모든 열에 `AppSortHeader` 정렬: 문자열 가나다순, 부서는 조직 순서, 팀은 부서 순서 다음 이름, 역할은 GUEST<MEMBER<ADMIN<SUPER_ADMIN, 상태는 활성<비활성<삭제<거절, 종료일은 날짜순, 빈 값은 방향과 무관하게 맨 뒤, 같으면 이름순(`#admin-sort` 블록의 `sortAdminUsers`, `test/admin-sort.test.js`). 정렬 상태는 탭을 옮겨도 유지되고 주소에는 넣지 않는다. 승인 대기 표는 정렬 없이 같은 머리 모양. `manageable` 행만 역할 드롭다운(`AppSelect`, 자기 역할 이하). 관리 열은 케밥(⋮) 버튼 하나(`AppMenu`)이고 메뉴에는 그 행에서 가능한 것만 나온다: [수정](`editable`, 이름·부서·팀, 관리 가능하면 역할·종료일), [비활성화]/[다시 승인]/[승인](`manageable`, 상태에 따라), 구분선 아래 빨간 [삭제](`manageable`, 확인창 "작성한 리뷰는 남습니다"). 할 수 있는 것이 없는 행에는 케밥을 그리지 않는다(`adminUserActions`). 승인 대기 표의 [승인]/[거절] 은 버튼 그대로. 승인·수정·사전 등록은 `ModalAlert` 와 같은 틀의 작은 폼 하나를 모드만 바꿔 쓴다. 부서·팀은 `AppCombobox`(옵션은 `apiAdminListOrg`, 팀 옵션은 고른 부서의 팀, 부서를 바꿔 팀이 그 부서에 없으면 팀을 비움, 목록에 없는 이름은 "새로 추가" 로 보내 서버가 만든다), GUEST 를 고르면 `<input type="date">` 종료일이 필수로 나온다. GUEST 종료일이 없으면 "종료일 미지정"(빨강), 7일 이내면 주황으로 표시. 모바일(md 미만)에서는 두 표 대신 식당 리스트와 같은 카드 목록(v3.1.0, `md:hidden`/`hidden md:block`, 같은 computed 목록·핸들러): 1줄 프로필·이름·역할(드롭다운 또는 배지)·상태 배지, 오른쪽 위 케밥, 2줄 이메일(말줄임), 3줄 부서 · 팀·`DEV` 배지(`apiAdminListUsers` 의 `isDev`)·게스트 "종료 날짜"(버튼). 승인 대기 카드는 이름·로그인 수단, 이메일, [승인]·[거절]. 정렬은 카드 위 `AppSelect`(기본 순서 + 열마다 오름/내림, `adminUserSortChoice` 가 표와 같은 `adminUserSort` 를 읽고 씀). 390px 에서 가로 스크롤이 없도록 헤더 메뉴 버튼 간격은 md 미만에서 0(`md:space-x-2`).
   - 부서·팀 관리: 부서 행(⋮⋮ 핸들·이름·`DEV` 배지·인원 수·케밥[수정, 팀 추가, 삭제]) 아래에 팀 세로 목록(행마다 ⋮⋮ 핸들·이름·`DEV` 배지·인원 수·수정·삭제, 팀이 없으면 "팀 없음"). 순서 변경(v3.1.0, 전에는 부서 ↑↓ 버튼·팀 가로 칩): 핸들은 `<button type="button" aria-label="<이름> 순서 변경" style="touch-action: none">`(`ph-dots-six-vertical`), 핸들에서만 끌기가 시작된다. 의존성 없이 pointer events(`setPointerCapture`, 4px 넘게 움직여야 끌기)라 마우스·터치가 같고, 놓일 자리는 행 위/아래 3px 주황 선(빈 부서의 팀 칸은 주황 테두리), 끄는 행은 흐리게. 놓으면 화면을 먼저 바꾸고 저장, 실패하면 원래 순서로 되돌리고 오류 알림. 팀을 다른 부서의 팀 목록(또는 "팀 없음" 칸·부서 머리)에 놓으면 부서 이동 확인창(policy 2.3). 키보드: 핸들에 포커스 후 ↑/↓ 로 한 칸(같은 저장 경로), 이동 후 포커스 유지. 팀이 부서의 처음/끝에서 ↑/↓ 하면 이웃 부서의 끝/처음으로 옮기며 확인창을 띄운다(케밥 "부서 이동" 항목 대신). 코드는 `javascript.html` 의 `startOrgDrag`·`moveOrgDrag`·`endOrgDrag`·`onOrgHandleKey`·`moveDeptTo`·`moveTeamTo`. 팀 칩의 `DEV` 는 개발로 판정되는 팀(자체 체크 또는 부서 승계)에 붙는다. 추가·수정은 `ModalAlert` 틀의 작은 폼(이름 + "개발 조직" 체크박스. 부서가 개발 조직이면 팀 폼의 체크박스는 체크된 채 비활성이고 "부서 설정을 따릅니다." 를 보이며 팀 저장값은 그대로 둔다), 삭제는 확인창. 소속 인원이 있으면 서버 메시지("소속 인원 N명을 먼저 …")를 알림으로 보인다. 변경이 성공하면 조직 목록·관리자 사용자 표·`allUsers`(`refreshAllUsers`)를 다시 받는다.
   - 기본 제외 인원 관리: 저장은 그대로 이메일 기준(`apiSaveExcludedEmails`, 추가·해제 즉시 저장 + 실패 시 롤백)이고 화면만 바꿨다. 이름 칩(`allUsers` 에서 이메일로 찾음, `title` 에 이메일, 동명이인은 이메일 앞부분 덧붙임, 목록에 없는 이메일은 흐린 칩) + x 버튼(`aria-label="<이름> 제외 해제"`), `AppCombobox`(`allowCreate=false`, 옵션 `{value: 이메일, label: 이름, sub: '부서 · 이메일'}`, 이름·부서·이메일 부분 일치, 고르면 바로 추가하고 입력을 비움). 레거시의 이메일 직접 입력과 해제 확인창은 없앴다.
   - 레거시 "관리자 이메일 설정"·"게스트 관리" 섹션과 그 상태·함수는 삭제했다. 데이터는 화면 진입 시(`currentTab === 'admin'`) `apiAdminListUsers`·`apiAdminListOrg` 로 불러온다.
9. 명예의 전당: `hofUsers` 가 서버가 붙인 `name`·`department`·`thumbnailPhotoUrl` 을 우선 쓰고 `allUsers` 매칭은 폴백으로만 쓴다. 게스트 제외 필터를 없앴고, 이름을 알 수 없는 작성자만 빠진다. `inactive` 면 이름 옆에 작게 "(탈퇴)" (`ViewHallOfFame.html` 3곳).
10. 메뉴 경로: `javascript.html` 의 `VIEW_PATHS`(`list` `/restaurants`(v3.7.0, 전에는 `/`), `wheel` `/wheel`, `lunchmate` `/lunch-mate`, `halloffame` `/hall-of-fame`, `mypage` `/mypage`, `admin` `/admin`) + 관리자 탭 `ADMIN_TAB_PATHS`(`users` `/admin`, `org` `/admin/org`, `excluded` `/admin/excluded`). 최초 로드 시 `location.pathname` 으로 `currentTab` 을 정하고, `currentTab`·`adminTab` 에 건 watch 하나가 `history.pushState`(같은 경로면 생략), `popstate` 가 복원한다. 관리자가 아닌 사용자가 `/admin` 으로 들어오면 사용자 정보를 받은 뒤 `/restaurants` 로 바꾼다. 로그인 후에는 원래 경로가 아니라 `/restaurants` 로 간다. 식당 상세 모달(v3.7.0)은 `/restaurants/<id>`: 열 때(`openModal`·`openReadOnlyModal` → `pushRestaurantPath`) 기록을 하나 쌓고(state `restaurantModal`), 닫으면 `history.back()` 으로 연 메뉴 주소로 돌아간다. 뒤로 가기(`popstate`)는 모달을 닫고, 앞으로 가기로 상세 주소가 되면 다시 연다. 그 주소로 바로 들어오면 첫 데이터 로드 뒤 모달을 열고(`pendingRestaurantId`, 메뉴는 식당 리스트), 닫으면 `replaceState` 로 메뉴 주소. 없는(삭제된) 식당 id 면 `/restaurants` 로 바꾼다. 그 밖의 화면 안 상태(마이페이지 하위 탭)는 경로로 만들지 않는다.
11. 프로필 사진: 템플릿은 고치지 않았다. 서버가 `profileUrl`·`thumbnailPhotoUrl` 을 항상 채우고(2.3), 깨진 Google 사진은 `javascript.html` 맨 앞의 전역 `error` 리스너가 처리한다.
12. 공통 드롭다운 `web/AppSelect.html`(신규, `index.html` 의 `gas-shim` 다음·`javascript` 앞에 include 한 줄. 순서는 `AppSelect` → `AppMenu` → `AppCombobox` → `AppSortHeader` → `department-order` → `javascript`, `createApp(...).component('AppSelect', AppSelect)`, 템플릿에서는 `<app-select>`). API: `v-model`, `options`(`[{value,label,class?}]` 또는 문자열 배열, `class` 는 라벨 배지 색), `disabled`, `placeholder`, `align`(`left`|`center`), `size`(`sm`|`md`), `uniformWidth`(버튼 안에 모든 옵션 라벨을 한 grid 칸에 겹쳐 두고 고른 것만 보이게 해 버튼 폭을 가장 긴 옵션에 맞춤, 숨긴 라벨은 `invisible`·`aria-hidden`), `borderless`(테두리·배경 없이 배지+화살표만, hover `bg-gray-100`, 키보드 focus 는 `focus-visible` 주황 링). 관리자 표 역할 열은 `uniformWidth`·`borderless` 를 켜 행마다 폭·화살표 위치가 같다(폼의 역할 선택은 `w-full` 이라 그대로). 목록은 `<Teleport to="body">` + `position: fixed`(z-index 10001, 모달 10000 위)로 버튼 아래(공간이 모자라면 위)에 띄우고 좌우는 뷰포트 안으로 맞춘다. 스크롤·리사이즈·바깥 클릭·Tab·Esc 로 닫는다. 키: Enter/Space/↓/↑ 열기, ↑↓·Home·End 이동, Enter/Space 선택. 포커스는 버튼에 두고 `aria-activedescendant` 로 항목을 가리킨다. 적용: 관리자 설정 표의 역할 드롭다운(가운데 정렬)과 사용자 폼의 역할 선택. 앱의 네이티브 `<select>` 는 이 둘뿐이었다.
13. 케밥 메뉴 `web/AppMenu.html`(신규, include 한 줄, `.component('AppMenu', AppMenu)`, 템플릿에서는 `<app-menu>`). props: `items`(`[{label, icon?, danger?, onSelect}]`), `label`(버튼 `aria-label`). 띄우기·닫기·키 처리는 `AppSelect.html` 의 `useAppPopup`·`appPopupPlace`·`appPopupKey` 를 같이 쓴다(복사 없음). 버튼 오른쪽 가장자리에 맞춰 왼쪽으로 펼친다(`align='right'`). `role="menu"`/`menuitem`, `danger` 항목 앞에 구분선. 목록 안 스크롤만 직접 맞추고(`scrollIntoView` 는 바깥 표까지 스크롤해 팝업을 닫으므로 쓰지 않음), 연 직후 200ms 안의 바깥 스크롤(반쯤 가려진 버튼을 누를 때 브라우저가 맞추는 스크롤)은 무시한다.
14. 식당 리스트: 상호명 검색 입력은 카드 맨 위에 항상 보이고(v3.1.0, 전에는 접힘 영역 안), 그 아래 "필터" 바(전에는 "검색 및 필터")만 접었다 편다. 필터는 항상 접힌 채 시작한다(레거시는 데스크톱에서 로딩 후 펼침). 바 전체가 `<h3><button aria-expanded aria-controls="list-filter-panel">` 이고 검색 입력은 바 밖이라 클릭·타이핑이 토글과 겹치지 않는다. 접혀 있을 때 적용 중인 조건 수(`activeFilterCount`: 카테고리·태그·최소 별점·최대 가격·찜·내 리뷰·리뷰 대기. 검색어는 늘 보이므로 v3.1.0 부터 세지 않음)를 "N개 적용 중" 배지로 보인다. 결과 번호는 정렬·필터 결과 기준 전체 순번(`listRowNumber`, 데스크톱 표에만. 모바일 카드는 v3.1.0 부터 번호 없음), 범위는 `listRangeLabel` → `1–30 / 1,124개`(0개면 `0개`), 둘 다 `javascript.html` 맨 앞 `#list-range` 블록의 순수 함수. 데스크톱 표는 맨 앞 "No." 열(`grid-cols-[2.5rem_repeat(12,minmax(0,1fr))]`), 모바일 카드는 상호명 앞에 작게. 범위는 상단 페이지 바(데스크톱 왼쪽, 모바일 페이지 번호 아래). 필터 패널 안 "총 N개의 매장이 검색되었습니다" 는 레거시 그대로 둔다. 검색어·필터(카테고리·태그·별점·가격·찜·내 리뷰·리뷰 대기)가 바뀌면 1쪽으로 돌아간다(v3.2.0, 전에는 카테고리·태그만 — 뒤쪽 쪽에서 검색하면 빈 목록으로 보였다).
15. 콤보박스 `web/AppCombobox.html`(신규, include 한 줄, `.component('AppCombobox', AppCombobox)`, 템플릿에서는 `<app-combobox>`). props: `v-model`, `options`(문자열 또는 `{value,label,sub}`), `placeholder`, `allowCreate`(기본 true), `maxlength`, `disabled`. `id`·`aria-label` 등은 입력에 붙는다. 열면 전체 목록, 입력하면 대소문자·공백 무시 부분 일치로 거르고, 같은 값이 없으면 맨 아래 주황 `"입력값" 새로 추가`(ph-plus). 고른(확정한) 값만 v-model 에 반영하고, 고르지 않고 벗어나면 원래 값으로 돌아간다. 빈 채로 Enter 또는 x 버튼이 지우기. 한글 조합 중 Enter 무시, Esc 는 목록만 닫고 모달로 전파하지 않는다. 띄우기는 `useAppPopup`·`appPopupPlace`·`appPopupKey`·`appPopupStyle` 공용(모달 위, 잘리지 않음). ARIA: `role=combobox`·`aria-expanded`·`aria-controls`·`aria-autocomplete=list`·`listbox`/`option`·`aria-activedescendant`. 거르기·Enter 판정은 순수 함수(`appComboRows`·`appComboEnter`)로 테스트한다.
16. 정렬 토글 `web/AppSortHeader.html`(신규, include 한 줄, `.component('AppSortHeader', AppSortHeader)`, 템플릿에서는 `<app-sort-header>`). props: `v-model`(`{key, dir}`, `dir` 은 `desc`·`asc`·`null`), `sortKey`, `label`(슬롯으로 대체 가능). `<button>` 하나만 그리고 칸의 배치·hover 색은 부모가 정한다. 순환은 레거시 식당 리스트와 같다: 다른 열 → 내림, 다시 → 오름, 다시 → 기본. 아이콘 `ph-arrows-down-up`(회색, 비활성)·`ph-caret-down`·`ph-caret-up`. 표(`th`)에서는 부모가 `:aria-sort="appAriaSort(state, key)"` 를 단다. 식당 리스트 머리도 이 컴포넌트로 바꿨고, 기존 `sort {field, order}` 상태는 `listSort` 계산 속성으로 이어 붙여 정렬 드롭다운(`setSort`)·방향 버튼(`getSortIcon`)이 같은 순환 함수(`appNextSort`·`appSortIcon`)를 쓴다.
17. 식당 모달 메뉴(v3.1.0): 보기 화면 메뉴 정보는 앞 3개만 보이고(대표 메뉴 먼저, 그다음 등록 순 — 기존 `sortedMenus` 순서), 나머지가 있으면 텍스트 버튼 `더보기 (+N)` → 펼친 뒤 `접기`(`<button type="button" aria-expanded>`, `text-xs text-orange-600 hover:underline`). 버튼 줄만 가운데 정렬(`mx-auto`)하고 텍스트 오른쪽에 작은 `ph-caret-down`(`aria-hidden`)을 두어, 펼치면 `rotate-180` 으로 위를 향한다. 3개 이하면 버튼 없음, 모달을 열 때마다 접힘. 개수 계산은 `javascript.html` 의 `#menu-preview` 블록 `menuPreview`(순수 함수, `test/menu-preview.test.js`). 수정 화면 메뉴 입력은 접지 않고 `n/15` 를 보이며, 15개면 [메뉴 추가] 비활성 + "메뉴는 최대 15개까지 등록할 수 있습니다.". 상한 숫자·문구는 `src/services/menu.js` 한 곳에 두고 `scripts/build.js` 가 index 조립 때 넣는다(`APP_VERSION` 과 같은 방식). 식당 리스트 툴팁 메뉴 줄은 원래부터 앞 3개만 한 줄로 보여(마우스 오버 전용이라 버튼 없음) 그대로 둔다.
18. 명예의 전당 상위 3명(v3.1.0): md 이상은 2-1-3 시상대 배치에 바닥 정렬(`md:items-end`), 위쪽 여백으로 높이가 1위 > 2위 > 3위(`md:pt-16`·`md:pt-12`·기본). 2위(은)는 `slate` 테두리·배경·번호(`bg-slate-500`)로 대비를 올리고 3위(동) 번호는 `bg-orange-200 text-amber-800` 로 한 단계 연하게. 1위 색은 그대로. 모바일은 지금처럼 1-2-3 세로 나열.
19. 오늘 뭐먹지? 원판(v3.1.0, `ViewWheel.html`): 캔버스에 회전 0 으로 그리고(devicePixelRatio 반영, 칸 색 주황-500·주황-100·흰 3색 반복 — 마지막 칸이 첫 칸과 같으면 바꿈, 경계마다 흰 못) 회전은 `#wheelDisc` 의 CSS `transform` 을 `spinWheel` 이 매 프레임 바꾼다(easeOutCubic 5.2초, 5~6바퀴 + 한 바퀴 안 균등 무작위). 핀은 HTML SVG 물방울(머리 중심 14,14 가 회전 축)이고, 칸 경계 못이 핀을 밀었다 놓으면 감쇠 스프링으로 돌아온다(`wheelPinStep`, 강성 420·감쇠 9, 범위 −12~30°, 1ms 소스텝이라 프레임레이트 무관). 닿음은 그림 그대로 계산한다(v3.4.2): 핀 모양(머리 원 r=11 + 끝 (0,32) 원뿔, `wheelPinDist`)과 못(링 반지름 `WHEEL_PEG_RING`=187, 지름 `wheelPegRadius` 3.5/2 — 그리는 값과 같은 상수)을 화면 크기·핀 위치(`wheelGeomOf`)로 맞춰, 못이 핀 테두리에 닿는 만큼만 민다(`wheelPegHit`). 전에는 고정 밀림 각도라 못이 핀보다 먼저 튕겨 둘 사이가 떠 보였다. 멈춘 자리에서 못이 핀을 누르고 있으면 원판이 0.38초 되밀린다(`wheelRockBack`, 못이 핀에서 떨어질 때까지 — 칸이 바뀔 수 있고 당첨은 되밀린 뒤 회전값). 못이 아주 촘촘해 핀이 기대 선 채면 1.5초 뒤 그대로 결과를 연다. 당첨은 최종 회전값으로 `wheelIndexAt`(포인터 = 위 1.5π) — 화면 포인터 칸과 같다. 라벨은 칸 방향 회전, 크기 `wheelFontSize`(15~9px, 너무 좁으면 생략), 말줄임. 가운데 허브는 장식(`aria-hidden`, 클릭으로 돌지 않음). 회전 시작은 원판 아래 [돌리기!](회전 중 비활성, `🥁 두구두구두구…`, 🥁 는 `aria-hidden`)와 결과 카드의 [다시 돌리기] 뿐. 결과는 핀이 안착하고 0.25초 뒤 원판 위에 카드만 겹쳐 뜬다(뒤 흐림 없음, 원판은 당첨 칸 강조·나머지 흐림. 카드: 식당명·카테고리·[상세 보기]·[다시 돌리기]·오른쪽 위 X `aria-label="결과 닫기"`, 포커스는 [상세 보기]. X·Esc 로 닫으면 [돌리기!] 가 다시 보이고 포커스). `prefers-reduced-motion` 이어도 원판·핀은 회전한다(돌아가는 모습이 기능의 핵심이라 레거시와 같게, v3.1.1. 아이폰 '동작 줄이기'에서 바로 결과가 뜨던 문제 수정). 🥁·결과 카드 등장 애니메이션만 끈다. 순수 함수는 `javascript.html` `#wheel` 블록(`test/wheel.test.js`). 후보 목록 줄의 X(후보에서 빼기)는 줄 높이 전체·오른쪽 끝을 덮고, 사라지는 줄(`.list-leave-active`)은 클릭을 받지 않아 연달아 눌러도 상세 모달이 뜨지 않는다(v3.2.0). 빠른 추가의 [#배달]·[#밖밥] 은 카테고리 또는 태그가 정확히 그 값인 식당을 넣는다(v3.2.0, 전에는 [배달만]·[밖밥파] — 밖밥파는 '배달' 이 들어간 태그·카테고리가 없는 모든 식당). 후보 검색창("매장 이름·태그 검색")은 한 칸에서 태그와 매장을 같이 찾는다: 드롭다운 위 "태그" 묶음에 검색어(앞 #·공백 무시)가 들어간 태그를 식당 수 많은 순 최대 5개(`wheelTagMatches`, `#wheel` 블록), [#태그 N곳 전체 추가] 를 누르면 그 태그(또는 같은 이름 카테고리) 식당을 모두 넣는다. 아래 "매장" 묶음은 기존 이름 검색. 같은 식당은 여러 태그로 넣어도 한 번만 들어간다(`addToWheel` 이 id 로 거름). 도는 동안(`isSpinning`)은 후보 추가·빼기·전체 비우기를 막는다(`addToWheel`·`removeFromWheel`·`clearWheel` 가드, 빠른 추가·검색은 `<fieldset disabled>` 로 흐리게, X 비활성). 전에는 도는 중 후보를 다 비우면 당첨 없이 결과 상태만 열려 [돌리기!] 와 결과 카드가 모두 사라졌다(v3.2.0 수정).
20. 헤더 메뉴 탭(v3.1.0, `web/LayoutHeader.html` `#gnbTabs`): md 미만은 한 줄 고정(탭 `shrink-0`·`whitespace-nowrap`, 간격 `space-x-1`)에 넘치면 가로 스크롤(`overflow-x-auto`, 스크롤바는 `stylesheet.html` `.no-scrollbar` 로 숨김, 터치 스와이프). 정렬은 `justify-content: safe center` — 들어가면 가운데, 넘치면 왼쪽부터(첫 탭이 잘리지 않음). 활성 탭은 `aria-current="page"` 이고 진입·탭 전환 때 `scrollIntoView({inline:'nearest'})` 로 보이게 한다. 오른쪽 페이드는 없음(끝 탭 글자가 잘려 보이는 것으로 충분). md 이상은 전과 같음
21. 기타 화면 조정(v3.1.0): 관리자 설정 본문 폭 `max-w-5xl` → `max-w-7xl`(좌우 여백 `px-4`), 기본 제외 인원 설명 "'누구랑 먹지?' 메뉴에서 조 편성 시 …", 누구랑 먹지? "참여 인원 선택" 줄은 md 미만에서 안내 문구가 제목 위로(`flex-col-reverse`, md 이상은 한 줄 오른쪽), 식당 수정 화면 메뉴명 입력 `min-w-0`(모바일 가로 넘침 수정).
22. 명예의 전당 식당 상세(v3.5.0, `ViewHallOfFame.html`): 맛집 랭킹·논란의 맛집·요즘 핫플 줄을 누르면 식당 상세를 읽기 전용 모달(`openReadOnlyModal`: 리뷰 작성·찜·수정 없음)로 연다. 로그인 사용자·둘러보기 모두 같다. 추억의 맛집은 사라진(비활성) 식당이라 식당 목록에 없어 누를 수 없다. v3.11.2: 식당 상세(보기·읽기 전용)를 띄운 채 `currentTab`·`adminTab` 이 바뀌면(헤더 탭 등) `closeModal({ keepHistory: true })` 로 닫고, 상세 주소 기록은 `replaceState` 로 새 메뉴 주소로 바꾼다(뒤로 가기 → 상세를 연 메뉴, 상세가 다시 뜨지 않음). 수정·추가 모드는 입력을 잃지 않게 닫지 않는다.
23. 누구랑 먹지? 결과 이미지(v3.6.1): 화면 폭이 `CAPTURE_WIDTH`(1024, 화면이 3열이 되는 lg) 보다 좁으면 결과·헤더를 복제해 화면 밖 1024px 상자에 놓고(결과 격자 `data-capture-grid` 는 3열 고정, 헤더는 모바일 배치라 로고만 남김) 그 복제본을 snapdom 으로 찍는다. 모바일에서도 PC 처럼 가로로 나오고 화면은 바뀌지 않는다. 편성 기준 버튼 "개수 기준" → "조 개수 기준".
24. 방문 통계(v3.7.1): `web/index.html`·`web/login.html` 의 `</body>` 앞에 Cloudflare Web Analytics 비컨(`static.cloudflareinsights.com/beacon.min.js`, `data-cf-beacon` 토큰은 공개 값이라 코드에 둠). 쿠키 없음. SPA 의 `pushState`(메뉴 주소·식당 상세 `/restaurants/<id>`)도 페이지 조회로 세므로 메뉴·식당별 방문은 Cloudflare 대시보드 Web Analytics 에서 본다(Pages 요청 통계는 서버에 온 요청만 셈). CSP 는 `frame-ancestors` 만이라 스크립트 허용 변경 없음. 개인정보 처리방침 5항에 "방문 통계" 추가.
25. 관리자 설정 → 방문 통계(v3.8.0, `/admin/traffic`, ADMIN 이상 — 서버 `adminOnly`, 다른 관리자 탭과 같음): `apiAdminGetTrafficStats(days ∈ 1·7·30)`(`src/services/traffic.js`)가 Cloudflare GraphQL Analytics API(`rumPageloadEventsAdaptiveGroups`, 계정 `CLOUDFLARE_ACCOUNT_ID`, 필터 `siteTag`=`CF_ANALYTICS_SITE_TAG`·기간)를 서버에서 부른다(토큰 `CLOUDFLARE_API_TOKEN` 은 브라우저로 안 감, 10초 제한). 셋 중 하나라도 없으면 `{configured:false}` → 화면에 연결 설정 안내. 응답을 `summarizeTraffic`(순수 함수, `test/traffic.test.js`)이 합계(페이지 조회·방문), 막대 그래프용 KST 구간(`datetimeHour` 를 24시간이면 시간별 24칸, 7·30일이면 일별로 묶고 빈 칸 0 — 7·30일 조회 범위는 `trafficRange` 가 KST 자정부터), 메뉴별(경로 → 메뉴 이름, 식당 상세는 한 줄), 식당 상세 TOP 10(id → DB 식당 이름, 없으면 "(삭제된 식당)", 누르면 읽기 전용 모달), 기기·국가(ISO alpha-2, 최대 100) 로 만든다. 화면 색은 색각 이상에도 구분되는 범주 3색(`TRAFFIC_COLORS`: 조회 파랑 `#257de0`·방문 주황 `#f47230`·세 번째 청록 `#00b894`, dataviz 검증 통과)과 지구본의 파랑 한 색 진하기. 요약 카드 3개(조회·방문·방문당 조회), 조회·방문 막대, 국가는 `Intl.DisplayNames` 한글 이름·국기 이모지·비율 막대 목록과 회전 지구본(d3 `geoOrthographic` 캔버스, world-atlas 110m, alpha-2 → ISO 숫자 표 `ISO_NUMERIC`, 방문 많을수록 진한 주황·점 크기, 드래그로 돌리기·올리면 국가·수, `prefers-reduced-motion` 이면 자동 회전 없음, 탭을 떠나면 멈춤). 지구본 파일(d3·topojson-client·world-atlas, jsdelivr)은 탭을 열 때만 받고 하나라도 실패(8초)하면 `globeState` "failed" → 지구본을 빼고 목록만("지도를 불러오지 못해 목록으로 보여드려요"). 기기는 SVG 도넛, 메뉴·식당은 가로 막대. Cloudflare 오류는 그 메시지를 보여 준다(권한·조회 한도 확인용). 운영 토큰·계정 id 는 배포의 "Sync Pages secrets" 가 GitHub Secrets `CLOUDFLARE_API_TOKEN`(배포 토큰에 Account Analytics Read 추가)·`CLOUDFLARE_ACCOUNT_ID` 를 Pages 시크릿으로 넘기고, 사이트 태그는 `wrangler.toml` [vars](`317c588e…`, 공개 값).
26. 로그인 vs 둘러보기(v3.9.0): Web Analytics 는 로그인 여부를 모르므로 서버가 센다. 화면 HTML(`VIEW_PATHS`·식당 상세)을 내줄 때 `countAppOpen` 이 쿠키 `llm_seen`(값 = 오늘 KST 날짜, HttpOnly·Lax, 2일)을 보고 오늘 처음인 브라우저만 D1 `app_opens(date, kind ∈ member·viewer, count)` 칸을 1 올리고 쿠키를 새로 준다(하루 방문 브라우저 수: 새로고침·재방문은 안 셈, PC·폰은 따로, 쿠키를 지우면 다시 셈). IP·사용자 id 는 남기지 않는다(회사처럼 한 IP 를 여럿이 쓰면 IP 로는 못 나눔). 기록 실패는 로그만 남기고 화면은 그대로. `apiAdminGetTrafficStats` 는 Cloudflare 설정과 무관하게 `appOpens`(`appOpenStats`: 기간의 KST 날짜별 0 채움, 합계)를 함께 돌려주고, 화면은 방문 통계 맨 아래에 로그인/둘러보기 도넛과 날짜별 누적 막대(로그인 파랑·둘러보기 주황). 마이그레이션 `0003_app_opens.sql`.
27. 유입 출처(v3.10.0): 로그인 화면(`/login`)·앱 화면 HTML 을 내줄 때 `countAppSource`(`src/app.js` `withSource`)가 쿠키 `llm_src`(값 = 오늘 KST 날짜, HttpOnly·Lax, 2일)를 보고 오늘 처음인 브라우저만 `classifySource(User-Agent, Referer, 자기 호스트)` 로 출처를 정해 D1 `app_sources(date, source, count)` 를 1 올린다(마이그레이션 `0004`). 처음 오는 사람은 `/restaurants` → 302 `/login` 이고 리디렉트를 거쳐도 Referer 는 그대로라 첫 화면에서 판별된다. 판별 순서: User-Agent 가 봇(`bot`·`scrap`·`preview`·`facebookexternalhit` 등, 카톡 링크 미리보기 포함)이거나 비면 세지 않음 → 앱 안 브라우저(`KAKAOTALK`·`Instagram`·`FBAN`·`Slack`·`Line/`·`NAVER(inapp`·`DaumApps`, 카톡은 Referer 를 거의 안 보내서 User-Agent 가 먼저) → Referer 호스트(google·naver·daum·bing·kakao·instagram·facebook·slack·x/t.co) → 그 밖의 호스트는 `www.` 뺀 호스트 이름(64자) → Referer 없음·자기 호스트는 `direct`. 주소 입력·즐겨찾기·붙여넣기는 구분할 수 없다(모두 `direct`). `apiAdminGetTrafficStats` 가 `appSources: [{ name: 한글 라벨, count }]`(기간 합계, 많은 순)를 Cloudflare 설정과 무관하게 돌려주고, 방문 통계 탭 맨 아래 "유입 출처" 막대 목록으로 보인다. 링크 꼬리표(`?from=`)는 두지 않았다. Cloudflare 의 유입 경로(참조 호스트) 카드는 카톡 인앱처럼 Referer 가 없는 방문을 직접과 구분하지 못해 이것과 겹치므로 같은 버전에서 뺐다(GraphQL 의 `referers` 조회도 삭제). 26번 화면 제목·범례는 같은 버전에서 "로그인 vs 비로그인"(둘러보기 = 비로그인)으로 바꾸고, 날짜별 누적 막대는 hover 툴팁(날짜·로그인·비로그인 수)을 띄운다. 막대 목록(메뉴·식당·유입 출처)은 이름을 막대 위 줄에 두고 숫자는 오른쪽 끝(이름 줄바꿈 허용, 잘리지 않음), 유입 출처와 기기(Cloudflare 설정 시)는 한 줄 2열. 색: 한 차트 안의 계열은 검증 범주색(일별 조회 파랑·방문 주황, 로그인 보라·비로그인 분홍, 기기 PC 노랑·모바일 초록·태블릿 빨강). 막대 목록은 카드마다 한 색(메뉴 파랑 `#257de0`·식당 라즈베리 `#c2185b`·국가 청록빛 파랑 `#0b8fa8`·유입 청록 `#00b894`)이고 `rankShade` 로 순위가 내려갈수록 흰색 쪽으로 최대 55% 연해진다. 지구본은 국가 카드 색의 진하기 + 1위 국가 점 `#043945`. 방문 통계 머리의 "Cloudflare Web Analytics 집계… 광고 차단기…" 설명은 뺐다(자체 집계도 섞여 있어 맞지 않음). Cloudflare 조회 필터에 `bot: 0` 을 넣어 Cloudflare 가 봇으로 표시한 조회(헤드리스 브라우저 등)를 뺀다. 봇 표시가 없는 자동 방문(예: 데이터센터의 일반 Chrome)은 걸러지지 않는다. 같은 버전에서 메뉴별 조회 줄에 `uri`(메뉴 주소, 식당 상세 `/restaurants/<id>`, 관리자 `/admin/*`, 기타는 실제 주소 최대 3개)를 더해 메뉴명 아래에 보이고(v3.11.1 부터 식당 목록은 같은 자리에 식당 id, 두 카드 줄 높이를 맞춤. 같은 버전에서 식당 TOP 10 은 5개만 보이고 나머지는 "더보기 (+N)"·"접기"(`trafficRestaurantsOpen`, 버튼이 옆 카드 6번째 줄 자리), 메뉴별 조회는 메뉴 주소·식당 상세만 남기고 `/login`·`/admin*`·그 밖의 주소("기타")는 뺌), 로그인 화면(`/login`)은 메뉴가 아니라 메뉴별 조회에서 뺀다.
28. 부서 없는 사용자(v3.12.0): 누구랑 먹지? 명단 `apiGetAllUsers` 는 `u.department_id IS NOT NULL` 인 승인 사용자만 돌려준다(부서 없는 사람은 명단에 안 올라옴). `isRosterHidden(user)`(`src/services/org.js`) = 둘러보기 또는 부서가 없는 로그인 사용자(ADMIN 이상 제외)면 `apiGetAllUsers`·`apiGetExcludedEmails` 는 빈 목록, `apiGetHallOfFame` 은 `maskHallOfFameUsers` 로 가린다. `apiGetCurrentUser` 가 `rosterHidden` 을 주고, 화면은 `isRosterHidden`(= `isViewer` 또는 `rosterHidden`)으로 누구랑 먹지?(직접 입력 "참가자" 묶음만·섞기 옵션·전체 선택 숨김)와 명예의 전당 머리 안내("부서가 지정되지 않아 …")를 둘러보기와 같게 한다. 관리자 설정 사용자 표(`apiAdminListUsers`)는 그대로 전원. 테스트 `test/rpc.test.js`(부서 없는 멤버: 빈 명단·빈 제외·가림 → 부서 생기면 전부), `test/admin-users.test.js`.
30. 식당 리스트 지도 보기(v3.13.0): 필터 아래 [리스트 | 지도] 전환(`listView`), 지도는 카카오맵 JS SDK(`dapi.kakao.com/v2/maps/sdk.js`, `autoload=false`·`libraries=services`, 지도 보기를 처음 열 때만 받음, 실패하면 "지도를 불러오지 못했어요"). JavaScript 키는 공개 값이라 `wrangler.toml` `KAKAO_MAP_JS_KEY` → `loadEnv` `kakaoMapKey` → 서버가 화면 HTML 의 `<meta name="kakao-map-key" content="{{kakaoMapKey}}">` 를 채운다(비면 전환 버튼을 숨김, 카카오 앱 Web 플랫폼에 운영 도메인·`http://localhost:3300` 등록). 핀은 지금 필터·검색 결과(`filteredRestaurants`) 중 좌표가 있는 식당을 `CustomOverlay` 안의 버튼(가게 이름 말풍선, v3.14.0 부터 이름 앞에 카테고리 아이콘 동그라미 — `CATEGORY_ICONS`/`categoryIcon`, 없는 카테고리는 🍴 — 평점은 핀에 안 씀)으로 직접 그리고. 화면에서 겹치는 핀·숫자 동그라미(핀은 이름 말풍선 상자 — 폭은 글자 수로 어림, 동그라미 지름 28 + 8√개수 최대 96px)를 더 안 겹칠 때까지 합쳐(`groupPins`, 줌이 바뀔 때마다 다시, 위치는 평균) 숫자 동그라미로 그리고, 누르면 그 동그라미 오른쪽(자리가 없으면 왼쪽)에 식당 목록(`mapCluster`), 이름을 누르면 `openModal`(지도 빈 곳을 누르거나 끌거나 줌을 바꾸면 닫힘). 지도 왼쪽(모바일은 지도 아래)에는 지금 지도 화면 안의 식당 목록(`visibleRestaurants`, 첫 화면과 `idle` 마다 `getBounds` 로 거름, 순서는 리스트 정렬 그대로, 스크롤, 머리는 "현재 화면에 N개", 목록 머리 오른쪽 [접기]로 접으면 지도 왼쪽 위 [목록 N] 으로 다시 펼침 — `mapListOpen`, 접고 펼 때 `relayout`). 지도 머리 줄은 검색·필터 결과 수("검색 결과 N개")와 "위치 없음 N개", 올리면 리스트와 같은 `updateTooltip`, 누르면 `openModal`(둘러보기는 읽기 전용 모달). 첫 화면은 핀 위도·경도 중앙값 중심 레벨 4(핀이 없으면 학동역 근처). 좌표: D1 `restaurant.lat·lng`(마이그레이션 `0006`), 비어 있으면 지도 퍼가기 주소의 `!2d 경도 !3d 위도`(`embedPosition`), 둘 다 없으면 지도에 안 나오고 머리 줄에 "위치 없음 N개". `apiUpdateRestaurantMap` 은 새 주소에 좌표가 있으면 `lat·lng` 도 그 값으로(삭제·좌표 없음이면 그대로). v3.13.1 부터 좌표 없는 짧은 퍼가기 주소(`!1m5!3m3…`, 장소 id·이름만)는 서버가 그 퍼가기 페이지를 받아(`fetchEmbedPosition`, 5초) 첫 카메라 `[[[고도, 경도, 위도]` 를 읽어 저장한다(형식이 바뀌거나 막히면 핀만 없음, 주소는 저장). 핀 위치 자동 찾기(`autoLocate`, v3.13.1 부터 버튼·수동 이동 없이 자동): 좌표 없는 식당은 먼저 저장된 임베드 주소가 있으면 그 주소를 다시 저장해 서버가 좌표를 읽게 하고, 그래도 없으면 카카오 장소 검색(`keywordSearch`, `location` 검색어 → 없으면 이름, 핀 위도·경도 중앙값 중심 3km 안 첫 결과)으로 찾아 `apiUpdateRestaurantPosition(id, lat, lng)`(한국 범위 위도 33~39·경도 124~132 만, 위치 정보와 같은 권한)로 저장한다. 부르는 때: 식당 등록 직후, 임베드 주소를 저장했는데 그 주소에 좌표가 없을 때, 지도 보기를 처음 열 때(페이지당 한 번, 예전 식당 채우기). 로그인 사용자 화면에서만(둘러보기는 서버도 거부), 한 번에 하나씩 차례로, 못 찾으면 조용히 넘어간다. 잘못 잡힌 위치(체인점의 다른 지점 등)는 임베드 주소를 등록해 바로잡는다(그 좌표가 핀을 덮어씀). 지도 머리 줄의 "ⓘ 위치 없음 N개" 를 누르면(v3.14.0 부터 올리기만으로는 안 뜸, 바깥을 누르면 닫힘) 위치 없는 식당 목록이 뜨고, 이름을 누르면 식당 상세와 위치 정보 수정 창(지도 퍼가기 주소 입력)이 바로 열린다(`openUnmapped`, 둘러보기는 상세만, v3.13.2). 숨은 탭에서 돌아오면 `relayout`.
29. 상단 방문 = 서버 집계(v3.12.1): Cloudflare 방문(세션)은 측정 스크립트가 막히면(광고·추적 차단, 앱 안 브라우저, 뜨자마자 닫기) 빠져 아래 로그인/비로그인 합(서버 집계)보다 작게 나왔다. 그래서 `apiAdminGetTrafficStats` 는 `withServerVisits` 로 요약 카드의 `visits` 를 `appOpens` 합계(하루 방문 브라우저 수)로, 막대의 `visits` 를 7·30일은 `appOpens.daily`, 1일(최근 24시간 시간별)은 D1 `app_open_hours(hour = KST YYYY-MM-DDTHH, count)`(마이그레이션 `0005`, `countAppOpen` 이 `app_opens` 와 같은 batch 로 1 올림)로 바꾼다. 페이지 조회·메뉴·식당·기기·국가는 그대로 Cloudflare. 카드 이름은 "방문(브라우저)", 막대 높이는 조회·방문 중 큰 값 기준. 1일 보기의 요약 카드는 오늘(KST) 합이고 막대는 최근 24시간이라 막대 합과 카드가 다를 수 있다. `0005` 이전 시간대 칸은 0.

### 5.1 UI 규칙

새 UI 는 아래 레거시 값을 쓴다(`ViewList`·`ModalRestaurant`·`ViewLunchMate`·`ViewHallOfFame`·`ViewMyPage`·`ModalAlert`·`stylesheet.html` 에서 뽑음). 역할·상태·조직 배지는 `javascript.html` 의 `USER_ROLE_BADGES`·`USER_STATUS_BADGES`·`ORG_BADGES` 에서만 정의하고(라벨 + 색·테두리·모양·굵기), 쓰는 곳은 글자 크기·패딩만 붙인다.

| 항목 | 값 |
|---|---|
| 글꼴 | Noto Sans KR(300·400·500·700, Google Fonts). 독립 페이지(login·pending·privacy·error)도 같은 글꼴 |
| 주 색 | 주 버튼 `bg-orange-500 hover:bg-orange-600 text-white font-bold`, 강조 글자 `text-orange-600`, 선택·활성 배경 `bg-orange-50`/`bg-orange-100 text-orange-700`, hover 행 `hover:bg-orange-50` |
| 회색 | 페이지 배경 `bg-gray-50`, 본문 `text-gray-800`, 보조 `text-gray-500`, 흐린 `text-gray-400`, 테두리 `border`(= gray-200) |
| 위험 | 글자 `text-red-500`(hover `text-red-700`), 메뉴 항목 `text-red-600` |
| 텍스트 버튼 | `text-orange-600 hover:underline`(주), `text-orange-600 font-bold hover:underline`(확정), `text-gray-500 hover:underline`(취소) |
| 아이콘 버튼 | `w-10 h-10 rounded-full text-gray-500 hover:text-gray-700 hover:bg-gray-100`, 활성 `bg-orange-100 text-orange-700` |
| 모달 버튼 | `ModalAlert` 그대로(`rounded-md shadow-sm px-4 py-2`, 확인 `bg-orange-500`, 취소 `border-gray-300 bg-white`) |
| 입력 | `border rounded p-2 text-sm focus:outline-none focus:border-orange-500` |
| 드롭다운 목록 | `bg-white border rounded shadow-lg max-h-60`, 항목 hover `bg-orange-50` |
| 섹션 컨테이너 | `bg-white p-6 rounded-2xl shadow-sm border border-gray-200`, 섹션 제목 `text-xl font-bold text-gray-800` |
| 탭 | 가로 `role=tablist`, `px-4 py-3 border-b-2 text-sm font-bold`, 활성 `border-orange-500 text-orange-600`, 비활성 `border-transparent text-gray-500`, 줄 `shadow-[inset_0_-1px_0_#e5e7eb] overflow-x-auto overflow-y-hidden custom-scrollbar` |
| 표 머리 정렬 | `AppSortHeader`: 라벨 + 아이콘(`gap-1`, nowrap), 비활성 아이콘 `text-gray-400` |
| 칩 | `px-2 py-1 rounded-lg text-xs border shadow-sm` + 색(누구랑 먹지? 임시 참가자 칩과 같은 틀) |
| 모달 틀 | `fixed inset-0 bg-black bg-opacity-50 z-[10000] backdrop-blur-sm`, 상자 `bg-white rounded-lg shadow-xl max-w-sm` |
| 배지 | 아래 "배지 표". 관리자 표·헤더 팝업·`AppSelect` 는 `text-[10px] px-2 py-0.5`, 누구랑 먹지? 이름 칩 옆 게스트 `text-[9px] px-1 py-0.5`(한글 세 글자가 읽히는 최소, 전에는 7px), 조 편성 애니메이션 `text-[10px] px-1.5 py-0.5`. DEV: 부서 행·그룹 제목 `text-[10px] px-1.5 py-0.5`, 팀 칩 `text-[9px] px-1 py-0.5` |

배지 표(`javascript.html` 맵 한 곳). 역할은 등급이 오를수록 강해진다: 연한 배경+테두리 → 채움 → 채움+링. 네 역할 모두 같은 색 1px 테두리라 높이가 같다. 상태는 테두리 없는 연한 알약, DEV 는 각진 모서리·파랑이라 역할·상태와 겹치지 않는다.

| 맵 | 키 | 라벨 | class |
|---|---|---|---|
| `USER_ROLE_BADGES` | GUEST | 게스트 | `bg-amber-50 text-amber-700 border border-amber-200 rounded-full leading-none font-bold` |
| | MEMBER | 멤버 | `bg-violet-50 text-violet-700 border border-violet-200 …`(초록은 상태 "활성", 파랑은 DEV 라 보라) |
| | ADMIN | 관리자 | `bg-orange-500 text-white border border-orange-500 …`(앱 주 색) |
| | SUPER_ADMIN | 슈퍼관리자 | `bg-red-600 text-white border border-red-600 ring-2 ring-red-200 …` |
| `USER_STATUS_BADGES` | PENDING | 대기 | `bg-yellow-100 text-yellow-700 rounded-full font-bold`(승인 대기 표는 배지 없이 제목으로만 구분) |
| | APPROVED | 활성 | `bg-green-100 text-green-700 …` |
| | DISABLED | 비활성 | `bg-gray-200 text-gray-700 …` |
| | DELETED | 삭제 | `bg-gray-100 text-gray-400 …`(행 전체도 `opacity-50`) |
| | REJECTED | 거절 | `bg-red-100 text-red-700 …`(연한 빨강·테두리 없음 — 채운 빨강+링인 슈퍼관리자와 구분, 다른 열) |
| `ORG_BADGES` | DEV | dev(대문자 표시) | `bg-blue-50 text-blue-600 border border-blue-200 rounded leading-none font-bold uppercase` |

상태 라벨은 계정의 지금 상태를 말한다(승인돼 전체 표로 온 사람은 "활성"). 동작 이름([승인]·[거절]·"다시 승인"·"비활성화"·"삭제")은 그대로 둔다.

---

## 6. 데이터 모델 (DDL)

시각은 모두 ISO 8601 UTC 문자열(`new Date().toISOString()`)로 저장한다. 레거시 API가 내보내던 형식과 같다. 불리언은 `0/1`, API 응답에서는 `true/false` 로 바꾼다. 이메일은 항상 소문자로 저장·비교한다.

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- 부서·팀(policy 2.3). sort_order 가 누구랑 먹지? 부서 순서(시드 초기값만 env DEPARTMENT_ORDER).
CREATE TABLE IF NOT EXISTS departments (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL,
  is_dev     INTEGER NOT NULL DEFAULT 0 CHECK (is_dev IN (0,1))  -- 개발 조직: 소속 팀·인원 모두 개발
);

CREATE TABLE IF NOT EXISTS teams (
  id            INTEGER PRIMARY KEY,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  name          TEXT NOT NULL,
  is_dev        INTEGER NOT NULL DEFAULT 0 CHECK (is_dev IN (0,1)),  -- 이 팀만 개발(부서가 개발이면 무관)
  UNIQUE (department_id, name)
);
-- 0002_team_sort_order.sql(v3.1.0): ALTER TABLE teams ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0 + 부서별 이름순으로 1부터 채움. 같은 부서 안 팀 순서.

CREATE TABLE IF NOT EXISTS users (
  id               TEXT PRIMARY KEY,                 -- 게스트는 레거시 id, 그 외 randomUUID
  email            TEXT NOT NULL UNIQUE,             -- 소문자
  name             TEXT NOT NULL,
  department_id    INTEGER REFERENCES departments(id),  -- NULL = 미지정(화면 'Not Assigned', 게스트는 'Guest')
  team_id          INTEGER REFERENCES teams(id),        -- NULL = 직속. 있으면 department_id 의 팀이어야 함(서버 검사)
  status           TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING','APPROVED','REJECTED','DISABLED','DELETED')),  -- DELETED = 소프트 삭제
  role             TEXT NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('SUPER_ADMIN','ADMIN','MEMBER','GUEST')),
  provider         TEXT CHECK (provider IN ('google','fake')),  -- 마지막 로그인 제공자('fake' 는 v3.1.0 이전 로컬 행 호환용으로 CHECK 에만 남음)
  provider_user_id TEXT,
  slack_id         TEXT,
  approved_by      TEXT REFERENCES users(id),
  approved_at      TEXT,
  last_login_at    TEXT,
  photo_url        TEXT,                             -- Google 프로필 사진(https *.googleusercontent.com 만)
  expires_on       TEXT,                             -- GUEST 만: 마지막 이용일 YYYY-MM-DD(KST). NULL = 만료 없음(시드 게스트)
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash          TEXT NOT NULL UNIQUE,          -- sha256(raw token) hex
  expires_at          TEXT NOT NULL,                 -- 슬라이딩 7일
  absolute_expires_at TEXT NOT NULL,                 -- 30일
  revoked_at          TEXT,
  ip                  TEXT,
  user_agent          TEXT,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS excluded (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurant (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  category       TEXT NOT NULL DEFAULT '기타',
  tag            TEXT NOT NULL DEFAULT '',           -- 쉼표 구분, 응답에서 tags[] 로 분리
  signature_menu TEXT NOT NULL DEFAULT '',
  price          INTEGER NOT NULL DEFAULT 0,         -- 가격>0 메뉴 평균(반올림)
  location       TEXT NOT NULL DEFAULT '',           -- 지도 검색어(레거시, 시드 값은 가게 이름 형태)
  map_embed_url  TEXT,                               -- 검사 통과한 지도 퍼가기 주소만(NULL = 검색 임베드)
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_by     TEXT NOT NULL DEFAULT 'SYSTEM',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS menu (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  name          TEXT NOT NULL,
  price         INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
  is_signature  INTEGER NOT NULL DEFAULT 0,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_by    TEXT NOT NULL DEFAULT 'SYSTEM',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_menu_restaurant ON menu(restaurant_id);

CREATE TABLE IF NOT EXISTS review (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  rate          INTEGER NOT NULL CHECK (rate BETWEEN 1 AND 5),
  comment       TEXT NOT NULL,
  user_name     TEXT NOT NULL,                       -- 작성 시 입력한 닉네임
  user_email    TEXT NOT NULL DEFAULT '',            -- 레거시 4건은 빈 값
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_restaurant ON review(restaurant_id);

CREATE TABLE IF NOT EXISTS likes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  user_email    TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (restaurant_id, user_email)
);

CREATE TABLE IF NOT EXISTS tutorial (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  feature    TEXT NOT NULL,
  dismissed  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (email, feature)
);
```

`review.user_email`·`likes.user_email`·`created_by` 는 `users` 를 참조하지 않는다(퇴사자 데이터, `SYSTEM` 보존).

조회 시 계산하는 식당 집계(`apiGetRestaurants`):

```sql
SELECT r.*,
  (SELECT COUNT(*) FROM likes l WHERE l.restaurant_id = r.id AND l.enabled = 1)  AS like_count,
  (SELECT COUNT(*) FROM review v WHERE v.restaurant_id = r.id AND v.enabled = 1) AS review_count,
  COALESCE((SELECT ROUND(AVG(v.rate), 1) FROM review v
            WHERE v.restaurant_id = r.id AND v.enabled = 1), 0)                  AS rate
FROM restaurant r WHERE r.enabled = 1;
```

레거시 `recalculateRestaurantRate` 와 같은 규칙(활성 리뷰 평균, 소수 1자리)이다. 레거시 시트의 `rate` 캐시는 25개 식당에서 이 값과 달라(시트 수동 수정 등으로 어긋난 것으로 추정) 전환 후 이 25곳의 표시 평점이 바뀐다.

---

## 7. 시드 (`npm run seed -- [--remote] [-f|--force] [--dry-run] [seedDir=./seed]`)

- 파일은 이름 끝으로 찾는다: `* - restaurant.csv`, `* - menu.csv`, `* - review.csv`, `* - like.csv`, `* - tutorial.csv`, `* - admin.csv`, `* - guest.csv`, `* - excluded.csv`, `slack-*-members.csv`.
- CSV 파서는 따옴표 안 쉼표와 줄바꿈을 처리하는 30줄짜리 자체 구현을 쓴다(리뷰 6건에 실제 줄바꿈이 있음). 단위 테스트를 둔다.
- 재실행 규칙: 기본 실행은 "없는 것만 추가", `-f`(`--force`)는 "CSV 로 다시 맞춤"이다. 알 수 없는 인자는 사용법을 출력하고 종료 코드 2. v3 는 D1 스냅샷을 메모리 SQLite 에 옮겨 계산한 쓰기를 SQL 파일 하나로 `wrangler d1 execute --file` 한다(방식 B, design-v3 8장). 로컬은 원자적으로 확인했고 운영(`--remote`)은 미확인이라 중간 실패 시 같은 명령을 다시 실행한다.

| 대상 | 기본 | `-f` |
|---|---|---|
| 사용자(members, guest) | email 이 없으면 `APPROVED` 로 넣고, 있으면 건너뛴다(아무 필드도 안 바꿈) | 있으면 CSV 값으로 덮어쓴다: name·부서·팀·slack_id(members), 게스트 `expires_on`(CSV 가 비면 NULL), MEMBER/GUEST 구분. 단 ADMIN 이상은 역할·종료일 유지, 상태는 `PENDING` → `APPROVED` 만(`DISABLED`·`REJECTED`·`DELETED` 유지), `photo_url`·로그인 기록·세션은 안 건드림. MEMBER 가 되면 종료일 NULL |
| `admin.csv` | 이번 실행에 새로 넣은 사용자만 `ADMIN` | 목록의 MEMBER·GUEST 를 `ADMIN`(종료일 NULL). 어느 쪽도 강등하지 않는다 |
| `departments`·`teams` | 없는 이름만 만든다(새 부서는 `DEPARTMENT_ORDER` 순 → 가나다순으로 맨 뒤) | 위 + 부서 순서를 다시 매김: CSV 부서(설정 순 → 가나다순) 다음에 앱에서만 만든 부서(현재 순서). 지우는 것은 없다 |
| `is_dev`(env `DEV_ORGS`) | 이번 실행에 새로 만든 부서·팀에만 적용(기존 값은 안 건드림) | 모든 부서·팀을 0 으로 되돌린 뒤 `DEV_ORGS` 로 다시 맞춘다(앱에서 체크한 것도 사라짐) |
| `excluded` | CSV 에 있고 DB 에 없는 이메일만 추가(앱에서 해제한 사람이 다시 들어온다) | 목록 전체를 CSV 로 교체(앱에서 추가·해제한 것은 사라진다) |
| restaurant·menu·review·likes·tutorial | `restaurant` 가 비어 있을 때만 넣는다(운영 데이터 덮어쓰기 방지) | 기본과 같다. `-f` 대상이 아니다(운영 중 쌓인 식당·리뷰를 지우거나 되돌리지 않음) |

- guest `expires_on`: 비었거나 컬럼이 없으면 NULL(종료일 미지정). 값은 실제 날짜 `YYYY-MM-DD` 여야 하고(관리자 RPC 와 같은 `isDateString`, `2027-06-31` 거부), 아니면 그 행을 건너뛰지 않고 시드 전체를 실패시키며 줄 번호(`guest.csv N행`)만 알린다.
- 경고: `-f` 는 앱에서 바꾼 이름(본인이 바꾼 이름 포함)·부서·팀·게스트 종료일·기본 제외 목록·부서 순서·개발 조직 플래그를 CSV 값으로 되돌린다. 운영 중에는 기본 실행을 쓴다.
- 끝에 테이블별 건수와 `사용자 신규 N / 건너뜀 N / 덮어씀 N` 요약을 출력한다.
- 값 변환

| 원본 | 변환 |
|---|---|
| `2026. 7. 29 오후 5:12:40` | 정규식 `^(\d{4})\. (\d{1,2})\. (\d{1,2}) (오전\|오후) (\d{1,2}):(\d{2}):(\d{2})$`, KST(+09:00) → UTC ISO. `오후 12시` = 12시, `오전 12시` = 0시 |
| `"₩11,000.00"`, `₩0.00` | `₩`·`,` 제거 → `Math.round(Number())` |
| `TRUE`/`FALSE` | `1`/`0` |
| restaurant `rate`·`like_count`·`review_count` | 버림 |
| 텍스트에 남은 `\n`·`\t` 문자열(리뷰 3건) | 실제 개행·탭으로 복원(레거시 `unescapeTextFromSheet`) |
| restaurant `tag` | 그대로(쉼표 구분 문자열) |
| 이메일 | trim + 소문자 |
| 존재하지 않는 식당을 가리키는 like/review/menu | 건너뛰고 경고(현재 like 1건) |
| members `부서`·`팀` → `departments`·`teams` | 부서: `부서` 의 공백 제거, 팀: 끝의 "팀" 을 뺀 이름. 예: `콘텐츠 운영본부`·`FAST팀` → 부서 `콘텐츠운영본부`, 팀 `FAST`(합친 표기 `콘텐츠운영본부/FAST` 는 레거시 게스트 표기와 같음). `부서` 가 비고 `팀` 만 있으면 그 팀명을 부서로, 둘 다 비면 미지정 |
| guest `department`(`본부/팀`) | 첫 `/` 에서 나눠 부서·팀 |
| members `username` | `name` (`fullname` 과 전부 같음) |
| members `status`(MEMBER/ADMIN/SUPER_ADMIN) | 쓰지 않음. Slack 워크스페이스 역할이라 앱 권한과 무관 |

현재 seed 기대 건수: users 39 + 게스트 3 = 42(ADMIN 5, 게스트 종료일 3명 모두 지정), departments 5, teams 8, restaurant 100(활성 88), menu 181, review 116(활성 113), likes 30(고아 1건 제외), tutorial 11, excluded 7. 2026.12.10 로컬 시드 실행 결과가 이 값과 모두 일치했다.

---

## 8. 서버 동작 요약

### 8.1 라우트

| 메서드·경로 | 인증 | 설명 |
|---|---|---|
| `GET /healthz` | 없음 | `SELECT 1` 성공 시 200 `ok` |
| `GET /login`, `GET /pending` | 없음 | 정적 HTML (`/login` 은 활성 제공자 목록을 치환해 렌더) |
| `GET /privacy` | 없음 | 개인정보 처리방침 정적 HTML (Google OAuth 앱 게시용 URL) |
| `GET /auth/:provider`, `GET /auth/callback/:provider` | 없음 | 4.3 |
| `POST /auth/logout` | 세션 + Origin | 4.3 |
| `GET /` | 없음 | 302 `/restaurants`(v3.7.0) |
| `GET /restaurants`, `/restaurants/<id>`(`RESTAURANT_PATH`, id `[\w-]{1,64}`), `/wheel`, `/lunch-mate`, `/hall-of-fame`, `/mypage`, `/admin`, `/admin/org`, `/admin/excluded` | 세션(없으면 302 `/login`) | 조립된 index HTML. 목록은 `src/app.js` `VIEW_PATHS` 하나이고 프론트 `VIEW_PATHS`·`ADMIN_TAB_PATHS` 합집합과 같은지 테스트가 검사한다. 그 외 경로는 404(로그인 없이 공통 오류 화면, `/login` 으로 보내지 않음) |
| `GET /avatar/<key>.svg` | 세션(없으면 401) | 기본 아바타 SVG(2.3). key 는 `^[A-Za-z0-9_-]{1,64}$`(사용자 id), 아니면 404. `Cache-Control: private, max-age=31536000, immutable` |
| `GET /assets/<file>` | 없음 | Pages 정적 파일(`dist/assets`, 함수를 거치지 않음 — `_routes.json` exclude). `_headers` 로 `Cache-Control: public, max-age=2592000`, `nosniff` |
| `GET /favicon.ico` | 없음 | `favicon-32.png` 를 그대로 응답(브라우저 기본 요청의 404 방지) |
| `POST /api/rpc/:name` | 세션 + Origin (+ ADMIN 표시된 함수는 role 검사) | 2.1. 본문 100KB 제한. 미등록 이름은 404 |

HTML 응답(메뉴 경로, `/login`, `/pending`, `/privacy`, 오류 화면)은 모두 `X-Frame-Options: DENY`·`Content-Security-Policy: frame-ancestors 'none'` 을 붙인다(클릭재킹 방지). 앱이 띄우는 지도 iframe 에는 영향이 없다. 같은 헬퍼(`sendHtml`)가 `</head>` 앞에 파비콘 링크 3줄(`/assets/favicon.svg`, `favicon-32.png`, `apple-touch-icon.png`)을 넣는다.

오류 응답(`src/app.js` `sendError`): 페이지 요청 — `GET`/`HEAD` 이고 `Accept` 에 `text/html` 이 있고 경로가 `/api/*`·`/assets/*`·`/avatar/*`·`/healthz`·`/favicon.ico` 가 아님 — 에는 공통 오류 화면 `web/error.html` 을 `sendHtml` 로 보낸다(파비콘 링크·`X-Frame-Options`·CSP·`Cache-Control: no-store` 동일, 상태 코드는 그대로). 그 밖의 요청은 짧은 텍스트(`Not Found` 등 표준 상태 문구) 또는 RPC JSON `{success,message}` 그대로다(프론트 shim 이 RPC 401/403 을 해석). 템플릿은 빌드 때 `src/generated/pages.js` 로 묶이고, 없으면 텍스트로 응답한다. 화면에 넣는 값은 상태 코드와 서버 고정 문구뿐이다(요청 경로·예외 메시지·스택은 넣지 않고 예외는 서버 로그에만).

| 상태 | 쓰는 곳 | 제목 / 설명 |
|---|---|---|
| 404 | 등록되지 않은 경로(메뉴 아닌 경로, `/admin/없는것`, 꺼진 제공자의 `/auth/:provider`) | 페이지를 찾을 수 없습니다 / 주소가 바뀌었거나 없는 페이지입니다. |
| 500 | 요청 처리 중 예기치 않은 예외 | 일시적인 오류가 발생했습니다 / 잠시 후 다시 시도해 주세요. |
| 503 | `web/index.html` 없음 | 서비스를 준비 중입니다 / 잠시 후 다시 시도해 주세요. |
| 403·그 외 | 문구 맵(403 "접근할 수 없습니다")은 있으나 지금 페이지 요청에 403 을 내는 곳은 없다 | 그 외: 요청을 처리할 수 없습니다 / 홈으로 돌아가 다시 시도해 주세요. |

화면은 login 과 같은 카드(로고 → 큰 주황 상태 코드 → 제목 → 회색 한 줄 설명 → [이전으로](`history.back()`) [홈으로](`/` 링크, 스크립트 없이 동작)). 그대로 둔 응답: `/assets/*`·`/avatar/*` 404·401, `/healthz`, RPC 의 JSON 401·403·404·413·400, `POST /auth/logout` Origin 불일치 403 텍스트(폼 POST), 비-GET 요청의 404 텍스트, OAuth 콜백 실패(state 불일치·코드 교환 실패)는 지금처럼 `/login` 으로 302(오류 화면 없음), 이메일 미인증은 `/pending?reason=no_email`. 405 는 쓰지 않는다(없는 메서드·경로는 404).

Rate limit: 앱에는 없다(v3 삭제, 문구 맵의 429 는 남김). 도메인을 연결하면 WAF 규칙으로 `/auth/*` 를 제한한다([operations.md](../operations/operations.md) 6장).

클라이언트 IP(세션 `ip`): `CF-Connecting-IP` 헤더(Cloudflare 가 채움), 없으면 NULL.

공통 응답 헤더(전 응답, 전에는 Caddy): HSTS `max-age=31536000`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`.

RPC 핸들러 시그니처는 `(ctx, ...args)` 이고 `ctx = { db, env, user }` 다(`env` 는 `SUPER_ADMIN_EMAILS` 보호 검사용). 레거시 `_executeApi` 처럼 함수명·소요시간·성공 여부를 한 줄씩 로그로 남긴다(인자 본문은 남기지 않음).

### 8.2 `apiGetRestaurants` 응답 항목

`id, name, category, tag, tags[], signature_menu, price, location, mapUrl(map_embed_url 또는 ''), rate, like_count, review_count, enabled:true, created_by, created_at, updated_at`

### 8.3 요청 시점 정리 (일일 타이머 대체)

로그인 성공(`createSession`)과 세션 슬라이딩 연장 때, 본 쓰기 batch 뒤에 정리 batch 를 한 번 더 보낸다: 종료일 지난 게스트의 세션 폐기·`DISABLED`, 만료·폐기 세션 행 삭제. 정리 실패는 로그만 남긴다. 관리자 수동용 `disableExpiredGuests`·`purgeExpiredSessions` 는 남겼다. 백업은 D1 Time Travel(7일, policy 5장).

---

## 9. 배포

정본은 [design-v3-cloudflare.md](./design-v3-cloudflare.md) 9장과 [operations.md](../operations/operations.md) 6장. 요약: PR 은 `ci.yml`(테스트·빌드·스모크), `main` 머지는 `deploy.yml`(CI → Pages 프로젝트·D1 확인 → `d1 migrations apply --remote` → 시크릿 → `pages deploy dist --branch=main` → `/healthz`). 시드는 로컬에서 `npm run seed -- --remote`(7장 규칙 그대로, 운영 중 `-f` 금지).

### 9.1 환경변수 (`.env.example`, 운영은 GitHub environment `prod` → Pages 시크릿)

| 키 | 예시 | 설명 |
|---|---|---|
| `NODE_ENV` | `production` | `production` 이면 4.4 거부 규칙 적용. 운영 값은 `wrangler.toml` `[vars]` |
| `APP_ORIGIN` | `https://lululala-lunchmate.pages.dev` | Origin 검사, OAuth redirect URI, 쿠키 Secure 판단 |
| `APP_SECRET` | (32자 이상 랜덤) | OAuth state HMAC. 로컬에서도 필수 |
| `SUPER_ADMIN_EMAILS` | `someone@example.com` | 쉼표 구분, 로그인 때 role `SUPER_ADMIN` |
| `GOOGLE_CLIENT_ID` | | 필수(로컬 포함). 로컬 리디렉션 URI `http://localhost:3300/auth/callback/google` |
| `GOOGLE_CLIENT_SECRET` | | |
| `DEPARTMENT_ORDER` | `임원,경영지원본부,사업개발본부` | 시드 실행 셸 환경변수 전용: 처음 만들어지는 부서의 `sort_order` 를 이 순서로(공백 무시), 나머지는 가나다순. 실행 중 순서는 DB `sort_order` 만 쓴다 |
| `DEV_ORGS` | `솔루션개발본부` | 시드 실행 셸 환경변수 전용: "개발 조직" 플래그 초기값. 쉼표 구분, `부서` 또는 `부서/팀`. 실행 중에는 부서·팀 관리 체크박스로 바꾼다 |

로컬 개발: `cp .env.example .env` → 값 채우기 → `npm run dev`(빌드 → 로컬 D1 마이그레이션 → `wrangler pages dev --port 3300`, 실행 폴더의 `.env` 자동 로드. `--env-file` 은 pages dev 에서 무시됨) → `http://localhost:3300`. 테스트는 `npm test`.

---

## 10. 범위 밖

- 별도 관리자 콘솔 앱(관리는 같은 앱의 관리자 설정 화면 `/admin` 에서만)
- 마이크로서비스·API/프론트 분리 배포
- ORM(스키마 변경은 `wrangler d1 migrations` 파일로만)
- 다국어
- OAuth 계정 연결(linking), 이메일 없는 계정 로그인
- Google 외 OAuth 제공자
- GWS 디렉토리 사진(Google 로그인 사진과 기본 아바타로 대체, 2.3). 서버가 외부 사진을 가져오는 프록시
- 프론트 빌드 도구·Tailwind 로컬 빌드(CDN 유지)
- 감사 로그 테이블(`created_by` 컬럼만 유지)
- 레거시 Sheet로의 역동기화
